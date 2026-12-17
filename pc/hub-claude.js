'use strict';
// 本地统筹中心 · Claude Code 执行器（Hyper-V VM 内运行，宿主机绝不本地运行 claude：宿主机 IP 不能用于 Claude）。
//
// 通道：宿主机 ssh.exe（密钥登录、BatchMode、专用 known_hosts、严格校验主机密钥）→ VM。VM 远端默认 shell 是 PowerShell，
//  远端命令一律写成 `powershell -NoProfile -NonInteractive -EncodedCommand <UTF-16LE base64>`，不加外层双引号（会被当字符串回显）。
//  较大的内容（提示、运行脚本）经 SSH 的标准输入以 JSON + base64 传过去，不放在命令行里（命令行有长度上限）。
//
// 为什么要计划任务：VM 里 SSH 密钥登录的会话没有网络盘凭据，看不到 W:（宿主机共享的 worktrees 网络盘）。
//  所以每次运行：SSH 把运行脚本写到 VM 的 <vmRunRoot>\<运行 ID>\（默认 C:\HarkTabsVM\hub-runs），
//  注册一个 LogonType Interactive 的计划任务（只在已登录用户的会话里跑、隐藏窗口），Start-ScheduledTask 触发；
//  输出（stream-json 逐行）写 VM 本地 out.jsonl，宿主机经 SSH 按字节偏移增量读取、逐行解析。
//  运行目录里：prompt.txt（UTF-8 提示）、run.ps1（隐藏窗口的外壳：写 started.txt、检查 worktree、调 run.cmd、写 exit.txt）、
//  run.cmd（cd /d W:\<任务短名> → call claude -p --output-format stream-json --verbose [--resume <会话>] < prompt.txt > out.jsonl 2> err.txt）。
//  提示经文件重定向进标准输入，不经过任何命令行引号处理；run.cmd 只含校验过的 ASCII 片段。
//
// 代理：HTTPS_PROXY 等来自 VM %USERPROFILE%\.claude\settings.json 的 env。运行前经 SSH 只检查这个键「存在且非空」，
//  远端只回 ok / missing-file / bad-json / missing-env，不打印、不读写它的值，也不碰文件里的其它内容。缺失就拒绝运行。
// 出口 IP 检查（egressCheck，默认开）：每次运行前经 SSH 让 VM 用 settings.json 里的代理（curl.exe -x，值只在 VM 内用、不回传）
//  请求 egressCheckUrl（默认 https://ipinfo.io/json），只回传 IP 和国家，与 expectedEgressIps 比对：
//  在列表里才运行；不在列表 → 拒绝；列表为空 → 不运行，由统筹中心弹卡片「确认并记住此 IP」；代理不通 / 请求失败 → 拒绝，绝不回落直连。
//
// Claude 只改文件，不 commit / push（提示末尾附规则 + 默认 --disallowedTools 禁 13 种 git 写操作（add/commit/push/checkout/switch/reset/stash/merge/rebase/branch/worktree/tag/clean））；回合结束后由统筹中心按回执与网关流程处理。
const { spawn } = require('node:child_process');
const fs = require('node:fs');

const SAFE_PATH = /^[A-Za-z]:\\(?:[A-Za-z0-9_.-]+\\)*[A-Za-z0-9_.-]*$/; // 不带空格、引号、% 等：可以原样写进 run.cmd
const HOST = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}|[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*)$/;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION = /^[A-Za-z0-9-]{8,80}$/;
const RUN_ID = /^[A-Za-z0-9-]{1,80}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const ARG = /^[A-Za-z0-9_:\-.()*,=/@ ]{1,200}$/; // 写进 run.cmd 的额外参数：不许 % ^ & | < > " 等批处理元字符
const CMD = /^(?:[A-Za-z0-9_.-]+|[A-Za-z]:\\(?:[A-Za-z0-9_.-]+\\)*[A-Za-z0-9_.-]+)$/;
const MODEL = /^[A-Za-z0-9._:\[\]-]{1,80}$/;
const PERMISSION_MODES = ['', 'default', 'acceptEdits', 'plan', 'bypassPermissions'];
const MAX_PROMPT = 20000;
const EGRESS_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~\/?=&%+-]*)?$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6 = /^(?=.*:)[0-9a-f:.]{2,45}$/;
const normIp = x => String(x ?? '').trim().toLowerCase();
const isIp = x => IPV4.test(x) || (IPV6.test(x) && x.split('::').length <= 2);
const EGRESS_FRESH_MS = 2 * 60000; // 确认卡片前查过的结果，2 分钟内开始运行就不再查一次

function defaults() {
  return {
    transport: 'ssh-vm', enabled: false, vmName: 'win10',
    // VM 地址：Default Switch 的 IP 重启会变。留空时可配置 hostInfoFile（从 vm-ssh-info.txt 取第一个 IPv4）
    host: '', hostInfoFile: '', user: '',
    ssh: 'ssh.exe', sshKey: '%USERPROFILE%\\.ssh\\harktabs_vm', knownHosts: '%USERPROFILE%\\.ssh\\known_hosts_harktabs_vm', connectTimeoutSec: 10,
    // VM 内：运行目录（脚本 + 输出都在 VM 本地盘）、worktree 盘符（交互会话里映射的 W:）、计划任务文件夹
    vmRunRoot: 'C:\\HarkTabsVM\\hub-runs', worktreeRoot: 'W:\\', taskFolder: '\\HarkTabs\\', maxRunHours: 6,
    // 默认用 VM PATH 里的 claude，也可配置为不含空格的完整包装脚本路径（如 C:\HarkTabsVM\bin\claude.cmd）
    command: 'claude', model: '', permissionMode: 'acceptEdits', disallowedTools: ['Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git push:*)', 'Bash(git checkout:*)', 'Bash(git switch:*)', 'Bash(git reset:*)', 'Bash(git stash:*)', 'Bash(git merge:*)', 'Bash(git rebase:*)', 'Bash(git branch:*)', 'Bash(git worktree:*)', 'Bash(git tag:*)', 'Bash(git clean:*)'], extraArgs: [],
    resumeFlag: '--resume',
    // 只记录「需要存在」，不保存值
    proxyEnv: 'HTTPS_PROXY', requireProxy: true,
    // 出口 IP 检查：expectedEgressIps 是允许的出口 IP（精确匹配）；空列表 = 还没记住，不运行
    egressCheck: true, egressCheckUrl: 'https://ipinfo.io/json', egressTimeoutSec: 6, expectedEgressIps: [],
    pollSec: 15, startTimeoutSec: 180,
    // 解析「resets 3pm」这类没有日期的重置时间用 VM 的时区（VM 时钟显示美东）；解析不了时按 fallbackWaitMin 估
    vmTimeZone: 'America/New_York', fallbackWaitMin: 60,
    promptFooter: '\n\n---\n统筹中心规则：只修改工作区里的文件；不要运行 git commit / git push / git reset / git rebase 等任何改动 Git 历史或远端的命令；提交由统筹中心处理。结束时按回执模板说明改了哪些文件、做了哪些检查，并写明「已停写」。'
  };
}

function expandEnv(s, env = process.env) {
  return String(s ?? '').replace(/%([A-Za-z0-9_]+)%/g, (m, k) => {
    const hit = Object.keys(env).find(x => x.toLowerCase() === k.toLowerCase());
    return hit ? env[hit] : m;
  });
}
// 从 vm-ssh-info.txt 之类的文字里找 VM 地址：取第一个不是 127.x / 169.254.x 的 IPv4
function parseHostInfo(text) {
  for (const m of String(text || '').matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
    const ip = m[1];
    if (!HOST.test(ip) || /^(127|169\.254|0)\./.test(ip) || ip.startsWith('255.')) continue;
    return ip;
  }
  return '';
}

// 配置检查：任何一项不合格就拒绝运行（这些值会进 SSH 参数或 VM 上的脚本）
function settings(config) {
  const c = { ...defaults(), ...(config?.executors?.claude || {}) };
  const bad = what => { throw Error('Claude Code 执行器配置不对：' + what); };
  if (c.transport !== 'ssh-vm') bad('transport 只能是 ssh-vm（绝不在宿主机本地运行 claude）');
  if (c.host && !HOST.test(String(c.host))) bad('host');
  if (!USER.test(String(c.user || ''))) bad('user');
  if (!SAFE_PATH.test(String(c.vmRunRoot || '')) || !/\\[A-Za-z0-9_.-]+$/.test(c.vmRunRoot)) bad('vmRunRoot（VM 本地目录，不能有空格）');
  if (!/^[A-Za-z]:\\$/.test(String(c.worktreeRoot || '')) && !SAFE_PATH.test(String(c.worktreeRoot || ''))) bad('worktreeRoot');
  if (!/^\\(?:[A-Za-z0-9_-]+\\)+$/.test(String(c.taskFolder || ''))) bad('taskFolder（例如 \\HarkTabs\\）');
  if (!CMD.test(String(c.command || ''))) bad('command（claude 或不含空格的完整路径）');
  if (c.model && !MODEL.test(String(c.model))) bad('model');
  if (!PERMISSION_MODES.includes(c.permissionMode || '')) bad('permissionMode');
  for (const a of [...(c.disallowedTools || []), ...(c.extraArgs || [])]) if (typeof a !== 'string' || !ARG.test(a)) bad('disallowedTools / extraArgs 里有不允许的字符：' + String(a).slice(0, 40));
  if (!/^--[a-z-]+$/.test(String(c.resumeFlag || ''))) bad('resumeFlag');
  if (c.requireProxy !== false && !ENV_NAME.test(String(c.proxyEnv || ''))) bad('proxyEnv');
  if (!EGRESS_URL.test(String(c.egressCheckUrl || ''))) bad('egressCheckUrl（https:// 开头，不含空格和引号）');
  if (!Array.isArray(c.expectedEgressIps)) bad('expectedEgressIps（IP 数组）');
  c.expectedEgressIps = c.expectedEgressIps.map(x => normIp(x));
  for (const ip of c.expectedEgressIps) if (!isIp(ip)) bad('expectedEgressIps 里有不是 IP 的值');
  c.egressTimeoutSec = Math.max(2, Math.min(Number(c.egressTimeoutSec) || 6, 20));
  c.maxRunHours = Math.max(1, Math.min(Number(c.maxRunHours) || 6, 72));
  c.pollSec = Math.max(5, Math.min(Number(c.pollSec) || 15, 600));
  c.startTimeoutSec = Math.max(30, Math.min(Number(c.startTimeoutSec) || 180, 3600));
  c.connectTimeoutSec = Math.max(3, Math.min(Number(c.connectTimeoutSec) || 10, 60));
  c.fallbackWaitMin = Math.max(5, Math.min(Number(c.fallbackWaitMin) || 60, 24 * 60));
  return c;
}

const psq = s => "'" + String(s).replace(/'/g, "''") + "'";
const encodePs = script => Buffer.from(script, 'utf16le').toString('base64');
const remoteCommand = script => 'powershell -NoProfile -NonInteractive -EncodedCommand ' + encodePs(script);
const runDir = (c, runId) => c.vmRunRoot.replace(/\\+$/, '') + '\\' + runId;
const taskName = runId => 'HarkTabsClaude-' + runId;
const worktreeDir = (c, slug) => c.worktreeRoot.replace(/\\+$/, '') + '\\' + slug;

// run.cmd：只有校验过的 ASCII 片段；提示从文件重定向进标准输入。call：claude 是 npm 的 .cmd 外壳，不加 call 批处理会一去不回
function buildRunCmd(c, { slug, dir, resumeSessionId = '' }) {
  if (!SLUG.test(slug)) throw Error('任务短名不对');
  if (resumeSessionId && !SESSION.test(resumeSessionId)) throw Error('会话 ID 不对');
  const q = a => /[ ()*]/.test(a) ? '"' + a + '"' : a;
  const args = [c.command, '-p', '--output-format', 'stream-json', '--verbose'];
  if (resumeSessionId) args.push(c.resumeFlag, resumeSessionId);
  if (c.model) args.push('--model', c.model);
  if (c.permissionMode) args.push('--permission-mode', c.permissionMode);
  if ((c.disallowedTools || []).length) args.push('--disallowedTools', ...c.disallowedTools.map(q));
  args.push(...(c.extraArgs || []).map(q));
  const line = args.join(' ');
  if (/[%^&|<>]/.test(line)) throw Error('运行参数里有批处理元字符');
  return ['@echo off', `cd /d ${worktreeDir(c, slug)} || exit /b 90`,
    `call ${line} < "${dir}\\prompt.txt" > "${dir}\\out.jsonl" 2> "${dir}\\err.txt"`, 'exit /b %ERRORLEVEL%', ''].join('\r\n');
}
// run.ps1：计划任务的隐藏外壳（纯 ASCII）
function buildRunPs1(c, { slug, dir }) {
  return [
    "$ErrorActionPreference = 'Continue'",
    `$dir = ${psq(dir)}`,
    "[IO.File]::WriteAllText((Join-Path $dir 'started.txt'), [DateTime]::UtcNow.ToString('o'))",
    `if (-not (Test-Path -LiteralPath ${psq(worktreeDir(c, slug) + '\\.git')})) { [IO.File]::WriteAllText((Join-Path $dir 'exit.txt'), 'E_NO_WORKTREE'); exit 90 }`,
    "& cmd.exe /d /c (Join-Path $dir 'run.cmd')",
    '$code = $LASTEXITCODE',
    "[IO.File]::WriteAllText((Join-Path $dir 'exit.txt'), [string]$code)",
    'exit $code', ''].join('\r\n');
}
// 远端：建运行目录、写文件（标准输入 JSON 里的 base64）、注册并触发 Interactive 计划任务
//  mode=stdin：文件在标准输入的 JSON 里；读不到标准输入时回 no-input，调用方改用 files 模式（先分块上传再触发）
function startScript(c, { runId, dir, mode = 'stdin' }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$dir = ${psq(dir)}`,
    "if (Test-Path -LiteralPath (Join-Path $dir 'started.txt')) { 'HUB-START exists'; exit 3 }",
    ...(mode === 'stdin' ? [
      '$raw = [Console]::In.ReadToEnd()',
      "if (-not $raw -or -not $raw.Trim()) { 'HUB-START no-input'; exit 0 }",
      '$in = $raw | ConvertFrom-Json',
      'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
      "foreach ($n in 'prompt.txt','run.ps1','run.cmd') { [IO.File]::WriteAllBytes((Join-Path $dir $n), [Convert]::FromBase64String($in.($n))) }"
    ] : ["foreach ($n in 'prompt.txt','run.ps1','run.cmd') { if (-not (Test-Path -LiteralPath (Join-Path $dir $n))) { 'HUB-START missing-file'; exit 0 } }"]),
    `$name = ${psq(taskName(runId))}; $folder = ${psq(c.taskFolder)}`,
    "$arg = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + (Join-Path $dir 'run.ps1') + '\"'",
    "$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg -WorkingDirectory $dir",
    '$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited',
    `$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours ${c.maxRunHours}) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden`,
    'Register-ScheduledTask -TaskName $name -TaskPath $folder -Action $a -Principal $p -Settings $s -Force | Out-Null',
    'Start-ScheduledTask -TaskName $name -TaskPath $folder',
    "'HUB-START ok'", ''].join('\r\n');
}
// 远端：分块上传一个文件（标准输入不可用时的后备；每块 base64 不超过 UPLOAD_CHUNK 字符，命令行才不会超长）
const UPLOAD_CHUNK = 6000;
function uploadScript({ dir, name, chunk, first }) {
  if (!['prompt.txt', 'run.ps1', 'run.cmd'].includes(name) || !/^[A-Za-z0-9+/=]*$/.test(chunk) || chunk.length > UPLOAD_CHUNK) throw Error('上传块不对');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$dir = ${psq(dir)}`,
    first ? 'New-Item -ItemType Directory -Force -Path $dir | Out-Null' : '',
    `$b = [Convert]::FromBase64String('${chunk}')`,
    `$fs = [IO.File]::Open((Join-Path $dir '${name}'), '${first ? 'Create' : 'Append'}', 'Write'); try { $fs.Write($b, 0, $b.Length) } finally { $fs.Close() }`,
    "'HUB-UP ok'", ''].filter(Boolean).join('\r\n');
}
// 远端：按偏移读 out.jsonl（先读 exit.txt 再读输出：有 exit.txt 时输出已写完）
function pollScript(c, { runId, dir, offset, max }) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$dir = ${psq(dir)}; $o = [long]${Math.max(0, Math.floor(offset))}; $max = ${Math.floor(max)}`,
    "$r = [ordered]@{ started = (Test-Path -LiteralPath (Join-Path $dir 'started.txt')); exit = $null; size = 0; data = ''; err = ''; task = '' }",
    "$ef = Join-Path $dir 'exit.txt'; if (Test-Path -LiteralPath $ef) { $r.exit = ([IO.File]::ReadAllText($ef)).Trim() }",
    "$f = Join-Path $dir 'out.jsonl'",
    "if (Test-Path -LiteralPath $f) { $fs = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite'); try { $r.size = $fs.Length; if ($fs.Length -gt $o) { [void]$fs.Seek($o, 'Begin'); $n = [int][Math]::Min([long]$max, $fs.Length - $o); $b = New-Object byte[] $n; $k = $fs.Read($b, 0, $n); $r.data = [Convert]::ToBase64String($b, 0, $k) } } finally { $fs.Close() } }",
    "$g = Join-Path $dir 'err.txt'; if ($r.exit -ne $null -and (Test-Path -LiteralPath $g)) { $b = [IO.File]::ReadAllBytes($g); $s = [Math]::Max(0, $b.Length - 4000); $r.err = [Convert]::ToBase64String($b, $s, $b.Length - $s) }",
    `$t = Get-ScheduledTask -TaskName ${psq(taskName(runId))} -TaskPath ${psq(c.taskFolder)} -ErrorAction SilentlyContinue; if ($t) { $r.task = [string]$t.State }`,
    "'HUB-POLL ' + ($r | ConvertTo-Json -Compress)", ''].join('\r\n');
}
// 远端：只回答代理变量在不在，不输出值
function proxyScript(c) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$f = Join-Path $env:USERPROFILE '.claude\\settings.json'",
    "if (-not (Test-Path -LiteralPath $f)) { 'HUB-PROXY missing-file'; exit 0 }",
    "try { $j = [IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { 'HUB-PROXY bad-json'; exit 0 }",
    `$v = $null; if ($j.env) { $v = $j.env.${c.proxyEnv} }`,
    "if (($v -is [string]) -and $v.Trim()) { 'HUB-PROXY ok' } else { 'HUB-PROXY missing-env' }", ''].join('\r\n');
}
// 远端：出口 IP 检查。经 settings.json 里的代理（requireProxy=false 时直连）请求 egressCheckUrl，只回传 IP / 国家 / 耗时 / curl 退出码；
//  代理值只作为 curl.exe 的参数在 VM 内使用，不输出。r：ok / missing-file / bad-json / missing-env / no-curl / fetch-failed / no-ip
function egressScript(c) {
  const t = c.egressTimeoutSec;
  return [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
    "$r = [ordered]@{ r = ''; ip = ''; country = ''; ms = 0; code = '' }",
    "function Done { 'HUB-EGRESS ' + ($r | ConvertTo-Json -Compress); exit 0 }",
    ...(c.requireProxy !== false ? [
      "$f = Join-Path $env:USERPROFILE '.claude\\settings.json'",
      "if (-not (Test-Path -LiteralPath $f)) { $r.r = 'missing-file'; Done }",
      "try { $j = [IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { $r.r = 'bad-json'; Done }",
      `$px = $null; if ($j.env) { $px = $j.env.${c.proxyEnv} }`,
      "if (-not (($px -is [string]) -and $px.Trim())) { $r.r = 'missing-env'; Done }",
      "$net = @('-x', $px.Trim())"
    ] : ["$net = @('--noproxy', '*')"]),
    "$curl = Join-Path $env:SystemRoot 'System32\\curl.exe'",
    "if (-not (Test-Path -LiteralPath $curl)) { $r.r = 'no-curl'; Done }",
    "$ErrorActionPreference = 'Continue'",
    '$sw = [Diagnostics.Stopwatch]::StartNew()',
    `$body = & $curl -s -m ${t} --connect-timeout ${Math.min(t, 5)} -H 'Accept: application/json' @net ${psq(c.egressCheckUrl)} 2>$null`,
    '$r.code = [string]$LASTEXITCODE; $r.ms = $sw.ElapsedMilliseconds',
    "if ($LASTEXITCODE -ne 0) { $r.r = 'fetch-failed'; Done }",
    '$text = (@($body) -join "`n").Trim()',
    "try { $o = $text | ConvertFrom-Json; $r.ip = [string]$o.ip; $r.country = [string]$(if ($o.country_iso) { $o.country_iso } else { $o.country }) } catch { if ($text -match '^[0-9A-Fa-f:.]{2,45}$') { $r.ip = $text } }",
    "if ($r.ip.Length -gt 45) { $r.ip = '' }; if ($r.country.Length -gt 40) { $r.country = $r.country.Substring(0, 40) }",
    "$r.r = $(if ($r.ip) { 'ok' } else { 'no-ip' }); Done", ''].join('\r\n');
}
const EGRESS_TEXT = {
  'missing-file': 'VM 里没有 %USERPROFILE%\\.claude\\settings.json', 'bad-json': 'VM 的 .claude\\settings.json 不是有效的 JSON',
  'no-curl': 'VM 里没有 curl.exe', 'no-ip': 'IP 回显服务的回答里没有 IP'
};
// 观测结果 + 允许列表 → { status: allowed / unlisted / empty / failed / off, ip, country, ms, at, reason }
function egressVerdict(c, obs = {}, at = Date.now()) {
  const base = { ip: '', country: '', ms: Number(obs.ms) || 0, at, url: c.egressCheckUrl };
  if (obs.status === 'off') return { ...base, status: 'off', reason: '出口 IP 检查已关闭（executors.claude.egressCheck=false）' };
  const ip = normIp(obs.ip);
  if (obs.r !== 'ok' || !isIp(ip)) {
    const why = obs.error || (obs.r === 'missing-env' ? `VM 的 .claude\\settings.json 的 env 里没有 ${c.proxyEnv}` : obs.r === 'fetch-failed' ? `经${c.requireProxy !== false ? '代理' : '直连'}请求 ${c.egressCheckUrl} 失败（curl 退出码 ${String(obs.code || '?').slice(0, 6)}${c.requireProxy !== false ? '，代理可能没开' : ''}）` : EGRESS_TEXT[obs.r] || (obs.r === 'ok' ? 'IP 回显服务返回的不是 IP' : '出口 IP 检查没有结果'));
    return { ...base, status: 'failed', reason: clip(why, 300) + '：为避免直连，拒绝运行（不回落直连）' };
  }
  const country = clip(String(obs.country || '').replace(/[^A-Za-z0-9 ._-]/g, ''), 40);
  const shown = `${ip}${country ? '（' + country + '）' : ''}`;
  const list = (c.expectedEgressIps || []).map(normIp);
  if (!list.length) return { ...base, ip, country, status: 'empty', reason: `出口 IP 允许列表（executors.claude.expectedEgressIps）是空的，观测到 ${shown}：这一回合不运行，请在电脑上确认并记住这个 IP` };
  if (!list.includes(ip)) return { ...base, ip, country, status: 'unlisted', reason: `VM 经代理的出口 IP ${shown} 不在允许列表里：拒绝运行（换了代理节点就把新 IP 加进 expectedEgressIps）` };
  return { ...base, ip, country, status: 'allowed', reason: `出口 IP ${shown} 在允许列表里` };
}

// 远端：停止并清理（结束这个运行目录下的 cmd / claude 进程树，注销计划任务；运行目录保留作日志）
function stopScript(c, { runId, dir, kill }) {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$name = ${psq(taskName(runId))}; $folder = ${psq(c.taskFolder)}; $dir = ${psq(dir)}`,
    kill ? 'Stop-ScheduledTask -TaskName $name -TaskPath $folder' : '',
    kill ? "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | Where-Object { $_.CommandLine -and ($_.CommandLine.IndexOf(($dir + '\\run.cmd'), [StringComparison]::OrdinalIgnoreCase) -ge 0) } | ForEach-Object { & taskkill.exe /T /F /PID $_.ProcessId | Out-Null }" : '',
    kill ? "if (-not (Test-Path -LiteralPath (Join-Path $dir 'exit.txt'))) { [IO.File]::WriteAllText((Join-Path $dir 'exit.txt'), 'E_CANCELLED') }" : '',
    'Unregister-ScheduledTask -TaskName $name -TaskPath $folder -Confirm:$false',
    "'HUB-STOP ok'", ''].filter(Boolean).join('\r\n');
}

// ---- stream-json 解析 ----
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
function emptyParse() { return { sessionId: '', model: '', lastMessageId: '', assistantTurns: 0, result: null, rateLimit: null, rateLimitBlock: null, window5h: null, assistantError: null, badLines: 0, lines: 0 }; }
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const epochMs = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0; };
// rate_limit_event（Claude Code ≥ 2.1.45，claude.ai 订阅才有）：
//  { type, rate_limit_info: { status: allowed | allowed_warning | rejected, resetsAt(秒), rateLimitType: five_hour | seven_day | seven_day_opus | seven_day_sonnet | overage…,
//    utilization?(0–1), overageStatus?, isUsingOverage?, overageInUse?, unifiedWindows?: { five_hour: { utilization, resetsAt, status }, seven_day: … } }, session_id, uuid }
// 只有 status=rejected 且 overageStatus 不是 allowed / allowed_warning、且没在用 overage 时才算真的被挡住（SDK 的 SDKRateLimitInfo 语义）；
// allowed_warning 只是提醒。每次 API 调用都会发，所以只记「挡住」那一条和最近的 5 小时用量
function rateLimitBlocks(i) {
  if (String(i.status || '') !== 'rejected') return false;
  if (['allowed', 'allowed_warning'].includes(String(i.overageStatus || ''))) return false;
  return !(i.isUsingOverage === true || i.overageInUse === true);
}
function applyEvent(p, e) {
  if (!e || typeof e !== 'object') return p;
  if (e.session_id && SESSION.test(String(e.session_id)) && !p.sessionId) p.sessionId = String(e.session_id);
  if (e.type === 'system' && e.subtype === 'init') { if (e.session_id && SESSION.test(String(e.session_id))) p.sessionId = String(e.session_id); if (e.model) p.model = clip(e.model, 80); }
  else if (e.type === 'assistant') {
    p.assistantTurns++;
    if (e.message?.id) p.lastMessageId = clip(e.message.id, 200);
    // API 失败时 CLI 合成一条 assistant（message.model = "<synthetic>"），error 是错误类别（rate_limit / billing_error / overloaded …）
    if (typeof e.error === 'string' && e.error) {
      const text = (Array.isArray(e.message?.content) ? e.message.content : []).map(c => typeof c?.text === 'string' ? c.text : '').join(' ');
      p.assistantError = { kind: clip(e.error, 40), text: clip(text, 1000) };
    }
  } else if (e.type === 'rate_limit_event' || e.rate_limit_info) {
    const i = e.rate_limit_info && typeof e.rate_limit_info === 'object' ? e.rate_limit_info : {};
    const util = Number(i.utilization);
    p.rateLimit = { status: clip(i.status, 40), type: clip(i.rateLimitType ?? i.rate_limit_type, 40), resetAt: epochMs(i.resetsAt ?? i.resets_at),
      utilization: Number.isFinite(util) ? util : null, overageStatus: clip(i.overageStatus, 40) };
    if (rateLimitBlocks(i)) p.rateLimitBlock = { type: p.rateLimit.type, resetAt: p.rateLimit.resetAt };
    // 5 小时窗口的用量（unifiedWindows 优先；否则 rateLimitType=five_hour 时的 utilization）→ 看板上的 Claude 剩余
    const w = i.unifiedWindows?.five_hour;
    const u5 = w && Number.isFinite(Number(w.utilization)) ? Number(w.utilization) : p.rateLimit.type === 'five_hour' ? p.rateLimit.utilization : null;
    if (u5 !== null && u5 !== undefined) p.window5h = { utilization: u5, resetAt: epochMs(w?.resetsAt) || (p.rateLimit.type === 'five_hour' ? p.rateLimit.resetAt : 0) };
  } else if (e.type === 'result') {
    const u = e.usage || {}, usage = {};
    for (const k of USAGE_KEYS) if (Number.isFinite(Number(u[k]))) usage[k] = Number(u[k]);
    const errors = Array.isArray(e.errors) ? e.errors.filter(x => typeof x === 'string' && !x.startsWith('[ede_diagnostic]')).join(' ') : '';
    p.result = { subtype: clip(e.subtype, 40), isError: !!e.is_error, text: clip([typeof e.result === 'string' ? e.result : '', errors].filter(Boolean).join(' '), 2000), usage,
      costUsd: Number.isFinite(Number(e.total_cost_usd)) ? Number(e.total_cost_usd) : null, numTurns: Number(e.num_turns) || 0, durationMs: Number(e.duration_ms) || 0 };
    if (e.session_id && SESSION.test(String(e.session_id))) p.sessionId = String(e.session_id);
  }
  return p;
}
// 把一段字节接到解析状态上：平时只消费到最后一个换行；flush=true（进程已退出且读到文件末尾）时把末尾无换行的残行一并消费，防止死循环
// 单行超过 maxLine 且还没换行：整段跳过（记一条坏行），防止卡死
function consume(p, buf, { maxLine = 1024 * 1024, onLine, flush = false } = {}) {
  const nl = buf.lastIndexOf(0x0a);
  if (nl < 0 && !flush) { if (buf.length >= maxLine) { p.badLines++; return buf.length; } return 0; }
  const slice = flush ? buf : buf.subarray(0, nl);
  for (const raw of slice.toString('utf8').split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) continue;
    p.lines++;
    if (onLine) onLine(line);
    try { applyEvent(p, JSON.parse(line)); } catch { p.badLines++; }
  }
  return flush ? buf.length : nl + 1;
}

// ---- 限额识别 ----
// 这一时区里 y-m-d h:mi 对应的 UTC 毫秒（用 Intl 求偏移，跨夏令时迭代一次）
function zonedToUtc(y, mo, d, h, mi, timeZone) {
  const guess = Date.UTC(y, mo, d, h, mi);
  const offset = at => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
      .formatToParts(new Date(at)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute) - at;
  };
  let t = guess - offset(guess);
  t = guess - offset(t);
  return t;
}
// 「resets 3pm (America/New_York)」「resets 3:30 pm」「resets Sep 18, 7pm (Asia/Taipei)」（CLI 限额提示原文：时区写在括号里，是 VM 上 claude 所在的时区）：
// 有日期就用那天，没有就取下一个这个钟点（在给定时区里）
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
function parseResetClock(text, { now = Date.now(), timeZone = 'UTC' } = {}) {
  const m = /resets?\s+(?:at\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i.exec(String(text || ''));
  if (!m) return 0;
  let h = Number(m[4]); const mi = Number(m[5] || 0), ap = (m[6] || '').toLowerCase();
  if (h > 24 || mi > 59) return 0;
  if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0;
  const month = m[1] ? MONTHS[m[1].slice(0, 4).toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()] : undefined;
  if (m[1] && month === undefined) return 0;
  let zone = m[7] || timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { zone = timeZone; }
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(now)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
    if (month !== undefined) {
      const day = Number(m[2]);
      let t = zonedToUtc(m[3] ? Number(m[3]) : parts.year, month, day, h, mi, zone);
      if (!m[3] && t <= now - 86400000) t = zonedToUtc(parts.year + 1, month, day, h, mi, zone); // 年底跨年
      return t;
    }
    let t = zonedToUtc(parts.year, parts.month - 1, parts.day, h, mi, zone);
    if (t <= now) t = zonedToUtc(parts.year, parts.month - 1, parts.day + 1, h, mi, zone);
    return t;
  } catch { return 0; }
}
// 文字识别（rate_limit_event 没有时的后备）：「Claude AI usage limit reached|<epoch>」（旧版）、「5-hour limit reached ∙ resets 3pm」、
// 「You've hit your limit · resets 3pm (Asia/Shanghai)」「You've hit your weekly limit · resets Sep 18, 7pm (…)」
const LIMIT_TEXT = /usage limit|limit reached|hit your (?:\S+ )?limit|out of (?:extra )?usage|5-hour limit|weekly limit|rate[ _-]?limit/i;
// 返回 { limited, resetAt, estimated, reason }。回合本身成功结束（result 不是错误）就不算撞限额（例如 overage 接上了）
function detectLimit({ parse = emptyParse(), stderr = '', now = Date.now(), timeZone = 'UTC', fallbackWaitMin = 60 } = {}) {
  if (parse.result && !parse.result.isError) return { limited: false };
  const block = parse.rateLimitBlock;
  const synthetic = parse.assistantError?.kind === 'rate_limit' ? parse.assistantError : null;
  const resultText = parse.result?.isError ? parse.result.text : '';
  const text = [resultText, synthetic?.text || '', String(stderr || '').slice(-4000)].join('\n');
  const textHit = LIMIT_TEXT.test(text);
  if (!block && !synthetic && !textHit) return { limited: false };
  let resetAt = block?.resetAt || 0, estimated = false;
  const epoch = /limit reached\|(\d{10,13})/i.exec(text);
  if (!resetAt && epoch) resetAt = epoch[1].length === 13 ? Number(epoch[1]) : Number(epoch[1]) * 1000;
  if (!resetAt) resetAt = parseResetClock(text, { now, timeZone });
  if (!resetAt || resetAt <= now) { resetAt = now + fallbackWaitMin * 60000; estimated = true; }
  const line = (text.split(/\r?\n/).find(l => LIMIT_TEXT.test(l)) || (block ? `rate_limit_event rejected（${block.type || '限额'}）` : '') || '撞到限额').trim();
  return { limited: true, resetAt, estimated, reason: clip(line, 300), window: block?.type || '' };
}
// 回合结果：ok / limited / error / cancelled
function outcomeOf({ parse, exit, stderr = '', now = Date.now(), c = defaults() }) {
  const lim = detectLimit({ parse, stderr, now, timeZone: c.vmTimeZone || 'UTC', fallbackWaitMin: c.fallbackWaitMin });
  if (lim.limited) return { kind: 'limited', ...lim };
  if (exit === 'E_CANCELLED') return { kind: 'cancelled', reason: '已取消' };
  if (exit === 'E_NO_WORKTREE') return { kind: 'error', reason: 'VM 里看不到这个 worktree（W: 没有映射或共享权限不对）' };
  if (parse.result && !parse.result.isError && String(exit) === '0') return { kind: 'ok' };
  const resumeGone = /no conversation found|session .*not found|could not find session/i.test((parse.result?.text || '') + '\n' + stderr);
  const why = parse.result?.isError ? (parse.result.text || parse.result.subtype) : (String(stderr).trim().split(/\r?\n/).pop() || `claude 退出码 ${exit}`);
  return { kind: 'error', resumeGone, reason: clip(why || '没有收到 result 事件', 300) };
}

// ---- 执行 ----
// exec(file, args, { input, timeout }) → { code, stdout, stderr }
function defaultSpawn(file, args, { input, timeout = 120000 } = {}) {
  return new Promise(resolve => {
    let out = '', err = '', done = false;
    const child = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeout);
    const finish = (code, extra = '') => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout: out, stderr: err + extra }); };
    child.stdout.on('data', d => { if (out.length < 16 * 1024 * 1024) out += d; });
    child.stderr.on('data', d => { if (err.length < 1024 * 1024) err += d; });
    child.on('error', e => finish(-1, e.message));
    child.on('close', code => finish(typeof code === 'number' ? code : -1));
    child.stdin.on('error', () => {});
    child.stdin.end(input === undefined ? '' : input);
  });
}

function createClaudeRunner({ exec = defaultSpawn, env = process.env, readFile = f => fs.readFileSync(f, 'utf8'), now = Date.now } = {}) {
  function resolveHost(c) {
    if (c.host) return c.host;
    let text = '';
    try { text = readFile(expandEnv(c.hostInfoFile, env)); } catch {}
    const ip = parseHostInfo(text);
    if (!ip) throw Error('不知道 VM 地址：请在统筹中心配置 executors.claude.host（VM 的 IP），或确认 vm-ssh-info.txt 可读');
    return ip;
  }
  function sshArgs(c, host) {
    return ['-i', expandEnv(c.sshKey, env), '-o', 'UserKnownHostsFile=' + expandEnv(c.knownHosts, env), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=' + c.connectTimeoutSec, '-o', 'LogLevel=ERROR', `${c.user}@${host}`];
  }
  async function ssh(c, script, { input, timeout = 60000, tag } = {}) {
    const host = resolveHost(c);
    const r = await exec(expandEnv(c.ssh, env), [...sshArgs(c, host), remoteCommand(script)], { input, timeout });
    const line = String(r.stdout || '').split(/\r?\n/).find(l => l.startsWith(tag + ' '));
    if (!line) {
      const why = String(r.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || `ssh 退出码 ${r.code}`;
      throw Error(`连不上 VM（${host}）：${clip(why, 300)}`);
    }
    return line.slice(tag.length + 1);
  }
  // 出口 IP 检查：返回 egressVerdict 的结果（不抛错；连不上 VM 也算 failed）
  async function checkEgress(c) {
    if (c.egressCheck === false) return egressVerdict(c, { status: 'off' }, now());
    let obs;
    try { obs = JSON.parse(await ssh(c, egressScript(c), { tag: 'HUB-EGRESS', timeout: (c.egressTimeoutSec + 20) * 1000 })); }
    catch (error) { obs = { r: 'error', error: error.message }; }
    return egressVerdict(c, obs && typeof obs === 'object' ? obs : { r: 'error' }, now());
  }
  async function checkProxy(c) {
    if (c.requireProxy === false) return 'skipped';
    const r = (await ssh(c, proxyScript(c), { tag: 'HUB-PROXY' })).trim();
    const text = { 'missing-file': 'VM 里没有 %USERPROFILE%\\.claude\\settings.json', 'bad-json': 'VM 的 .claude\\settings.json 不是有效的 JSON', 'missing-env': `VM 的 .claude\\settings.json 的 env 里没有 ${c.proxyEnv}` }[r];
    if (r !== 'ok') throw Error((text || 'VM 代理检查失败') + '：为避免用宿主机 IP 直连 Claude，拒绝运行');
    return 'ok';
  }
  // 开始一次运行。返回写进任务的 run 记录（宿主机只保存运行 ID、VM 目录、偏移和解析结果，不保存提示原文以外的东西）
  async function start(config, { task, runId, prompt, resumeSessionId = '', egress = null }) {
    const c = settings(config);
    if (!c.enabled) throw Error('Claude Code 执行器没有启用（统筹中心配置 executors.claude.enabled）');
    if (!RUN_ID.test(String(runId))) throw Error('运行 ID 不对');
    if (!SLUG.test(String(task?.slug || ''))) throw Error('任务短名不对');
    const text = String(prompt || '').replace(/\r\n/g, '\n');
    if (!text.trim()) throw Error('提示不能为空');
    if (text.length > MAX_PROMPT) throw Error(`提示太长（最多 ${MAX_PROMPT} 字）`);
    const dir = runDir(c, runId);
    const cmd = buildRunCmd(c, { slug: task.slug, dir, resumeSessionId });
    if (c.egressCheck === false) await checkProxy(c);
    else {
      // 统筹中心在确认卡片前查过且不超过 2 分钟：按现在的允许列表重新判一次；否则在这里再查
      const fresh = egress && egress.status === 'allowed' && now() - (egress.at || 0) <= EGRESS_FRESH_MS ? egressVerdict(c, { r: 'ok', ip: egress.ip, country: egress.country, ms: egress.ms }, egress.at) : await checkEgress(c);
      if (fresh.status !== 'allowed') throw Error(fresh.reason);
    }
    const body = { 'prompt.txt': Buffer.from(text + (c.promptFooter || ''), 'utf8').toString('base64'),
      'run.ps1': Buffer.from(buildRunPs1(c, { slug: task.slug, dir }), 'ascii').toString('base64'), 'run.cmd': Buffer.from(cmd, 'ascii').toString('base64') };
    let r = (await ssh(c, startScript(c, { runId, dir }), { input: JSON.stringify(body), timeout: 90000, tag: 'HUB-START' })).trim();
    let via = 'stdin';
    if (r === 'no-input') {
      // SSH 的标准输入没传到远端 PowerShell：分块上传后再触发
      via = 'chunks';
      for (const [name, b64] of Object.entries(body)) {
        for (let i = 0; i === 0 || i < b64.length; i += UPLOAD_CHUNK) {
          await ssh(c, uploadScript({ dir, name, chunk: b64.slice(i, i + UPLOAD_CHUNK), first: i === 0 }), { tag: 'HUB-UP', timeout: 60000 });
        }
      }
      r = (await ssh(c, startScript(c, { runId, dir, mode: 'files' }), { timeout: 90000, tag: 'HUB-START' })).trim();
    }
    if (r === 'exists') throw Error('VM 上这个运行目录已经存在：' + dir);
    if (r !== 'ok') throw Error('VM 上没有启动运行：' + r);
    return { executor: 'claude', runId, vmDir: dir, taskName: c.taskFolder + taskName(runId), status: 'starting', startedAt: now(), offset: 0,
      resumeOf: resumeSessionId || '', via, parse: emptyParse(), lastPollAt: 0 };
  }
  // 读一次增量。onLine(line)：每条完整的原始行（调用方写到宿主机日志）。返回 { run, outcome? }（outcome 只在运行结束时有）
  async function poll(config, run, { onLine, maxBytes = 512 * 1024 } = {}) {
    const c = settings(config);
    const next = JSON.parse(JSON.stringify(run));
    next.parse ||= emptyParse();
    let json;
    try { json = JSON.parse(await ssh(c, pollScript(c, { runId: run.runId, dir: run.vmDir, offset: run.offset || 0, max: maxBytes }), { tag: 'HUB-POLL' })); }
    catch (error) { next.lastError = clip(error.message, 300); next.lastPollAt = now(); return { run: next }; }
    next.lastError = ''; next.lastPollAt = now(); next.vmTask = clip(json.task, 40);
    if (json.started && next.status === 'starting') next.status = 'running';
    const buf = json.data ? Buffer.from(json.data, 'base64') : Buffer.alloc(0);
    const exited = json.exit !== null && json.exit !== undefined && json.exit !== '';
    const atEof = (run.offset || 0) + buf.length >= Number(json.size || 0);
    // 一整块都没有换行（单行比一次读取还长，例如很大的工具输出）：整块跳过记一条坏行；进程已退出且读到末尾时冲刷残行，不卡在原地
    const used = consume(next.parse, buf, { onLine, maxLine: maxBytes, flush: exited && atEof });
    next.offset = (run.offset || 0) + used;
    const more = Number(json.size) > next.offset;
    if (exited && !more) {
      const stderr = json.err ? Buffer.from(json.err, 'base64').toString('utf8') : '';
      next.status = 'done'; next.exit = clip(json.exit, 40); next.endedAt = now(); next.stderrTail = clip(stderr.replace(/\s+$/, ''), 1000);
      next.outcome = outcomeOf({ parse: next.parse, exit: next.exit, stderr, now: now(), c });
      return { run: next, outcome: next.outcome };
    }
    if (!json.started && next.status === 'starting' && now() - (run.startedAt || 0) > c.startTimeoutSec * 1000) {
      next.status = 'done'; next.endedAt = now();
      next.outcome = { kind: 'error', reason: `计划任务 ${c.startTimeoutSec} 秒内没有启动：VM 用户需要保持登录（关掉 VM 连接窗口没关系，注销不行）` };
      return { run: next, outcome: next.outcome };
    }
    return { run: next, more };
  }
  async function stop(config, run, { kill = true } = {}) {
    const c = settings(config);
    await ssh(c, stopScript(c, { runId: run.runId, dir: run.vmDir, kill }), { tag: 'HUB-STOP', timeout: 60000 });
    return true;
  }
  return { start, poll, stop, checkProxy: config => checkProxy(settings(config)), checkEgress: config => checkEgress(settings(config)), settings, resolveHost: config => resolveHost(settings(config)) };
}

module.exports = { createClaudeRunner, defaults, settings, parseHostInfo, expandEnv, encodePs, remoteCommand, buildRunCmd, buildRunPs1, startScript, uploadScript, pollScript, proxyScript, stopScript, egressScript, egressVerdict, isIp, normIp, UPLOAD_CHUNK,
  emptyParse, applyEvent, consume, detectLimit, parseResetClock, zonedToUtc, outcomeOf, taskName, MAX_PROMPT, SESSION };
