/**
 * 生成 `SHA256SUMS.txt`：发行件的 sha256，给**不做代码签名**时的替代核验手段（ADR-0196）。
 *
 * 产物（两行，格式与 `sha256sum -c` 兼容，不带注释）：
 * ```
 * <hash>  StrongholdProtocolHud_v0.2.5-11_x64-setup.exe
 * <hash>  StrongholdProtocolHud_v0.2.5-11_x64-portable.exe
 * ```
 * 发版时把它和这两个文件一起挂到发布页：用户下完算一遍哈希就能确认「拿到的是不是发出去的那份」。
 *
 * 用法：`pnpm checksums`（先 `pnpm tauri build`）。缺发行件时直接失败（不生成半份清单）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { releaseTag, version } = JSON.parse(fs.readFileSync(join(ROOT, "package.json"), "utf8"));
const { productName } = JSON.parse(fs.readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
const build = join(ROOT, "src-tauri", "target", "release");
const outDir = `release-assets/${releaseTag}`;
const prefix = `${productName}_${releaseTag}_x64`;
const files = [
  { name: `${prefix}-setup.exe`, src: join(build, "bundle", "nsis", `${productName}_${version}_x64-setup.exe`) },
  { name: `${prefix}-portable.exe`, src: join(build, "stronghold-hud.exe") },
];
for (const file of files) {
  if (!fs.existsSync(file.src)) {
    console.error(`缺少当前版本的发行件，请先运行 pnpm tauri build（${file.src}）`);
    process.exit(1);
  }
}

/** 逐块算，别把 70 MB 一次读进内存 */
function sha256(path) {
  const h = createHash("sha256");
  const fd = fs.openSync(path, "r");
  const buf = Buffer.alloc(1 << 20);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

// 保留本地构建原件，校验、来源证明和发布都使用带公开标签的副本（ADR-0264）。
fs.mkdirSync(join(ROOT, outDir), { recursive: true });
const lines = [];
for (const { name, src } of files) {
  const path = join(ROOT, outDir, name);
  fs.copyFileSync(src, path);
  const hash = sha256(path);
  const mb = (fs.statSync(path).size / 1024 / 1024).toFixed(2);
  lines.push(`${hash}  ${name}`);
  console.log(`  ${hash.slice(0, 16)}…  ${name}  ${mb} MB`);
}
fs.writeFileSync(join(ROOT, outDir, "SHA256SUMS.txt"), lines.join("\n") + "\n", "utf8");
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `dir=${outDir}\nsetup=${files[0].name}\nportable=${files[1].name}\n`);
}
console.log(`\n已生成 ${outDir}/ 下的安装器、便携版与 SHA256SUMS.txt`);
