# HarkTabs

在一个应用里同时管理多个 Hark 账号，并提供本机 Agent 统一面板、手机端加密同步与远程控制（Codex / Antigravity / ZCode）以及可控的本机 MCP 工具接入。

每个 Hark 账号都拥有完全独立的浏览器分区，登录状态、Cookie 与缓存互不影响，一键切换并实时显示各账号当日与总池剩余额度。

HarkTabs 提供两个平台版本：

| | HarkTabs PC | HarkTabs Android |
|---|---|---|
| 系统要求 | Windows 10 / 11（64 位） | Android 8.0 及以上 |
| 下载文件 | `HarkTabs-Setup-<版本>.exe`（安装版）<br>`HarkTabs-<版本>-portable.zip`（免安装版） | `HarkTabs-Android-v<版本>.apk` |
| 发布标签 | `pc-v<版本>`（HarkTabs PC v…） | `android-v<版本>`（HarkTabs Android v…） |
| 使用说明 | [pc/README.md](pc/README.md) | [android/README.md](android/README.md) |

## 下载

前往本仓库的 [Releases 页面](https://github.com/SmileElaina/HarkTabs/releases) 下载对应平台的最新版本：

- **电脑**：找最新的「HarkTabs PC v…」，推荐下载安装版 `HarkTabs-Setup-<版本>.exe`。
- **手机**：找最新的「HarkTabs Android v…」，下载 `.apk`。

## 安装与更新

**电脑（Windows）**

- 安装版无需管理员权限，可自选安装目录，会自动创建桌面与开始菜单快捷方式。
- 安装包没有商业代码签名，首次运行时 Windows SmartScreen 可能提示「Windows 已保护你的电脑」，点击「更多信息」→「仍要运行」即可。
- 更新时直接运行新版安装包即可覆盖更新，账号、登录状态与设置均保留。
- 用户数据全部保存在 `%APPDATA%\HarkTabs`，与安装目录分离，卸载重装不会误删数据（卸载时可选是否一并清理）。

**手机（Android）**

- 首次安装需在系统中允许「安装未知应用」，详见 [手机版使用说明](android/README.md#安装)。
- 更新时直接安装新版 APK 覆盖即可，**不要先卸载**（卸载会清空已登录的账号数据）。

## 主要功能

**双端共有**

- **多账号独立分区**：多 Hark 账号同时登录、一键切换；支持分组、拖动排序、自定义名称与头像
- **额度实时追踪**：直观查看每个账号今日可用额度、总池剩余与重置时间
- **任务状态提醒**：账号内任务完成、等待输入或出错时推送通知与头像角标
- **自动休眠省内存**：长时间未使用的账号页面自动休眠，不丢登录状态
- **加密同步与跨端备份**：双端通用配置备份格式；手机扫码配对即可同步账号列表、分组及可选加密登录态
- **截图无级缩放与文件即时预览**：消息里的图片支持无级放缩与平移，点击本地图片或代码文件名即可弹出原图/高亮预览
- **主题与动态壁纸**：内置多套昼夜配色、特效风格与动态壁纸主题

**电脑版特色**

- **额度总览与 Token 用量统计**：按今天 / 近 7 天 / 近 30 天 / 本月 / 自定义区间统计消耗趋势
- **本地 Agent 统一面板**：在 HarkTabs 内直接续聊并审批本机的 Codex / Antigravity / ZCode 会话
- **手机远控桥接**：配对后可从手机端查看、续聊并审批电脑上的 Codex / Antigravity / ZCode 会话（端到端加密，不修改原工具配置）
- **本机 MCP 服务与审批卡片**：支持按工作区与权限级别可控开放文件、命令、应用控制、GitHub 账号、Agent 传话、多代理协作、交接组与本地统筹中心，敏感操作由电脑/手机专属批准卡片确认
- **多工具集成**：内置多 GitHub 账号控制台与标签栏、ChatGPT 页面、内置邮箱与模板化一键注册辅助

更多细节请分别查看 [电脑版使用说明](pc/README.md)、[手机版使用说明](android/README.md) 与 [MCP 使用说明](pc/MCP_GUIDE.md)。

## 隐私与安全声明

- HarkTabs 是独立的第三方开源工具，与 Hark、OpenAI、Google、Anthropic、ZCode 等官方服务无隶属关系。
- 所有账号登录状态、Cookie 与本机配置均只保存在用户自己的设备本地；普通配置导出不包含登录态与密钥；运行日志不记录密码、Cookie 或聊天正文。
- 手机同步、手机远控和本机 MCP 均为默认关闭、按需开启的高权限能力：开启登录同步、命令执行、应用控制或远控「完全访问」前请先了解对应权限边界，切勿将配对链接或 MCP 密钥分享给他人。

## 遇到问题

- **电脑版**：设置 →「日志与清理」→ 打开日志文件夹，提交 Issue 时附上 `harktabs.log`（确认无敏感信息）。
- **手机版**：设置 → 关于 → 开启调试模式后，可在「调试」页查看状态检测日志。

## 开源许可

本项目基于 [MIT License](LICENSE) 开源。内置字体的许可说明见 `pc/fonts/字体许可.txt` 与 `android/app/src/main/assets/fonts/LICENSE-fonts.txt`。

---

开发、构建与发布说明见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
