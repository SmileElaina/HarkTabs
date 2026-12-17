# ZCode 手机远控：计划（已按路线 B 实现，见 zcode.md）

> **状态（feat/zcode-remote）**：已实现路线 **B（直接桥接 ZCode 自己的 app-server，不用第三方适配器）**，协议和设计见 [zcode.md](zcode.md)。
> 用户在自己电脑（ZCode 3.16.3）上实测过握手、`session/list` / `create` / `resume` / `subscribe` / `send` / `messages` / `setMode` / `close`、事件和审批（见 zcode.md §1）。
> 下文是当初的调研记录，保留作参考；其中「项目列表拿不到」已被推翻：桌面版的分组在 `~/.zcode/v2/tasks-index.sqlite`，桥只读它。

当初的调研结论（2026-11-16 拉下来的源码，只读）：

## 1. 现状（有证据）
- **ZCode 开源**：https://github.com/zai-org/ZCode （TypeScript，Apache-2.0；看的是 commit `fec97590`，2026-11-13）。
- **桌面版拉起 agent 的方式**：`zcode app-server --stdio`（`packages/services/src/zcode-agent/zcodeAgentProcessManager.ts` 399 / 416 / 476 行；可用环境变量 `ZCODE_AGENT_SERVER_ARGS_JSON` 覆盖参数）。
  - Windows 上 CLI 入口在 `%LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs`（社区适配器 william0wang/zcode-acp `src/backend/resolve.ts` 157 行；也可 `ZCODE_BIN`）。
  - 传输：stdio 一行一条 JSON（`zcodeStdioTransport.ts` 88 行 `JSON.stringify(message) + "\n"`），**不带 `jsonrpc` 字段**（和 Codex app-server 一样，可复用 `codex-bridge.js` 的 `RpcPeer` / `lineSplitter`）。
- **方法表**：`packages/shared/src/zcode-protocol/index.ts` 的 `zcodeProtocolMethods`。和远控有关的：
  - 会话：`session/create`、`session/resume`、`session/list`、`session/read`、`session/messages`、`session/events`、`session/subscribe`、`session/close`、`session/fork`、`session/compact`
  - 发送 / 停止：旧的 `session/send`、`session/stop` 已标 `@deprecated`，主路径是 **`v4/command`**（sendText / stop / switchModelConfig / switchCollaborationMode 等命令）
  - 模型 / 思考 / 模式：`session/setModel`、`session/setThoughtLevel`、`session/setMode`（注释说 v4 已收敛到 `switchModelConfig` / `switchCollaborationMode`，旧方法仍可用）
  - 推送：`session/event`、`state.updated`、`session/lifecycle/changed`
  - 用量：`usage/stats`、`session/usage` 已 deprecated → `v4/usage/stats`、`v4/conversation/usage`
- **握手坑**：新版 app-server 在 `session/create` 之前会反向请求 `session/requestRuntimePreferences`，不回就一直挂着；社区适配器回默认值 `{ nativeSearchEnhancementsEnabled:false, memoryEnabled:false, askUserQuestionAutoResolutionEnabled:false }`（william0wang/zcode-acp `src/backend/client.ts` 113 行）。另有 `interaction/requestProviderRuntimeHeaders`、`interaction/requestPermission`、`interaction/requestUserInput` 等反向请求要处理。
- **项目列表在桌面版（host）里，不在 app-server**：`appControl/listProjects` 等 12 个方法（`packages/shared/src/app-control/contract.ts`）是 **CLI → host** 方向（参数里带 `callerSessionId` / `callId`，由 CLI tool runtime 注入），HarkTabs 作为另一个 app-server 客户端拿不到。→ 和 Antigravity 一样，手机先全部放「最近」；以后若要项目分组，只能只读桌面版自己的状态文件（要先找到它存在哪，未调研）。
- **凭据**：`~/.zcode/v2/config.json`（ZCode 桌面版写）；桥只读，绝不改。

## 2. 两条路
| | A. 复用现成 ACP 适配器 + 我们的 agy 桥 | B. 直接桥接 app-server（像 Codex 桥） |
|---|---|---|
| 做法 | `AgyBridge` 本身就是通用 ACP 客户端：把 `findAgy` / 启动参数换成社区适配器（william0wang/zcode-acp 的 `zcode-acp-server`，Node ≥ 22；或 Liang-HZ/zcode-acp，Python），手机 Antigravity 页签那套 UI 原样复用 | 新写 `pc/zcode-bridge.js`：`RpcPeer` 连 `zcode app-server --stdio`，翻译 `session/*` + `v4/command` → 我们的 turn.* / item.* / approval.* 事件 |
| 优点 | 几乎不用写新协议代码；模型 / 思考强度走 ACP configOptions（刚做的 config.set 直接能用） | 不依赖第三方；能拿到 ZCode 独有的东西（用量、steering、分叉） |
| 缺点 | 多一个第三方依赖（要用户自己装，或我们打包，版本跟不上 ZCode 时坏） | 协议没有公开文档、v4 还在变（源码里大量 deprecated 注释），维护成本高 |

**建议**：先走 A 做验证版（用户装好 `zcode-acp-server` 后，电脑设置里加一个「ZCode（通过 ACP 适配器）」开关），稳定后再评估 B。

## 3. 下一步（按顺序）
1. **探测脚本**（只读，给用户在自己电脑上跑）：找 `zcode.cjs`，起 `app-server --stdio`，回 `session/requestRuntimePreferences`，调 `session/list`，把方法名 / 返回结构脱敏后打印出来；不发消息、不改设置。
2. 验证 A：在本机环境测试 `npx zcode-acp-server` 能否被 `AgyBridge` 拉起（`initialize` → `session/list` → `session/load` → `session/prompt`），记下和 agy 的差异（权限选项 kind、configOptions、图片）。
3. 第三个页签：phone-sync 新路由 `/harktabs/zcode/*`（照 agy 的加密 / 签名 / 开关，标签分开）+ 手机 `ZcodeHub`（照 `AgyHub`）+ 列表页切换加一档。
4. 额度：ZCode 有 `v4/usage/stats`，社区适配器也有 quota API；等 2 验证完再定。
