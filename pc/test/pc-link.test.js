'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../pc-link');
const { resolveCommand } = require('../mcp-command');

const KEY = 'hmcp_' + 'K'.repeat(43);
const BUNDLED = 'C:\\Apps\\HarkTabs\\resources\\HarkMCP';
L.setBundledDir(BUNDLED);

test('PATH is re-read from HKLM + HKCU, %vars% expanded, current PATH kept, no duplicates', () => {
  const reg = {
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment': Buffer.from('\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\...\\Environment\r\n    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files (x86)\\cloudflared\\\r\n'),
    'HKCU\\Environment': Buffer.from('\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\Microsoft\\WinGet\\Links;%NOPE%\\x\r\n')
  };
  const env = { Path: 'C:\\Windows\\system32;D:\\old', SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  const out = L.refreshPath({ platform: 'win32', env, readReg: k => reg[k] });
  assert.equal(out.Path, 'C:\\Windows\\system32;C:\\Program Files (x86)\\cloudflared\\;C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links;%NOPE%\\x;D:\\old');
  assert.equal(env.Path, 'C:\\Windows\\system32;D:\\old', 'process env not mutated');
  assert.equal(Object.keys(out).filter(k => k.toLowerCase() === 'path').length, 1);
  assert.equal(L.refreshPath({ platform: 'linux', env, readReg: () => { throw Error('no'); } }).Path, env.Path);
  assert.equal(L.refreshPath({ platform: 'win32', env, readReg: () => { throw Error('reg missing'); } }).Path, env.Path);
});

test('cloudflared resolves from WinGet Packages and where.exe', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
  const pkg = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Cloudflare.cloudflared_Microsoft.Winget.Source_8wekyb3d8bbwe\\cloudflared.exe';
  assert.equal(resolveCommand('cloudflared tunnel run x', { platform: 'win32', env, exists: f => f === pkg, readdir: () => ['Other.App', 'Cloudflare.cloudflared_Microsoft.Winget.Source_8wekyb3d8bbwe'] }), `"${pkg}" tunnel run x`);
  assert.equal(resolveCommand('cloudflared tunnel run x', { platform: 'win32', env, exists: () => false, readdir: () => [], where: () => 'D:\\tools\\cloudflared.exe\r\n' }), '"D:\\tools\\cloudflared.exe" tunnel run x');
  assert.equal(resolveCommand('cloudflared tunnel run x', { platform: 'win32', env, exists: () => false, readdir: () => [], where: () => '' }), 'cloudflared tunnel run x');
});

test('child output decoded as GBK when not UTF-8; line decoder keeps split characters', () => {
  const gbk = Buffer.from([0x27, 0x63, 0x6c, 0x6f, 0x75, 0x64, 0x66, 0x6c, 0x61, 0x72, 0x65, 0x64, 0x27, 0x20, 0xb2, 0xbb, 0xca, 0xc7, 0xc4, 0xda, 0xb2, 0xbf, 0xbb, 0xf2, 0xcd, 0xe2, 0xb2, 0xbf, 0xc3, 0xfc, 0xc1, 0xee]);
  assert.equal(L.decodeOutput(gbk), "'cloudflared' 不是内部或外部命令");
  assert.equal(L.decodeOutput(Buffer.from('正常 UTF-8')), '正常 UTF-8');
  const out = []; const d = L.lineDecoder(t => out.push(t));
  const u = Buffer.from('第一行\n第二行\n');
  d.push(u.subarray(0, 4)); d.push(u.subarray(4)); d.flush();
  assert.equal(out.join(''), '第一行\n第二行\n');
});

test('slug: ascii part of the name + short id, unique; key parsing; prompt has no key', () => {
  assert.equal(L.slug('Alice 主号', 'amh3k2xyz'), 'alice-3k2xyz');
  assert.equal(L.slug('账号1', 'a1'), 'hark-1-a1');
  assert.equal(L.slug('主号', 'a1', ['hark-a1', 'hark-a1-2']), 'hark-a1-3');
  assert.match(L.slug('A'.repeat(50), 'abc'), /^a{20}-abc$/);
  assert.equal(L.parseKey(`\n${KEY}\r\n`), KEY);
  assert.equal(L.parseKey('Traceback ...'), '');
  assert.equal(L.redact(`oops ${KEY} oops`), 'oops hmcp_*** oops');
  const p = L.onboardingPrompt({ keyName: 'hark-a1', url: 'https://mcp.example.com/mcp' });
  for (const s of ['request_secret', 'api_key', 'mcp.example.com', 'mcp_servers add', 'streamable_http', 'bearer', 'host_suffixes', 'list_projects', 'git worktree add ..\\wt-hark-a1 -b hark/hark-a1', 'gh CLI', '不要']) assert.ok(p.includes(s), s);
  assert.ok(!/hmcp_/.test(p));
});

test('entries picked by command / name; config normalized', () => {
  const mcp = [{ id: 't', name: 'Cloudflare 隧道', cmd: 'cloudflared tunnel run --url localhost:8765 hark-mcp' }, { id: 's', name: '电脑 MCP', cmd: 'py hark_mcp.py', cwd: 'E:\\x' }];
  assert.deepEqual(L.pickEntries(mcp, L.normalizeConfig({})), { serviceId: 's', tunnelId: 't' });
  assert.deepEqual(L.pickEntries(mcp, L.normalizeConfig({ serviceId: 't', tunnelId: 's' })), { serviceId: 't', tunnelId: 's' });
  assert.deepEqual(L.pickEntries([{ id: 'x', name: '电脑 MCP', cmd: 'run.bat' }, { id: 'y', name: '我的隧道', cmd: 'go.bat' }], L.normalizeConfig({})), { serviceId: 'x', tunnelId: 'y' });
  const c = L.normalizeConfig({ url: 'javascript:alert(1)', enabled: 'yes' });
  assert.equal(c.url, ''); assert.equal(c.enabled, false); assert.equal(c.dir, BUNDLED, 'default = bundled HarkMCP'); assert.equal(c.python, 'py');
  assert.equal(L.normalizeConfig({ url: 'https://mcp.example.com/mcp' }).url, 'https://mcp.example.com/mcp');
  assert.deepEqual(L.splitCommand('"C:\\Program Files\\Py\\python.exe" -X utf8'), ['C:\\Program Files\\Py\\python.exe', '-X', 'utf8']);
});

test('clipboard guard clears after 60 s only if the key is still there', () => {
  let clip = '', timers = [];
  const clipboard = { writeText: t => { clip = t; }, readText: () => clip };
  const fake = { setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: () => {} };
  const g = L.clipboardGuard({ clipboard, timers: fake });
  g.copy(KEY); assert.equal(clip, KEY); assert.equal(timers[0].ms, 60000);
  timers[0].f(); assert.equal(clip, '');
  g.copy(KEY); clip = 'user copied something else'; timers[1].f(); assert.equal(clip, 'user copied something else');
});

function harness(over = {}) {
  const cfg = { accounts: [{ id: 'a1', name: 'Smile' }, { id: 'a2', name: '账号2' }],
    mcp: [{ id: 's', name: '电脑 MCP', cmd: 'py hark_mcp.py' }, { id: 't', name: 'Cloudflare 隧道', cmd: 'cloudflared tunnel run hark-mcp' }] };
  const st = { s: 'stopped', t: 'stopped' }, calls = [], logs = [], notes = [], prompts = [];
  let clip = '';
  const timers = [];
  const pc = L.createPcLink({
    cfg: () => cfg, save: () => calls.push('save'), push: () => {}, log: (l, m) => logs.push(`${l} ${m}`),
    services: { start: id => { st[id] = 'running'; calls.push('start:' + id); }, stop: id => { st[id] = 'stopped'; calls.push('stop:' + id); },
      restart: async id => { calls.push('restart:' + id); }, status: id => ({ status: st[id], log: st[id] === 'error' ? ['boom line'] : [] }) },
    run: async (file, args, opts) => {
      calls.push(['run', file, ...args].join(' ')); assert.equal(opts.cwd, cfg.pcLink.dir); assert.ok(opts.env.PATHMARK);
      if (args[0] === '-c') return over.probe ? over.probe() : { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      if (args.includes('newkey')) return over.newkey ? over.newkey() : { code: 0, stdout: Buffer.from(KEY + '\n'), stderr: Buffer.alloc(0) };
      if (args.includes('revoke')) return { code: 0, stdout: Buffer.from("Revoked 'x'."), stderr: Buffer.alloc(0) };
      return { code: 0, stdout: Buffer.from('main\n'), stderr: Buffer.alloc(0) };
    },
    keepServices: over.keepServices, setLocalAccess: over.setLocalAccess,
    env: () => ({ PATHMARK: '1' }), exists: () => true,
    clipboard: { writeText: t => { clip = t; }, readText: () => clip },
    timers: { setTimeout: (f, ms) => { timers.push({ f, ms }); return 1; }, clearTimeout: () => {} },
    confirm: async o => { notes.push(o); return over.confirm ?? 1; },
    notify: o => notes.push(o),
    sendPrompt: async (id, text) => { prompts.push([id, text]); return over.send || { ok: true }; },
    openUrl: u => calls.push('open:' + u), install: over.install
  });
  return { pc, cfg, st, calls, logs, notes, prompts, timers, clip: () => clip };
}

test('master switch starts / stops both; status dot', async () => {
  const h = harness();
  assert.equal(h.pc.view().status, 'off');
  assert.equal(h.pc.setMaster(true).ok, true);
  assert.deepEqual(h.calls.filter(c => /^(start|stop)/.test(c)), ['start:s', 'start:t']);
  assert.equal(h.cfg.pcLink.enabled, true); assert.equal(h.pc.view().status, 'running');
  h.st.t = 'waiting'; const w = h.pc.view(); assert.equal(w.status, 'waiting'); assert.match(w.reason, /0 连接/);
  assert.equal(L.parseTunnelReadyUrl('2026-11-28T03:03:10Z INF Starting metrics server on 127.0.0.1:20241/metrics'), 'http://127.0.0.1:20241/ready');
  assert.equal(L.parseTunnelReadyUrl('unrelated line'), '');
  assert.equal(L.isTunnelReadyPayload('{"status":503,"readyConnections":0}', 503), false);
  assert.equal(L.isTunnelReadyPayload('{"status":200,"readyConnections":0}', 200), false);
  assert.equal(L.isTunnelReadyPayload('{"status":200,"readyConnections":4}', 200), true);
  h.st.t = 'error'; const v = h.pc.view(); assert.equal(v.status, 'error'); assert.match(v.reason, /Cloudflare 隧道出错：boom line/);
  h.pc.setMaster(false);
  assert.deepEqual(h.calls.filter(c => /^stop/.test(c)), ['stop:s', 'stop:t']); assert.equal(h.cfg.pcLink.enabled, false);
  assert.equal(h.pc.restore().skipped, true, 'no restore when it was off');
  h.cfg.pcLink.enabled = true; h.calls.length = 0; h.pc.restore(); assert.deepEqual(h.calls.filter(c => /^start/.test(c)), ['start:s', 'start:t']);
  const none = harness(); none.cfg.mcp = []; assert.equal(none.pc.setMaster(true).ok, false); assert.equal(none.cfg.pcLink.enabled, false);
  assert.deepEqual(none.cfg.mcp.map(m => [m.name, m.cmd, m.cwd]), [['电脑 MCP', 'py hark_mcp.py', BUNDLED]], 'master on with no 电脑 MCP entry adds one (bundled), then asks for the tunnel');
});

test('toggle ON: newkey + restart + clipboard + prompt; never logs the key; OFF: revoke + restart', async () => {
  const h = harness();
  h.pc.setMaster(true); h.calls.length = 0;
  const r = await h.pc.setAccount('a1', true);
  assert.equal(r.ok, true); assert.equal(r.keyName, 'smile-a1');
  assert.ok(h.calls.includes('run py hark_mcp.py newkey smile-a1 --account-id a1'));
  assert.ok(h.calls.indexOf('restart:s') > h.calls.indexOf('run py hark_mcp.py newkey smile-a1 --account-id a1'));
  assert.equal(h.clip(), KEY); assert.equal(h.timers.at(-1).ms, 60000);
  assert.equal(h.cfg.accounts[0].pcKey, 'smile-a1');
  assert.equal(h.prompts.length, 1); assert.equal(h.prompts[0][0], 'a1'); assert.ok(!h.prompts[0][1].includes(KEY));
  assert.ok(h.notes.some(n => n.message === L.CLIP_TOAST));
  assert.ok(!JSON.stringify([h.logs, h.cfg, h.notes, h.prompts, r]).includes(KEY), 'key only in clipboard');
  h.timers.at(-1).f(); assert.equal(h.clip(), '', 'clipboard cleared after 60 s');
  h.calls.length = 0;
  const off = await h.pc.setAccount('a1', false);
  assert.equal(off.ok, true); assert.deepEqual(h.calls.filter(c => c !== 'save'), ['run py hark_mcp.py revoke smile-a1', 'restart:s']);
  assert.equal(h.cfg.accounts[0].pcKey, undefined);
});

test('toggle ON with master off offers to turn it on; send failure leaves message; newkey failure is redacted', async () => {
  const h = harness({ send: { ok: false, msg: '发送按钮没有响应' } });
  const r = await h.pc.setAccount('a2', true);
  assert.equal(r.ok, true); assert.equal(r.sent, false);
  assert.equal(h.notes[0].buttons[1], '开启本地连接并继续'); assert.equal(h.cfg.pcLink.enabled, true);
  assert.ok(h.notes.some(n => /手动点发送/.test(n.detail || '')));
  assert.equal(h.cfg.accounts[1].pcKey, 'hark-2-a2');
  const c = harness({ confirm: 0 }); assert.equal((await c.pc.setAccount('a1', true)).canceled, true); assert.equal(c.cfg.accounts[0].pcKey, undefined);
  const bad = harness({ newkey: () => ({ code: 1, stdout: Buffer.from(KEY), stderr: Buffer.from('error ' + KEY) }) });
  bad.pc.setMaster(true);
  const f = await bad.pc.setAccount('a1', true);
  assert.equal(f.ok, false); assert.ok(!f.msg.includes(KEY)); assert.equal(bad.cfg.accounts[0].pcKey, undefined); assert.equal(bad.clip(), '');
});

test('startup: missing hark_mcp.py → bundled; 电脑 MCP entry repointed; others untouched', () => {
  const OLD = 'C:\\OldApps\\HarkTabs\\HarkMCP';
  const exists = f => f === BUNDLED + '\\hark_mcp.py' || f === 'D:\\mine\\hark_mcp.py';
  const cfg = { pcLink: { dir: 'C:\\OldApps\\HarkTabs\\HarkMCP\\', enabled: true },
    mcp: [{ id: 's', name: '电脑 MCP', cmd: 'py -u C:\\OldApps\\HarkTabs\\HarkMCP\\hark_mcp.py', cwd: OLD },
      { id: 'q', name: '电脑 MCP 2', cmd: 'py "C:\\OldApps\\HarkTabs\\HarkMCP\\hark_mcp.py"' },
      { id: 'k', name: 'custom', cmd: 'py hark_mcp.py', cwd: 'D:\\mine' },
      { id: 't', name: '隧道', cmd: 'cloudflared tunnel run x', cwd: OLD }] };
  const r = L.startupMigrate(cfg, { bundledDir: BUNDLED, exists });
  assert.equal(r.changed, true); assert.equal(cfg.pcLink.dir, BUNDLED); assert.equal(cfg.pcLink.prevDir, 'C:\\OldApps\\HarkTabs\\HarkMCP\\'); assert.equal(cfg.pcLink.enabled, true);
  assert.deepEqual(cfg.mcp.map(m => [m.cmd, m.cwd]), [['py -u hark_mcp.py', BUNDLED], ['py hark_mcp.py', BUNDLED], ['py hark_mcp.py', 'D:\\mine'], ['cloudflared tunnel run x', OLD]]);
  assert.deepEqual(r.repointed, ['s', 'q']);
  // 自定义文件夹里有 hark_mcp.py：不动；没有：改用自带
  const keep = { pcLink: { dir: 'D:\\mine' }, mcp: [] };
  assert.equal(L.startupMigrate(keep, { bundledDir: BUNDLED, exists }).changed, false); assert.equal(keep.pcLink.dir, 'D:\\mine');
  const gone = { pcLink: { dir: 'D:\\gone' }, mcp: [{ id: 's', name: '电脑 MCP', cmd: 'py hark_mcp.py', cwd: 'D:\\gone' }] };
  L.startupMigrate(gone, { bundledDir: BUNDLED, exists });
  assert.equal(gone.pcLink.dir, BUNDLED); assert.equal(gone.pcLink.prevDir, 'D:\\gone'); assert.equal(gone.mcp[0].cwd, BUNDLED);
  // 全新配置：默认就是自带的，不记 prevDir
  const fresh = { mcp: [] }; L.startupMigrate(fresh, { bundledDir: BUNDLED, exists });
  assert.equal(fresh.pcLink.dir, BUNDLED); assert.equal(fresh.pcLink.prevDir, '');
  // 再跑一次：幂等
  const again = L.startupMigrate(cfg, { bundledDir: BUNDLED, exists });
  assert.equal(again.changed, false); assert.equal(cfg.pcLink.prevDir, 'C:\\OldApps\\HarkTabs\\HarkMCP\\');
});

test('settings: bundled dir allowed even inside install dir; other folders inside install dir refused; add-service keeps user entries', () => {
  const h = harness();
  const inst = 'C:\\Apps\\HarkTabs';
  const pc = L.createPcLink({ ...{ cfg: () => h.cfg, save() {}, push() {}, log() {}, services: { status: () => ({ status: 'stopped', log: [] }) } }, installDir: () => inst });
  assert.equal(pc.setConfig({ dir: BUNDLED }).ok, true);
  const bad = pc.setConfig({ dir: inst + '\\HarkMCP' }); assert.equal(bad.ok, false); assert.match(bad.msg, /安装目录/);
  assert.equal(pc.setConfig({ dir: '' }).ok, true); assert.equal(h.cfg.pcLink.dir, BUNDLED, 'empty = bundled');
  const a = pc.addService(); assert.equal(a.existed, true); assert.equal(h.cfg.mcp.length, 2, 'existing 电脑 MCP entry reused');
});

test('deps: import ok once → cached; py missing → python.org; mcp missing → confirm → pip install --user -r requirements.txt', async () => {
  const ok = harness(); ok.cfg.pcLink = { dir: BUNDLED };
  assert.equal((await ok.pc.ensureDeps()).ok, true); assert.equal((await ok.pc.ensureDeps()).ok, true);
  assert.equal(ok.calls.filter(c => /-c import mcp/.test(c)).length, 1, 'positive check cached per session'); assert.equal(ok.pc.depsReady(), true);

  const nopy = harness({ probe: () => ({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.from('spawn py ENOENT') }) }); nopy.cfg.pcLink = { dir: BUNDLED };
  const r1 = await nopy.pc.ensureDeps();
  assert.equal(r1.ok, false); assert.match(r1.msg, /python\.org\/downloads/); assert.match(r1.msg, /Add python\.exe to PATH/);
  assert.ok(nopy.calls.includes('open:https://www.python.org/downloads/')); assert.equal(nopy.pc.view().deps.state, 'nopython');
  assert.equal(nopy.notes[0].buttons[1], '打开 Python 下载页');

  let probes = 0; const lines = [];
  const miss = harness({ probe: () => (++probes === 1 ? { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("ModuleNotFoundError: No module named 'mcp'") } : { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    install: async (file, args, opts) => { lines.push([file, ...args].join(' ')); opts.onLine('Successfully installed mcp-2.3.0'); return { code: 0 }; } });
  miss.cfg.pcLink = { dir: BUNDLED };
  const r2 = await miss.pc.ensureDeps();
  assert.equal(r2.ok, true); assert.equal(miss.notes[0].message, '缺少 Python 依赖 mcp，现在自动安装吗？');
  assert.deepEqual(lines, ['py -m pip install --user -r ' + BUNDLED + '\\requirements.txt']);
  assert.ok(miss.pc.view().deps.log.some(l => /Successfully installed/.test(l)), 'progress shown in the MCP page');

  const fail = harness({ probe: () => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('No module named mcp') }), install: async () => ({ code: 1 }) });
  fail.cfg.pcLink = { dir: BUNDLED };
  const r3 = await fail.pc.ensureDeps(); assert.equal(r3.ok, false); assert.match(r3.msg, /py -m pip install --user -r "C:\\Apps\\HarkTabs\\resources\\HarkMCP\\requirements\.txt"/);
  assert.equal(fail.pc.view().deps.state, 'failed'); assert.equal(fail.pc.depsReady(), false);

  const cancel = harness({ confirm: 0, probe: () => ({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('No module named mcp') }) }); cancel.cfg.pcLink = { dir: BUNDLED, enabled: true };
  const r4 = await cancel.pc.setAccount('a1', true); assert.equal(r4.ok, false); assert.match(r4.msg, /pip install/);
  assert.ok(!cancel.calls.some(c => /newkey/.test(c)), 'newkey not run without mcp');
});

test('reissue: revokes the old key name (even if gone) and sends a new key', async () => {
  const h = harness(); h.pc.setMaster(true);
  h.cfg.accounts[0].pcKey = 'smile-a1'; h.calls.length = 0;
  const r = await h.pc.reissue('a1');
  assert.equal(r.ok, true); assert.ok(h.calls.indexOf('run py hark_mcp.py revoke smile-a1') < h.calls.findIndex(c => /newkey/.test(c)));
  assert.equal(h.clip(), KEY); assert.equal(h.prompts.length, 1);
});

test('bundled HarkMCP: script in repo, packaged via extraResources, keys/logs git-ignored', () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const ex = pkg.build.extraResources.find(x => x.from === 'HarkMCP');
  assert.ok(ex && ex.to === 'HarkMCP' && ex.filter.includes('hark_mcp.py') && ex.filter.includes('requirements.txt') && !ex.filter.some(f => /config|logs/.test(f)));
  for (const f of ['hark_mcp.py', 'requirements.txt', 'start.bat']) assert.ok(fs.existsSync(path.join(root, 'HarkMCP', f)), f);
  const py = fs.readFileSync(path.join(root, 'HarkMCP', 'hark_mcp.py'), 'utf8');
  assert.match(py, /HARKMCP_HOME/); assert.match(py, /HARKMCP_OLD_CONFIG/); assert.match(py, /"HarkTabs" \/ "HarkMCP"/);
  const gi = fs.readFileSync(path.join(root, '..', '.gitignore'), 'utf8');
  for (const l of ['pc/HarkMCP/config.json', 'pc/HarkMCP/logs/', 'pc/HarkMCP/__pycache__/']) assert.ok(gi.split(/\r?\n/).includes(l), l);
  const nsh = fs.readFileSync(path.join(root, 'build', 'installer.nsh'), 'utf8');
  assert.match(nsh, /!macro customInit\s+!insertmacro harkMcpKeepKeys/);
  assert.match(nsh, /!macro customCheckAppRunning\s+!insertmacro harkMcpKeepKeys/);
  assert.match(nsh, /SetShellVarContext current/);
  assert.match(nsh, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\HarkMCP\\config\.json"\s+\$\{AndIfNot\} \$\{FileExists\} "\$APPDATA\\HarkTabs\\HarkMCP\\config\.json"/);
  assert.match(nsh, /CopyFiles \/SILENT "\$INSTDIR\\HarkMCP\\config\.json" "\$APPDATA\\HarkTabs\\HarkMCP"/);
  assert.ok(!/[^\x00-\x7f]/.test(nsh), 'installer.nsh ASCII only');
});

test('hark_mcp.py data folder + migration (Python)', t => {
  const { spawnSync } = require('node:child_process'), path = require('node:path');
  const python = process.env.HARKTABS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const r = spawnSync(python, [path.join(__dirname, 'harkmcp-data.py')], { encoding: 'utf8', timeout: 120000 });
  if (r.error && r.error.code === 'ENOENT') return t.skip('Python not installed');
  assert.equal(r.status, 0, r.stderr);
});

test('closing local access keeps collaboration services running and restores without enabling local access', () => {
  const permissions = [], h = harness({ keepServices: () => true, setLocalAccess: on => permissions.push(on) });
  h.pc.setMaster(true); h.calls.length = 0;
  h.pc.setMaster(false);
  assert.equal(h.cfg.pcLink.enabled, false);
  assert.deepEqual(permissions, [true, false]);
  assert.ok(!h.calls.some(c => /^stop:/.test(c)));
  assert.deepEqual(h.st, { s: 'running', t: 'running' });
  h.st.s = h.st.t = 'stopped'; h.calls.length = 0;
  assert.equal(h.pc.restore().ok, true);
  assert.equal(h.cfg.pcLink.enabled, false);
  assert.deepEqual(h.calls.filter(c => /^start:/.test(c)), ['start:s', 'start:t']);
  assert.equal(permissions.at(-1), false);
});
