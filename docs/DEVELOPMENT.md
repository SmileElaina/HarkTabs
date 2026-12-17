# 开发与发布

面向维护者。使用说明见 [README](../README.md)、[pc/README.md](../pc/README.md)、[android/README.md](../android/README.md)。

## 目录

- `pc/`：HarkTabs PC，Electron，Windows 64 位。
- `android/`：HarkTabs Android，Kotlin + WebView，最低 Android 8.0。
- `AGENTS.md`：给开发代理的约定（版本号、两种分组）。

## 版本与发布命名

两端各自编号，命名统一：

| | PC | Android |
|---|---|---|
| 版本来源 | `pc/package.json` 的 `version` | `android/app/build.gradle*` 的 `versionName` / `versionCode` |
| 标签 | `pc-v<版本>` | `android-v<版本>` |
| 发布名称 | HarkTabs PC v<版本> | HarkTabs Android v<版本> |
| 附件 | `HarkTabs-Setup-<版本>.exe`、`HarkTabs-<版本>-portable.zip` | `HarkTabs-Android-v<版本>.apk` |
| 发布说明 | `pc/RELEASE_NOTES.md` | `android/RELEASE_NOTES.md` |

- 版本号由用户决定，没有确认不改版本号、不发布。
- 每次发版都要更新对应端的 `RELEASE_NOTES.md`，否则发布说明会沿用上一版。
- 发布附件不能用中文文件名。

## 自动构建

推送到 `main` 时：

- 改动 `android/**` → `Build APK`（ubuntu）：构建并发布 `android-v<versionName>`（设为 Latest）。只改 `android.yml` 本身不会自动构建。
- 改动 `pc/**` 或 `pc.yml` → `Build PC`（windows）：用 electron-builder 打包安装器和免安装 zip，发布 `pc-v<版本>`（不设为 Latest）。

已存在的同名发布不会重建，只会覆盖上传同名文件，所以：

- 发新版前先改版本号；
- **只改文档的提交，标题里加 `[skip ci]`**，避免把已发布版本的附件重新打包覆盖；
- 不要对已发布的版本手动运行 `android.yml`。

## 本地构建

- PC：`cd pc && npm install && npm test`，打包用 `npm run dist`（需要 Windows）。
  - 国内网络环境如需加速，可临时指定镜像环境变量（例如 `NPM_CONFIG_REGISTRY=https://registry.npmmirror.com`、`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`），仓库本身不硬编码区域镜像。
- Android：安装 JDK 17 和 Android SDK 后运行 `./gradlew testDebugUnitTest assembleDebug`（本地未配置发布证书时自动使用 Gradle 默认本机 debug 签名）。
  - 正式发布签名由 GitHub Actions Secrets 注入，**证书私钥绝不提交进仓库**。在仓库 Settings → Secrets and variables → Actions 中配置以下 4 个 Secret 后，`Build APK` 会自动签出正式 Release APK：
    - `ANDROID_KEYSTORE_BASE64`：Release Keystore 文件的 Base64 编码
    - `ANDROID_KEYSTORE_PASSWORD`：Keystore 密码
    - `ANDROID_KEY_ALIAS`：密钥别名
    - `ANDROID_KEY_PASSWORD`：密钥密码

## 数据位置约定

PC 用户数据一律放在 `%APPDATA%\HarkTabs`，绝不能放在安装目录：更新时旧卸载程序会清空整个安装目录。HarkMCP 的密钥和日志在 `%APPDATA%\HarkTabs\HarkMCP`。

## Android 任务状态检测



- **主信号（v0.4.4）**：每个活着的账号页面里注入一段常开的小脚本，自己请求 `GET /api/conversations/status`（带 Cookie，同源），返回 `{statuses:{对话id: 值}}`。实测：账号在跑任务时里面有一条，空闲时是空的 `{}`。Hark 页面自己只在 /project 页才轮询它，所以 HarkTabs 自己轮询：当前前台账号每 8 秒、后台账号每 15 秒；出错/401 退到 60 秒；本机每 5 秒“敲一下”页面，避免后台页面定时器被浏览器限流。看到 `SSE /api/user/events` 的 `message` 事件或 `/api/messages/send` 的响应后，1 秒防抖立即再查。页面 pagehide / 休眠时停止。
- **解读**：值是字符串就直接用；是对象就先看 needsInput / awaitingInput 这类为 true 的布尔，再取 status / state / phase / kind / type 第一个有值的字段，再看 running / active 布尔。含 input / ask / await / wait / question / approval / confirm / needs → **待输入**；含 error / fail / abort / cancel / crash / timeout → **异常**；正好是 done / completed / finished / idle / success 等 → 已结束；其它（running / pending / queued / 未知）→ **进行中**。账号状态取最高：待输入 > 异常 > 进行中。
- **提醒**：对话从列表消失且之前是进行中 → **完成**（绿 ✓、通知、未读）；新出现的待输入/异常每个（对话, 状态）只提醒一次；页面加载后第一次查到的条目只显示、不提醒。正在看的账号不提醒。
- **日志**：状态检测日志里记每次变化：对话 id 只留前 6 位，加上接口原始值（字符串，或对象里 ≤24 字的短字段，不含长文字）。接口记录（诊断）里 `/api/conversations/status` 会多展开一层，记下 statuses 里的值。
- 页面上的“需要输入”标签仍作为额外的待输入提示；停止按钮 / 运行中标签规则不再参与判断（Hark 没有停止按钮），只留在“当前检测快照”里。点通知/角标只切到对应账号（对话链接格式未确认，暂不直接打开对话）。

### 旧方案（已弃用）（v0.4.2 / v0.4.3）

每个账号页面里注入一段只读脚本（只在顶层页面运行、装一次；文档起始注入 + 页面加载完/单页切换地址时补注入，重复执行会直接跳过）：

- **进行中**（v0.4.2 收紧，只认两条规则）：① 输入框（composer，取页面最下方可见的 textarea / contenteditable / textbox，所在 form 或往上 5 层）里有一个**可见且可点**的按钮，其 aria-label / title / 文字正好是“停止 / 停止生成 / 停止回答 / 取消生成 / Stop / Stop generating …”（不区分大小写）；② 项目列表里文字正好是“运行中 / 进行中 / 正在运行 / Working / Running”的**小药丸标签**（高 ≤36、宽 ≤180，有底色/圆角/边框，排除按钮、Tab、菜单）。可见 = offsetParent 不为空（或 position:fixed）且尺寸非零、不是 visibility:hidden。连续 2.5 秒有信号才算进入，连续 4 秒没信号才算结束；页面加载后前 6 秒不判断。v0.4.1 的“长时间对话/流式请求”“EventSource”“aria-busy”“加载/typing 指示器”规则在 Hark 上一直成立，导致所有账号永远转圈，已全部删除。
- 设置 → 任务通知 → **进行中检测**（默认开）：关掉后不再显示转圈，也不会自动判断“完成”；待输入/异常不受影响。
- **待输入**：可见的短文本“需要输入 / 等待输入 / Needs input / Needs your input …”（Hark 项目列表里的橙色小标签）的个数变多。上次看到的个数存在本机，重开 App 不会对同一批重复提醒。
- **异常**：可见的、文字正好是“失败 / 出错 / Failed / Error …”的短标签，相对脚本启动时新增的个数。
- **完成**：从进行中回到空闲（运行至少 4 秒），且 20 秒内网页自己没发过通知/标题信号。
- 每 2 秒检查一次（页面不可见时 5 秒），**只在状态变化时**发给本机；原来的“接住网页通知 + 标题变化”仍然保留作为补充。
- **接口记录（诊断，v0.4.3）**：设置 → 调试 → 接口记录（诊断）（先在 设置 → 关于 打开调试模式），默认关，开关和记录只存本机、不进备份。实测 Hark 跑任务时页面上没有停止按钮或“运行中”文字，所以先记录 Hark 页面自己的 fetch / XHR / EventSource / WebSocket 请求，找出能反映任务状态的接口。每条记：时间、方法、路径（去掉查询参数；uuid、≥16 位含数字的 id、≥16 位十六进制、≥6 位数字换成 `:id`）、状态码、耗时、content-type、发起时所在页面；JSON 只记键结构（顶层 + 一层嵌套，数组取第一个元素，最多 40 个键）和 status/state/phase/kind/type 字段的值（≤24 字）以及 running/active/busy/done 类布尔值；SSE/流式/WebSocket 记事件名（最多 20 种）、次数和每种事件的数据结构/状态值（WebSocket 前 20 条记结构，之后只计数和补充状态值）。**不记**消息文字、请求体、请求头、Cookie、令牌。同一“方法+路径+状态码”合并计数，每账号最多 300 行。“接口记录”页面可复制全部、分享、清空。关掉时不注入，已打开页面里的包装层直接透传。
- 设置 → 任务通知 → **状态检测日志** 可以看到每个账号最近 30 条记录（含“检测脚本已运行”），并能用“测试角标”“测试通知”排查。每次状态变化都会记下命中的规则和元素摘要（标签名 + aria-label/文字，最多 60 字）；“当前检测快照”会把当前页面路径、当前账号输入框附近的按钮和“运行中”类标签、以及 role=status / aria-live / aria-busy 提示区域（v0.4.3 起，最多 10 行）写进日志，截图反馈即可调规则。


## Android 早期版本记录（v0.5.2 及以前）

- **v0.5.2**：注册时邮件验证链接可在 HarkTabs 当前账号打开：长按复制链接后回到 HarkTabs 会提示，或长按账号 → 粘贴链接打开（非 hark.com 链接先确认）；可选出现在 hark.com 链接的「打开方式」里。
- **v0.5.1**：移除手机版 ChatGPT 页面（底栏气泡按钮、抽屉入口、设置项都去掉），底栏空间还给账号；首次启动时悄悄清掉旧的 ChatGPT 登录数据。
- **v0.4.5**：仓库改名为 HarkTabs（安卓和电脑版共用），应用内更新改为列出最近 20 个发布、只挑标签以 v+数字开头且带 APK 的最新版本，不会被电脑版发布（pc-v*）干扰。其他功能不变。
- **v0.4.4**：任务状态改为读 Hark 的状态接口 /api/conversations/status（前台 8 秒/后台 15 秒轮询，推送或发送后立即查）：有对话 = 进行中，消失 = 完成，input/ask/wait 类 = 待输入，error/fail 类 = 异常；状态检测日志记原始值；接口记录多记一层 statuses 取值；去掉停止按钮/运行中标签判断。
- **v0.4.3**（诊断版）：新增“接口记录（诊断）”开关和记录页（只记请求路径/状态码/JSON 结构和 status 类取值、SSE/WebSocket 事件名，可复制/分享/清空），用来找出能反映任务状态的 Hark 接口；检测快照增加页面路径和 role=status/aria-live 区域。
- **v0.4.2**：修复所有活跃账号永远显示“进行中”转圈的误报（删掉长请求/EventSource/aria-busy/加载指示器规则，只认输入框旁可见的“停止”按钮或“运行中”小标签）；日志记录命中规则和元素摘要；新增“当前检测快照”按钮和“进行中检测”开关。
- **v0.4.1**：修复状态点不亮（改为直接检测页面：停止按钮/指示器/流式请求/“需要输入”标签）；头像右上角改为状态图标（转圈进行中、橙三角待输入、红 ✕ 异常、绿 ✓ 完成）；状态检测日志与测试角标；最多同时保持页面数可选到 12。
- **v0.4.0**：应用内更新（GitHub 只读令牌，自动/手动检查、下载并调起安装器）；按账号的任务通知（完成/待输入/异常，点通知切到该账号）；头像右上角未读状态点、左上角 📌 常驻标记；可选后台保活前台服务。
- **v0.3.0**：侧边栏账号多时按钮不再被挤出（列表中间滚动、按钮固定底部）；常驻账号（启动即加载、不占页面数量、可单独设闲置休眠）；长按“立即休眠”。
- **v0.2.1**：侧边栏改为百分比为主（今日可用 %、池剩 % · 更新时间），名字独占一行；底栏池用尽显示“限额”。
- **v0.2.0**：更清楚的额度显示（今日可用 = 日剩余与池剩余取小，池用尽/今日用完单独提示，更新时间不再被截断）；标记账号不可用；GitHub 页面与快捷菜单；导出/导入账号配置；设置里显示版本和更新说明。
- **v0.1.0**：首个版本。
