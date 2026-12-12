# Chromium 统一渲染服务（实验阶段）

本目录提供仅监听 `127.0.0.1` 的本机渲染服务。它通过 Playwright 启动独立 Chromium Context，加载项目自己的 `index.html`，恢复 Bundle 状态，调用现有 `renderCanvas()`，并输出页面 PNG。服务不会修改项目数据库或源文件。

## 环境

- Windows 10/11
- Node.js 20+
- npm

## 安装（建议将依赖和浏览器缓存放在非 C 盘）

在项目根目录 PowerShell 执行：

```powershell
$env:npm_config_cache = "D:\douyinCover-cache\npm"
$env:PLAYWRIGHT_BROWSERS_PATH = "D:\douyinCover-cache\browsers"
npm --prefix tools/native-renderer install
npm --prefix tools/native-renderer exec -- playwright install chromium
```

Playwright Chromium 可能占用数百 MB。不要在未确认磁盘空间前执行浏览器安装；上面的环境变量将 npm 缓存和浏览器缓存指向 D 盘。

## 启动

```powershell
$env:PLAYWRIGHT_BROWSERS_PATH = "D:\douyinCover-cache\browsers"
npm --prefix tools/native-renderer start
```

服务启动后会在终端输出一行 JSON，其中包含随机端口、随机 Token 和完整的 `appUrl`。在浏览器打开输出的 `appUrl`，即可在同一页面中使用现有编辑器和本机渲染服务。Token 仅用于本机客户端鉴权，不要截图公开或提交到 Git。关闭终端或按 Ctrl+C 会关闭 Chromium 和服务。

## API

- `GET /health`：健康检查。
- `GET /auth-check`：Bearer Token 鉴权。
- `POST /export`：提交现有 `buildNativeExportBundle()` 生成的 Bundle 和 `scale`（1–3），返回逐页 PNG 的 Base64。

服务严格检查 Host、仅绑定回环地址、要求 Bearer Token、限制请求体 96 MiB，并拒绝 Bundle 中已知缺失的资源。现有 `native-export-client.js` 已连接此协议；当前仍处于功能分支验证阶段，不能视为已完成本机实测。
