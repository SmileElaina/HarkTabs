'use strict';
// 本地连接的工作区和工具开关。保存在 HarkMCP 的 config.json（%APPDATA%\HarkTabs\HarkMCP），hark_mcp.py 每次调用都重新读取。
// 工作区：[{ path, mode: 'read' | 'write' }]，只读 / 可读写。旧版只有 roots（可读写），首次读取时按可读写迁移。
const path = require('node:path');

const MODES = ['read', 'write'];
const MAX_WORKSPACES = 50;
// group：read 查看 / write 修改 / run 运行 / app 应用控制 / github GitHub 账号 / relay Agent 传话。confirm：按「运行命令的授权」处理（默认每次确认）；rules：可以被规则放行。
const TOOLS = Object.freeze([
  { name: 'list_projects', group: 'read', label: '列出工作区', on: true },
  { name: 'list_dir', group: 'read', label: '列出文件夹', on: true },
  { name: 'read_file', group: 'read', label: '读取文件', on: true },
  { name: 'read_image', group: 'read', label: '读取图片', on: true },
  { name: 'search_files', group: 'read', label: '按名称找文件', on: true },
  { name: 'search_text', group: 'read', label: '搜索文件内容', on: true },
  { name: 'file_info', group: 'read', label: '文件信息', on: true },
  { name: 'write_file', group: 'write', label: '写入 / 新建文件', on: true },
  { name: 'edit_file', group: 'write', label: '修改文件（查找替换）', on: true },
  { name: 'create_folder', group: 'write', label: '新建文件夹', on: true },
  { name: 'move_path', group: 'write', label: '移动 / 重命名', on: true },
  { name: 'delete_path', group: 'write', label: '删除（移到回收站）', on: true },
  { name: 'run_command', group: 'run', label: '运行命令', on: false, confirm: true, rules: true },
  { name: 'start_process', group: 'run', label: '启动后台程序', on: false, confirm: true, rules: true },
  { name: 'send_input', group: 'run', label: '向后台程序输入', on: false, confirm: true },
  { name: 'stop_process', group: 'run', label: '停止后台程序', on: false },
  { name: 'list_processes', group: 'run', label: '查看后台程序', on: false },
  { name: 'read_process_log', group: 'run', label: '读取后台程序输出', on: false },
  { name: 'list_windows', group: 'app', label: '列出窗口', on: false },
  { name: 'focus_window', group: 'app', label: '切换到窗口', on: false },
  { name: 'screenshot_window', group: 'app', label: '窗口截图', on: false },
  { name: 'read_window_text', group: 'app', label: '读取窗口文字', on: false },
  { name: 'type_text', group: 'app', label: '在窗口输入文字', on: false, input: true },
  { name: 'send_keys', group: 'app', label: '向窗口发送按键', on: false, input: true },
  // GitHub 账号（github-tools.js）：默认全关。level：需要的连接权限；invite：接受 / 拒绝邀请，每次在电脑上确认
  { name: 'github_list_accounts', group: 'github', label: '列出 GitHub 账号', on: false, level: 'read' },
  { name: 'github_open_url', group: 'github', label: '打开 GitHub 网址', on: false, level: 'read' },
  { name: 'github_read_page', group: 'github', label: '读取 GitHub 页面文字', on: false, level: 'read' },
  { name: 'github_list_invitations', group: 'github', label: '列出待处理邀请', on: false, level: 'read' },
  { name: 'github_respond_invitation', group: 'github', label: '接受 / 拒绝邀请', on: false, level: 'full', invite: true },
  { name: 'agent_list_sessions', group: 'relay', label: '列出本地 Agent 对话', on: false, level: 'read' },
  { name: 'agent_send', group: 'relay', label: '发消息给本地 Agent', on: false, level: 'full' },
  { name: 'agent_wait_reply', group: 'relay', label: '等它做完并取回复', on: false, level: 'read' }
]);
const TOOL_NAMES = new Set(TOOLS.map(t => t.name));

const winKey = p => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
function isAbsoluteFor(p, platform) {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\?.][^\\]*\\[^\\]+/.test(p) : path.posix.isAbsolute(p);
}
function cleanPath(p, platform) {
  let s = String(p || '').trim();
  if (platform === 'win32') { s = s.replace(/\//g, '\\'); if (!/^[A-Za-z]:\\$/.test(s)) s = s.replace(/\\+$/, ''); }
  else if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

// 旧配置（只有 roots）按原来的行为迁移成可读写工作区；新配置原样规范化
function workspacesOf(config) {
  if (Array.isArray(config?.workspaces)) return config.workspaces
    .filter(w => w && typeof w.path === 'string' && w.path.trim())
    .map(w => ({ path: w.path.trim(), mode: MODES.includes(w.mode) ? w.mode : 'read' }));
  return (Array.isArray(config?.roots) ? config.roots : []).filter(r => typeof r === 'string' && r.trim()).map(r => ({ path: r.trim(), mode: 'write' }));
}
function toolsOf(config) {
  const saved = config?.tools && typeof config.tools === 'object' ? config.tools : {};
  return Object.fromEntries(TOOLS.map(t => [t.name, typeof saved[t.name] === 'boolean' ? saved[t.name] : t.on]));
}

// 校验界面提交的工作区列表。protectedDirs：HarkMCP 数据目录、HarkTabs 数据 / 安装目录，不能作为工作区，也不能被工作区包含为可读写
function normalizeWorkspaces(list, { platform = process.platform, protectedDirs = [] } = {}) {
  if (!Array.isArray(list)) throw Error('工作区列表无效');
  if (list.length > MAX_WORKSPACES) throw Error(`最多添加 ${MAX_WORKSPACES} 个工作区`);
  const key = platform === 'win32' ? winKey : p => p;
  const inside = (child, parent) => { const c = key(child), b = key(parent); return c === b || c.startsWith(b.endsWith(platform === 'win32' ? '\\' : '/') ? b : b + (platform === 'win32' ? '\\' : '/')); };
  const seen = new Set(), out = [];
  for (const item of list) {
    const p = cleanPath(item?.path, platform);
    if (!p) throw Error('请选择文件夹');
    if (p.length > 1000 || /[\u0000-\u001f]/.test(p)) throw Error('文件夹路径无效');
    if (!isAbsoluteFor(p, platform)) throw Error(`请填写完整路径：${p}`);
    if (!MODES.includes(item?.mode)) throw Error('请选择只读或可读写');
    for (const dir of protectedDirs.filter(Boolean)) {
      if (inside(p, dir)) throw Error(`这个文件夹由 HarkTabs 自己使用，不能作为工作区：${p}`);
    }
    if (seen.has(key(p))) continue;
    seen.add(key(p)); out.push({ path: p, mode: item.mode });
  }
  return out;
}
function normalizeTools(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('工具设置无效');
  const out = {};
  for (const [name, value] of Object.entries(input)) {
    if (!TOOL_NAMES.has(name)) throw Error('未知工具：' + name);
    if (typeof value !== 'boolean') throw Error('工具开关无效');
    out[name] = value;
  }
  return out;
}

// ---------- 运行命令的授权（与 hark_mcp.py 的 parse_command / matching_rule 保持一致） ----------
// config.commands = { approval: 'ask' | 'rules' | 'all', rules: [{ program, args: [...], workspace: 路径 | '*' }] }
// ask 每次确认（默认，缺省时）/ rules 按规则放行 / all 全部放行。
// 含连接、管道、重定向、替换、变量展开（& && || | ; < > ` $ $( % %VAR% ! ^ ( ) { }）、换行、看不见的字符的命令
// 永远不会被规则放行，只有「全部放行」才跳过确认框。
const APPROVAL_MODES = ['ask', 'rules', 'all'];
const APPROVAL_TEXT = { ask: '每次确认', rules: '按规则放行', all: '全部放行' };
const MAX_RULES = 200, MAX_RULE_ARGS = 20;
const UNSAFE_CHARS = new Set('&|;<>`$%(){}^!');
const SMART_QUOTES = new Set('\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f');
const PROGRAM_SUFFIXES = ['.exe', '.cmd', '.bat', '.com'];
// 能再去运行任意命令的程序：给它们加规则等于全部放行，所以不允许
const SHELL_PROGRAMS = new Set(['cmd', 'powershell', 'pwsh', 'powershell_ise', 'bash', 'sh', 'wsl', 'wscript', 'cscript',
  'mshta', 'rundll32', 'regsvr32', 'start', 'invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps',
  'runas', 'schtasks', 'env', 'sudo']);
const SPECIAL = /[\p{C}\p{Z}]/u;
function parseCommand(command, shell = 'powershell') {
  if (typeof command !== 'string' || !command.trim()) return { reason: '命令为空' };
  for (const ch of command) {
    if (ch === '\r' || ch === '\n') return { reason: '包含换行' };
    if (UNSAFE_CHARS.has(ch)) return { reason: `包含「${ch}」（连接、重定向或替换）` };
    if (ch === ' ' || ch === '\t') continue;
    if (SMART_QUOTES.has(ch) || SPECIAL.test(ch)) return { reason: '包含看不见或特殊的字符' };
  }
  if (/\\["']/.test(command)) return { reason: '引号用法有歧义' };
  const quotes = shell === 'cmd' ? '"' : '"\'';
  const tokens = []; let cur = '', quote = null, started = false, prev = '';
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; }
    else if (ch === ' ' || ch === '\t') { if (started) { tokens.push(cur); cur = ''; started = false; } }
    else if (quotes.includes(ch)) { if (prev && quotes.includes(prev)) return { reason: '引号用法有歧义' }; quote = ch; started = true; }
    else {
      if (!started && shell !== 'cmd' && (ch === '@' || ch === '#')) return { reason: `参数以「${ch}」开头` };
      cur += ch; started = true;
    }
    prev = ch;
  }
  if (quote) return { reason: '引号没有成对' };
  if (started) tokens.push(cur);
  return tokens.length ? { tokens } : { reason: '命令为空' };
}
function programKey(token, platform = process.platform) {
  let p = platform === 'win32' ? String(token).toLowerCase() : String(token);
  if (platform === 'win32') for (const s of PROGRAM_SUFFIXES) if (p.endsWith(s) && p.length > s.length) { p = p.slice(0, -s.length); break; }
  return p;
}
const plainToken = t => typeof t === 'string' && !!t && t.length <= 200 && !/[\s"']/u.test(t) && JSON.stringify(parseCommand(t).tokens) === JSON.stringify([t]);
const plainProgram = t => plainToken(t) && !/[\\/:]/.test(t) && !SHELL_PROGRAMS.has(programKey(t, 'win32'));
const ruleText = r => [r.program, ...(r.args || [])].join(' ');

// 读取（宽松）：坏规则直接忽略，等同于没有这条规则（会弹窗确认）
function commandsOf(config, platform = process.platform) {
  const c = config?.commands && typeof config.commands === 'object' ? config.commands : {};
  const rules = (Array.isArray(c.rules) ? c.rules : []).slice(0, MAX_RULES).filter(r => r && plainProgram(r.program)
    && Array.isArray(r.args ?? []) && (r.args ?? []).length <= MAX_RULE_ARGS && (r.args ?? []).every(plainToken)
    && typeof (r.workspace ?? '*') === 'string' && (r.workspace ?? '*').trim())
    .map(r => ({ program: programKey(r.program, platform), args: [...(r.args ?? [])], workspace: (r.workspace ?? '*').trim() }));
  return { approval: APPROVAL_MODES.includes(c.approval) ? c.approval : 'ask', rules };
}
// 界面提交的一条规则：{ command: 'git status' } 或 { program, args }，workspace 为 '*' 或某个可读写工作区
// keep：已保存规则里的工作区。工作区被移除或改成只读后，规则保留但不生效（Python 端要求 cwd 在可读写工作区）
function normalizeRule(input, { platform = process.platform, workspaces = [], keep = [] } = {}) {
  let tokens;
  if (typeof input?.command === 'string') {
    const parsed = parseCommand(input.command.trim());
    if (!parsed.tokens) throw Error('规则不能包含连接、重定向或变量：' + parsed.reason);
    tokens = parsed.tokens;
  } else tokens = [input?.program, ...(Array.isArray(input?.args) ? input.args : [])];
  const [program, ...args] = tokens;
  if (typeof program !== 'string' || !program) throw Error('请填写程序名，例如 git');
  if (/[\\/:]/.test(program)) throw Error('程序名不能带路径：' + program);
  if (!plainToken(program)) throw Error('程序名无效：' + program);
  if (SHELL_PROGRAMS.has(programKey(program, 'win32'))) throw Error(`「${program}」可以运行任意命令，不能加为规则`);
  if (args.length > MAX_RULE_ARGS) throw Error(`参数最多 ${MAX_RULE_ARGS} 个`);
  for (const a of args) if (!plainToken(a)) throw Error('规则里的参数不能含空格或引号：' + a);
  const key = platform === 'win32' ? winKey : p => String(p || '');
  let workspace = input?.workspace ?? '*';
  if (workspace !== '*') {
    if (typeof workspace !== 'string' || !workspace.trim()) throw Error('请选择规则的范围');
    const match = workspaces.find(w => w.mode === 'write' && key(w.path) === key(cleanPath(workspace, platform)))?.path
      ?? keep.find(p => key(p) === key(workspace.trim()));
    if (!match) throw Error('规则只能用于可读写工作区');
    workspace = match;
  }
  return { program: programKey(program, platform), args, workspace };
}
function normalizeCommands(input, { platform = process.platform, workspaces = [], current = {} } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('运行命令授权设置无效');
  const approval = input.approval === undefined ? current.approval || 'ask' : input.approval;
  if (!APPROVAL_MODES.includes(approval)) throw Error('请选择授权方式');
  const list = input.rules === undefined ? current.rules || [] : input.rules;
  if (!Array.isArray(list)) throw Error('规则列表无效');
  if (list.length > MAX_RULES) throw Error(`最多 ${MAX_RULES} 条规则`);
  const seen = new Set(), rules = [], keep = (current.rules || []).map(r => r.workspace).filter(w => w && w !== '*');
  for (const r of list) {
    const rule = normalizeRule(r, { platform, workspaces, keep });
    const id = JSON.stringify([rule.program, rule.args, platform === 'win32' ? winKey(rule.workspace) : rule.workspace]);
    if (!seen.has(id)) { seen.add(id); rules.push(rule); }
  }
  return { approval, rules };
}
// 规则是否覆盖这条命令（只比较程序和开头参数；工作区范围、同名文件检查由 hark_mcp.py 在运行时做）
function ruleMatches(rule, command, shell = 'powershell', platform = process.platform) {
  const { tokens } = parseCommand(command, shell);
  if (!tokens || !plainProgram(tokens[0])) return false;
  const args = rule.args || [];
  return programKey(rule.program, platform) === programKey(tokens[0], platform) && args.every((a, i) => tokens[1 + i] === a);
}
// 确认框里的「允许并记住」：只在「按规则放行」时提供，只针对 run_command / start_process 的普通命令，
// 规则 = 这条命令的程序 + 全部参数，范围 = 它所在的可读写工作区。命令由 HarkTabs 自己重新解析，不信任请求里的规则
function rememberRule(request = {}, { platform = process.platform, workspaces = [], approval = 'ask' } = {}) {
  if (approval !== 'rules' || !['run_command', 'start_process'].includes(request.kind) || !request.workspace) return null;
  const parsed = parseCommand(request.command, request.shell === 'cmd' ? 'cmd' : 'powershell');
  if (!parsed.tokens || !plainProgram(parsed.tokens[0]) || !parsed.tokens.slice(1).every(plainToken) || parsed.tokens.length - 1 > MAX_RULE_ARGS) return null;
  try { return normalizeRule({ program: parsed.tokens[0], args: parsed.tokens.slice(1), workspace: request.workspace }, { platform, workspaces }); }
  catch { return null; }
}

// ---------- 运行命令前的确认框 ----------
// 显示前把看不见 / 会改变显示顺序的字符换成可见标记，避免命令「看起来」和实际执行的不一样
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const visible = (s, max) => {
  const t = String(s ?? '').replace(HIDDEN, c => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
  return t.length > max ? t.slice(0, max) + `\n…（共 ${t.length} 个字符，只显示前 ${max} 个）` : t;
};
const KIND_TEXT = { run_command: '运行命令', start_process: '启动后台程序', send_input: '向后台程序输入' };
function confirmDialog(req = {}, rule = null) {
  const kind = KIND_TEXT[req.kind] || '运行命令';
  const lines = [`连接：${visible(req.key || '未命名连接', 120)}`];
  if (req.name) lines.push(`程序名：${visible(req.name, 80)}`);
  lines.push(`工作目录：${visible(req.cwd, 500)}`);
  if (req.shell) lines.push(`Shell：${req.shell === 'cmd' ? 'cmd' : 'PowerShell'}`);
  if (req.timeout) lines.push(`超时：${Number(req.timeout) || 0} 秒`);
  lines.push('', req.kind === 'send_input' ? '输入内容：' : '命令：', visible(req.command, 4000), '',
    '命令会以你的 Windows 账号运行，可以做你能做的任何事。看不懂或不是你让 Hark 做的，请点「拒绝」。');
  if (rule) lines.push('', `「允许并记住」：以后在 ${visible(rule.workspace, 500)} 里运行以「${visible(ruleText(rule), 600)}」开头的命令不再询问（可在本地连接 → 工具里删除）。`);
  const buttons = ['拒绝', '允许' + (req.kind === 'send_input' ? '输入' : '运行')];
  if (rule) buttons.push('允许并记住');
  return { type: 'warning', title: 'HarkTabs', buttons, defaultId: 0, cancelId: 0, noLink: true,
    message: `Hark 请求在这台电脑上${kind}`, detail: lines.join('\n') };
}

// ---------- 文件访问范围（与 hark_mcp.py 的 file_access 保持一致） ----------
// restricted 受限：只在工作区内 / sandbox 沙箱模式：读取整个磁盘，工作区外写入要在电脑上确认 / full 完全访问。
// 缺省（旧配置）= restricted，由 HarkTabs 升级时迁移为 sandbox；全新安装直接是 sandbox。永久禁止列表在三种模式下都生效。
const FILE_ACCESS = ['restricted', 'sandbox', 'full'];
const FILE_ACCESS_TEXT = { restricted: '受限', sandbox: '沙箱模式', full: '完全访问' };
const fileAccessOf = config => FILE_ACCESS.includes(config?.file_access) ? config.file_access : 'restricted';
function normalizeFileAccess(value) {
  if (!FILE_ACCESS.includes(value)) throw Error('请选择文件访问范围');
  return value;
}

// 工作区外写入的确认框：拒绝（默认）/ 允许一次 / 允许并加入工作区（把目标所在文件夹加为可读写工作区）
const OP_TEXT = { write_file: '写入文件', edit_file: '修改文件', create_folder: '新建文件夹', move_path: '移动 / 重命名', delete_path: '删除（移到回收站）' };
const winDir = p => { const s = String(p || '').replace(/\//g, '\\'); const i = s.lastIndexOf('\\'); return i <= 2 && /^[A-Za-z]:/.test(s) ? s.slice(0, 3) : i > 0 ? s.slice(0, i) : s; };
// 「允许并加入工作区」要加的文件夹：每个目标的上一级文件夹（新建文件夹时是它的上一级），去重。
// 磁盘根目录、网络共享根、用户文件夹本身、C:\Users、Windows 目录、HarkTabs 自己的目录太大或不该作为工作区 → 不提供这个按钮。
function workspaceSuggestion(paths, { platform = process.platform, home = '', systemRoot = '', protectedDirs = [] } = {}) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 4) return [];
  const key = platform === 'win32' ? winKey : p => String(p || '').replace(/\/+$/, '');
  const dirOf = platform === 'win32' ? winDir : p => path.posix.dirname(String(p));
  const out = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim() || /[\u0000-\u001f]/.test(raw)) return [];
    const folder = cleanPath(dirOf(raw.trim()), platform);
    if (!isAbsoluteFor(folder, platform)) return [];
    const k = key(folder);
    const tooBig = platform === 'win32'
      ? /^[a-z]:\\?$/.test(k) || /^\\\\[^\\]+\\[^\\]+$/.test(k)
      : k === '' || k === '/';
    const banned = [home, home && (platform === 'win32' ? winDir(home) : path.posix.dirname(home))].filter(Boolean).some(h => key(h) === k)
      || (systemRoot && (k === key(systemRoot) || k.startsWith(key(systemRoot) + (platform === 'win32' ? '\\' : '/'))))
      || protectedDirs.filter(Boolean).some(d => k === key(d) || k.startsWith(key(d) + (platform === 'win32' ? '\\' : '/')) || key(d).startsWith(k + (platform === 'win32' ? '\\' : '/')));
    if (tooBig || banned) return [];
    if (!out.some(f => key(f) === k)) out.push(folder);
  }
  return out;
}
function fileWriteDialog(req = {}, folders = []) {
  const op = OP_TEXT[req.op] || '修改文件';
  const paths = (Array.isArray(req.paths) ? req.paths : []).slice(0, 4).map(p => visible(p, 500));
  const lines = [`连接：${visible(req.key || '未命名连接', 120)}`, `操作：${op}`, '', paths.length > 1 ? '位置：' : '位置：' + (paths[0] || visible(req.cwd, 500))];
  if (paths.length > 1) lines.push(...paths.map(p => '  ' + p));
  lines.push('', '说明：' + visible(req.command, 1200));
  if (req.preview) lines.push('', '内容预览：', visible(req.preview, 1000));
  lines.push('', '这个位置不在可读写工作区里（当前为「沙箱模式」）。不是你让 Hark 做的，请点「拒绝」。');
  if (folders.length) lines.push('', `「允许并加入工作区」：这次允许，并把 ${folders.map(f => visible(f, 300)).join('、')} 加为可读写工作区，以后在里面写入不再询问（可在本地连接 → 工作区里移除）。`);
  const buttons = ['拒绝', '允许一次'];
  if (folders.length) buttons.push('允许并加入工作区');
  return { type: 'warning', title: 'HarkTabs', buttons, defaultId: 0, cancelId: 0, noLink: true,
    message: `Hark 请求在工作区外${op}`, detail: lines.join('\n') };
}

// ---------- 应用控制（与 hark_mcp.py 的 app_name / APP_NEVER / APP_TERMINAL 保持一致） ----------
// config.app_control = { apps: ['antigravity.exe', ...], confirm_input: false, ask: true }。默认关闭（工具开关默认关）。
// ask（默认开）：名单外的程序第一次被使用时在电脑上弹窗：拒绝 / 允许 30 分钟 / 允许并加入名单；关掉则只能用名单里的程序。
// APP_NEVER：HarkTabs 自己、注册表、凭据界面等永远不能被控制。
// APP_TERMINAL：终端和 Shell 不能加入名单，只能每次弹窗允许（最多 30 分钟），并且每一次输入都在电脑上显示内容确认。
const APP_NEVER = new Set(['harktabs.exe', 'regedit.exe', 'mmc.exe', 'consent.exe', 'credentialuibroker.exe', 'lockapp.exe', 'logonui.exe',
  'mstsc.exe', 'taskmgr.exe', 'cloudflared.exe']);
const APP_TERMINAL = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'powershell_ise.exe', 'windowsterminal.exe', 'wt.exe', 'conhost.exe',
  'openconsole.exe', 'wsl.exe', 'wslhost.exe', 'bash.exe', 'mintty.exe', 'python.exe', 'pythonw.exe', 'py.exe']);
const MAX_APPS = 50;
const APP_NAME = /^[\p{L}\p{N}_ .()+\-]{1,100}\.exe$/u;
function appName(name, terminals = false) {
  if (typeof name !== 'string') return null;
  let n = name.trim().toLowerCase();
  if (!n || /[\\/:]/.test(n)) return null;
  if (!n.endsWith('.exe')) n += '.exe';
  return APP_NAME.test(n) && !APP_NEVER.has(n) && (terminals || !APP_TERMINAL.has(n)) ? n : null;
}
function appControlOf(config) {
  const raw = config?.app_control && typeof config.app_control === 'object' ? config.app_control : {};
  const apps = [];
  for (const a of (Array.isArray(raw.apps) ? raw.apps : []).slice(0, MAX_APPS)) { const n = appName(a); if (n && !apps.includes(n)) apps.push(n); }
  // 敏感按键信任：只能是名单里的程序（终端进不了名单，所以永远不行）
  const sensitiveKeys = [];
  for (const a of (Array.isArray(raw.sensitive_keys) ? raw.sensitive_keys : []).slice(0, MAX_APPS)) { const n = appName(a); if (n && apps.includes(n) && !sensitiveKeys.includes(n)) sensitiveKeys.push(n); }
  return { apps, confirmInput: raw.confirm_input === true, ask: raw.ask !== false, sensitiveKeys };
}
// 界面提交：{ apps?: [...], confirmInput?: bool, ask?: bool }；名单里每一项都要是有效的程序名，否则整次保存失败并说明原因
function normalizeAppControl(input, current = { apps: [], confirmInput: false, ask: true }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('应用控制设置无效');
  const list = input.apps === undefined ? current.apps : input.apps;
  if (!Array.isArray(list)) throw Error('应用名单无效');
  if (list.length > MAX_APPS) throw Error(`最多 ${MAX_APPS} 个应用`);
  const apps = [];
  for (const raw of list) {
    const n = appName(raw);
    if (!n) {
      const plain = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/(\.exe)?$/, '.exe') : '';
      throw Error(APP_TERMINAL.has(plain) ? `「${raw}」是终端，不能加入名单；Hark 要用时会每次弹窗问你，输入的每条内容也会先给你看`
        : APP_NEVER.has(plain) ? `「${raw}」不能被控制（HarkTabs 自己和系统界面永远不允许）` : `请填写程序文件名，例如 Antigravity.exe：${String(raw ?? '')}`);
    }
    if (!apps.includes(n)) apps.push(n);
  }
  const confirmInput = input.confirmInput === undefined ? !!current.confirmInput : input.confirmInput;
  const ask = input.ask === undefined ? current.ask !== false : input.ask;
  if (typeof confirmInput !== 'boolean' || typeof ask !== 'boolean') throw Error('设置无效');
  const trustList = input.sensitiveKeys === undefined ? (current.sensitiveKeys || []) : input.sensitiveKeys;
  if (!Array.isArray(trustList)) throw Error('敏感按键信任名单无效');
  const sensitiveKeys = [];
  for (const raw of trustList.slice(0, MAX_APPS)) { const n = appName(raw); if (n && apps.includes(n) && !sensitiveKeys.includes(n)) sensitiveKeys.push(n); }
  return { apps, confirm_input: confirmInput, ask, sensitive_keys: sensitiveKeys };
}
// 名单外程序第一次被使用：拒绝 / 允许 30 分钟 / 允许并加入名单（终端没有第三项）
function appAccessDialog(req = {}) {
  const exe = appName(req.exe, true) || '';
  const terminal = APP_TERMINAL.has(exe);
  const lines = [`连接：${visible(req.key || '未命名连接', 120)}`, `程序：${visible(exe, 100)}`, `窗口：${visible(req.title || req.cwd, 400)}`, '',
    terminal ? '这是终端。允许后 30 分钟内 Hark 可以查看、截图这个程序的窗口；每次要在里面输入或按键，都会再弹窗把内容给你看，你同意才执行。'
      : 'Hark 想查看、截图这个程序的窗口，并可能在里面输入文字和按键。被控程序能做的事 Hark 都可能间接做到。',
    '', '不是你让 Hark 做的，请点「拒绝」。'];
  if (!terminal) lines.push('「允许并加入名单」：以后不再询问（可在本地连接 → 应用控制里移除）。');
  const buttons = ['拒绝', '允许 30 分钟'];
  if (!terminal) buttons.push('允许并加入名单');
  return { type: 'warning', title: 'HarkTabs', buttons, defaultId: 0, cancelId: 0, noLink: true,
    message: `Hark 请求控制「${visible(exe, 100)}」的窗口`, detail: lines.join('\n') };
}
function appInputDialog(req = {}) {
  const typing = req.op !== 'send_keys';
  const terminal = req.terminal === true || APP_TERMINAL.has(appName(req.exe, true) || '');
  const sensitive = Array.isArray(req.sensitive) ? req.sensitive.filter(k => typeof k === 'string').slice(0, 30) : [];
  const lines = [`连接：${visible(req.key || '未命名连接', 120)}`, `窗口：${visible(req.cwd, 400)}`, '', typing ? '要输入的文字：' : '要发送的按键：', visible(req.command, 3000), '',
    terminal ? '这是终端：输入的内容会被当作命令执行，等同于在你的电脑上运行命令。请看清楚再允许。'
      : '会像你亲自打字一样输入到这个窗口，被控应用能做的事（例如运行命令）Hark 都可能间接做到。',
    ...(sensitive.length ? ['', `敏感按键：${visible(sensitive.join('、'), 300)}`,
      'Win 键、Alt+Tab、Alt+F4、Ctrl+Esc 等可能离开这个窗口或打开系统界面（开始菜单、任务管理器、运行框）。在虚拟机连接窗口里它们会发给虚拟机。',
      ...(terminal ? [] : ['「允许并信任这个程序」：以后这个程序的敏感按键不再询问（可在本地连接 → 应用控制里取消）。'])] : []),
    '不是你让 Hark 做的，请点「拒绝」。'];
  const buttons = ['拒绝', typing ? '允许输入' : '允许发送'];
  if (sensitive.length && !terminal) buttons.push('允许并信任这个程序');  // 写入应用控制的敏感按键信任名单
  return { type: 'warning', title: 'HarkTabs', buttons, defaultId: 0, cancelId: 0, noLink: true,
    message: sensitive.length ? 'Hark 请求发送敏感按键' : terminal ? `Hark 请求在终端里${typing ? '输入' : '按键'}` : `Hark 请求${typing ? '在窗口中输入文字' : '向窗口发送按键'}`, detail: lines.join('\n') };
}

module.exports = { FILE_ACCESS, FILE_ACCESS_TEXT, fileAccessOf, normalizeFileAccess, workspaceSuggestion, fileWriteDialog, OP_TEXT,
  APP_NEVER, APP_TERMINAL, appName, appControlOf, normalizeAppControl, appInputDialog, appAccessDialog, MODES, TOOLS, TOOL_NAMES, MAX_WORKSPACES, workspacesOf, toolsOf, normalizeWorkspaces, normalizeTools, confirmDialog, visible,
  APPROVAL_MODES, APPROVAL_TEXT, MAX_RULES, SHELL_PROGRAMS, parseCommand, programKey, plainToken, plainProgram, ruleText,
  commandsOf, normalizeRule, normalizeCommands, rememberRule, ruleMatches };
