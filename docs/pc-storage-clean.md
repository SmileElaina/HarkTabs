# PC 端存储与清理

设置 →「存储与清理」。纯逻辑在 `pc/storage-clean.js`（单测 `pc/test/storage-clean.test.js`），主进程接口是 `ipcMain.handle('storage')`（只接受设置页调用）。

## HarkTabs 写数据的位置（读代码盘点）

userData = `%APPDATA%\HarkTabs`（预览 / 注册试制 / 协作试制版分别是 `HarkTabs-Preview`、`HarkTabs-Registration-Test`、`HarkTabs-Collaboration-Preview`）。

| 位置 | 内容 | 归类 |
|---|---|---|
| `config.json`、`data.json` | 设置；额度 / 历史记录 | 不清理 |
| `brain.json`、`brain.json.bak`、`brain.json.tmp` | 协作连接与任务 | 不清理（超过 1 小时的 `.tmp` 算残留） |
| `handoff.json`、`handoffs\` | 交接组（无工作区时的交接文件） | 不清理 |
| `phone-sync.json` | 手机配对密钥（加密） | 不清理 |
| `model-secrets.json`、`quota-auth.json` | 模型密钥、额度接口凭据（加密） | 不清理 |
| 一键注册的 json、`.bak`、`.new` | 注册模板与记录 | 不清理（超过 1 小时的 `.new` 算残留） |
| `avatars\` | 账号头像 | 不清理 |
| `HarkMCP\`（`config.json` + `logs\`） | 自带 HarkMCP 的密钥和日志 | 密钥不清理；`logs` 按天清理 |
| `logs\`（`harktabs.log`、`.old`、`chatgpt-nav.json`） | 运行日志 | 保留最近 7 天和正在写的 |
| `running.lock` | 运行标记 | 不清理 |
| `Partitions\<id>` | 每个账号的登录（Cookies、Local Storage、IndexedDB…）和缓存；id = Hark 账号 `a…`/`reg-…`、`chatgpt`、`github`、`github-N`、`mail-N` | 登录不清理；缓存可清；不在配置里的 = 孤儿 |
| `Cache`、`Code Cache`、`GPUCache`、`DawnCache`、`GrShaderCache`、`ShaderCache`、`blob_storage`、`Service Worker\CacheStorage、ScriptCache`（根目录和各分区里） | Chromium 缓存 | 缓存 |
| `Local State`、`Preferences`、`Network\`、`Local Storage\` 等（根目录） | 程序自身页面的 Chromium 数据 | 不清理 |
| `Crashpad\reports、completed、pending、new、attachments` | 崩溃转储 | 崩溃报告 |
| `%LOCALAPPDATA%\hark-tabs-updater` | electron-builder / electron-updater 可能留下的更新缓存（本程序目前没有自动更新，一般不存在） | 临时 / 安装包 |
| `%USERPROFILE%\Downloads` | 程序内下载的文件 | 只清理比当前版本旧的 `HarkTabs-Setup-x.y.z.exe` / `HarkTabs-x.y.z-portable.zip` |
| `%APPDATA%\hark-tabs` | v2 以前的旧数据目录 | 旧的「清理旧版本残留」处理 |
| `%APPDATA%\Microsoft\Windows\Start Menu\Programs\HarkTabs.lnk` | 免安装版手动创建的开始菜单快捷方式 | 不清理 |
| 工作区里的 `.harktabs\handoffs` | 用户项目里的交接文件 | 不碰（用户项目） |
| 安装目录（默认 `%LOCALAPPDATA%\Programs\HarkTabs`，可改） | 程序本身 | 卸载程序负责 |

## 安全规则

- 删除前 `realpath` 后再用 `checkTarget` 校验：必须严格在 userData / 更新缓存目录里（不能是根本身）；下载文件夹只放行旧版安装包文件。
- 永远拒绝 `~/.codex`、`~/.gemini`、`~/.antigravity`、`~/.zcode`、`%APPDATA%` / `%LOCALAPPDATA%` 下的 Antigravity、ZCode、Code、Cursor、Google、Microsoft 等，以及它们的上级目录。
- `removeTree` 不跟随符号链接 / 目录联接；被占用的文件跳过并记数，不中断。
- 正在运行的会话用 `session.clearCache()` / `clearCodeCaches()` / `clearStorageData({ storages: ['cachestorage','shadercache'] })`，不直接删正在用的文件；只有 GPU 着色器缓存目录直接删（占用就跳过）。
- 孤儿分区：不在配置里、没有页面在用（`session.storagePath`）、不是正在注册的账号、10 分钟内没改过。

## 卸载

- `nsis.deleteAppDataOnUninstall` 保持 `false`（它不问就删，容易误删）。
- `build/installer.nsh` 的 `customUnInstall` → `build/uninstall-data.nsh`（UTF-8 带 BOM，放中文）：非更新卸载时弹「是否同时删除 HarkTabs 的所有数据（账号登录、设置）？」，默认「否」，静默卸载按「否」；选「是」删除 `%APPDATA%\HarkTabs`、`%APPDATA%\hark-tabs`、`%LOCALAPPDATA%\hark-tabs-updater`。命令行带 `--delete-app-data` 时不再问。
- 免安装版：设置里「彻底删除所有数据」，两次确认后退出，由独立 PowerShell 等程序退出再 `rmdir /s /q`（不跟随目录联接，删不掉重试 10 次）。
