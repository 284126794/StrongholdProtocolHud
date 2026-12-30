//! 设置页是 WebDAV 的唯一入口。网络操作相互串行，不持有本地配置锁（ADR-0263）。
use crate::{config_backup::Backup, hud, webdav_io::Connection, AppState};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::{watch, Mutex};

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    url: String,
    username: String,
    auto_backup: bool,
    last_backup: Option<u64>,
    last_auto_backup: Option<u64>,
    auto_error: Option<String>,
}

impl Status {
    fn read(path: &Path) -> Result<Self, String> {
        let Some(c) = Connection::load(path)? else {
            return Ok(Self::default());
        };
        Ok(Self {
            url: c.url,
            username: c.username,
            auto_backup: c.auto_backup,
            ..Self::default()
        })
    }
}

pub struct Service {
    path: PathBuf,
    // 本机连接损坏时仍允许重新连接或忘记。密码只在读写连接和请求期间使用。
    status: Mutex<Result<Status, String>>,
    pending: watch::Sender<bool>,
}

/// true 表示有新修改，false 撤销排队中的上传。滑杆连续保存时只取最后一次。
async fn due(changes: &mut watch::Receiver<bool>, delay: Duration) -> bool {
    while changes.changed().await.is_ok() {
        while *changes.borrow_and_update() {
            match tokio::time::timeout(delay, changes.changed()).await {
                Err(_) => return true,
                Ok(Err(_)) => return false,
                Ok(Ok(())) => {}
            }
        }
    }
    false
}

impl Service {
    pub fn new(app: AppHandle, path: PathBuf) -> Self {
        let status = Status::read(&path);
        let (pending, mut changes) = watch::channel(false);
        tauri::async_runtime::spawn(async move {
            while due(&mut changes, Duration::from_secs(5)).await {
                let state = app.state::<AppState>();
                let service = &state.webdav;
                let mut guard = service.status.lock().await;
                let Ok(status) = guard.as_mut() else { continue };
                // 等待其他网络操作期间可能已恢复、停用或又保存了一次。
                if !status.auto_backup || changes.has_changed().unwrap_or(true) {
                    continue;
                }
                match service.upload(&state, true).await {
                    Ok(time) => {
                        status.last_auto_backup = Some(time);
                        status.auto_error = None;
                    }
                    Err(e) => status.auto_error = Some(e),
                }
                let _ = app.emit_to(hud::INFO_LABEL, "webdav-status", &*status);
            }
        });
        Self {
            path,
            status: Mutex::new(status),
            pending,
        }
    }

    pub fn changed(&self) {
        self.pending.send_replace(true);
    }

    fn connection(&self) -> Result<Connection, String> {
        Connection::load(&self.path)?.ok_or_else(|| "尚未连接 WebDAV".into())
    }

    async fn upload(&self, state: &AppState, automatic: bool) -> Result<u64, String> {
        let connection = self.connection()?;
        let backup = Backup::capture(&state.config.lock().unwrap());
        backup.validate()?;
        let bytes = serde_json::to_vec(&backup).map_err(|_| "备份生成失败")?;
        connection.upload(automatic, bytes).await?;
        Ok(backup.saved_at)
    }
}

fn info_state(window: &WebviewWindow) -> Result<tauri::State<'_, AppState>, String> {
    if window.label() != hud::INFO_LABEL {
        return Err("仅信息窗可管理 WebDAV 备份".into());
    }
    window
        .try_state::<AppState>()
        .ok_or_else(|| "设置尚未就绪".into())
}

#[tauri::command]
pub async fn webdav_status(window: WebviewWindow) -> Result<Status, String> {
    let state = info_state(&window)?;
    let mut status = state.webdav.status.lock().await;
    if status.is_err() {
        *status = Status::read(&state.webdav.path);
    }
    status.clone()
}

#[tauri::command]
pub async fn webdav_connect(
    window: WebviewWindow,
    url: String,
    username: String,
    password: String,
) -> Result<Status, String> {
    let state = info_state(&window)?;
    let service = &state.webdav;
    let mut status = service.status.lock().await;
    let connection = Connection {
        url: url.trim().to_owned(),
        username: username.trim().to_owned(),
        password,
        auto_backup: false,
    };
    connection.test().await?;
    connection.save(&service.path)?;
    service.pending.send_replace(false);
    *status = Ok(Status {
        url: connection.url,
        username: connection.username,
        ..Status::default()
    });
    status.clone()
}

#[tauri::command]
pub async fn webdav_forget(window: WebviewWindow) -> Result<Status, String> {
    let state = info_state(&window)?;
    let service = &state.webdav;
    let mut status = service.status.lock().await;
    if let Err(e) = std::fs::remove_file(&service.path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err("无法删除本地 WebDAV 连接".into());
        }
    }
    service.pending.send_replace(false);
    *status = Ok(Status::default());
    status.clone()
}

#[tauri::command]
pub async fn webdav_auto(window: WebviewWindow, enabled: bool) -> Result<Status, String> {
    let state = info_state(&window)?;
    let service = &state.webdav;
    let mut guard = service.status.lock().await;
    let status = guard.as_mut().map_err(|e| e.clone())?;
    let mut connection = service.connection()?;
    connection.auto_backup = enabled;
    connection.save(&service.path)?;
    service.pending.send_replace(false);
    status.auto_backup = enabled;
    status.auto_error = None;
    Ok(status.clone())
}

#[tauri::command]
pub async fn webdav_backup(window: WebviewWindow) -> Result<Status, String> {
    let state = info_state(&window)?;
    let mut guard = state.webdav.status.lock().await;
    let status = guard.as_mut().map_err(|e| e.clone())?;
    status.last_backup = Some(state.webdav.upload(&state, false).await?);
    Ok(status.clone())
}

#[tauri::command]
pub async fn webdav_preview(window: WebviewWindow, automatic: bool) -> Result<Backup, String> {
    let state = info_state(&window)?;
    let service = &state.webdav;
    let _guard = service.status.lock().await;
    let bytes = service.connection()?.download(automatic).await?;
    let backup: Backup = serde_json::from_slice(&bytes).map_err(|_| "备份格式错误或内容不完整")?;
    backup.validate()?;
    Ok(backup)
}

#[tauri::command]
pub async fn webdav_restore(window: WebviewWindow, backup: Backup) -> Result<(), String> {
    let state = info_state(&window)?;
    let _guard = state.webdav.status.lock().await;
    let changed = {
        let mut cfg = state.config.lock().unwrap();
        let auto = cfg.lineup_auto_enabled();
        backup.restore(&mut cfg, &state.config_path)?;
        state.webdav.pending.send_replace(false);
        auto != cfg.lineup_auto_enabled()
    };
    let app = window.app_handle();
    app.emit("webdav-restored", backup.settings)
        .map_err(|_| "已恢复，窗口刷新失败，请重启 HUD")?;
    hud::apply_live_width(app);
    if changed {
        hud::apply_lineup_auto(app, true);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn saved_changes_coalesce_and_pending_upload_can_be_cancelled() {
        let (tx, mut rx) = watch::channel(false);
        // 配置变动前不上传，短时间内多次保存只发一次。
        let delay = Duration::from_millis(10);
        tx.send_replace(true);
        tx.send_replace(true);
        assert!(due(&mut rx, delay).await);
        assert!(!rx.has_changed().unwrap());
        // 上一个任务还在等待时关闭自动备份或进行恢复。
        tx.send_replace(true);
        let pending = due(&mut rx, delay);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("未到等待时间"),
            _ = tokio::task::yield_now() => {}
        }
        tx.send_replace(false);
        assert!(tokio::time::timeout(3 * delay, &mut pending).await.is_err());
        tx.send_replace(true);
        assert!(pending.await);
    }
}
