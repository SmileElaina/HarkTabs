# HarkTabs ZCode 手机远控 —— 协议与实现说明（草稿）

手机 HarkTabs 远控页的第三个页签。电脑上的 HarkTabs 直接拉起 **ZCode 自己的 app-server**（不经第三方 ACP 适配器），把手机的操作翻译成 ZCode 的 `session/*` 方法，把 ZCode 推来的事件整理成和 Codex / Antigravity 一样的格式；手机复用 Antigravity 那一套界面（`LiteHub`）。

代码：`pc/zcode-bridge.js`（电脑桥）、`pc/sqlite-read.js`（只读 SQLite）、`pc/phone-sync.js`（通道）、`pc/main.js` / `pc/mcp.html`（开关）、
`android/.../ZcodeHub.kt` / `ZcodeWire.kt`（手机，基于 `AgyHub.kt` 里的 `LiteStore` / `LiteHub` 和 `AgyWire.kt` 里的 `LiteWire`）。
测试：`pc/test/zcode-bridge.test.js` + 假 app-server `pc/test/fixtures/fake-zcode.js`；手机 `ZcodeLogicTest.kt`。

## 0. 入口与开关
- 电脑：「MCP 服务 → 手机远控」卡片里第三个独立开关「允许手机远控 ZCode」（默认关）+ 手机默认权限（批准授权 / 完全访问）+ 可选的 ZCode 安装目录。配置键 `phoneSync.zcode`（false）、`zcodeMode`（`approve`）、`zcodeDir`（''）。
- 关着时 `/harktabs/zcode/*` 一律 403 `zcode_disabled`；开着时第一次有请求才启动 app-server（懒启动），空闲 30 分钟自动关。改安装目录 / 关开关 → 立即关掉桥。
- 手机：远控页顶部「Codex / Antigravity / ZCode」三段切换，记住上次的页签（`CodexStore.backend` = `codex` / `agy` / `zcode`）。

## 1. ZCode app-server（Windows ZCode 3.16.3 实测）
- **启动**：`<安装目录>\ZCode.exe <安装目录>\resources\glm\zcode.cjs app-server --stdio`，环境变量：
  `ELECTRON_RUN_AS_NODE=1`、`ZCODE_APP_VERSION=<版本>`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=<安装目录>\resources\config\provider\zcode-builtin.json`、`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=%USERPROFILE%\.zcode\v2\provider_config.json`。
  HarkTabs 只把路径经环境变量交给 ZCode，自己不读也不写这些文件。不经 shell，`windowsHide`。
- **找安装目录**：`ZCODE_BIN`（ZCode.exe 完整路径）> `ZCODE_HOME` > 设置里填的目录 > `%LOCALAPPDATA%\Programs\ZCode`（默认安装位置）
  > **自动探测（只读）**：`reg query <键> /s /f ZCode /d`（不经 shell、5 秒超时；输出按 UTF-8，乱码再按 GBK 解）查
  `HKCU` / `HKLM` / `HKLM\Software\WOW6432Node` 的 `...\CurrentVersion\Uninstall`，`DisplayName` 含 ZCode 的项取 `InstallLocation`、`UninstallString` 所在目录、`DisplayIcon` 所在目录
  > `%ProgramFiles%\ZCode`、`%ProgramFiles(x86)%\ZCode`。所有候选（包括探测到的）都要同时有 `ZCode.exe` 和 `resources\glm\zcode.cjs`。
  实测（自定义安装目录，如 `C:\Tools\ZCode`）：卸载项在 HKCU，没有 `InstallLocation`，`UninstallString` 是 `"C:\Tools\ZCode\Uninstall ZCode.exe" /currentuser` → 不设 `ZCODE_HOME` 也找到了。
  没做：开始菜单 / 桌面快捷方式、正在运行的 ZCode.exe 路径（注册表已够用）。
- **版本号**：`ZCODE_APP_VERSION` 环境变量 > `resources\app.asar` 里的 `package.json`（纯读 asar 头）> `resources\app\package.json` > 默认 `3.16.3`。（**未验证** asar 里的 package.json 版本是否就是 ZCode 期望的那个值。）
- **传输**：一行一条 JSON，**没有 `jsonrpc` 字段**（和 Codex app-server 一样，复用 `codex-bridge.js` 的 `RpcPeer` / `lineSplitter`）。服务端发来的请求 id 是字符串（`"server-4"`），原样回。没有 `initialize`：桥用一次 `session/list {}` 当握手（顺便缓存结果）。
- **必须回答的服务端请求**：`session/requestRuntimePreferences {sessionId, scope}` → `{nativeSearchEnhancementsEnabled:false, memoryEnabled:false, askUserQuestionAutoResolutionEnabled:false}`，不回的话后面的调用一直挂着。其他不认识的服务端请求回 `-32601`。
- **方法**（实测）：
  - `session/list` → `{sessions:[{sessionId, title, titleSource, createdAt, updatedAt(毫秒), mode, status, sessionKind, traceId, workspace:{workspaceKey, workspacePath}}]}`。
    参数（读 `resources\glm\zcode.cjs` 里的 schema，严格对象）：`{ workspace?, sessionIds?:[1..64 个], limit?:正整数 }`，**没有 cursor / offset**；不给 limit 时存储层 `limit ?? 50`，所以 `{}` 只回 50 个，也不给 `nextCursor`。
    sqlite 查询是 `select * from session where time_deleted is null and task_type in (…) order by time_updated desc, id desc limit ?`，limit 没有上限。
    桥：握手仍用 `{}`；那一页不到 50 个就直接用，否则 `session/list {limit:1000}`（回满了翻倍再要，最多 8000）；老版本不认 limit（-32602 / unrecognized key）→ 记住，改回 `{}`；
    以后要是给了 `nextCursor` 照样翻。然后用桌面版索引（tasks-index）补齐：索引里有、列表里没有、没删除的 id → `session/list {sessionIds}`（一次 64 个）取元数据；
    按 id 也取不到 = app-server 的存储里没有（实测是 9 个从没发过消息的空草稿，没标题、没状态，打不开）→ 不显示；app-server 不支持按 id 取时才直接用索引的标题 / 时间 / 目录（跳过空草稿）。
    实测：之前 50 个；现在 97 个（app-server 全部；索引里 98 个未删除，其中 9 个是空草稿，另有 8 个是之前远控测试建的、不在索引里）。
  - `session/create {workspace:{workspacePath, workspaceKey}}`（第一次约 48 秒！桥给 180 秒）→ 整份状态：`settings.model.available[{ref, label, providerLabel, contextWindow, maxOutputTokens, reasoning, properties}]`、`settings.model.current{providerId, modelId, options:{reasoningLevel}}`、`settings.thoughtLevel{available:[{label,value}], current, enabled}`、`settings.mode.current`、`settings.permission.mode`、`projection{status, mode, pendingPermissions…}`、`session{…}`。
  - `session/resume {sessionId, workspace}` → 同样的整份状态。`session/subscribe {sessionId, deliveryKind:"desktop-continuous", includeSnapshot:false}`。
  - `session/send {sessionId, content:"文字"}` → `{accepted:true, sessionId, stateRevision}`；运行中再发 → 错误 `-32010 "A prompt is already running for this session"`。
  - `session/messages {sessionId}` → `{messages:[{info:{role, time, agent, tools…}, parts:[{messageId, partId, sessionId, text, type}]}]}`。
  - `session/setMode {sessionId, mode}`（build / edit / plan / yolo；build = 改动前先问）→ 整份状态。`session/close {sessionId}` → `{closed:true}`。
  - 按源码（zai-org/ZCode `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts`）还有 `session/setModel`、`session/setThoughtLevel`、`session/stop`（send / stop 标了 deprecated、推荐 `v4/command`，但 send 实测能用）。**setModel / setThoughtLevel / stop 没在真机上验证**；报 `-32601` / method not found 时桥转成「电脑上的 ZCode 不支持…」。
- **通知**：`session/event {sessionId, eventId, deliveryKind, type, payload, turnId…}`，见过的 type：`turn.started`；`model.streaming`（`payload.kind` = `reasoning_delta` / `text_delta` / `tool_input_start` / `tool_input_delta` / `tool_input_end` / `tool_call{toolCallId, toolName, input}`，按 `assistantMessageId` 归组）；`tool.updated`（`payload.kind` = `scheduled` / `started{readOnly, sideEffectScope}` / `result{result.content}` / `batch`）；`permission.requested`；`permission.resolved`；`streamRecovery.updated`；`session.updated`（也用于重试 / 网络错误，如模型代理连不上，payload 带 `baseURL`、`maxAttempts`）；`session.titleUpdated`；`turn.completed{response, usage, toolCallCount, duration, resultType}`。另有 `state.updated {patch:{status: running→idle…}}`。忽略 `computer-use/operation-event`、`v4/telemetry/event`、`process/mcpTelemetry`、`process/resourceSample`。
  - **未验证的字段名**：增量文字取 `payload.delta`（没有再试 `text` / `content`）；`tool.updated` 的 `toolCallId` 在 payload 顶层、`batch` 的子项在 `updates`（或 `items` / `events`）；`state.updated` 的 sessionId 在 params 顶层。认不出就忽略，不影响回合结束（`turn.completed`，或 `state.updated` idle 后 400ms 兜底）。
- **审批**：服务端请求 `interaction/requestPermission {requestId:"perm_…", sessionId, turnId, toolCallId, toolName("Bash"|"Write"|…), input({command, description} / {file_path, content}), reason, riskLevel("high"|"medium"), options:[…]}`，options：
  - `{optionId:"allow_once", kind:"allow_once", response:{decision:"allow", reason:"Approved once"}}`
  - `{optionId:"allow_project", kind:"allow_always", response:{decision:"allow", permissionUpdates:[{type:"addRules", …}], reason}}` ← **会往 ZCode 里写规则，永远不选**
  - `{optionId:"deny", kind:"deny", response:{decision:"deny", reason:"…"}}`
  
  回复 = 选中选项的 `response` 对象原样作为 result。实测回 deny 后模型停下、什么都没执行；只读工具（如 `echo`）不问直接跑。
- `interaction/requestUserInput`（AskUserQuestion / 计划确认）：手机暂不支持回答，桥回 `{action:"decline"}`，并在回合里放一条提示「ZCode 想问你一个问题…已替你跳过」。

## 2. 通道（pc/phone-sync.js）
和 Antigravity 一样的签名头 + 整包加密，派生标签独立：认证 info `harktabs/zcode/auth/v1`；加密 info `harktabs/zcode/aes-256-gcm/v1`，AAD `HarkTabs zcode v1 pc` / `HarkTabs zcode v1 phone`；信封 kind `zcode`。
- `POST /harktabs/zcode/rpc` 加密的 `{op, args}` → 加密的 `{nonce, ok, result | error, code}`（请求体 ≤256KB，ZCode 远控不带图片）
- `GET /harktabs/zcode/events?after=&wait=&epoch=` 长轮询（≤10 秒）
手机：`ZcodeWire`（`LiteWire` 的实例），`SyncCrypto.zcodeAuthHeader / encryptZcode / decryptZcode`；测试向量由 Node 算出，Kotlin 逐字节对照。

## 3. op（和 Antigravity 桥同一套，手机复用 LiteHub）
| op | args | result |
|---|---|---|
| status | {} | { running, zcodeVersion, zcodePath, mode, image:false, loadSession:true, lastSeq, epoch, error? } |
| sessions.list | { refresh? } | { threads:[ThreadSummary], nextCursor:null, projects:[{id,name,roots}], projectsSource:"desktop"\|"none" }（已删除的会话不列；新→旧） |
| projects.list | { refresh? } | { source, projects } |
| session.open | { sessionId } | { thread, turns（新→旧）, replayed, historyMissing, modes, configOptions, updatedAt } —— 本进程第一次打开 `session/resume` + `session/subscribe`；没在运行时每次都 `session/messages` 重建历史 |
| session.new | { cwd } 或 { projectId } | { threadId, sessionId, thread, modes, configOptions } —— `session/create`；projectId → 项目主目录；workspaceKey 用已有会话里同一文件夹的，没有就只给路径（**未验证** ZCode 是否接受不带 key） |
| session.prompt | { sessionId?（空=新建，要 cwd 或 projectId）, cwd?, projectId?, text, mode } | { threadId, sessionId, turnId } —— `session/send`；ZCode 说忙（-32010）→ `code:"busy"`；带图片 → `bad_args` |
| session.cancel | { sessionId } | {} —— 先把挂着的审批答成拒绝，再 `session/stop` |
| approval.answer | { requestId, decision:"accept"\|"decline"\|"cancel" } | {}（cancel 在 ZCode 里也是拒绝） |
| mode.get / mode.set | { sessionId, modeId } | 只接受 build / edit / plan（yolo 不给，要用请在电脑上切） |
| config.set | { sessionId, configId:"model"\|"thought_level"\|"mode", value } | { configOptions } —— `session/setModel {sessionId, model:{providerId, modelId}}` / `session/setThoughtLevel {sessionId, thoughtLevel}` / `session/setMode` |

configOptions（给手机的模型选择框，和 Antigravity 同格式）：`model`（value = `providerId/modelId`，名字 = `label（providerLabel）`）、`thought_level`（`thoughtLevel.enabled === false` 时不给）、`mode`（不含 yolo）。
ThreadSummary：`{ id, name(=title), preview:"", cwd(=workspacePath), source:"zcode", updatedAt / createdAt(秒), status, running, section(置顶时 {id:"zcode:pinned", name:"置顶"}), projectId:null, archived, model, effort, project }`。

事件 → 条目：`turn.started` → 开回合（**电脑上 ZCode 自己发的回合也会补建**，手机能看到）；`text_delta` / `reasoning_delta` → 每条助手消息一条 `agent` / `reasoning`（100ms 合并增量）；`tool_call` + `tool.updated` 按 toolCallId 合并 → Bash 类是 `command`、Write / Edit / MultiEdit 是 `fileChange`（diff 由 input 算）、其他是 `tool`；`session.updated` 带错误 → `other(type:"retry")` 提示；`turn.completed.resultType` → completed / interrupted / failed（没收到任何文字时用 `response` 补一条回复）。
历史（`session/messages`）：用户消息开新的一轮；助手 parts 的 `text` / `reasoning` / `tool`（opencode 风格 `state:{status, input, output}`，**未验证**）转成条目。

## 4. 桌面版分组（只读 `%USERPROFILE%\.zcode\v2\tasks-index.sqlite`）
表（没有文档，实测）：`projects(project_id, host_id, name, name_overridden, position, pinned, pinned_at, deleted, deleted_at, created_at, updated_at)`、`project_roots(project_id, root_path, position, is_primary)`、`tasks(task_id = sessionId, title, project_id, root_path, workspace_path, pinned, archived, deleted, cli_deleted, sort_order, updated_at, task_status, mode, model, …)`、`task_groups`（+ members，用户这台是空的）、`task_group_view_node_orders`。实测 50 个会话里 42 个能在 tasks 里找到。
分组：**置顶**（`tasks.pinned=1`）→ **项目**（未删除，置顶项目在前，再按 `position`；根目录主目录在前）→ **最近**（没有任务行 / 没有项目 / 项目已删除）→ **已归档**（`archived=1`，默认折叠）；`deleted` / `cli_deleted` 的会话不列。手机刚在项目里新建、桌面版索引里还没有的会话，按新建时选的项目归组（只在内存里）。
读法同 Antigravity（`pc/sqlite-read.js`，纯 JS，只读主库和 `-wal`，不建 `-shm` / `-wal`，不加锁）；表结构变了 / 读不了 → `projectsSource:"none"`，全部放「最近」，不报错。缓存 1 分钟。
**未验证**：`task_groups`（自定义分组）这台电脑上是空的，没做；桌面版项目排序是否就是「置顶 → position」。

## 5. 权限两档（只在 HarkTabs 里实现）
- **批准授权**（默认）：会话在 `yolo`（全部自动放行）时，发送前 `session/setMode build`（照 Antigravity 的 AUTO_MODE 逻辑：只把自动放行类模式切回会问的模式；`plan` / `edit` 是用户自己选的，保留）。每个 `interaction/requestPermission` 同时变成手机审批卡片 + 电脑 HarkTabs 批准卡片（ApprovalHub，`kind:"zcode"`，高风险会标出来），谁先答算谁；10 分钟没人答 → 回 deny 的 response。按钮只有「允许一次」「拒绝」。
- **完全访问**：桥自动回 `allow_once` 的 response，**绝不选 allow_project / allow_always，绝不切 yolo**，不改任何 ZCode 设置；没有 allow_once 选项时退回问人。
- 电脑上 ZCode 自己的界面先答了（`permission.resolved` 带同一个 requestId）→ 这边的卡片撤掉，不再回 ZCode（**未验证** ZCode 是否会同时给两个客户端发审批）。

## 6. 电脑桥生命周期
同 Antigravity：懒启动；空闲 30 分钟（没有运行中的回合、没有待批准）关掉；崩溃退避 1,2,4,8,16,32,60 秒重启，重启后 epoch 变、运行中的回合记 failed、所有会话要重新 resume + subscribe；关开关 / 退出 HarkTabs 时关掉（挂着的审批回拒绝）。

## 7. 只读原则
桥**绝不写** `~/.zcode`、`~/.gemini`、`%APPDATA%\Antigravity`、`~/.codex` 或 ZCode / Antigravity 的任何设置；SQLite 只读（纯 JS，不经 SQLite 库，不会建 `-shm` / `-wal`）。测试把 HOME / USERPROFILE / APPDATA / LOCALAPPDATA 指到临时目录，整套操作前后对比目录快照，断言一个字节都没写。

## 8. 交接（feat/zcode-remote）
**已完成**
- 电脑：`zcode-bridge.js`（启动 / 握手 / 运行时偏好 / 列表 + 分组 / 打开 + 历史 / 新建 / 发送 + 流式 / 停止 / 审批两档 / 提问婉拒 / 模型·思考·模式 / 崩溃重启 / 空闲关闭）、`sqlite-read.js`、phone-sync 通道、main.js 懒启动、MCP 页第三个开关；Antigravity 按桌面版项目分组（`antigravity.md` §8）。
- 手机：ZCode 页签（`ZcodeHub` / `ZcodeWire`，和 Antigravity 共用 `LiteHub`）；列表按 置顶 / 项目 / 最近 / 已归档；新会话可选项目或文件夹；会话页流式文字、工具步骤、审批卡片（允许一次 / 拒绝）、停止、模型 / 思考强度 / 模式。
- 测试：电脑 `zcode-bridge.test.js`（假 app-server）、Antigravity 项目分组；手机 `ZcodeLogicTest.kt`（JVM，沙箱里用 kotlinc 编译全部 main + test 源码跑的，没跑 Gradle）。

**没验证**
- 电脑端已在 Windows 真 ZCode 3.16.3（自定义目录安装）冒烟过（只列表 + 打开，不发消息）：不设 `ZCODE_HOME` 能自动找到；列表 97 个（以前 50 个）；打开 3 个对话都取回了历史。
- 还没跑过：真手机端到端、发消息 / 流式 / 审批（冒烟不调 `session/send`，免得改用户对话、耗额度）。
- `session/setModel` / `session/setThoughtLevel` / `session/stop`、`session/create` 不带 workspaceKey、`session/messages` 里工具 part 的结构、`model.streaming` 增量的字段名、`permission.resolved` 撤卡片。
- Antigravity：在项目里新建的对话会不会被桌面版归到这个项目。
- 安卓界面（三段切换、项目选择框）没在设备上看过，只编译 + 单元测试。
