# Chromium 统一渲染服务（实验阶段）

本目录提供仅监听 `127.0.0.1` 的本机渲染服务。它通过 Playwright 启动独立 Chromium Context，加载项目自己的 `index.html`，恢复 Bundle 状态，调用现有 `renderCanvas()`，并输出页面 PNG。服务不会修改项目数据库或源文件。

## 环境

- Windows 10/11
- Node.js 20+
- npm

## 安装（首次启动自动完成）

双击 `start.cmd` 即可。首次启动会自动安装 Playwright 依赖并下载匹配版本的 Chromium；后续启动会复用已安装内容。

- 项目依赖写入 `tools/native-renderer/node_modules`。
- npm 缓存、Chromium 浏览器和临时文件固定写入 `D:\\douyinCover-cache`。
- 需要 Node.js 20+、D 盘和网络连接；Chromium 下载可能占用数百 MB。
- 脚本不会清理或删除任何文件，也不会修改系统级 PowerShell 执行策略。

如果希望手动安装，可在项目根目录 PowerShell 执行：

```powershell
New-Item -ItemType Directory -Force -Path "D:\\douyinCover-cache\\tmp" | Out-Null
$env:npm_config_cache = "D:\\douyinCover-cache\\npm"
$env:PLAYWRIGHT_BROWSERS_PATH = "D:\\douyinCover-cache\\browsers"
$env:TEMP = "D:\\douyinCover-cache\\tmp"
$env:TMP = "D:\\douyinCover-cache\\tmp"
npm --prefix tools/native-renderer install --no-audit --no-fund
npm --prefix tools/native-renderer exec -- playwright install chromium
```

## 启动

```powershell
.\tools\native-renderer\start.cmd
```

服务启动后会在终端输出一行 JSON，其中包含随机端口、随机 Token 和 `clientQuery`。**不要打开服务输出的 localhost 编辑器页面来代替你原来的编辑器**，否则浏览器会把它当成另一个站点，无法直接访问原来 `file://` 页面中的项目列表和本地存储。保持原来的编辑器页面，在地址末尾追加输出的 `clientQuery` 参数后刷新；这样仍使用原来的项目数据，同时由隔离 Chromium 负责渲染。Token 仅用于本机客户端鉴权，不要截图公开或提交到 Git。关闭终端或按 Ctrl+C 会关闭 Chromium 和服务。

## API

- `GET /health`：健康检查。
- `GET /auth-check`：Bearer Token 鉴权。
- `POST /export`：提交现有 `buildNativeExportBundle()` 生成的 Bundle 和 `scale`（1–3），返回逐页 PNG 的 Base64。

服务严格检查 Host、仅绑定回环地址、要求 Bearer Token、限制请求体 96 MiB，并拒绝 Bundle 中已知缺失的资源。所有正式单页和批量导出入口均强制使用 Chromium；未启动或鉴权失败时会停止导出，不会回退到 html2canvas。当前仍处于功能分支验证阶段，尚未在用户本机实测。
