# 交接资料：feat/remote-ux（手机远控体验修复）

分支 `feat/remote-ux`（从 main 4c31b64 拉出），草稿 PR，base main。规矩同前（2026-11-17 用户要求发布：版本改为 PC 0.14.1、Android 0.6.1（versionCode 24），PR 合并到 main 触发发布）：不写 ~/.codex / config.toml / ~/.gemini / Antigravity 设置、分组等只走官方接口、ZCode 本任务不碰。

## 进度（按优先级）
| # | 项 | 状态 |
|---|---|---|
| ① | Codex 分组（置顶 / 项目 / 最近）：电脑桥 + 手机端 | **完成** |
| ② | Codex 选模型 + 推理强度（新建 / 对话页） | **完成** |
| ③ | Antigravity：重开后恢复模型/模式；「批准授权」不再覆盖 plan/accept-edits；分组改为「最近」 | **完成** |
| ④ | Antigravity 选模型 / 思考强度 | **完成** |
| ⑤ | Antigravity 额度条 | 用户决定不做（2026-11-16）：不显示额度，调研结论留档见下 |
| — | ZCode | 只写了计划：`docs/codex-remote/zcode-plan.md` |

测试：pc `npm test` 297 个（296 过 / 1 跳 / 0 失败）；Android 单元测试 74 个全过（本地用 kotlinc + JUnit 直接编译 main 全部源码和 test，没跑 Gradle / 没装 APK，见「验证方式」）。

## 调研结论与证据

### Codex 桌面版的「项目列表」从哪来（有证据）
1. **app-server 官方接口（实验性）**：`project/list`（`project/read/create/update/move/delete`），需要 `initialize.capabilities.experimentalApi:true`（我们的桥本来就开着）。返回 `Project { id, name, roots:[{path}], metadata, createdAt, updatedAt, recencyAt }`，默认按 `position` 升序（= 用户排的顺序）。通知 `project/changed {projectId, changeType}`、`thread/project/updated {threadId, projectId}`；`Thread.projectId` 是 app-server 维护的归属。2026-08-17 加入（openai/codex #38940）。
   - 源码：https://github.com/openai/codex/blob/662a634e88fcc809d77da393d75572c3d814cb27/codex-rs/app-server-protocol/src/protocol/v2/project.rs
   - 方法注册：同 commit 的 `codex-rs/app-server-protocol/src/protocol/common.rs`（`#[experimental("project/list")]`）
2. **桌面版自己的缓存**（只读兜底）：`~/.codex/.codex-global-state.json`。新版键 `local-projects`（legacyId → {id,name,rootPaths,…}）、`project-order`、`thread-project-assignments`、`projectless-thread-ids`；老版键 `electron-saved-workspace-roots` + `project-order` + `electron-workspace-root-labels`。桌面版（26.10xx 起）启动时把项目迁移进 app-server（state_5.sqlite 的 projects / project_roots 表），日志 `Local app-server project migration completed`。
   - https://github.com/openai/codex/issues/54538 （Windows 26.1013～26.1111：local-projects 缓存为空时侧栏无项目，但 sqlite projects 完好；threads.project_id 常为 NULL，`threadAssignmentsMigrated:false`）
   - https://github.com/openai/codex/issues/36663 （新旧键名）
   - https://github.com/openai/codex/issues/19873 、https://gist.github.com/keeran/c29210899eb15690d7b8d29e0a7c07b1 （老键名）
   - 推论（未验证）：app-server 的项目可能比桌面侧栏多（同一根目录的旧记录），所以按根目录集合去重；app-server 的 position 顺序是否等于桌面侧栏顺序未验证。
3. **「置顶」**：`threadSection/list` 里内置分组 id `01984de2-8f74-7c91-a3b2-5c5e937cf318`、名字 `Pinned`（不可改名删除），桌面版显示时本地化。源码 `codex-rs/state/src/lib.rs` `PINNED_THREAD_SECTION_ID / NAME`。手机上按这个 id（或名字 Pinned）显示「置顶」。
4. **无项目聊天的 cwd**：桌面版给每个无项目聊天建 `~/Documents/Codex/<YYYY-MM-DD>/<标题 slug>/`（Windows 即 `%USERPROFILE%\Documents\Codex\…`），用户截图里的 ui / bu / kl / temp / new-chat 就是这些 slug。设置项 `config.toml [desktop] projectlessWorkspaceRoot`（app-server `configRequirements` 也有 `projectlessWorkspaceRoot`）。
   - https://kb.macfor.io/docs/ai-assistants/chatgpt/desktop-state-and-workspaces
   - https://github.com/openai/codex/issues/22875 、https://github.com/openai/codex/issues/54180
   - 另：app-server 在 thread/start 带 cwd 且该目录未信任时，可能自己往 config.toml 写项目信任（thread_processor.rs `set_project_trust_level`）。这是 Codex 自己的行为，不是 HarkTabs 写的；不传 cwd 时不会触发。

### Codex 模型（有证据，schema）
- `model/list {cursor?, limit?, includeHidden?}` → `{data:[Model{id, model, displayName, description, hidden, isDefault, defaultReasoningEffort, supportedReasoningEfforts:[{reasoningEffort, description}]}], nextCursor}`
- `thread/start {model?}` → 响应带 `model`、`reasoningEffort`；`turn/start {model?, effort?}`：「本回合及之后回合」生效；`thread/resume` 响应也带 `model`、`reasoningEffort`。
- schema 副本：`docs/codex-remote/schema/ModelList*.json`。

### Antigravity（agy acp）
- 模型/思考强度：ACP `configOptions`（category `model` / `thought_level`）+ `session/set_config_option {sessionId, configId, value}`，响应是完整 configOptions；agent 主动改时发 `session/update` 的 `config_option_update`。规范：https://agentclientprotocol.com/protocol/session-config-options ；官方文档 https://antigravity.google/docs/ide/extensions/acp
- **已知 bug**：`session/load` / `session/resume` 后模型、思考强度、模式被重置为默认（agy 1.5.3）：https://github.com/google-antigravity/antigravity-cli/issues/1460 。桥要按会话记住手机选的值，load 后对照并重设。
- 模式 id 有 `default` / `accept-edits` / `plan` 等，有的版本是 `auto_edit` / `yolo`（https://cdn.jsdelivr.net/npm/@estebanforge/pi-antigravity-bridge@1.4.7/docs/ACP-PROTOCOL-REFERENCE.md）。
- 项目：ACP 的 session/list 只有 `cwd/title/updatedAt/_meta`，没有项目列表；文档没找到 agy 项目列表的官方接口 → 手机 Antigravity 全部放「最近」。
- **额度（⑤）**：ACP 不报额度（https://github.com/google-antigravity/antigravity-cli/issues/1045 ）。官方 CLI 有 `/usage`（别名 `/quota`），维护者确认可以 `agy -p /usage --output-format json` 拿到（https://github.com/google-antigravity/antigravity-cli/issues/590 ，文档 https://antigravity.google/docs/cli/commands/usage ）。JSON 结构 `command.data.groups[].buckets[]`，字段 `window`、`remaining_fraction`、`reset_time`、`disabled`；bucket id `gemini-5h / gemini-weekly / 3p-5h / 3p-weekly / gemini-argon-wtu-weekly`（第三方资料 https://agy-powerline.com/guides/antigravity-quota/ ）。JSON 结构官方**没有文档化**（#1045 作者原话），每次要起一个 agy 进程（约 2.5 s，会触发自动更新检查，除非 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）。做法：电脑桥低频（≥5 分钟缓存）跑 `agy.exe -p /usage --output-format json`，解析失败就不显示。属于「官方命令 + 未文档化的输出格式」。**用户 2026-11-16 决定不做额度显示**，此段仅留档。

## 已完成
### ① Codex 分组
- 电脑桥（上一次）：`projects.list`；`threads.list` 第一页带 `projects` / `projectsSource`，每个会话带 `project`；`thread.send` 支持 `projectId`、不给 cwd 时建桌面版那样的无项目文件夹。
- 手机：`CxProject`、`CxThread.project`、`CodexState.projects`（存进缓存；null = 拿不到）；`projects.changed` 事件 → 重拉列表。
  `CxGroups.build`：自定义分组（Pinned 显示「置顶」放最前）→ 桌面版项目（给的顺序，空项目显示「最近没有会话」）→「最近」（kind 5，其余全部，默认 15 条）→「已归档」；拿不到项目列表时全进「最近」，`projectKey` 按 cwd 造项目的逻辑删了。
  列表项目标题只显示项目名，「⋯」= 在此项目新会话；「＋ 新会话」改成单选：不选项目（最近，默认）/ 各项目 / 自定义文件夹。
  会话页：`EXTRA_PROJECT`；Codex 新会话允许不给 cwd，提示「不属于任何项目，会放在「最近」里……」。
### ② Codex 选模型
- 电脑桥：`models.list`（model/list 翻页、去隐藏、只留认识的强度、缓存 10 分钟）；`thread.send` 接 `model` / `effort`（校验），新会话 `thread/start {model}`，每回合 `turn/start {model, effort}`；thread/start、thread/resume、turn/start 后把模型 / 强度写缓存并发 `thread.updated`。假 app-server 加了 `model/list`（FAKE_NO_MODELS 模拟老版本）。
- 手机：`CxModel` / `CxPick` / `CxSendOpts` / `CxModels`（胶囊文字：手机选的 > 会话当前的 > Codex 默认；换模型时强度不支持就换成它的默认）；会话页模型胶囊可点，弹层选模型 + 推理强度，按会话存在 `codex` prefs 的 `picks`（新会话先存在 key ""，建好后挪到新 ID），每次发送带上。老电脑版回 `unknown_op` → 提示不支持。
### ③④ Antigravity
- 电脑桥：`configOptionsOf`（拍平分组 options、只要 select）；`session.open` / `session.new` 返回 `configOptions`；ThreadSummary 的 `model` / `effort` 取当前选项名；监听 `config_option_update`。
  会话记 `want {config, mode}`（只存内存；来源：手机 config.set / mode.set、agent 主动的 config_option_update / current_mode_update，load / 恢复期间的不算）；每次 `session/load` 后 `restoreWanted` 对照重设，成功发 `config.updated {restored}` / `mode.updated {restored}`，失败发 `config.reset {text}`。
  「批准授权」只在当前模式匹配 `AUTO_MODE`（auto / auto_edit / yolo / bypass… / full…）时切回 default，plan、accept-edits 保留。新 op `config.set`。假 agy：load 每次重置 configOptions（模拟 #1460），s7 模式是 auto，FAKE_SET_FAIL。
- 手机：`AgyConfig`、`AgyLogic.parseConfigs / configChip / sortConfigs`；`AgyHub` 内存里按对话存 configOptions，处理 `config.updated` / `config.reset`（会话页 toast 一次）；会话页胶囊「模型 · 思考强度 ▼」点开 `AgyUi.chooseConfig` 单选，选了立刻 `config.set`。列表全部放「最近」（kind 6，可折叠，15 条）。
- 文档：`protocol.md` §6、`antigravity.md` 已同步。

## 验证方式
- pc：`cd pc && npm test`。
- Android：沙箱是 aarch64，没法跑 AGP/aapt2，所以用 kotlinc 2.2.21 + android-36 的 android.jar + 依赖 AAR 的 classes.jar 编译 `app/src/main` 全部 Kotlin（R 用桩），再编 `app/src/test` 用 JUnit 跑。等于做了全量类型检查 + 全部单元测试，但**没出 APK、没在手机上点过**。

## 未验证点
- 以上单元测试基于假 app-server / 假 agy；无项目文件夹的位置（OneDrive 重定向的「文档」）、slug 规则为推断；真 Codex 的 `project/list` 实际返回格式仍以本机联调为准。
- 置顶分组放最前是按桌面版截图推断；真 Codex 的 `model/list` 字段（displayName、supportedReasoningEfforts）以 schema 为准，未在真机上看过。
- Antigravity 的 configOptions 真实 id / category（是否叫 model / thought_level）、`session/set_config_option` 在 agy 1.5.x 上是否可用，未在真机上验证；恢复的值只存在电脑 HarkTabs 内存里，HarkTabs 重启后不恢复。
- 手机 UI（新会话单选、模型弹层、Antigravity 设置弹层）只编译过，没在手机上点过。

## ZCode
见 `docs/codex-remote/zcode-plan.md`（只读调研 + 两条路 + 下一步）。本任务不碰 ZCode 代码。
