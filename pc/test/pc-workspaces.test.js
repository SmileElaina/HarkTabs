'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ws = require('../pc-workspaces');
const access = require('../mcp-access');
const { createConfirmServer } = require('../pc-confirm');

test('old roots migrate to read-write workspaces; tools default file on, run off', () => {
  assert.deepEqual(ws.workspacesOf({ roots: ['D:\\code', ' '] }), [{ path: 'D:\\code', mode: 'write' }]);
  assert.deepEqual(ws.workspacesOf({ roots: ['D:\\code'], workspaces: [] }), []);
  assert.deepEqual(ws.workspacesOf({ workspaces: [{ path: 'E:\\x', mode: 'nope' }, { path: '' }] }), [{ path: 'E:\\x', mode: 'read' }]);
  const tools = ws.toolsOf({ tools: { read_file: false, bogus: true } });
  assert.equal(tools.read_file, false);
  assert.equal(tools.write_file, true);
  assert.equal(tools.run_command, false);
  assert.equal(tools.start_process, false);
  assert.equal('bogus' in tools, false);
  assert.ok(ws.TOOLS.filter(t => t.confirm).every(t => t.group === 'run' && !t.on));
});

test('workspace list validation: absolute, deduped case-insensitively on Windows, protected folders refused', () => {
  const win = { platform: 'win32', protectedDirs: ['C:\\Users\\me\\AppData\\Roaming\\HarkTabs', 'C:\\Program Files\\HarkTabs'] };
  assert.deepEqual(ws.normalizeWorkspaces([{ path: 'D:/Code/', mode: 'write' }, { path: 'd:\\code', mode: 'read' }, { path: 'E:\\', mode: 'read' }, { path: '\\\\nas\\share\\proj', mode: 'read' }], win),
    [{ path: 'D:\\Code', mode: 'write' }, { path: 'E:\\', mode: 'read' }, { path: '\\\\nas\\share\\proj', mode: 'read' }]);
  assert.throws(() => ws.normalizeWorkspaces([{ path: 'relative\\dir', mode: 'read' }], win), /完整路径/);
  assert.throws(() => ws.normalizeWorkspaces([{ path: '\\\\?\\C:\\x', mode: 'read' }], win), /完整路径/);
  assert.throws(() => ws.normalizeWorkspaces([{ path: 'D:\\x', mode: 'admin' }], win), /只读或可读写/);
  assert.throws(() => ws.normalizeWorkspaces([{ path: 'c:\\users\\me\\appdata\\roaming\\harktabs\\HarkMCP', mode: 'read' }], win), /HarkTabs 自己使用/);
  assert.throws(() => ws.normalizeWorkspaces([{ path: 'C:\\Program Files\\HarkTabs', mode: 'write' }], win), /HarkTabs 自己使用/);
  assert.deepEqual(ws.normalizeWorkspaces([{ path: 'C:\\Program Files\\HarkTabsOther', mode: 'read' }], win), [{ path: 'C:\\Program Files\\HarkTabsOther', mode: 'read' }]);
  assert.throws(() => ws.normalizeWorkspaces('D:\\x', win), /无效/);
  assert.throws(() => ws.normalizeTools({ rm_rf: true }), /未知工具/);
  assert.throws(() => ws.normalizeTools({ run_command: 'yes' }), /无效/);
});

test('confirmation dialog shows command, cwd, connection and makes hidden characters visible', () => {
  const d = ws.confirmDialog({ kind: 'run_command', key: '主控', command: 'echo safe\u202e;del x', cwd: 'D:\\code', shell: 'powershell', timeout: 120 });
  assert.equal(d.defaultId, 0); assert.equal(d.cancelId, 0);
  assert.deepEqual(d.buttons, ['拒绝', '允许运行']);
  assert.match(d.detail, /D:\\code/); assert.match(d.detail, /主控/); assert.match(d.detail, /<U\+202E>/);
  assert.equal(d.detail.includes('\u202e'), false);
  assert.match(ws.confirmDialog({ command: 'x'.repeat(5000), cwd: 'D:\\' }).detail, /只显示前 4000/);
});

function post(url, token, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') }));
    });
    req.on('error', reject); req.end(data);
  });
}

test('confirm channel: token and local host required, approve / deny, one dialog at a time, queue limit, timeout denies', async t => {
  const asked = [];
  let answer = true, release = null, active = 0, maxActive = 0;
  const server = createConfirmServer({ timeoutMs: 300, ask: async (req, signal) => {
    asked.push(req); active++; maxActive = Math.max(maxActive, active);
    try {
      if (answer === 'hang') return await new Promise(resolve => signal.addEventListener('abort', () => resolve(true)));
      if (answer === 'wait') return await new Promise(r => { release = () => r(true); signal.addEventListener('abort', () => r(false)); });
      return answer;
    } finally { active--; }
  } });
  const url = await server.start();
  t.after(() => server.close());
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/confirm$/);
  const body = { kind: 'run_command', key: 'k', command: 'echo hi', cwd: 'D:\\code', shell: 'powershell', timeout: 5 };
  assert.equal((await post(url, '', body)).status, 401);
  assert.equal((await post(url, 'wrong', body)).status, 401);
  assert.equal((await post(url, server.token, body, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(url, server.token, body, { Host: 'evil.example' })).status, 403);
  assert.equal((await post(url, server.token, 'not json')).status, 400);
  assert.equal(asked.length, 0, 'nothing reaches the user without a valid request');
  assert.deepEqual((await post(url, server.token, body)).body, { approved: true });
  answer = false;
  assert.equal((await post(url, server.token, body)).body.approved, false);
  answer = 'hang';
  assert.equal((await post(url, server.token, body)).body.approved, false, 'unanswered dialog times out as a refusal');
  answer = 'wait';
  const first = post(url, server.token, body), second = post(url, server.token, body);
  await new Promise(r => setTimeout(r, 50));
  const third = await post(url, server.token, body);
  assert.equal(third.status, 429); assert.equal(third.body.approved, false);
  release();
  assert.equal((await first).body.approved, true);
  assert.equal((await second).body.approved, false, 'queued request that nobody answers times out as a refusal');
  assert.equal(maxActive, 1, 'dialogs are shown one at a time');
  assert.equal(asked.at(-1).cwd, 'D:\\code');
});

test('workspaces and tool switches are saved in the HarkMCP data folder and require the updated service', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-ws-svc-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-ws-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-ws-proj-'));
  t.after(() => [cwd, home, project].forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  fs.writeFileSync(path.join(cwd, 'hark_mcp.py'), 'HARKTABS_ACCESS_VERSION = 1\n');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ roots: [project], port: 8765, keys: { k: 'legacy' } }));
  const service = { cwd, home, cmd: 'py hark_mcp.py', port: 8765 };
  const before = access.describe(service);
  assert.equal(before.installed, false, 'version-1 script must be updated before it can honour read-only workspaces');
  assert.deepEqual(before.workspaces, [{ path: project, mode: 'write' }]);
  assert.throws(() => access.setWorkspaces(service, []), /更新本机 MCP/);
  access.install(service);
  assert.equal(access.describe(service).installed, true);
  const other = path.join(project, 'sub');
  access.setWorkspaces(service, [{ path: project, mode: 'read' }, { path: other, mode: 'write' }], { platform: process.platform });
  let saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.workspaces, [{ path: project, mode: 'read' }, { path: other, mode: 'write' }]);
  assert.deepEqual(saved.roots, [project, other]);
  assert.equal(saved.keys.k, 'legacy');
  assert.throws(() => access.setWorkspaces(service, [{ path: path.join(home, 'x'), mode: 'read' }], { platform: process.platform }), /HarkTabs 自己使用/);
  access.setTools(service, { run_command: true });
  saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(saved.tools.run_command, true);
  assert.equal(saved.tools.read_file, true);
  assert.equal(access.describe(service).tools.run_command, true);
  assert.throws(() => access.setTools(service, { anything: true }), /未知工具/);
});

// ---------- 运行命令的授权 ----------
const cases = require('./command-rules-cases.json');

test('command parsing matches the shared cases (same table as hark_mcp.py)', () => {
  for (const [command, shell, tokens] of cases.parse) {
    const parsed = ws.parseCommand(command, shell);
    if (tokens === null) assert.equal(parsed.tokens, undefined, `${JSON.stringify(command)} (${shell}) must never match a rule`), assert.ok(parsed.reason);
    else assert.deepEqual(parsed.tokens, tokens, `${JSON.stringify(command)} (${shell})`);
  }
});

test('rule matching: program + argument prefix, case-insensitive program on Windows, no paths', () => {
  for (const [rule, command, expected] of cases.match) {
    const r = ws.normalizeRule({ command: rule }, { platform: 'win32' });
    assert.equal(ws.ruleMatches(r, command, 'powershell', 'win32'), expected, `${rule} vs ${command}`);
    assert.equal(ws.ruleMatches(r, command, 'cmd', 'win32'), expected, `${rule} vs ${command} (cmd)`);
  }
  assert.equal(ws.ruleMatches({ program: 'git', args: [] }, 'GIT status', 'powershell', 'linux'), false, 'case-sensitive off Windows');
});

test('rules: validation, scope must be a read-write workspace, shells refused, dedupe', () => {
  const workspaces = [{ path: 'D:\\Code', mode: 'write' }, { path: 'E:\\Docs', mode: 'read' }];
  const opts = { platform: 'win32', workspaces };
  assert.deepEqual(ws.normalizeRule({ command: 'Git.exe status', workspace: 'd:/code/' }, opts), { program: 'git', args: ['status'], workspace: 'D:\\Code' });
  assert.deepEqual(ws.normalizeRule({ program: 'npm', args: ['test'] }, opts), { program: 'npm', args: ['test'], workspace: '*' });
  assert.throws(() => ws.normalizeRule({ command: 'git status', workspace: 'E:\\Docs' }, opts), /可读写工作区/);
  assert.throws(() => ws.normalizeRule({ command: 'git status', workspace: 'F:\\Other' }, opts), /可读写工作区/);
  assert.throws(() => ws.normalizeRule({ command: 'git status && del x' }, opts), /连接、重定向/);
  assert.throws(() => ws.normalizeRule({ command: 'C:\\tools\\git.exe status' }, opts), /路径/);
  for (const shell of ['cmd', 'PowerShell.exe', 'pwsh', 'wsl', 'iex', 'Start-Process']) assert.throws(() => ws.normalizeRule({ command: shell + ' x' }, opts), /任意命令/);
  assert.throws(() => ws.normalizeRule({ program: 'git', args: ['a b'] }, opts), /空格或引号/);
  assert.throws(() => ws.normalizeRule({ command: '' }, opts), /为空|程序名/);
  const saved = ws.normalizeCommands({ approval: 'rules', rules: [{ command: 'git status' }, { command: 'GIT status' }, { command: 'git status', workspace: 'D:\\Code' }] }, opts);
  assert.deepEqual(saved, { approval: 'rules', rules: [{ program: 'git', args: ['status'], workspace: '*' }, { program: 'git', args: ['status'], workspace: 'D:\\Code' }] });
  assert.throws(() => ws.normalizeCommands({ approval: 'sometimes' }, opts), /授权方式/);
  // 只改模式时保留现有规则；工作区被移除后，已有规则仍可保存（不生效），新规则不能指向它
  const current = { approval: 'rules', rules: [{ program: 'git', args: [], workspace: 'X:\\Gone' }] };
  assert.deepEqual(ws.normalizeCommands({ approval: 'ask' }, { ...opts, current }), { approval: 'ask', rules: current.rules });
  assert.throws(() => ws.normalizeCommands({ rules: [...current.rules, { command: 'npm test', workspace: 'Y:\\Gone' }] }, { ...opts, current }), /可读写工作区/);
});

test('reading config: absent = 每次确认 with no rules; bad rules are ignored', () => {
  assert.deepEqual(ws.commandsOf({}), { approval: 'ask', rules: [] });
  assert.deepEqual(ws.commandsOf({ commands: { approval: 'yolo', rules: 'x' } }), { approval: 'ask', rules: [] });
  assert.deepEqual(ws.commandsOf({ commands: { approval: 'all', rules: [{ program: 'cmd', args: ['/c'] }, { program: 'C:\\x\\git' }, { program: 'git', args: ['a b'] }, { program: 'GIT.exe', args: ['status'], workspace: 'D:\\c' }] } }, 'win32'),
    { approval: 'all', rules: [{ program: 'git', args: ['status'], workspace: 'D:\\c' }] });
});

test('「允许并记住」: only in 按规则放行, only for plain run / start commands, rule derived from the command itself', () => {
  const workspaces = [{ path: 'D:\\Code', mode: 'write' }];
  const opts = { platform: 'win32', workspaces, approval: 'rules' };
  const req = { kind: 'run_command', command: 'npm.cmd test -- --watch', cwd: 'D:\\Code\\app', shell: 'powershell', workspace: 'd:\\code', key: '主控', rule: { program: 'cmd' } };
  const rule = ws.rememberRule(req, opts);
  assert.deepEqual(rule, { program: 'npm', args: ['test', '--', '--watch'], workspace: 'D:\\Code' });
  assert.equal(ws.rememberRule(req, { ...opts, approval: 'ask' }), null);
  assert.equal(ws.rememberRule({ ...req, command: 'npm test && del x' }, opts), null);
  assert.equal(ws.rememberRule({ ...req, command: 'cmd /c npm test' }, opts), null);
  assert.equal(ws.rememberRule({ ...req, kind: 'send_input' }, opts), null);
  assert.equal(ws.rememberRule({ ...req, workspace: 'E:\\Elsewhere' }, opts), null);
  assert.equal(ws.rememberRule({ ...req, command: 'git commit -m "two words"' }, opts), null, 'arguments with spaces cannot become a rule');
  const d = ws.confirmDialog(req, rule);
  assert.deepEqual(d.buttons, ['拒绝', '允许运行', '允许并记住']);
  assert.equal(d.defaultId, 0); assert.equal(d.cancelId, 0);
  assert.match(d.detail, /npm test -- --watch/); assert.match(d.detail, /D:\\Code/);
  assert.deepEqual(ws.confirmDialog(req).buttons, ['拒绝', '允许运行']);
});

test('command settings are saved next to the workspaces and rules can be appended', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-cmd-svc-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-cmd-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-cmd-proj-'));
  t.after(() => [cwd, home, project].forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  fs.copyFileSync(path.join(__dirname, '..', 'hark-mcp', 'hark_mcp.py'), path.join(cwd, 'hark_mcp.py'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ workspaces: [{ path: project, mode: 'write' }], port: 8765, keys: {} }));
  const service = { cwd, home, cmd: 'py hark_mcp.py', port: 8765 };
  assert.deepEqual(access.describe(service).commands, { approval: 'ask', rules: [] }, 'absent = 每次确认');
  access.setCommands(service, { approval: 'rules', rules: [{ command: 'git status', workspace: project }] }, { platform: process.platform });
  access.addCommandRule(service, { program: 'npm', args: ['test'], workspace: '*' }, { platform: process.platform });
  access.addCommandRule(service, { program: 'npm', args: ['test'], workspace: '*' }, { platform: process.platform });
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.commands, { approval: 'rules', rules: [{ program: 'git', args: ['status'], workspace: project }, { program: 'npm', args: ['test'], workspace: '*' }] });
  access.setCommands(service, { approval: 'all' }, { platform: process.platform });
  assert.equal(access.describe(service).commands.approval, 'all');
  assert.equal(access.describe(service).commands.rules.length, 2);
  assert.throws(() => access.setCommands(service, { rules: [{ command: 'powershell -c x' }] }), /任意命令/);
});

test('confirm channel passes workspace and service id through to the dialog', async t => {
  let seen = null;
  const server = createConfirmServer({ timeoutMs: 300, ask: async req => { seen = req; return true; } });
  const url = await server.start();
  t.after(() => server.close());
  await post(url, server.token, { kind: 'run_command', command: 'git status', cwd: 'D:\\c', shell: 'cmd', workspace: 'D:\\c', service: 'computer' });
  assert.equal(seen.workspace, 'D:\\c'); assert.equal(seen.service, 'computer');
});

// ---------- 文件访问范围 / 工作区外写入确认 / 应用控制 ----------
test('file access level: missing = 受限, three levels, app tools default off and grouped', () => {
  assert.equal(ws.fileAccessOf({}), 'restricted');
  assert.equal(ws.fileAccessOf({ file_access: 'nope' }), 'restricted');
  assert.equal(ws.fileAccessOf({ file_access: 'sandbox' }), 'sandbox');
  assert.equal(ws.normalizeFileAccess('full'), 'full');
  assert.throws(() => ws.normalizeFileAccess('everything'), /文件访问范围/);
  const app = ws.TOOLS.filter(t => t.group === 'app').map(t => t.name);
  assert.deepEqual(app, ['list_windows', 'focus_window', 'screenshot_window', 'read_window_text', 'type_text', 'send_keys']);
  assert.ok(ws.TOOLS.filter(t => t.group === 'app').every(t => !t.on));
  const tools = ws.toolsOf({});
  for (const n of app) assert.equal(tools[n], false, n);
  assert.deepEqual(ws.normalizeTools({ type_text: true }), { type_text: true });
});

test('「允许并加入工作区」 suggests the parent folders, never drive roots, the user folder, Windows or HarkTabs folders', () => {
  const opts = { platform: 'win32', home: 'C:\\Users\\me', systemRoot: 'C:\\Windows', protectedDirs: ['C:\\Users\\me\\AppData\\Roaming\\HarkTabs', 'C:\\Program Files\\HarkTabs'] };
  assert.deepEqual(ws.workspaceSuggestion(['D:\\Notes\\a.txt'], opts), ['D:\\Notes']);
  assert.deepEqual(ws.workspaceSuggestion(['D:/Notes/a.txt', 'd:\\notes\\b.txt'], opts), ['D:\\Notes'], 'deduped case-insensitively');
  assert.deepEqual(ws.workspaceSuggestion(['D:\\Notes\\a.txt', 'E:\\Out\\b.txt'], opts), ['D:\\Notes', 'E:\\Out'], 'move: both ends');
  assert.deepEqual(ws.workspaceSuggestion(['C:\\Users\\me\\Documents\\x.docx'], opts), ['C:\\Users\\me\\Documents']);
  for (const bad of [['D:\\a.txt'], ['C:\\Users\\me\\x.txt'], ['C:\\Users\\other'], ['C:\\Windows\\System32\\x.dll'], ['\\\\nas\\share\\x.txt'],
    ['C:\\Users\\me\\AppData\\Roaming\\HarkTabs\\x\\y.json'], ['C:\\Users\\me\\AppData\\Roaming\\x.txt'], ['relative\\x.txt'], [], 'D:\\x\\y.txt', ['D:\\a\\b', 'D:\\c.txt']])
    assert.deepEqual(ws.workspaceSuggestion(bad, opts), [], JSON.stringify(bad));
  assert.deepEqual(ws.workspaceSuggestion(['\\\\nas\\share\\proj\\x.txt'], opts), ['\\\\nas\\share\\proj']);
});

test('write dialog: 拒绝 is the default; third button only with a suggested folder; hidden characters shown', () => {
  const req = { kind: 'file_write', op: 'move_path', key: '主控', command: 'move D:\\a\\x.txt -> E:\\b\\x.txt', cwd: 'D:\\a', paths: ['D:\\a\\x.txt', 'E:\\b\\x\u202e.txt'], preview: 'hello' };
  const d = ws.fileWriteDialog(req, ['D:\\a', 'E:\\b']);
  assert.deepEqual(d.buttons, ['拒绝', '允许一次', '允许并加入工作区']);
  assert.equal(d.defaultId, 0); assert.equal(d.cancelId, 0);
  assert.match(d.message, /移动/); assert.match(d.detail, /E:\\b/); assert.match(d.detail, /<U\+202E>/); assert.match(d.detail, /hello/);
  assert.deepEqual(ws.fileWriteDialog(req, []).buttons, ['拒绝', '允许一次']);
  const a = ws.appInputDialog({ kind: 'app_input', op: 'type_text', command: '修复登录页', cwd: 'Antigravity [antigravity.exe]' });
  assert.deepEqual(a.buttons, ['拒绝', '允许输入']); assert.equal(a.defaultId, 0); assert.match(a.detail, /修复登录页/);
  assert.deepEqual(ws.appInputDialog({ op: 'send_keys', command: 'ctrl+enter' }).buttons, ['拒绝', '允许发送']);
  const k = ws.appInputDialog({ op: 'send_keys', command: 'win+r', sensitive: ['win+r'] });
  assert.match(k.message, /敏感按键/); assert.match(k.detail, /敏感按键：win\+r/); assert.equal(k.defaultId, 0);
  assert.deepEqual(k.buttons, ['拒绝', '允许发送', '允许并信任这个程序']);
  assert.deepEqual(ws.appInputDialog({ op: 'send_keys', command: 'win', sensitive: ['win'], terminal: true }).buttons, ['拒绝', '允许发送'], '终端不能信任');
  assert.doesNotMatch(ws.appInputDialog({ op: 'send_keys', command: 'enter' }).detail, /敏感按键/);
});

test('app names match the shared cases (same table as hark_mcp.py); app control settings', () => {
  for (const [raw, expected] of require('./app-control-cases.json').names) assert.equal(ws.appName(raw), expected, raw);
  assert.deepEqual(ws.appControlOf({ app_control: { apps: ['Antigravity', 'antigravity.exe', 'cmd.exe', 3], confirm_input: 'yes' } }), { apps: ['antigravity.exe'], confirmInput: false, ask: true, sensitiveKeys: [] });
  assert.deepEqual(ws.normalizeAppControl({ apps: ['Antigravity.exe', 'Code'] }), { apps: ['antigravity.exe', 'code.exe'], confirm_input: false, ask: true, sensitive_keys: [] });
  assert.deepEqual(ws.normalizeAppControl({ confirmInput: true }, { apps: ['code.exe'], confirmInput: false }), { apps: ['code.exe'], confirm_input: true, ask: true, sensitive_keys: [] });
  assert.deepEqual(ws.normalizeAppControl({ ask: false }, { apps: [], confirmInput: false, ask: true }), { apps: [], confirm_input: false, ask: false, sensitive_keys: [] });
  assert.equal(ws.appControlOf({ app_control: { ask: false } }).ask, false);
  // 敏感按键信任只能是名单里的程序；移出名单就失效；终端进不来
  assert.deepEqual(ws.appControlOf({ app_control: { apps: ['vmconnect.exe'], sensitive_keys: ['VMConnect', 'code.exe', 'cmd.exe'] } }).sensitiveKeys, ['vmconnect.exe']);
  assert.deepEqual(ws.normalizeAppControl({ sensitiveKeys: ['vmconnect', 'powershell'] }, { apps: ['vmconnect.exe'], confirmInput: false, ask: true, sensitiveKeys: [] }).sensitive_keys, ['vmconnect.exe']);
  assert.deepEqual(ws.normalizeAppControl({ apps: [] }, { apps: ['vmconnect.exe'], confirmInput: false, ask: true, sensitiveKeys: ['vmconnect.exe'] }).sensitive_keys, []);
  assert.throws(() => ws.normalizeAppControl({ sensitiveKeys: 'x' }), /无效/);
  assert.equal(ws.appName('cmd', true), 'cmd.exe'); assert.equal(ws.appName('HarkTabs', true), null);
  assert.throws(() => ws.normalizeAppControl({ apps: ['HarkTabs.exe'] }), /不能被控制/);
  assert.throws(() => ws.normalizeAppControl({ apps: ['powershell'] }), /是终端/);
  const term = ws.appAccessDialog({ exe: 'cmd.exe', title: 'cmd' }), app = ws.appAccessDialog({ exe: 'chrome.exe', title: 'x' });
  assert.deepEqual(term.buttons, ['拒绝', '允许 30 分钟']); assert.deepEqual(app.buttons, ['拒绝', '允许 30 分钟', '允许并加入名单']);
  assert.match(ws.appInputDialog({ exe: 'cmd.exe', command: 'dir', terminal: true }).message, /终端/);
  assert.throws(() => ws.normalizeAppControl({ apps: ['C:\\x\\a.exe'] }), /程序文件名/);
  assert.throws(() => ws.normalizeAppControl({ apps: 'x' }), /无效/);
  assert.throws(() => ws.normalizeAppControl({ confirmInput: 'yes' }), /无效/);
});

test('file access, app control and 「加入工作区」 are saved in the HarkMCP config; upgrade migrates once to 沙箱模式', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-sb-svc-')), home = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-sb-home-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-sb-proj-')), other = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-sb-other-'));
  t.after(() => [cwd, home, project, other].forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  const service = { cwd, home, cmd: 'py hark_mcp.py', port: 8765 };
  fs.writeFileSync(path.join(cwd, 'hark_mcp.py'), 'HARKTABS_ACCESS_VERSION = 2\n');
  assert.equal(access.migrateFileAccess(service), false, 'no config yet: the service creates one in 沙箱模式');
  assert.equal(access.describe(service).fileAccess, 'sandbox', 'fresh default shown as 沙箱模式');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ workspaces: [{ path: project, mode: 'read' }], port: 8765, keys: { k: 'legacy' } }));
  assert.equal(access.describe(service).fileAccess, 'restricted', 'existing config without the key = 受限');
  assert.equal(access.describe(service).installed, false, 'a version-2 script must be updated');
  assert.throws(() => access.setFileAccess(service, 'full'), /更新本机 MCP/);
  assert.equal(access.migrateFileAccess(service), true);
  assert.equal(access.migrateFileAccess(service), false, 'only once');
  let saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(saved.file_access, 'sandbox'); assert.equal(saved.keys.k, 'legacy');
  access.install(service);
  access.setFileAccess(service, 'restricted');
  assert.equal(access.migrateFileAccess(service), false, 'a chosen level is never overwritten');
  assert.throws(() => access.setFileAccess(service, 'root'), /文件访问范围/);
  access.setAppControl(service, { apps: ['Antigravity'] });
  access.setAppControl(service, { confirmInput: true });
  saved = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(saved.app_control, { apps: ['antigravity.exe'], confirm_input: true, ask: true, sensitive_keys: [] });
  assert.deepEqual(access.describe(service).appControl, { apps: ['antigravity.exe'], confirmInput: true, ask: true, sensitiveKeys: [] });
  assert.throws(() => access.setAppControl(service, { apps: ['cmd.exe'] }), /是终端/);
  access.addWorkspaces(service, [project, other], { platform: process.platform });
  assert.deepEqual(access.describe(service).workspaces, [{ path: project, mode: 'write' }, { path: other, mode: 'write' }], 'read-only promoted, new one added');
  assert.throws(() => access.addWorkspaces(service, [path.join(home, 'logs')], { platform: process.platform }), /HarkTabs 自己使用/);
});

test('confirm channel passes write / app-input details through, capped', async t => {
  let seen = null;
  const server = createConfirmServer({ timeoutMs: 300, ask: async req => { seen = req; return true; } });
  const url = await server.start();
  t.after(() => server.close());
  const r = await post(url, server.token, { kind: 'file_write', command: 'create D:\\x\\a.txt', cwd: 'D:\\x', op: 'write_file',
    paths: ['D:\\x\\a.txt', 5, 'b', 'c', 'd', 'e'], preview: 'p'.repeat(5000), service: 'computer', title: 'T', exe: 'antigravity.exe' });
  assert.deepEqual(r.body, { approved: true });
  assert.equal(seen.op, 'write_file'); assert.deepEqual(seen.paths, ['D:\\x\\a.txt', 'b', 'c', 'd']);
  assert.equal(seen.preview.length, 1000); assert.equal(seen.exe, 'antigravity.exe'); assert.equal(seen.title, 'T');

  // sensitive 按键列表完整透传，appInputDialog 触发高风险提示与「允许并信任这个程序」按钮
  const r2 = await post(url, server.token, { kind: 'app_input', command: 'press_keys Alt+F4', cwd: '', exe: 'antigravity.exe', title: 'A1', sensitive: ['Alt+F4', 'Win'] });
  assert.deepEqual(r2.body, { approved: true });
  assert.deepEqual(seen.sensitive, ['Alt+F4', 'Win']);
  const dlg = ws.appInputDialog(seen);
  assert.match(dlg.detail, /Alt\+F4/);
  assert.ok(dlg.buttons.includes('允许并信任这个程序'));
  assert.equal(ws.toolsOf({}).read_image, true);
});
