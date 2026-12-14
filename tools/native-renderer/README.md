# Chromium 统一渲染服务（实验阶段）

本目录提供仅监听 `127.0.0.1` 的本机渲染服务。它通过 Playwright 启动独立 Chromium Context，加载项目自己的 `index.html`，恢复 Bundle 状态，调用现有 `renderCanvas()`，并输出页面 PNG。服务不会修改项目数据库或源文件。

## 环境

- Windows 10/11
- Node.js 20+
- npm

## 一键启动（推荐）

双击项目根目录中的 `打开设计器.vbs`。它会在可见的 PowerShell 窗口中完成依赖检查、必要时安装 Playwright/Chromium、启动本机服务，并自动打开当前文件夹中的 `index.html`。随机端口和 Token 由启动器自动传递；网页会立即把 Token 移入当前标签页的 sessionStorage 并从地址栏移除。

网页每 30 秒发送一次本机心跳；关闭页面后，服务在 3 分钟无心跳时自动退出。无需手动运行 `start.cmd`、复制 Token 或拼接网址。若需查看启动错误，可直接运行 `tools/native-renderer/open-designer.ps1`，此时会显示诊断信息。

注意：Windows 浏览器安全模型不允许普通 `file://` 页面自行启动本机进程，因此不能让双击 `index.html` 本身启动服务；`打开设计器.vbs` 是无需安装浏览器扩展、且保留原有本地存储的最小权限启动入口。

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
Push-Location tools/native-renderer
npm install --no-audit --no-fund
npm exec -- playwright install chromium
Pop-Location
```

## 启动

```powershell
.\tools\native-renderer\start.cmd
```

手动模式仍可双击 `start.cmd`，再按启动输出中的参数打开原来的 `file://` 编辑器页面。不要把 localhost 编辑器页面当作原页面使用，否则会切换浏览器站点存储。

## API

- `GET /health`：健康检查。
- `GET /auth-check`：Bearer Token 鉴权。
- `POST /export`：提交现有 `buildNativeExportBundle()` 生成的 Bundle 和 `scale`（1–3），返回逐页 PNG 的 Base64。

服务严格检查 Host、仅绑定回环地址、要求 Bearer Token、限制请求体 96 MiB，并拒绝 Bundle 中已知缺失的资源。所有正式单页和批量导出入口均强制使用 Chromium；未启动或鉴权失败时会停止导出，不会回退到 html2canvas。当前仍处于功能分支验证阶段，尚未在用户本机实测。


## DeepSeek API 本机密钥保护（P0-01）

- API Key 由本机 Node 服务接收，使用 Windows DPAPI CurrentUser 加密后保存到 `%LOCALAPPDATA%\\DouyinCover\\secrets\\deepseek.dpapi.json`。
- 浏览器只读取是否已配置、模型名和输出预算；不会读取、回填或持久化明文 API Key。
- AI 请求由仅监听 `127.0.0.1` 的本机服务转发到固定的 DeepSeek 官方 Chat Completions 地址，浏览器不再直接携带 Key 请求外网。
- 旧版 `localStorage` Key 仅在本机服务确认保存成功后才会清除；服务不可用或加密失败时保留旧值，不做破坏性迁移。
- DPAPI 密文绑定当前 Windows 用户；更换 Windows 用户或系统配置文件后不能直接解密。必要时需重新配置 API Key。
- 运行回归测试：在本目录执行 `npm test`。DPAPI 的真实加解密仍需在 Windows 用户会话下验证；自动化测试使用可控替身验证存储与迁移逻辑。


## 完整项目备份与恢复（P0-06）

- 项目面板提供“备份”和“恢复”入口，备份格式为独立 JSON 文件，包含项目页面/背景/辅助线，以及项目实际引用的图片、贴纸、字体、图片底衬、自定义 CSS 底衬和特效定义。
- 备份使用 SHA-256 校验；校验失败、资源缺失、素材 ID 冲突、内置特效版本不一致或本机安全校验失败时，拒绝恢复。
- 恢复总是创建一个新项目，使用 IndexedDB add 语义写入，不覆盖已有项目或资源；失败时会尝试回滚本次新增的项目和资源。
- 项目所用字体元数据会合并进当前字体库；同名不同字体文件会停止恢复。当前全局品牌包不会被覆盖，品牌快照仍保存在备份文件中。
- 备份文件最大 512 MB。浏览器不支持 Web Crypto SHA-256 时会停止操作，不会降级成弱校验。


## 安全回归测试

在项目根目录执行：

```powershell
cd tools/native-renderer
npm install --no-audit --no-fund
npx playwright install chromium
npm test
```

测试覆盖本地渲染器、AI 密钥存储、项目切换、素材引用保护、项目备份/恢复和修改过的 JavaScript 文件语法。Windows DPAPI 实际加解密测试只会在 Windows 环境执行；非 Windows CI 会跳过该项。

独立分支 `feat/phase1-data-safety` 配置了 GitHub Actions 回归工作流，不会对 `main` 执行部署或写入。
