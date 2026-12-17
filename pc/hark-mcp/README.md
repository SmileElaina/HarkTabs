# 电脑 MCP

这是 HarkTabs 管理的电脑工具服务。现有用户在「MCP 服务 → 电脑 MCP → 密钥管理」中启用管理即可；升级会备份原脚本，保留原配置与旧密钥。首次升级需要重启电脑 MCP，之后修改密钥无需重启。

每个 Hark 账号可以有独立密钥，支持改名、关联账号、停用、恢复、轮换与撤销。新密钥只在创建或轮换时显示一次，配置文件保存 SHA-256 散列。旧明文密钥继续兼容，首次编辑时转换为散列。关联账号是本机管理记录，不会自动识别调用者在云端登录的 Hark 身份。

访问级别（每把密钥）：

- **只读**：列出工作区和目录、读取和搜索文件。
- **读写**：增加新建、修改、移动和删除文件（删除会移到回收站）。
- **完整访问**：增加运行命令与后台程序管理、应用控制。

工作区（「本地连接 → 工作区」，所有密钥共用）：可以添加多个文件夹，每个设为「只读」或「可读写」。所有文件工具只在工作区内工作：先解析真实路径（跟随符号链接 / 目录联接后再检查），Windows 路径不区分大小写；`..`、链接、联接逃出工作区，以及备用数据流（`file:stream`）、设备路径（`\\?\`、`NUL` 等）一律拒绝。嵌套工作区按最内层的设置。写入硬链接文件会被拒绝。HarkMCP 数据目录、脚本目录、HarkTabs 数据和安装目录永远不能通过文件工具访问。旧版只有 `roots`（可读写），首次读取时按可读写工作区迁移，修改后同时写回 `roots`。

文件访问范围（「本地连接 → 文件访问范围」，保存在 config.json 的 `file_access`，所有密钥共用）：

- `restricted`（受限）：上面的工作区规则，文件工具只在工作区内。
- `sandbox`（沙箱模式，新安装默认；旧配置在 HarkTabs 升级时迁移一次并提示，可改回受限）：查看类工具（列目录、读文件、按名称找、搜索内容、文件信息）可以读取整个磁盘；写入 / 新建 / 修改 / 新建文件夹 / 移动 / 删除在可读写工作区内照旧，在工作区外或只读工作区里会弹出确认框（拒绝（默认）/ 允许一次 / 允许并加入工作区；移动同时检查源和目标，一个框）。2 分钟无人回应或 HarkTabs 不在 = 拒绝。
- `full`（完全访问）：整个磁盘读写，不弹窗。
- 缺省或无效值按 `restricted` 处理（旧脚本、手改配置不会被悄悄放宽）。
- **永久禁止列表（三种模式都生效，不能放开）**：HarkMCP 数据目录（密钥、日志）、脚本目录、HarkTabs 数据和安装目录（含各账号的分区、Cookie、Local Storage）、浏览器用户数据（Chrome / Edge / Brave / Chromium / Vivaldi / Yandex / Opera / Firefox / Thunderbird / QQ 浏览器 / 360 / 搜狗）、Windows 凭据（`Microsoft\Credentials`、`Protect`、`Crypto`、`Vault`、`TokenBroker`、`System32\config`）、用户目录下的 `.ssh` `.gnupg` `.aws` `.azure` `.kube` `.docker` `.cloudflared` `.git-credentials` `.npmrc` `.pypirc` `.netrc` `.config\gh`、`%APPDATA%\GitHub CLI`、`gcloud`；任何位置名为 `.git-credentials` `.netrc` `.pypirc` `Login Data` `Cookies` `Web Data` `Local State` `logins.json` `key4.db` 等的文件。路径先按原样（解析 `..` 后）检查，再按真实路径（跟随链接 / 联接）检查，链接进这些位置或这些位置本身是链接都会被拒绝。写入 / 删除 / 移动包含它们的上级文件夹也会被拒绝。
- 其他保护：工作区外的硬链接文件不读取；Windows 目录里不能写；磁盘根目录、网络共享根、用户文件夹、`C:\Users`、`Program Files` 不能被整体移动或删除；删除一律进回收站。工作区外的每次写入（怎么被允许、操作、路径）追加到 `logs/commands.log`。

应用控制（「本地连接 → 应用控制」，默认关闭，需要完整访问密钥）：`list_windows`、`focus_window`、`screenshot_window`（返回 PNG 图片）、`read_window_text`（Windows UI Automation）、`type_text`（SendInput Unicode，中文可用，不占用剪贴板；换行默认 Shift+Enter）、`send_keys`（如 `ctrl+shift+p`；Win 键、Alt+Tab、Ctrl+Esc 等不发送）。每个工具单独开关；只有 `app_control.apps` 名单里的程序（按 exe 文件名）能被操作，HarkTabs 自己（进程号和程序路径）、确认框、终端 / Shell、注册表、凭据界面等永远不能。可选 `confirm_input`（每次输入前确认，默认关）。用 Windows PowerShell + user32 / UIAutomationClient 实现，脚本写在数据目录 `appctl\`，每次调用都有超时（20–60 秒），输入前确认目标窗口在前台，切走就停止。

GitHub 账号（「本地连接 → 工具 → GitHub 账号」，默认全关）：`github_list_accounts`、`github_open_url`、`github_read_page`、`github_list_invitations`（需要「查看文件」及以上）、`github_respond_invitation`（需要「查看、修改文件和运行命令」，每次在电脑上弹 HarkTabs 确认框）。脚本只做参数校验，把请求经本机确认通道的 `POST /github`（`HARKMCP_GITHUB_URL`，与确认框同一个 127.0.0.1 随机端口和令牌）交给 HarkTabs；HarkTabs 再检查一次密钥权限和工具开关，在对应 GitHub 账号的分区（`persist:github`、`persist:github-N`）里打开 https://github.com 页面完成操作。Cookie 和令牌不离开 HarkTabs。

```json
"file_access": "restricted | sandbox | full",
"app_control": { "apps": ["antigravity.exe"], "confirm_input": false }
```

工具开关（「本地连接 → 工具」）：每个工具可单独开关。文件工具默认开启；运行命令和后台程序默认关闭。开启后（默认授权方式「每次确认」），`run_command`、`start_process`、`send_input` 每次调用都会在电脑上弹出确认框（显示连接、工作目录和完整命令），点「允许」才执行；2 分钟无人回应、HarkTabs 未运行或确认通道不可用时一律拒绝。命令的工作目录必须在可读写工作区内，有超时（最长 1800 秒，超时结束整棵进程树）和输出上限（60,000 字符）。

运行命令的授权（「本地连接 → 工具 → 运行命令的授权」，保存在 config.json 的 `commands`，缺省 = 每次确认、没有规则，修改后下一次调用生效）：

```json
"commands": { "approval": "ask | rules | all",
              "rules": [{ "program": "git", "args": ["status"], "workspace": "D:\\Code 或 *" }] }
```

- `ask`（每次确认）：上面的逐次确认。
- `rules`（按规则放行）：`run_command` / `start_process` 的命令先按 PowerShell 或 cmd 的引号规则拆成参数；第一个参数（程序名）去掉 `.exe/.cmd/.bat/.com`、在 Windows 上不区分大小写后等于规则的 `program`，且后面的参数以规则的 `args` 开头（逐个完全相等，区分大小写），工作目录所属的可读写工作区等于规则的 `workspace`（或规则为 `*`），就直接运行，不弹窗。其余情况照常弹窗。`send_input` 总是弹窗。确认框在这个模式下多一个「允许并记住」，规则由 HarkTabs 按命令重新解析得出（程序 + 全部参数 + 所在工作区）。
- `all`（全部放行）：不弹窗。
- 不会被规则放行（一定弹窗）的命令：含 `&` `|` `;` `<` `>` `` ` `` `$` `%` `(` `)` `{` `}` `^` `!`（即 `&&`、`||`、管道、重定向、`$(...)`、`$env:`、`%VAR%`、`!VAR!`、转义、子表达式）、换行、控制字符或看不见的 Unicode 字符、弯引号、引号不成对或有歧义（`""` 连写、`\"`）、PowerShell 里以 `@` / `#` 开头的参数；程序名带路径（`C:\x\git.exe`、`.\git`）；工作目录里有同名文件（`git.bat` 等，cmd 会优先运行它）。按规则运行时还会设置 `NoDefaultCurrentDirectoryInExePath=1`。cmd、powershell、pwsh、wsl、bash、iex、Start-Process 等能运行任意命令的程序写进规则也会被忽略。
- 三种模式下工具开关、权限级别、可读写工作区、超时、输出上限都照常生效。每条实际运行的命令（怎么被允许、连接、目录、命令）追加记录到数据目录的 `logs/commands.log`（超过 1 MB 轮换一次）。

确认后的命令以当前 Windows 用户运行，具有该用户的系统权限；它不是隔离环境。任务取消或撤销密钥不会撤回已发生的文件修改，也不保证停止已经启动的命令。

现有公网入口 `/mcp` 提供电脑工具；`/collaboration/mcp` 转发到 HarkTabs 的本机协作服务，可复用同一 Cloudflare 隧道和域名。各账号是否拥有协作入口，由 HarkTabs 管理的密钥关联决定。内部协作凭据不会返回给外部调用者。

开发检查：

```powershell
node --test pc/test/mcp-access.test.js
py -m pip install -r pc/hark-mcp/requirements.txt
py pc/test/mcp-access-http.py
py pc/test/harkmcp-workspaces.py
py pc/test/harkmcp-sandbox.py
```

HTTP 检查只使用临时目录和临时本机端口，不读取真实密钥，也不派遣 Hark 任务。

本地统筹中心（「本地连接 → 连接设置 → 连接角色」）：每把密钥的 `role` 为 `normal`（默认）或 `hub`。`hub_*` 工具（`hub_task_list`、`hub_task_get`、`hub_task_create`、`hub_task_update`、`hub_lock`、`hub_worktree_create`、`hub_worktree_remove`、`hub_pump`、`hub_commit`、`hub_quota`、`hub_run`、`hub_audit`）只在 `hub` 密钥的 tools/list 里出现，其他密钥调用也会被拒绝；`hub_board`（只读看板）所有「查看文件」及以上的密钥都能用。脚本只做参数校验和角色检查，把请求经本机确认通道的 `POST /dispatch`（`HARKMCP_DISPATCH_URL`，与确认框同一个 127.0.0.1 随机端口和令牌）交给 HarkTabs；HarkTabs 按配置文件重新检查密钥的启用状态和角色、协调者锁（绑定密钥 id 和指纹，轮换 / 吊销后作废），在 `%APPDATA%\HarkTabs\dispatch` 读写调控库，worktree 创建 / 删除、网关提交和派一轮任务（`hub_run` start、自动续跑）前弹批准卡片（同一套信任期，只认统筹密钥绑定的账号；派工卡片显示执行者、任务、worktree、是否续跑、提示开头约 300 字，被拒绝的回合标「已拒绝」不运行）。统筹 Hark 账号额度低于门槛时 `hub_task_create` / `hub_worktree_create` / `hub_run` start 会被拒绝（读不到额度不阻塞）。`hub_run` 的 Claude Code 回合由 HarkTabs 经 SSH 在 VM 的计划任务里运行（不在宿主机运行 claude），`/dispatch` 请求体上限 96KB（提示最多 20000 字）。`hub` 密钥不能同时带协作入口，也不能是只用于协作的密钥。

```json
"keys": { "<id>": { "name": "统筹连接", "permission": "full", "role": "hub", "hash": "…" } }
```
