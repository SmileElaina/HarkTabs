# HarkTabs Antigravity 手机远控 —— 协议与实现说明（草稿）

手机经电脑上的 HarkTabs 远控 Antigravity CLI（`agy acp`，Windows 上实测 agy 1.5.9）。整体做法照抄 Codex 远控（见 protocol.md），
电脑桥是 `pc/agy-bridge.js`，手机端复用 Codex v2 的会话页（`CodexThreadActivity` 带 `EXTRA_AGY=true`）。

示意图：`demo-agy-1.png`（列表页：Codex / Antigravity 切换 + 按文件夹分组 + 行内「⋯」）、`demo-agy-2.png`（会话页：顶部时间、折叠步骤、审批卡片、带图片的输入框；历史没取回的提示）、`demo-agy-3.png`（入口：电脑端「手机远控」卡片和对话框、手机底栏右下角的「远控」和「GitHub」按钮）。

## 0. 入口与开关位置
- **电脑**：MCP 服务页的功能卡片网格里有一张「手机远控」卡片（和「本地连接」「多代理协作」「交接组」「手机同步」并列）。点开是一个小对话框，里面两个**各自独立**的开关：「允许手机远控 Codex」「允许手机远控 Antigravity」，可以只开其中一个；每个开关打开后才显示它自己的「手机默认权限」下拉（批准授权 / 完全访问）。卡片上的状态概括两者，如「Codex 已开 · Antigravity 未开」；手机同步没启动或本次运行还没有手机连上时，后面加「先在手机同步里配对手机」。「手机同步」对话框里不再有这两个开关。配置键不变（`phoneSync.codex` / `codexMode` / `antigravity` / `agyMode`）。
- **手机**：侧边栏底部的「远控」按钮（只在已配对时出现）打开列表页，顶部是 Codex / Antigravity 切换。底栏右下角还可以放一个「远控」按钮（48dp，在 GitHub 按钮左边），开关 `Store.showRemoteButton`（默认关），在「设置 → 常规 → 底栏」和侧边栏 ⋯ 里，名为「在底栏右下角显示远控」。两个入口都不指定页签：打开时停在上次离开远控页时的页签（`CodexStore.backend`，切换页签和离开页面时都会记下），没记过就是 Codex。没配对时点底栏按钮只提示「远控要先和电脑配对：设置 → 电脑同步」。

## 1. 通道（pc/phone-sync.js）
和 Codex 同一套安全做法（X-HarkTabs-Auth 签名头 + 整包 AES-256-GCM），复用配对密钥，派生标签独立：
- auth info `harktabs/agy/auth/v1`；aes info `harktabs/agy/aes-256-gcm/v1`
- AAD：电脑→手机 `HarkTabs agy v1 pc`，手机→电脑 `HarkTabs agy v1 phone`；信封 `kind:"agy"`
- `POST /harktabs/agy/rpc`：明文 `{op, args}` → `{ok, result | error, code, nonce}`；请求体上限 16MB（可带图片）
- `GET /harktabs/agy/events?after=&wait=(≤10)&epoch=`：长轮询，返回 `{epoch, seq, reset, events, nonce}`，规则同 Codex
- 电脑上「允许手机远控 Antigravity」（配置键 `phoneSync.antigravity`，默认 false）关着时一律 `403 {error:"agy_disabled"}`；401 配对失效，404 电脑版太旧，429 被锁（和其他接口共用失败限流）。
- Codex 和 Antigravity 的签名、密钥互不通用，两个开关互不影响。

## 2. op
| op | args | result |
|---|---|---|
| status | {} | { running, agyVersion, agyPath, mode（电脑记住的手机默认档）, image, loadSession, lastSeq, epoch, error? } |
| sessions.list | { refresh? } | { threads:[ThreadSummary], nextCursor:null, projects:[{id,name,roots}], projectsSource:"desktop"\|"none" } —— 电脑按 cursor 翻完 `session/list`（最多 50 页），新→旧；项目见 §8 |
| projects.list | { refresh? } | { source, projects } |
| session.open | { sessionId, cwd? } | { thread, turns:[Turn]（新→旧）, replayed, historyMissing, historySource?（`acp` / `desktop-transcript`）, historyNote?, cwdNote?, modes:{currentModeId, available:[{id,name}]}, configOptions, updatedAt } —— agy 没回放时读桌面版明文记录（§9） |
| session.new | { cwd } 或 { projectId } | { threadId, sessionId, thread, modes, configOptions } —— 带 projectId 时用该项目的第一个文件夹当 cwd |
| session.prompt | { sessionId?（空=新开，需 cwd 或 projectId）, cwd?, projectId?, text, images?:[{mimeType, data(base64)}]（≤4 张，png/jpeg/webp/gif）, mode:"approve"\|"full" } | { threadId, sessionId, turnId }（立即返回，回合在后台跑） |
| session.cancel | { sessionId } | {} |
| approval.answer | { requestId, decision:"accept"\|"decline"\|"cancel" } | {}；已处理 → `code:"gone"`；`acceptForSession` 不接受（`bad_args`） |
| mode.get | { sessionId? } | { mode, sessionMode?, available?, sessionPerm? } |
| mode.set | { sessionId, modeId } | { sessionMode } —— 只接受该对话 `availableModes` 里有的；手机界面暂不暴露；记住，重开后恢复 |
| config.set | { sessionId, configId, value } | { configOptions } —— ACP `session/set_config_option`；只接受该对话 configOptions 里有的设置和选项；记住，重开后恢复 |

configOptions（电脑已拍平分组、只留 select 类）：`[{ id, name, category（model / thought_level / …）, currentValue, options:[{value,name}] }]`。ThreadSummary 的 `model` / `effort` 取 category 为 model / thought_level 的当前选项名。

ThreadSummary 和 Codex 的字段一样（手机直接用 `CxParse.thread`）：`{ id, name(=title), preview:"", cwd, source:"antigravity", updatedAt(秒), createdAt:0, status, running, section:null, …, project }`（`project` = 桌面版项目 id，null = 「最近」）。
Turn / Item 也和 Codex 一样：`user` / `agent` / `reasoning` / `command` / `fileChange` / `tool` / `other(type:"plan")`。

ACP → 条目：
- `user_message_chunk` / `agent_message_chunk` / `agent_thought_chunk` → `user` / `agent` / `reasoning`（同类连续的 chunk 接成一条；发送中的回合忽略 agy 回显的用户消息）
- `tool_call` + `tool_call_update`（按 toolCallId 合并）→ `kind:"execute"` 是 `command`（rawInput.command，输出取 content 文本 / rawOutput）；带 `diff` 内容或 kind 为 edit/delete/move 是 `fileChange`（oldText 为 null = 新建；diff 是去掉相同首尾行后的 -/+）；其他是 `tool`（名字取 title）
- `plan` → `other`（type plan，`☑ / ▶ / ☐` 列表）
- `session_info_update` → 更新标题 / 时间，发 `thread.updated`；`current_mode_update` → `mode.updated {modeId}`；`config_option_update` → `config.updated {configOptions}` + `thread.updated`
- 回放（session/load 期间）：遇到用户消息、而当前回合已有非用户内容 → 新的一轮；回放不发事件，结果放进 session.open 的 turns。

## 3. 事件
和 Codex 同名同格式：`turn.started` / `turn.completed {status: completed|interrupted|failed, error?}` / `item.started` / `item.completed` / `item.delta {itemId, kind, text}`（100ms 合并）/
`approval.request {requestId, kind, command?, cwd?, files?, reason?, allowSession:false, canAccept, options:[{optionId,name,kind}]}`（options 只含 allow_once / reject_once）/
`approval.resolved {requestId, decision, by: phone|pc|timeout}` / `thread.updated` / `bridge.status` / 新增 `mode.updated`、`config.updated {configOptions, restored?}`、`config.reset {text, configOptions}`（恢复失败的中文提示）。
发送出错（含 agy 报错）时：回合 `failed`，另外放一条 `agent` 条目「出错了：<中文说明 + 原文>」，手机上直接看得到；疑似被占用（lock / busy / in use / another client…）的报错说明「可能这个对话正在 Antigravity 桌面版里打开」。

## 4. 电脑桥行为
- 懒启动：`%LOCALAPPDATA%\agy\bin\agy.exe`，找不到用 PATH 里的 `agy.exe`；`agy acp`（不经 shell，windowsHide），**启动目录明确设成用户主目录**（`%USERPROFILE%`，不继承 HarkTabs 自己的启动目录；主目录不存在时才不指定）。`initialize {protocolVersion:1, clientCapabilities:{fs:{readTextFile:false, writeTextFile:false}, terminal:false}}`。
- 空闲 30 分钟（且没有运行中的回合、没有待批准）关掉；崩溃退避 1,2,4,8,16,32,60 秒重启，重启后 epoch 变、所有对话标记为要重新 `session/load`；运行中的回合记为 failed。
- 本进程里第一次打开 / 发送某个对话时 `session/load {sessionId, cwd, mcpServers:[]}`（cwd = 对话的真实文件夹；「目录未知」的对话用 agy 的启动目录，见 §9）；同一进程里再打开直接给内存里的回合（含本进程里发过的）。
- 运行中再发送 → `code:"busy"`（ACP 没有中途插话）。停止 = 通知 `session/cancel`，之后挂着的权限请求一律回 `{outcome:{outcome:"cancelled"}}`。
- agent 发来除 `session/request_permission` 以外的请求一律回 `-32601`。
- **重开后恢复**（agy 1.5.x 已知 bug：`session/load` 后模型 / 思考强度 / 模式被重置为默认，antigravity-cli #1460）：桥按对话在内存里记住「想要的值」（手机 config.set / mode.set，以及 agent 主动发来的 `config_option_update` / `current_mode_update`，load / 恢复期间的变化不算），每次 `session/load` 之后对照，不一样就 `session/set_config_option` / `session/set_mode` 重设，成功发 `config.updated {restored:true}` / `mode.updated {restored:true}`，失败或选项已不存在发 `config.reset`。只存内存：HarkTabs 本身重启后不恢复。
- **只读原则**：桥不写 `~/.gemini` 或 Antigravity 的任何设置文件；测试里把 HOME / USERPROFILE / APPDATA 指到临时目录，全程断言没写文件。

## 5. 权限两档（只在 HarkTabs 里实现）
- **批准授权**（`approve`，默认）：发送前只有对话当前是「自动放行」类模式（id 匹配 `/^(auto|auto[_-]?edit|yolo|bypass.*|full.*)$/i`）且有 default 时才 `session/set_mode default`；`plan`、`accept-edits` 是用户自己选的，保留（accept-edits 会自动放行编辑，这是用户的选择）；每个 `session/request_permission` 都变成手机审批卡片 + 电脑 HarkTabs 批准卡片（ApprovalHub，`kind:"agy"`），谁先答算谁；10 分钟没人答 → 选 `reject_once`（没有就 `cancelled`）。卡片按钮只有「允许一次」「拒绝」（没有 allow_once 时只有「拒绝」）。
- **完全访问**（`full`）：桥自动选 `allow_once`，**绝不选 `allow_always`**，不切换 agy 的模式、不改任何配置；没有 allow_once 选项时退回问人。
- 电脑设置里的「手机默认权限」是 `phoneSync.agyMode`；手机每次发送带上自己记住的档位（输入框旁边切换，和 Codex 一致）。

## 6. 手机端
- 列表页（`CodexActivity`）顶部「Codex / Antigravity / ZCode」分段切换，记住上次选择（`CodexStore.backend`）。Antigravity：按桌面版项目分组（§8，桌面版侧栏顺序，每个项目默认 5 条），其余放「最近」（新→旧，默认 15 条）；都可折叠；电脑给不出项目时全部放「最近」。行内不显示时间；行的「⋯」只有「在此文件夹新对话」和（运行中才有的）「停止运行」；项目标题的「⋯」= 在这个项目里新对话。「＋ 新对话」可以选项目（用项目的第一个文件夹）或自定义文件夹。会话页输入框下的胶囊显示「模型 · 思考强度」，点开可切换（config.set），被重置且没能恢复时弹一次提示。没有额度条、分组管理、归档；搜索只按本地列表过滤。
- 会话页复用 Codex v2（折叠步骤、markdown、审批卡片、主题与缩放）；顶部一行「更新于 …」；输入框左下「＋」选图片（≤4 张，缩到长边 1600 的 JPEG）；打开时没取回历史 → 顶部灰字「这段对话的历史只能在电脑上看，可以直接接着聊」。「目录未知」的对话 cwd 为空，列表里显示「未知文件夹」。
- 审批通知：用户没在看那个对话时发系统通知，点开进对话页。
- 本地缓存 `files/agy/cache.json` + SharedPreferences `agy`；取消配对时一并清掉。代码上 Antigravity 和 ZCode 共用 `LiteStore` / `LiteHub` / `LiteWire`（`AgyStore` / `AgyHub` / `AgyWire` 是它们的实例）。

## 7. 已知未验证 / 限制
- **回放几乎为空**：实测 `session/load` 不回放桌面版对话（桌面版的回合存在 `~/.gemini/antigravity/conversations/<id>.db`，CLI 用的是 `antigravity-cli`，两边不通）。已改为读桌面版自己写的明文记录（§9）；读不到时才显示上面那行提示，续聊照常。
- **和 Antigravity 桌面版同时打开同一对话**：没验证会不会冲突。出错时把原文转成中文提示显示（回合 failed + 一条「出错了：…」），桥不崩。
- **没有重命名 / 归档 / 删除**：agy 1.5.9 的 ACP 没有这些能力，手机上也不提供。
- `session_info_update` 的字段名（title / updatedAt）、`tool_call` 的 rawInput / rawOutput 结构按 ACP 规范推断，未在真机逐一核对；读不到的字段会显示为空，不影响流程。
- 选「拒绝」时用 `reject_once`；用户手动答也不会出现「总是允许 / 总是拒绝」。
- 以上单元测试在假 agy（`pc/test/fixtures/fake-agy.js`）上覆盖；真机行为需在安装真实 agy 的 Windows 环境验证。

## 8. 桌面版项目分组（只读）
`agy acp` 的 `session/list` 列的就是**桌面版**的对话（实测 agy 1.5.9：返回的 id 都在 `%USERPROFILE%\.gemini\antigravity\conversations\<id>.db`），每项只有 `{sessionId, cwd, title, updatedAt}`、没有 `_meta`，所以项目由电脑桥只读桌面版自己的文件算出：

| 来源 | 用法 |
|---|---|
| `%USERPROFILE%\.gemini\config\projects\<projectId>.json` | 项目定义 `{ id, name, projectResources.resources[].folderUri（file:///e%3A/…）, permissionGrants, settings, isWorkspaceOnly }`；**带 `sidecar` 键的是内部项目（如 `swarm/swarm_board`），不显示**；有的文件冒号后两个空格，直接 JSON.parse |
| `%USERPROFILE%\.gemini\antigravity\conversation_summaries.db` | SQLite，表 `conversation_summaries(conversation_id, title, project_id, workspace_uris, last_modified_time, app_data_dir, group_id …)`；`project_id = "outside-of-project"` = 不属于项目 |
| `%USERPROFILE%\.gemini\antigravity-cli\conversation_summaries.db` | CLI 自己的同结构库：桌面版库里没有的对话再查这里 |
| `%APPDATA%\Antigravity\app_storage.json` | 只取 `projectsOrder`（JSON 字符串编码的 id 数组）= 侧栏顺序；实测里面有已不存在的旧 id，跳过；不在里面的按名字排。这个文件里还有账号邮箱：**只取 projectsOrder，不记日志、不外发** |

归属规则：库里有 → 用库里的 `project_id`（`outside-of-project`、指向隐藏 / 不存在的项目 → 「最近」）；库里没有 → `cwd` 落在某个项目文件夹里（取最长匹配）就归那个项目，否则「最近」。`session/list` 的 cwd 有时是 `/e%3A/Projects/DemoGame` 这种半 URI（agy 的 bug），比较前先解码、去掉盘符前的 `/`。
任何一处读不了 / 解析不了 → 降级：没有项目目录 = `projectsSource:"none"`（全部放「最近」，和以前一样）；库坏了 = 只按 cwd 分；都不报错给手机。缓存 1 分钟，`sessions.list {refresh:true}` 强制重读。

SQLite 用 `pc/sqlite-read.js` 读：Electron 33 自带的是 Node 20.18，没有 `node:sqlite`（Node 22.5 才有）；而且就算有，打开 WAL 库时 SQLite 可能顺手建 `-shm` / `-wal`，等于写了 `~/.gemini`。这个读取器纯 JS、只 `readFileSync` 主库和 `-wal`（校验 salt / 校验和，取最后一个提交帧，和 SQLite 恢复规则一样），不加锁、不写任何东西；测试里和 `node:sqlite` 的结果逐行对照（含 WAL 未合并、溢出页、WITHOUT ROWID）。
新对话选了项目：`session/new {cwd: 项目第一个文件夹}`。**未验证**：这样新建的对话在 Antigravity 桌面版里会不会自动归到这个项目（要看桌面版怎么写 conversation_summaries）；没归的话它在手机上仍按 cwd 归到这个项目。

## 9. 桌面版对话的历史和文件夹（只读，2026-11-17 实测后补）
**历史**：`agy acp` 的 `session/load` 不回放桌面版对话（agy 1.5.9 实测全部 `turns=0`）。`agy --help` / `agy acp --help` 和
[官方「Managing conversations」](https://antigravity.google/docs/cli/conversations) 里也没有能取历史的 ACP 方法或参数
（`acp --app-data-dir antigravity` 理论上能让 CLI 直接用桌面版的数据目录，但那会让 agy 往桌面版目录里写东西、可能和桌面版抢同一份数据，不用）。
桌面版的回合本体在 `~/.gemini/antigravity/conversations/<id>.db` 的 `steps.step_payload`，是私有 protobuf，**不解析**。
但桌面版每个对话还会写一份明文记录：`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`，一行一步：

| type | 用法 |
|---|---|
| `USER_INPUT` | 用户消息：`content` 里 `<USER_REQUEST>…</USER_REQUEST>` 是原话（其余 `<ADDITIONAL_METADATA>` 等标签丢掉）；`media` 里的图片显示成 `[图片]`；开新的一轮 |
| `PLANNER_RESPONSE` | `thinking` → reasoning；`content` → agent；`tool_calls:[{name, args}]` → 工具条目（`run_command` 类 → command；write / replace / edit 类 → fileChange（只有路径）；其余 → tool） |
| `GENERIC` | 上一批工具调用的结果，按顺序对上；`status:"ERROR"` → 失败；去掉开头的 `Created At` / `Completed At` 两行 |
| `ERROR_MESSAGE` | 一条「出错了：…」 |
| `SYSTEM_MESSAGE` | 不显示 |

`created_at` 形如 `Wed 2026-11-11 1:30 PM (UTC+08:00)`。坏行跳过；文件超过 16MB 只读最后 16MB。先找桌面版目录，再找 `antigravity-cli`。
`session.open` 在 agy 没回放（replayed=0）时用它当历史（`historySource:"desktop-transcript"`，回合 id 每次读都一样），本进程里手机发的回合接在后面（用户原话相同的去重）。
读不到 → `historyMissing:true` + `historyNote:"这段对话的历史只能在电脑上看，可以直接接着聊"`，续聊照常。
实测（5 个不在项目里的对话）：之前全部 turns=0；现在 5 个都取回了历史（例：「Antigravity 中文设置方法」1 轮，user 1 / reasoning 4 / tool 9 / agent 1）。
**限制**：这份记录是桌面版的内部日志文件，格式没有文档，以后可能变；记录里的步骤可能比 `step_count` 少几步（实测一个对话 7 步只记了 5 步）。

**文件夹**：agy 1.5.9 的 `session/list` 对「没有文件夹」的桌面版对话报的 cwd 是 **agy 进程自己的启动目录**（实测：从测试目录启动就报测试目录）。真实来源：
`conversation_summaries.db` 的 `workspace_uris`（JSON 数组，`file:///e%3A/…`）—— 实测在项目里的对话有值，不在项目里的对话是空字符串（本来就没有文件夹）。规则：
1. 手机明确选过文件夹新建的对话 → 用那个文件夹；
2. `workspace_uris` 有值 → 用第一个（桌面版库优先，CLI 库补缺）；
3. `session/list` 的 cwd 不等于 agy 启动目录 → 用它；
4. 否则 → **目录未知**：ThreadSummary `cwd:""` + `cwdUnknown:true`，不把启动目录当成真实目录；打开 / 续聊时 `session/load` 用 agy 的启动目录（用户主目录），`session.open` 带 `cwdNote` 说明。
新开对话：一律用手机给的完整路径或项目的第一个文件夹（来源明确的才用）。
