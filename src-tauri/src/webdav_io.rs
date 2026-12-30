//! WebDAV 只连接用户指定的目录。连接信息与可分享的配置分开存储（ADR-0263）。
use reqwest::{Client, Method, RequestBuilder, Response, Url};
use serde::{Deserialize, Serialize};
use std::{fs, io::ErrorKind, path::Path, time::Duration};

const MAX_BACKUP_BYTES: usize = 4 * 1024 * 1024;
const TOO_LARGE: &str = "备份超过 4 MiB";

#[derive(Serialize, Deserialize)]
pub struct Connection {
    pub url: String,
    pub username: String,
    pub password: String,
    pub auto_backup: bool,
}

impl Connection {
    /// 目录探测和两种备份使用同一套地址、认证和跳转限制。
    fn request(&self, method: Method, automatic: Option<bool>) -> Result<RequestBuilder, String> {
        let mut url = Url::parse(&self.url).map_err(|_| "WebDAV 目录地址无效")?;
        let local = match url.host_str() {
            Some("localhost" | "[::1]") => true,
            Some(host) => host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.is_loopback()),
            None => return Err("WebDAV 目录地址无效".into()),
        };
        if url.scheme() != "https" && !(local && url.scheme() == "http") {
            return Err("WebDAV 仅支持 HTTPS，本机回环地址可用 HTTP".into());
        }
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("WebDAV 目录地址不可包含账号、密码、查询参数或片段".into());
        }
        if self.username.is_empty()
            || self.username.contains(':')
            || self.username.contains(char::is_control)
            || self.password.is_empty()
            || self.password.contains(char::is_control)
        {
            return Err("WebDAV 用户名或密码格式无效".into());
        }
        let file = match automatic {
            None => "",
            Some(false) => "StrongholdProtocolHud.json",
            Some(true) => "StrongholdProtocolHud.auto.json",
        };
        url.path_segments_mut()
            .map_err(|_| "WebDAV 目录地址无效")?
            .pop_if_empty()
            .push(file);
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30));
        if local {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|_| "WebDAV 客户端初始化失败")?;
        Ok(client
            .request(method, url)
            .basic_auth(&self.username, Some(&self.password)))
    }

    pub async fn test(&self) -> Result<(), String> {
        let request = self
            .request(Method::from_bytes(b"PROPFIND").unwrap(), None)?
            .header("Depth", "0");
        send(request, &[207]).await?;
        Ok(())
    }

    pub async fn upload(&self, automatic: bool, data: Vec<u8>) -> Result<(), String> {
        if data.len() > MAX_BACKUP_BYTES {
            return Err(TOO_LARGE.into());
        }
        let request = self
            .request(Method::PUT, Some(automatic))?
            .header("Content-Type", "application/json")
            .body(data);
        send(request, &[200, 201, 204]).await?;
        Ok(())
    }

    pub async fn download(&self, automatic: bool) -> Result<Vec<u8>, String> {
        let mut response = send(self.request(Method::GET, Some(automatic))?, &[200]).await?;
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BACKUP_BYTES as u64)
        {
            return Err(TOO_LARGE.into());
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "备份下载中断")? {
            if data.len() + chunk.len() > MAX_BACKUP_BYTES {
                return Err(TOO_LARGE.into());
            }
            data.extend_from_slice(&chunk);
        }
        Ok(data)
    }

    pub fn load(path: &Path) -> Result<Option<Self>, String> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("无法读取本机 WebDAV 连接".into()),
        };
        let plain = dpapi(bytes, false)?;
        serde_json::from_slice(&plain)
            .map(Some)
            .map_err(|_| "本机 WebDAV 连接数据损坏".into())
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let encrypted = dpapi(
            serde_json::to_vec(self).map_err(|_| "WebDAV 连接编码失败")?,
            true,
        )?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|_| "无法创建本机配置目录")?;
        }
        let tmp = path.with_extension("tmp");
        if fs::write(&tmp, encrypted)
            .and_then(|_| fs::rename(&tmp, path))
            .is_err()
        {
            let _ = fs::remove_file(tmp);
            return Err("无法保存本机 WebDAV 连接".into());
        }
        Ok(())
    }
}

/// 各操作接受的状态码不同。请求错误和服务端响应可能带认证信息，均不向界面原样传递。
async fn send(request: RequestBuilder, expected: &[u16]) -> Result<Response, String> {
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() {
            "WebDAV 连接超时"
        } else {
            "WebDAV 连接失败，请检查地址、网络或证书"
        }
    })?;
    match response.status().as_u16() {
        code if expected.contains(&code) => Ok(response),
        300..=399 => Err("WebDAV 地址发生重定向，请使用最终目录地址".into()),
        401 => Err("WebDAV 认证失败，用户名或密码错误".into()),
        403 => Err("WebDAV 访问被拒绝".into()),
        404 => Err("WebDAV 目录或备份不存在".into()),
        405 => Err("WebDAV 目录不支持此操作".into()),
        507 => Err("WebDAV 存储空间不足".into()),
        code => Err(format!("WebDAV 返回意外状态码 {code}")),
    }
}

/// Windows 当前用户的 DPAPI。输入缓冲区在调用期间有效，输出复制后由 LocalFree 释放。
fn dpapi(mut bytes: Vec<u8>, protect: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| "WebDAV 连接数据过大")?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pbData.is_null() {
            return Err(if protect {
                "无法加密本机 WebDAV 连接"
            } else {
                "当前用户无法解密本机 WebDAV 连接"
            }
            .into());
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_secure_directories_and_local_http_are_accepted() {
        let mut connection = Connection {
            url: "https://dav.example/a%20b/".into(),
            username: "u".into(),
            password: "p".into(),
            auto_backup: false,
        };
        let request = connection
            .request(Method::GET, Some(false))
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(request.url().path(), "/a%20b/StrongholdProtocolHud.json");
        assert!(request.headers()["authorization"].is_sensitive());
        for url in [
            "https://u:p@dav.example/",
            "https://dav.example/?secret",
            "https://dav.example/#secret",
            "http://localhost.example/",
            "ftp://127.0.0.1/",
        ] {
            connection.url = url.into();
            assert!(connection.request(Method::GET, Some(true)).is_err());
        }
    }

    #[tokio::test]
    async fn webdav_auth_methods_separate_files_and_response_limits() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dav = Connection {
            url: format!("http://{}/dav", listener.local_addr().unwrap()),
            username: "u".into(),
            password: "p".into(),
            auto_backup: false,
        };
        let server = tokio::spawn(async move {
            for (target, body, response) in [
                ("PROPFIND /dav/", "", "207 Multi-Status\r\n\r\n"),
                (
                    "PUT /dav/StrongholdProtocolHud.json",
                    "{}",
                    "201 Created\r\n\r\n",
                ),
                (
                    "PUT /dav/StrongholdProtocolHud.auto.json",
                    "[]",
                    "204 No Content\r\n\r\n",
                ),
                (
                    "GET /dav/StrongholdProtocolHud.json",
                    "",
                    "200 OK\r\n\r\n{}",
                ),
                (
                    "GET /dav/StrongholdProtocolHud.auto.json",
                    "",
                    "200 OK\r\n\r\n[]",
                ),
                ("PROPFIND /dav/", "", "401 Unauthorized\r\n\r\nsecret"),
                (
                    "PROPFIND /dav/",
                    "",
                    "302 Found\r\nLocation: /secret\r\n\r\n",
                ),
                ("PROPFIND /dav/", "", "200 OK\r\n\r\n<html>login</html>"),
                (
                    "GET /dav/StrongholdProtocolHud.json",
                    "",
                    "404 Not Found\r\n\r\n",
                ),
                (
                    "GET /dav/StrongholdProtocolHud.json",
                    "",
                    "200 OK\r\nContent-Length: 4194305\r\n\r\n",
                ),
                ("GET /dav/StrongholdProtocolHud.json", "", "200 OK\r\n\r\n"),
            ] {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
                }
                assert!(headers.starts_with(&format!("{target} HTTP/1.1\r\n")));
                assert!(headers.contains("authorization: Basic dTpw\r\n"));
                if target.starts_with("PROPFIND") {
                    assert!(headers.contains("depth: 0\r\n"));
                }
                if !body.is_empty() {
                    assert!(headers.contains("content-type: application/json\r\n"));
                    let mut uploaded = vec![0; body.len()];
                    stream.read_exact(&mut uploaded).await.unwrap();
                    assert_eq!(uploaded, body.as_bytes());
                }
                stream
                    .write_all(format!("HTTP/1.1 {response}").as_bytes())
                    .await
                    .unwrap();
                if response == "200 OK\r\n\r\n" {
                    stream
                        .write_all(&vec![0; MAX_BACKUP_BYTES + 1])
                        .await
                        .unwrap();
                }
            }
        });
        dav.test().await.unwrap();
        dav.upload(false, b"{}".to_vec()).await.unwrap();
        dav.upload(true, b"[]".to_vec()).await.unwrap();
        assert_eq!(dav.download(false).await.unwrap(), b"{}");
        assert_eq!(dav.download(true).await.unwrap(), b"[]");
        let auth_error = dav.test().await.unwrap_err();
        assert!(auth_error.contains("认证失败") && !auth_error.contains("secret"));
        assert!(dav.test().await.unwrap_err().contains("重定向"));
        assert!(dav.test().await.unwrap_err().contains("200"));
        assert!(dav.download(false).await.unwrap_err().contains("不存在"));
        assert_eq!(dav.download(false).await.unwrap_err(), TOO_LARGE);
        assert_eq!(dav.download(false).await.unwrap_err(), TOO_LARGE);
        assert_eq!(
            dav.upload(true, vec![0; MAX_BACKUP_BYTES + 1])
                .await
                .unwrap_err(),
            TOO_LARGE
        );
        server.await.unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn protected_connection_round_trip_and_replacement() {
        let path = std::env::temp_dir().join(format!("sph-dav-{}.dat", std::process::id()));
        let mut connection = Connection {
            url: "https://dav.example/阵容/".into(),
            username: "user".into(),
            password: "test-app-password".into(),
            auto_backup: false,
        };
        connection.save(&path).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes
            .windows(connection.password.len())
            .any(|v| v == connection.password.as_bytes()));
        connection.auto_backup = true;
        connection.save(&path).unwrap();
        let restored = Connection::load(&path).unwrap().unwrap();
        assert!(restored.auto_backup);
        assert_eq!(restored.url, connection.url);
        assert_eq!(restored.username, connection.username);
        assert_eq!(restored.password, connection.password);
        fs::write(&path, b"invalid").unwrap();
        assert!(Connection::load(&path).is_err());
        fs::remove_file(&path).unwrap();
        assert!(Connection::load(&path).unwrap().is_none());
    }
}
