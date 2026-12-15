# 项目交接记录（每次会话必读）

> 本文件是跨会话的项目事实记录。继续开发前先读取本文件，并核对 GitHub 当前分支 HEAD；不得仅凭聊天记忆推断项目状态。每次完成工作后更新本文件并与代码一起提交到当前工作分支。

## 项目与安全边界

- 仓库：`asddddfgg/douYinCover`
- 当前第一阶段验收分支：`feat/phase1-data-safety`
- 分支地址：https://github.com/asddddfgg/douYinCover/tree/feat/phase1-data-safety
- 对比 main：https://github.com/asddddfgg/douYinCover/compare/main...feat/phase1-data-safety
- 下载当前分支 ZIP：https://github.com/asddddfgg/douYinCover/archive/refs/heads/feat/phase1-data-safety.zip
- 用户原始本机项目：`E:\\ViralCoverImageDesign\\douYinCover`。未经用户明确授权，绝不覆盖、删除、清理、迁移或改动此目录及其素材。
- 不得擅自合并到 `main`，不得强推、重置或改写已有提交历史。
- 任何涉及用户数据、素材、隐私、IP、商业秘密或向外部 AI 服务发送内容的风险，必须在执行前明确告知。
- 用户主要通过 Windows 10、VS Code/Cline 操作，不是程序员；交互指引应短、明确、可直接复制执行。助手应先自行查仓库，不要把代码调查任务推给用户。

## 最近确认的 Git 状态

- 用户下载验收包对应分支 HEAD：`39acc91ed3d35011ca62762f6c6265de51575bb4`
- 当时 main HEAD：`bba9921cbaf1f5b8a44f334f573fc9903c1aa0d1`
- 当时分支相对 main：ahead 64 / behind 0；未合并 main。
- 注意：以上是最近一次已确认快照，不代表未来 HEAD 永远不变。每次开始工作必须重新读取当前分支 HEAD、工作区/远端状态；GitHub 当前分支可能已有新提交。
- 最新已知关键提交：`39acc91`，修复旧版 localStorage 明文 API Key 清理入口在跨 VM 对象原型断言上的测试问题。
- 之前关键提交：`d32e69c`（Windows PowerShell 路径固定）、`4c19fe2`（密钥保存/清除并发串行化）。

## 第一阶段验收结果（用户已在本机实际确认）

- GitHub Actions：Windows 10/10 pass；Ubuntu + Chromium 89 tests / 88 pass / 1 skipped（Windows DPAPI 专属测试在 Windows 实际通过）。
- 用户本机完整测试：89 tests、89 pass、0 fail、0 skipped。
- 用户双击“打开设计器.vbs”启动成功。
- 用户实际导出 PNG 成功。
- 用户保存项目、关闭设计器、重新启动并重新打开项目，确认内容完整保留。
- 用户明确反馈上述启动、导出、保存及重新打开流程全部通过。

## 已实现的重要安全能力（第一阶段）

1. DeepSeek API Key 在本机后端保存，Windows DPAPI CurrentUser 加密；前端不读取密钥明文，不存入 localStorage。
2. AI 一键成图应用前确认，并有完整回滚快照。
3. 项目切换时检查 dirty 状态；保存失败阻止切换并回滚。
4. 自动保存串行化，使用 dirtyRevision 避免旧快照错误清除 dirty；页面隐藏/关闭时尽力保存，并有 beforeunload 提示。
5. 素材引用保护覆盖项目、当前画布、BrandKit、模板、自定义字体 metadata；引用扫描失败时 fail closed，拒绝删除仍被引用的资产。
6. 项目备份/恢复包含 SHA-256、512MB 上限、schema/素材/内容校验、冲突拒绝及失败回滚保护。
7. 项目打开前进行素材预检，失败时恢复原画布。
8. 启动自动恢复前先检查资源完整性并等待依赖初始化；资源缺失时不加载、不改动原项目/素材；恢复渲染失败时回滚。
9. 本机服务固定绑定 `127.0.0.1`，使用 Bearer token 授权；DeepSeek endpoint 固定，禁止重定向；错误响应不泄露上游原始 body/header。
10. 诊断错误对当前 API Key 做脱敏；常规服务端日志未发现记录 AI messages/API Key 的代码。
11. 密钥保存/清除并发串行化，避免 clear 与 save 竞态重新创建密钥文件。
12. 旧版 localStorage 明文 Key 的清理入口仅在 DPAPI 已配置且本机安全服务可用时出现；迁移失败时保留旧 Key，避免唯一凭据丢失。

## 已知风险边界

- DPAPI 保护密钥内容，不替代 Windows 文件目录 ACL。
- 用户主动提交给 DeepSeek 的文本会发送到 DeepSeek；本机加密 API Key 不等于外发内容受到保护。
- 启动器的一次性访问 token 会在启动器终端短暂可见，并通过 URL hash 交给页面；页面放入 sessionStorage 后立即从 URL 移除。
- Windows 下文件模式 `0o600` 不应被当作可靠 ACL 保证；未经评估不要擅自运行 `icacls` 修改权限。
- 之前检查启动脚本 `open-designer.ps1`、`start.ps1`、`start.cmd` 未发现 `Remove-Item`、`del`、`rmdir` 等删除用户数据操作。

## 当前待办与已发现问题

### P1：修复 Ctrl+S 保存快捷键（尚未修改）

用户反馈：按 Ctrl+S 不能保存当前项目。

已查过当前分支中的部分代码：
- `js/app.js` 中约 141 行绑定 `btn-save-project`，调用 `ProjectManager.save()`。
- `js/projects.js` 中约 737 行也有保存按钮绑定。
- `js/app.js` 中约 450 行的一个 keydown 监听只处理 Escape。
- `js/app.js` 中约 526 行另一个 keydown 监听处理 Ctrl/Meta+Shift 组合。
- `js/state.js` 中约 659 行处理 Ctrl/Meta+Z 撤销。
- 对上述文件的搜索没有发现 Ctrl+S 保存处理；但尚未完成全仓库所有脚本的搜索，不能宣称已证明整个项目都没有 Ctrl+S。

推荐实现方向（执行前仍需先核对最新代码）：
- Ctrl+S / Cmd+S 复用现有项目保存入口/保存队列，不另造保存逻辑。
- 阻止浏览器默认“网页另存为”行为。
- 输入框/文本编辑区域中的快捷键行为要谨慎处理：若编辑器本身需要 Ctrl+S，则应明确设计；不得导致正在编辑的文本丢失。
- 不改变现有自动保存、dirty 状态、保存失败保护和项目覆盖保护。
- 增加针对快捷键的自动化回归测试，并运行相关测试及必要的全量测试。
- 只提交到 `feat/phase1-data-safety`，不合并 main。

## 每次新会话的强制工作流程

1. 先读取本文件。
2. 核对当前分支、HEAD、最近提交、是否有未提交改动/远端新提交；确认工作目标所在分支。
3. 搜索仓库中的真实实现和测试，给出事实，不凭聊天摘要猜测。
4. 一次只处理一个明确目标；说明改动范围、明确不改什么、验证方式。
5. 优先直接完成仓库工作；只有确实需要用户本机操作时，才给一条可直接复制的指令。
6. 保护原项目和素材；不做清理、删除、覆盖、迁移，不擅自合并 main。
7. 运行相关测试，避免重复跑无关测试；报告真实结果，不夸大。
8. 完成后更新本文件：当前分支 HEAD、改动、测试结果、剩余问题、下一步。
9. 将代码与本文件一起提交到当前工作分支。提交后再次核对远端 HEAD。
10. 最终回复只报告：完成结果、测试、改动文件、未解决事项和用户下一步动作。

## 用户协作偏好

- 助手负责判断和推进，不要把本可自行完成的 GitHub 搜索、代码定位或方案选择交给用户。
- 简洁、直接、节省时间；避免重复解释和冗长报告。
- 用户说“继续”时，应沿当前已授权目标推进，不要无故停下来要求重新选择。
- 不要一次抛出多个方案让用户决策；默认选安全、可靠、维护成本低的方案。
- 不要把未验证的猜测说成事实。


### P1：Ctrl+S 保存快捷键（代码已提交，待本机验收）

- 已在 `js/projects.js` 的 `ProjectManager.init()` 初始化流程中注册全局快捷键。
- Ctrl+S / Cmd+S 调用现有 `save()`，复用原有保存队列、缩略图、dirtyRevision、失败提示和项目写入逻辑。
- 快捷键会阻止浏览器默认“网页另存为”；支持文本编辑区域聚焦时保存；忽略 Alt/Shift 组合；按住不放时只触发一次。
- 使用 `window.__projectSaveShortcutBound` 防止重复绑定。
- 代码提交：`35069415f42fef97fcd256418947eed5e3493d6f`。
- 当前未取得该提交对应的 GitHub Actions push 工作流运行记录（查询结果为空）；因此不能宣称自动化/浏览器回归已通过。
- 下一步：获取当前分支最新 ZIP，在独立测试副本中验证 Ctrl+S、Cmd+S（如有 Mac）、文本编辑时保存、连续按键不重复保存、保存失败提示；再跑项目测试。绝不覆盖用户原项目。


## 新增交付硬性规则（2026-12-15）

- **任何代码修改后，助手必须先自行完成对应的自动化测试和必要的回归测试，测试全部通过后才能提供 ZIP 下载链接。**
- 测试失败、未执行、只通过静态检查或无法验证关键用户流程时，不得提供 ZIP，不得宣称修复完成。
- ZIP 必须从已通过测试的同一提交生成；提交 SHA、测试工作流结果和 ZIP 来源必须一致。
- 涉及保存功能时，必须覆盖“编辑框仍有焦点、尚未触发 blur 即保存”的场景，并验证重新读取持久化数据后内容仍是新内容。


## P1：Ctrl+S / 活动文字编辑保存修复（2026-12-15）

- 根因：文字图层编辑期间，DOM 的 `.text-content-editable` 内容直到 `blur` 才写入 `layer.content`；项目保存/自动保存可能先序列化旧的 `state.pages`。
- 新增 `js/project-save-sync.js`：在生成项目快照前，将当前 `editingLayerId` 对应且仍处于 contenteditable 状态的 DOM 内容同步到对应图层。
- `js/projects.js` 的统一 `serializeState()` 入口先执行同步；若内容发生变化则标记 dirty。保存与自动保存的 revision 在快照生成后读取，避免同步产生的新 revision 被旧快照误清除。
- `js/app.js`：文字编辑 input 事件立即标记项目 dirty，不再依赖 blur 才触发自动保存。
- `index.html`：在 `projects.js` 前加载同步模块。
- 新增 `tools/native-renderer/project-save-sync.test.mjs`，覆盖活动编辑器同步、无变化/无效编辑器安全处理、脚本加载顺序，以及 Chromium 中保持编辑框焦点按 Ctrl+S、直接读取 IndexedDB、刷新页面后通过项目管理器重新打开项目并核对文字恢复的完整验证。
- 当前代码与测试提交：`a82163d636aa7274a1d21e94744053d07a9499d4`。
- GitHub Actions：Run `49452030121`，Windows DPAPI job success；Chromium/native-renderer job success；测试总计 93，92 pass、0 fail、1 skipped（平台专属测试由 Windows job 单独执行）。
- **尚未提供 ZIP**：任何后续修改都会要求在最终交付提交上重新跑完整 CI；通过后才允许生成该提交对应的 ZIP。
- 仍需注意：自动化验证证明 IndexedDB 持久化记录包含最新文字；用户本机独立副本上的完整 UI 验收仍待用户确认。不得将两者混为一谈。
