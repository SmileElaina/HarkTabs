# HarkTabs Codex 远控 —— 手机 ⇄ 电脑 协议 v1（P1）

所有接口挂在现有手机同步服务 pc/phone-sync.js（默认端口 47831，局域网 http 或 remoteUrl 的 Cloudflare 隧道 https）上，
**完全照抄现有「批准卡片」接口的安全做法**：X-HarkTabs-Auth 签名头（HMAC，时间戳 + 一次性随机数，防重放）+ 请求/返回整包 AES-256-GCM 加密，
但用独立的派生标签，不和 approvals 混用：
- auth info: `harktabs/codex/auth/v1`
- aes info: `harktabs/codex/aes-256-gcm/v1`
- AAD: 电脑→手机 `HarkTabs codex v1 pc`，手机→电脑 `HarkTabs codex v1 phone`
- 信封：`{ app:'HarkTabs', kind:'codex', v:1, alg:'A256GCM', iv, ct }`
- 失败限流沿用现有规则。电脑上「允许手机远控 Codex」开关（默认关，在 MCP 服务 → 手机远控 里）关着时一律 403。

## 1. POST /harktabs/codex/rpc
请求明文：`{ "op": string, "args": object }`；返回明文：`{ "ok": true, "result": ... }` 或 `{ "ok": false, "error": "中文说明", "code": "..." }`

| op | args | result |
|---|---|---|
| status | {} | { running:bool, codexVersion, codexPath, account:{type,planType}, limits:Limits\|null, mode:"approve"\|"full"（电脑记住的手机默认档）, lastSeq } |
| threads.list | { cursor?, limit?(默认 50), search? } | { threads:[ThreadSummary], nextCursor } |
| thread.turns | { threadId, cursor?, limit?(默认 20) } | { turns:[Turn]（新→旧）, nextCursor } |
| thread.send | { threadId?（空=新开会话）, cwd?（新开时必填）, text, mode:"approve"\|"full" } | { threadId, turnId } |
| thread.interrupt | { threadId } | {} |
| approval.answer | { requestId, decision:"accept"\|"acceptForSession"\|"decline"\|"cancel" } | {} |
| limits | {} | Limits |

ThreadSummary: `{ id, name, preview(≤200字), cwd, source, updatedAt(秒), status:"idle"|"running"|"notLoaded"|..., running:bool }`
Turn: `{ id, status, startedAt?, completedAt?, items:[Item] }`
Item（从 app-server 的 ThreadItem 精简）：
- `{ id, kind:"user", text }`
- `{ id, kind:"agent", text }`
- `{ id, kind:"reasoning", text }`（摘要）
- `{ id, kind:"command", command, cwd, status, exitCode?, output(尾部 ≤4000 字) }`
- `{ id, kind:"fileChange", status, files:[{path, kind:"add"|"update"|"delete", diff(≤4000 字)}] }`
- `{ id, kind:"tool", name, status, summary }`（MCP/其它工具）
- `{ id, kind:"other", type, summary }`
Limits: `{ planType, primary:{usedPercent, windowMins, resetsAt}, secondary:{...}, resetCredits:number, updatedAt }`

权限档 → turn/start 覆盖参数（**绝不改 config.toml**）：
- approve（批准授权）：`approvalPolicy:"untrusted"`, `sandboxPolicy:{type:"workspaceWrite"}`
- full（完全访问）：`approvalPolicy:"never"`, `sandboxPolicy:{type:"dangerFullAccess"}`
注意 turn/start 的覆盖会「沿用到后续回合」，所以电脑桥每次 thread.send 都显式带上档位。

## 2. GET /harktabs/codex/events?after=<seq>&wait=<秒,≤10>
长轮询。返回明文 `{ seq:最新编号, reset:bool, events:[Event] }`。
桥把事件编号递增（从 1 开始，进程内），环形缓存最近 2000 条；after 早于缓存最旧一条或桥重启（epoch 变）→ `reset:true`，手机应重新拉 threads.list / 当前会话 turns。
返回还带 `epoch`（桥启动时随机生成），手机记住 epoch+seq。
Event：`{ seq, ts, type, threadId?, turnId?, data }`
- turn.started / turn.completed {status}
- item.started / item.completed {item: Item}
- item.delta {itemId, kind:"agent"|"reasoning"|"command", text}（桥把 100ms 内同 item 的增量合并）
- approval.request {requestId, kind:"command"|"fileChange"|"permissions", command?, cwd?, reason?, files?}
- approval.resolved {requestId, decision, by:"phone"|"pc"|"timeout"}
- limits.updated {limits: Limits}
- thread.updated {thread: ThreadSummary}
- bridge.status {running, error?}

## 3. 电脑桥行为
- 懒启动：第一次请求时用最新的 %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe（按修改时间），找不到再试 PATH 里的 codex；`codex app-server`（stdio JSONL，JSON-RPC 省略 jsonrpc 字段）。initialize → initialized。空闲 30 分钟且无运行中回合则关掉。崩溃自动重启（退避），重启后 epoch 变。
- threads.list → thread/list（limit/cursor/searchTerm）。thread.turns → thread/turns/list（itemsView 要能拿到条目，必要时 thread/items/list），无需 resume。
- thread.send：已有会话先 thread/resume（excludeTurns:true），再 turn/start；新会话 thread/start(cwd) 再 turn/start。若该会话已有运行中的回合 → 改用 turn/steer（Desktop 的 followUpQueueMode 也是 steer）。
- 审批：收到 ServerRequest（item/commandExecution/requestApproval、item/fileChange/requestApproval、item/permissions/requestApproval，以及旧版 execCommandApproval/applyPatchApproval）→ 发 approval.request 事件，同时在电脑上走现有 HarkTabs 批准卡片（ApprovalHub）；谁先答算谁；10 分钟无人答 → decline。
- 额度：account/rateLimits/read + account/rateLimits/updated 通知；读不到时兜底读最新 rollout 文件最后一条 event_msg/token_count.rate_limits（只读）。
- 和 Codex Desktop 同时开同一会话的冲突：遇到写锁/错误时把 Codex 的报错原样（中文包一层）返回 ok:false, code:"busy"。
- 只读原则：桥不写 ~/.codex 下任何文件（Codex 自己写会话除外）。

## 4. P1 实现与上文的出入（已在代码里，以代码为准）
- rpc / events 返回明文都带请求的 `nonce`（手机会校验）；status 多带 `epoch`、`error`。
- events 可选 `&epoch=`，不一致即 reset。
- app-server 自己收回审批（如回合被停止）时发 `approval.resolved {decision:"cancel", by:"pc"}`。
- threads.list 传 `sourceKinds: cli/vscode/exec/appServer`，排序 updated_at。
- 运行中用 turn/steer 补一句时无法换权限档，沿用当前回合。
- 审批卡片同时进 ApprovalHub（电脑卡片 + 手机旧「批准卡片」通道），任一边答完另一边撤掉。
- approval.answer 已处理/过期 → `ok:false, code:"gone"`。
- HTTP：403 开关没开，401 配对失效，404 电脑版本太旧，429 被锁。

## 5. v1.1 新增（P1.1：分组管理 + 会话页改版）
全部走 Codex app-server 官方接口（Codex 自己维护的状态，和 Codex 桌面版同步），HarkTabs 不直接写 ~/.codex 任何文件。schema 见 `codex app-server generate-json-schema` 的 v2/ThreadSection*.json、ThreadSectionMoveParams.json、ThreadArchiveParams.json 等。

新 op：
| op | args | 对应 app-server | result |
|---|---|---|---|
| sections.list | {} | threadSection/list（翻完所有页） | { sections:[{id,name,color?,icon?}] }（保持 Codex 返回的顺序） |
| section.create | { name, color? } | threadSection/create（appearance.color） | { section } |
| section.update | { sectionId, name, color? } | threadSection/update | { section } |
| section.delete | { sectionId } | threadSection/delete | {} |
| thread.move | { threadId, sectionId:string\|null, beforeThreadId? } | thread/section/move（null = 移出分组） | {} |
| thread.rename | { threadId, name } | thread/name/set | {} |
| thread.archive / thread.unarchive | { threadId } | thread/archive / thread/unarchive | {} |
| thread.fork | { threadId } | thread/fork | { threadId } |

threads.list：args 新增 `archived?:bool`、`sectionId?`；ThreadSummary 新增 `section:{id,name,color?}|null`、`projectId|null`、`archived:bool`、`branch`（gitInfo.branch）、`model`、`effort`（reasoningEffort）。
新事件：`section.changed`（ThreadSectionChangedNotification，手机收到后重拉 sections.list）；`thread.updated` 也在重命名/归档/移动分组通知时发。
所有字段名以 schema 为准；方法若在用户这版 codex 上报 method not found，返回 `code:"unsupported"`，手机隐藏对应菜单项。

### 5.1 P1.1 实现备注（已在代码里，以代码为准）
- ThreadSummary 还多带 `createdAt`（秒），会话页顶部「创建于 …」用。
- 通知名按 app-server 现有命名推断：`thread/archived`、`thread/unarchived`、`thread/name/updated`、`thread/section/changed`（同时兼容 `threadSection/changed`）。收到后发 `thread.updated`；分组变化另发 `section.changed {threadId, sectionId}`。
- section.create / update / delete 成功后，桥自己发 `section.changed {sectionId, reason:"create"|"update"|"delete"}`（schema 里没有对应通知），手机收到后重拉 sections.list 和列表。
- section.update：不传 color = 不动 appearance；传颜色 = 换颜色并保留原来的 icon；传 null = 清掉颜色。颜色字符串原样转给 Codex（手机的 6 个预设写 `#rrggbb`，读的时候也认颜色名）。
- thread.fork 用 `excludeTurns:true`，返回新会话 id；thread.unarchive 返回的 thread 会更新缓存。
- 运行中的会话 thread.archive → `code:"busy"`（先停止再归档）。
- 「不支持」：app-server 回 -32601 或报错里有 method not found / unknown variant → `code:"unsupported"`；老电脑版没有这些 op 时回 `unknown_op`，手机两种都当不支持，隐藏菜单项；电脑桥重启或 codexVersion 变了会重新试。

## 6. v1.2 / v1.3 新增（P1.2 桌面版项目分组；P1.3 选模型）
| op | args | Codex app-server | result |
|---|---|---|---|
| projects.list | { refresh? } | project/list（实验接口；拿不到只读 `.codex-global-state.json`） | { source:"app-server"\|"desktop-state"\|"none", projects:[{id,name,roots}] } |
| models.list | { refresh? } | model/list（翻页，includeHidden:false；缓存 10 分钟） | { models:[{ id, model, displayName, description, isDefault, defaultEffort, efforts:[...] }] } |

- threads.list 第一页（不带 cursor）多带 `projects`、`projectsSource`；每个 ThreadSummary 多带 `project`（桌面版项目 id 或 null = 不属于任何项目）。
- thread.send：新开时 `projectId?` → 在该项目第一个根目录开；`cwd?` → 用它；都不给 → 和桌面版一样建 `文档\Codex\<日期>\<slug>`。新增 `model?`、`effort?`（none/minimal/low/medium/high/xhigh）：新会话 `thread/start {model}`；每回合 `turn/start {model, effort}`（「本回合及之后回合」生效）；不传就不带。`thread/start`、`thread/resume` 响应里的 `model` / `reasoningEffort` 写进缓存并发 `thread.updated`。
- 新事件：`projects.changed`（project/changed 通知，手机收到后重拉列表）。
- 手机分组（与桌面版一致）：自定义分组（内置 Pinned `01984de2-8f74-7c91-a3b2-5c5e937cf318` 显示「置顶」放最前）→ 各桌面版项目（顺序 = 给的顺序，空项目也显示）→「最近」（其余全部，新→旧，默认 15 条）→「已归档」。`projects` 拿不到时除自定义分组外全进「最近」，不再按 cwd 自己造项目。
- 手机选模型：会话页输入框下的模型胶囊可点开，选模型 + 推理强度；按会话存在手机（SharedPreferences `codex` 的 `picks`），之后每次发送都带上；换模型时推理强度不受支持就换成该模型默认。
