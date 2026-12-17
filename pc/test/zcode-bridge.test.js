'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const childProcess = require('node:child_process');
const Z = require('../zcode-bridge');
const S = require('../phone-sync');
const { SqliteFile } = require('../sqlite-read');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch {}
const FAKE = path.join(__dirname, 'fixtures', 'fake-zcode.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('等太久了'); await sleep(10); }
}
function fakeTimers() {
  const list = []; let t = 0;
  return {
    setTimeout: (fn, ms) => { const h = { fn, at: t + ms, done: false }; list.push(h); return h; },
    clearTimeout: h => { if (h) h.done = true; },
    advance(ms) { t += ms; for (const h of list) if (!h.done && h.at <= t) { h.done = true; h.fn(); } },
  };
}
const snapDir = root => { const out = []; const walk = d => { for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n), st = fs.statSync(f); out.push([path.relative(root, f), st.size, st.mtimeMs]); if (st.isDirectory()) walk(f); } }; walk(root); return out; };

// 临时 HOME：~/.zcode/v2/tasks-index.sqlite（WAL 模式，和桌面版一样），其余什么都没有
function zHome({ index = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-home-'));
  fs.mkdirSync(path.join(home, '.zcode', 'v2'), { recursive: true });
  fs.writeFileSync(path.join(home, '.zcode', 'v2', 'provider_config.json'), '{"providers":[]}');
  if (index && sqlite) {
    const d = new sqlite.DatabaseSync(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'));
    d.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE projects (project_id TEXT PRIMARY KEY, host_id TEXT, name TEXT, name_overridden INTEGER, position INTEGER, pinned INTEGER, pinned_at INTEGER, deleted INTEGER, deleted_at INTEGER, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE project_roots (project_id TEXT, root_path TEXT, position INTEGER, is_primary INTEGER, PRIMARY KEY (project_id, root_path)) WITHOUT ROWID;
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, root_path TEXT, workspace_path TEXT, pinned INTEGER, archived INTEGER, deleted INTEGER, cli_deleted INTEGER, sort_order INTEGER, updated_at INTEGER, task_status TEXT, mode TEXT, model TEXT);
      CREATE TABLE task_groups (group_id TEXT PRIMARY KEY, name TEXT);`);
    const P = d.prepare('INSERT INTO projects VALUES (?,?,?,0,?,?,0,?,0,0,0)');
    P.run('pj-site', 'local', 'Site', 2, 0, 0); P.run('pj-app', 'local', 'App', 1, 0, 0); P.run('pj-old', 'local', 'Old', 0, 0, 1);
    const R = d.prepare('INSERT INTO project_roots VALUES (?,?,?,?)');
    R.run('pj-app', 'E:\\work\\app\\sub', 1, 0); R.run('pj-app', 'E:\\work\\app', 0, 1); R.run('pj-site', 'D:\\proj\\site', 0, 1); R.run('pj-old', 'C:\\old', 0, 1);
    const T = d.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,0,0,'idle','build','glm')");
    T.run('z1', 'x', 'pj-app', '', '', 0, 0, 0, 0); T.run('z2', 'x', 'pj-app', '', '', 0, 0, 0, 0); T.run('z3', 'x', 'pj-old', '', '', 0, 0, 0, 0);
    T.run('z5', 'x', 'pj-site', '', '', 0, 0, 1, 0); T.run('z6', 'x', 'pj-site', '', '', 0, 1, 0, 0); T.run('z7', 'x', null, '', '', 1, 0, 0, 0);
    d.close();
  }
  return home;
}
function makeBridge(opts = {}, env = {}) {
  const spawns = [];
  const home = opts.home || zHome({ index: false });
  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local'), FAKE_ARGV_LOG: '1', ...env };
  const bridge = new Z.ZcodeBridge({
    findZcode: () => ({ exe: 'C:\\Z\\ZCode.exe', root: 'C:\\Z', cjs: 'C:\\Z\\resources\\glm\\zcode.cjs' }),
    spawn: (cmd, args, o) => { spawns.push({ cmd, args, o }); return childProcess.spawn(process.execPath, [FAKE, ...args.slice(1)], { ...o, cwd: undefined }); },
    deltaMs: 20, backoffMs: [30], idleEndMs: 50, env: baseEnv, home, ...opts,
  });
  return { bridge, spawns, home };
}
const fakeLog = async bridge => (await (await bridge.ensure()).request('fake/log'));
const eventsOf = (bridge, type) => bridge.events.list.filter(e => e.type === type);
const replies = (log, pred = () => true) => log.received.filter(m => !m.method && String(m.id).startsWith('server-') && pred(m));

test('findZcode：ZCODE_BIN > ZCODE_HOME > 设置里的目录 > %LOCALAPPDATA%\\Programs\\ZCode；要有 zcode.cjs', () => {
  const files = new Set(['C:\\Tools\\ZCode\\ZCode.exe', 'C:\\Tools\\ZCode\\resources\\glm\\zcode.cjs', 'C:\\L\\Programs\\ZCode\\ZCode.exe', 'C:\\L\\Programs\\ZCode\\resources\\glm\\zcode.cjs', 'D:\\Z\\ZCode.exe']);
  const fsm = { statSync: f => { if (!files.has(f)) throw Error('no'); return { isFile: () => true }; } };
  const f = (env, dir) => Z.findZcode({ env, dir, platform: 'win32', fsm, probe: () => [] })?.exe || '';
  assert.equal(f({ LOCALAPPDATA: 'C:\\L' }), 'C:\\L\\Programs\\ZCode\\ZCode.exe');
  assert.equal(f({ LOCALAPPDATA: 'C:\\L', ZCODE_HOME: 'C:\\Tools\\ZCode' }), 'C:\\Tools\\ZCode\\ZCode.exe');
  assert.equal(f({ LOCALAPPDATA: 'C:\\L' }, 'C:\\Tools\\ZCode'), 'C:\\Tools\\ZCode\\ZCode.exe');
  assert.equal(f({ ZCODE_BIN: '"C:\\Tools\\ZCode\\ZCode.exe"' }), 'C:\\Tools\\ZCode\\ZCode.exe');
  assert.equal(f({ ZCODE_HOME: 'D:\\Z' }), '', '没有 resources\\glm\\zcode.cjs 不算');
  const z = Z.findZcode({ env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32', fsm });
  assert.equal(z.cjs, 'C:\\L\\Programs\\ZCode\\resources\\glm\\zcode.cjs');
});

test('zcodeVersion：环境变量 > app.asar 里的 package.json > resources\\app\\package.json > 默认', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zroot-'));
  try {
    assert.equal(Z.zcodeVersion(root, { env: {} }), '3.16.3');
    fs.mkdirSync(path.join(root, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'resources', 'app', 'package.json'), '{"version":"3.10.0"}');
    assert.equal(Z.zcodeVersion(root, { env: {} }), '3.10.0');
    // 造一个最小的 asar：pickle 头 + JSON 目录 + 文件内容
    const content = Buffer.from('{"name":"zcode","version":"3.16.3"}');
    const json = Buffer.from(JSON.stringify({ files: { 'package.json': { size: content.length, offset: '0' } } }));
    const pad = (4 - (json.length % 4)) % 4;
    const h = Buffer.alloc(16); h.writeUInt32LE(4, 0); h.writeUInt32LE(8 + json.length + pad, 4); h.writeUInt32LE(4 + json.length + pad, 8); h.writeUInt32LE(json.length, 12);
    fs.writeFileSync(path.join(root, 'resources', 'app.asar'), Buffer.concat([h, json, Buffer.alloc(pad), content]));
    assert.equal(Z.zcodeVersion(root, { env: {} }), '3.16.3');
    assert.equal(Z.zcodeVersion(root, { env: { ZCODE_APP_VERSION: '9.9.9' } }), '9.9.9');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('启动：ZCode.exe + zcode.cjs app-server --stdio、ELECTRON_RUN_AS_NODE、配置文件路径只经环境变量、不用 shell；session/list 当握手', async () => {
  const { bridge, spawns, home } = makeBridge({ getMode: () => 'full' });
  try {
    assert.equal(spawns.length, 0, '没请求前不启动');
    const r = await bridge.call('status', {});
    assert.equal(r.ok, true, r.error);
    assert.equal(spawns[0].cmd, 'C:\\Z\\ZCode.exe');
    assert.deepEqual(spawns[0].args, ['C:\\Z\\resources\\glm\\zcode.cjs', 'app-server', '--stdio']);
    assert.equal(spawns[0].o.shell, false); assert.equal(spawns[0].o.windowsHide, true);
    const log = await fakeLog(bridge);
    assert.equal(log.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(log.env.ZCODE_APP_VERSION, '3.16.3');
    assert.equal(log.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, 'C:\\Z\\resources\\config\\provider\\zcode-builtin.json');
    assert.equal(log.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, (/^[A-Za-z]:|\\/.test(home) ? path.win32 : path.posix).join(home, '.zcode', 'v2', 'provider_config.json'));
    assert.equal(r.result.running, true); assert.equal(r.result.mode, 'full'); assert.equal(r.result.image, false);
    assert.deepEqual(log.received.map(m => m.method).filter(Boolean), ['session/list']);
    assert.ok(log.received.every(m => !('jsonrpc' in m)), '没有 jsonrpc 字段');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('sessions.list + 桌面版分组：项目按 position、跳过已删除项目、置顶 / 已归档、隐藏已删除会话、没有任务行 → 最近；不写 ~/.zcode', { skip: !sqlite && '没有 node:sqlite，造不了测试库' }, async () => {
  const home = zHome();
  const before = snapDir(home);
  const { bridge } = makeBridge({ home });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.projectsSource, 'desktop');
    assert.deepEqual(r.result.projects, [{ id: 'pj-app', name: 'App', roots: ['E:\\work\\app', 'E:\\work\\app\\sub'] }, { id: 'pj-site', name: 'Site', roots: ['D:\\proj\\site'] }]);
    const by = Object.fromEntries(r.result.threads.map(t => [t.id, t]));
    assert.deepEqual(r.result.threads.map(t => t.id), ['z1', 'z2', 'z3', 'z4', 'z6', 'z7'], 'z5 已删除不显示；新 → 旧');
    assert.equal(by.z1.project, 'pj-app'); assert.equal(by.z3.project, null, '项目已删除 → 最近'); assert.equal(by.z4.project, null, '没有任务行 → 最近');
    assert.equal(by.z6.archived, true); assert.deepEqual(by.z7.section, Z.PINNED);
    assert.equal(by.z1.cwd, 'E:\\work\\app'); assert.equal(by.z1.name, '修登录'); assert.equal(by.z1.source, 'zcode');
    assert.equal(by.z1.updatedAt, Math.floor((Date.parse('2026-11-16T10:00:00Z') - 3600000) / 1000));
    assert.deepEqual(snapDir(home), before, '只读，没有建 -shm / -wal');
    // 索引库坏了 → 全部放「最近」，不报错
    fs.writeFileSync(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'), 'garbage');
    const r2 = await bridge.call('sessions.list', { refresh: true });
    assert.equal(r2.ok, true); assert.equal(r2.result.projectsSource, 'none');
    assert.ok(r2.result.threads.every(t => t.project === null && !t.archived && !t.section));
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('session.open：resume（答运行时偏好）+ subscribe + messages → 回合；模型 / 思考强度 / 模式（不给 yolo）', async () => {
  const { bridge, home } = makeBridge();
  try {
    const r = await bridge.call('session.open', { sessionId: 'z1' });
    assert.equal(r.ok, true, r.error);
    const log = await fakeLog(bridge);
    const prefs = replies(log)[0];
    assert.deepEqual(prefs.result, Z.RUNTIME_PREFS);
    assert.deepEqual(log.received.find(m => m.method === 'session/resume').params, { sessionId: 'z1', workspace: { workspacePath: 'E:\\work\\app', workspaceKey: 'k-app' } });
    assert.deepEqual(log.received.find(m => m.method === 'session/subscribe').params, { sessionId: 'z1', deliveryKind: 'desktop-continuous', includeSnapshot: false });
    const t = r.result.turns;
    assert.equal(t.length, 2);
    assert.deepEqual(t[1].items.map(x => [x.kind, x.text || x.command]), [['user', '第一句'], ['reasoning', '想'], ['agent', '收到'], ['command', 'npm test']]);
    assert.deepEqual(t[0].items.map(x => x.text), ['第二句', '好的']);
    assert.equal(r.result.historyMissing, false);
    const cfg = Object.fromEntries(r.result.configOptions.map(c => [c.id, c]));
    assert.deepEqual(cfg.model.options.map(o => o.value), ['zai/glm-4.6', 'zai/glm-4.5-air']);
    assert.equal(cfg.model.currentValue, 'zai/glm-4.6'); assert.equal(cfg.thought_level.currentValue, 'high');
    assert.deepEqual(cfg.mode.options.map(o => o.value), ['build', 'edit', 'plan'], 'yolo 不给手机选');
    assert.equal(r.result.thread.model, 'GLM-4.6（Z.ai）'); assert.equal(r.result.thread.effort, '高');
    assert.equal((await bridge.call('session.open', { sessionId: 'nope' })).code, 'not_found');
    assert.equal((await bridge.call('session.open', { sessionId: '../x' })).code, 'bad_args');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('session.prompt：流式 → 事件（增量合并）、回合完成；ZCode 说忙（-32010）→ busy；运行中再发 → busy；不发图片', async () => {
  const { bridge, home } = makeBridge();
  try {
    const r = await bridge.call('session.prompt', { sessionId: 'z1', text: '慢一点', mode: 'approve' });
    assert.equal(r.ok, true, r.error);
    await until(() => eventsOf(bridge, 'item.delta').length);
    assert.equal((await bridge.call('session.prompt', { sessionId: 'z1', text: '再来' })).code, 'busy');
    await bridge.call('session.cancel', { sessionId: 'z1' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal(eventsOf(bridge, 'turn.completed')[0].data.status, 'interrupted');
    assert.ok((await fakeLog(bridge)).received.some(m => m.method === 'session/stop'));
    const r2 = await bridge.call('session.prompt', { sessionId: 'z1', text: '你好 改标题' });
    assert.equal(r2.ok, true, r2.error);
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    const tid = r2.result.turnId;
    const items = new Map();
    for (const e of bridge.events.list.filter(e => e.turnId === tid)) {
      if (e.type === 'item.completed' || e.type === 'item.started') items.set(e.data.item.id, { ...(items.get(e.data.item.id) || {}), ...e.data.item });
      if (e.type === 'item.delta') { const it = items.get(e.data.itemId); it.text = (it.text || '') + e.data.text; }
    }
    const list = [...items.values()];
    assert.equal(list.find(x => x.kind === 'user').text, '你好 改标题');
    assert.equal(list.find(x => x.kind === 'agent').text, '你好！');
    assert.equal(list.find(x => x.kind === 'reasoning').text, '想一想');
    assert.ok(eventsOf(bridge, 'item.delta').filter(e => e.turnId === tid).length <= 3, '100ms 内的增量合并（你、好 合成一条）');
    assert.equal(eventsOf(bridge, 'turn.completed')[1].data.status, 'completed');
    await until(() => bridge.sessions.get('z1').title === '新标题');
    const busy = await bridge.call('session.prompt', { sessionId: 'z3', text: '忙' });
    assert.equal(busy.code, 'busy'); assert.match(busy.error, /正在运行/);
    assert.equal((await bridge.call('session.prompt', { sessionId: 'z3', text: 'x', images: [{ mimeType: 'image/png', data: 'AAAA' }] })).code, 'bad_args');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('审批：手机允许一次 → 回 allow_once 的 response 原样；电脑卡片拒绝 → deny；永远不选 allow_project；选项只有允许一次 / 拒绝', async () => {
  const cards = [];
  const offerApproval = a => { let resolve; const promise = new Promise(r => { resolve = r; }); const c = { ...a, promise, resolve, cancelled: false, cancel() { c.cancelled = true; resolve(null); } }; cards.push(c); return c; };
  const { bridge, home } = makeBridge({ offerApproval });
  try {
    await bridge.call('session.prompt', { sessionId: 'z1', text: '批准', mode: 'approve' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal(req.data.kind, 'command'); assert.equal(req.data.command, 'rm -rf build'); assert.equal(req.data.cwd, 'E:\\work\\app');
    assert.equal(req.data.allowSession, false); assert.equal(req.data.canAccept, true);
    assert.deepEqual(req.data.options.map(o => [o.optionId, o.kind]), [['allow_once', 'allow_once'], ['deny', 'reject_once']]);
    assert.equal(cards[0].kind, 'zcode'); assert.deepEqual(cards[0].dialog.buttons, ['拒绝', '允许一次']); assert.match(cards[0].dialog.detail, /高风险/);
    const ans = await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'accept' });
    assert.equal(ans.ok, true, ans.error);
    assert.equal(cards[0].cancelled, true, '手机先答 → 电脑卡片撤掉');
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'accept' })).code, 'gone');
    // 第二次：电脑卡片选「拒绝」
    await bridge.call('session.prompt', { sessionId: 'z1', text: '写文件', mode: 'approve' });
    const req2 = await until(() => eventsOf(bridge, 'approval.request')[1]);
    assert.equal(req2.data.kind, 'fileChange'); assert.equal(req2.data.files[0].path, 'E:\\work\\app\\new.txt'); assert.equal(req2.data.files[0].kind, 'add');
    cards[1].resolve({ choice: 0, via: 'pc' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    const log = await fakeLog(bridge);
    const perm = replies(log, m => m.result && 'decision' in m.result).map(m => m.result);
    assert.deepEqual(perm, [{ decision: 'allow', reason: 'Approved once' }, { decision: 'deny', reason: 'User denied' }]);
    assert.ok(replies(log).every(m => !JSON.stringify(m).includes('permissionUpdates')), '绝不回 allow_project');
    assert.deepEqual(eventsOf(bridge, 'approval.resolved').map(e => [e.data.decision, e.data.by]), [['accept', 'phone'], ['decline', 'pc']]);
    const tool = bridge.sessions.get('z1').turns.at(-2).items.find(x => x.kind === 'command');
    assert.equal(tool.status, 'completed'); assert.equal(tool.output, '已完成');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('审批：10 分钟没人答 → 拒绝（假时钟）', async () => {
  const timers = fakeTimers();
  const { bridge, home } = makeBridge({ timers });
  try {
    await bridge.call('session.prompt', { sessionId: 'z1', text: '批准' });
    await until(() => eventsOf(bridge, 'approval.request').length);
    timers.advance(Z.APPROVAL_TTL_MS - 1);
    assert.equal(eventsOf(bridge, 'approval.resolved').length, 0);
    timers.advance(1);
    assert.deepEqual(eventsOf(bridge, 'approval.resolved').map(e => [e.data.decision, e.data.by]), [['decline', 'timeout']]);
    await until(() => eventsOf(bridge, 'turn.completed').length);
    const perm = replies(await fakeLog(bridge), m => m.result && 'decision' in m.result).map(m => m.result.decision);
    assert.deepEqual(perm, ['deny']);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('完全访问：桥自动选允许一次（绝不选 allow_project）、不出卡片、不切 yolo；批准授权：yolo 会话切回 build', async () => {
  const cards = [];
  const { bridge, home } = makeBridge({ offerApproval: a => { cards.push(a); return null; } });
  try {
    await bridge.call('session.prompt', { sessionId: 'z1', text: '批准', mode: 'full' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal(cards.length, 0); assert.equal(eventsOf(bridge, 'approval.request').length, 0);
    let log = await fakeLog(bridge);
    assert.deepEqual(replies(log, m => m.result && 'decision' in m.result).map(m => m.result), [{ decision: 'allow', reason: 'Approved once' }]);
    assert.ok(!log.received.some(m => m.method === 'session/setMode'), '完全访问不改模式');
    // z2 在 yolo：完全访问保持；批准授权切回 build
    await bridge.call('session.prompt', { sessionId: 'z2', text: '你好', mode: 'full' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    log = await fakeLog(bridge);
    assert.ok(!log.received.some(m => m.method === 'session/setMode'));
    await bridge.call('session.prompt', { sessionId: 'z2', text: '你好', mode: 'approve' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 3);
    log = await fakeLog(bridge);
    assert.deepEqual(log.received.filter(m => m.method === 'session/setMode').map(m => m.params), [{ sessionId: 'z2', mode: 'build' }]);
    assert.ok(eventsOf(bridge, 'mode.updated').some(e => e.data.modeId === 'build'));
    // z4 在 plan：批准授权保留
    await bridge.call('session.prompt', { sessionId: 'z4', text: '你好', mode: 'approve' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 4);
    assert.equal((await fakeLog(bridge)).received.filter(m => m.method === 'session/setMode').length, 1);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('提问（requestUserInput）→ 婉拒 + 提示；不认识的服务端请求 → -32601；只读工具（batch）；重试提示；idle 兜底结束回合', async () => {
  const { bridge, home } = makeBridge();
  try {
    await bridge.call('session.prompt', { sessionId: 'z1', text: '问我 只读 重试' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const log = await fakeLog(bridge);
    assert.deepEqual(log.received.find(m => m.userInputReply).userInputReply, { action: 'decline' });
    const items = bridge.sessions.get('z1').turns.at(-1).items;
    assert.ok(items.some(x => x.kind === 'other' && x.type === 'userInput'));
    assert.ok(items.some(x => x.kind === 'other' && x.type === 'retry' && /Model proxy unreachable/.test(x.summary) && /1\/3/.test(x.summary)));
    const ro = items.find(x => x.kind === 'command');
    assert.equal(ro.command, 'echo hi'); assert.equal(ro.status, 'completed'); assert.equal(ro.output, 'hi');
    // 新建（会先收到一个不认识的服务端请求）
    const n = await bridge.call('session.new', { cwd: 'E:\\work\\app' });
    assert.equal(n.ok, true, n.error);
    const log2 = await fakeLog(bridge);
    assert.ok(replies(log2, m => m.error?.code === -32601).length === 1);
    assert.deepEqual(log2.received.find(m => m.method === 'session/create').params, { workspace: { workspacePath: 'E:\\work\\app', workspaceKey: 'k-app' } }, '用已知的 workspaceKey');
    // 只有 state.updated idle、没有 turn.completed → 自己结束
    await bridge.call('session.prompt', { sessionId: 'z3', text: '不完成' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    assert.equal(eventsOf(bridge, 'turn.completed')[1].data.status, 'completed');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('session.new：选项目 → 主目录、项目归属；自定义路径要完整；电脑上发的回合也能看到', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const home = zHome();
  const { bridge } = makeBridge({ home });
  try {
    await bridge.call('sessions.list', {});
    const n = await bridge.call('session.prompt', { projectId: 'pj-site', text: '你好' });
    assert.equal(n.ok, true, n.error);
    const log = await fakeLog(bridge);
    assert.deepEqual(log.received.find(m => m.method === 'session/create').params, { workspace: { workspacePath: 'D:\\proj\\site', workspaceKey: 'k-site' } });
    const s = bridge.sessions.get(n.result.threadId);
    assert.equal(bridge.summary(s).project, 'pj-site');
    assert.equal((await bridge.call('session.new', { projectId: 'pj-old' })).code, 'bad_args', '已删除的项目');
    assert.equal((await bridge.call('session.new', { cwd: 'relative\\x' })).code, 'bad_args');
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    // 有人在电脑上的 ZCode 里发了一条：桥补建回合
    await bridge.call('session.open', { sessionId: 'z3' });
    await (await bridge.ensure()).request('fake/desktopTurn', { sessionId: 'z3' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    const st = eventsOf(bridge, 'turn.started').filter(e => e.threadId === 'z3');
    assert.equal(st.length, 1);
    assert.equal(bridge.sessions.get('z3').turns.at(-1).items.find(x => x.kind === 'agent').text, '你好！');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('config.set：模型 → session/setModel、思考强度 → setThoughtLevel、模式 → setMode；yolo 不行；ZCode 不支持 → unsupported', async () => {
  const { bridge, home } = makeBridge();
  try {
    await bridge.call('session.open', { sessionId: 'z1' });
    let r = await bridge.call('config.set', { sessionId: 'z1', configId: 'model', value: 'zai/glm-4.5-air' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.configOptions.find(c => c.id === 'model').currentValue, 'zai/glm-4.5-air');
    r = await bridge.call('config.set', { sessionId: 'z1', configId: 'thought_level', value: 'low' });
    assert.equal(r.result.configOptions.find(c => c.id === 'thought_level').currentValue, 'low');
    r = await bridge.call('config.set', { sessionId: 'z1', configId: 'mode', value: 'plan' });
    assert.equal(r.result.configOptions.find(c => c.id === 'mode').currentValue, 'plan');
    assert.equal((await bridge.call('config.set', { sessionId: 'z1', configId: 'mode', value: 'yolo' })).code, 'bad_args');
    assert.equal((await bridge.call('mode.set', { sessionId: 'z1', modeId: 'yolo' })).code, 'bad_args');
    assert.equal((await bridge.call('config.set', { sessionId: 'z1', configId: 'model', value: 'x/y' })).code, 'bad_args');
    const log = await fakeLog(bridge);
    assert.deepEqual(log.received.find(m => m.method === 'session/setModel').params, { sessionId: 'z1', model: { providerId: 'zai', modelId: 'glm-4.5-air' } });
    assert.deepEqual(log.received.find(m => m.method === 'session/setThoughtLevel').params, { sessionId: 'z1', thoughtLevel: 'low' });
    assert.ok(eventsOf(bridge, 'config.updated').length >= 3);
    assert.equal((await bridge.call('mode.get', { sessionId: 'z1' })).result.sessionMode, 'plan');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
  const b2 = makeBridge({}, { FAKE_NO_MODEL: '1' });
  try {
    await b2.bridge.call('session.open', { sessionId: 'z1' });
    const r = await b2.bridge.call('config.set', { sessionId: 'z1', configId: 'model', value: 'zai/glm-4.5-air' });
    assert.equal(r.code, 'unsupported'); assert.match(r.error, /电脑上的 ZCode 不支持/);
  } finally { b2.bridge.shutdown(); fs.rmSync(b2.home, { recursive: true, force: true }); }
});

test('崩溃：运行中的回合 failed、退避重启、epoch 变、要重新 resume；空闲 30 分钟关掉', async () => {
  let t = 0;
  const { bridge, spawns, home } = makeBridge({ now: () => Date.now() + t });
  try {
    await bridge.call('session.open', { sessionId: 'z1' });
    await bridge.call('session.prompt', { sessionId: 'z1', text: '慢' });
    await until(() => eventsOf(bridge, 'item.delta').length);
    const epoch = bridge.events.epoch;
    (await bridge.ensure()).request('fake/crash').catch(() => {});
    await until(() => spawns.length === 2 && bridge.running);
    assert.notEqual(bridge.events.epoch, epoch);
    assert.equal(bridge.sessions.get('z1').active, null);
    assert.equal(bridge.sessions.get('z1').turns.at(-1).status, 'failed');
    assert.equal(bridge.sessions.get('z1').loaded, false);
    const r = await bridge.call('session.prompt', { sessionId: 'z1', text: '你好' });
    assert.equal(r.ok, true, r.error);
    await until(() => bridge.events.list.some(e => e.type === 'turn.completed'));
    assert.equal((await fakeLog(bridge)).received.filter(m => m.method === 'session/resume').length, 1, '新进程里重新 resume');
    t += Z.IDLE_MS + 1;
    bridge.checkIdle();
    await until(() => !bridge.running);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('找不到 ZCode：status 不报错但 running=false；其他 op 报 zcode_missing', async () => {
  const bridge = new Z.ZcodeBridge({ findZcode: () => null, home: path.join(os.tmpdir(), 'no-such-home') });
  try {
    const r = await bridge.call('status', {});
    assert.equal(r.ok, true); assert.equal(r.result.running, false); assert.match(r.result.error, /没找到 ZCode/);
    assert.equal((await bridge.call('sessions.list', {})).code, 'zcode_missing');
    assert.equal((await bridge.call('nope', {})).code, 'unknown_op');
  } finally { bridge.shutdown(); }
});

test('不碰 ~/.zcode：HOME 指到临时目录，整套操作下来没有写任何文件', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const home = zHome();
  fs.mkdirSync(path.join(home, '.gemini')); fs.mkdirSync(path.join(home, '.codex'));
  fs.mkdirSync(path.join(home, 'AppData', 'Antigravity'), { recursive: true });
  const before = snapDir(home);
  const { bridge, spawns } = makeBridge({ home, getMode: () => 'full' });
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.open', { sessionId: 'z1' });
    await bridge.call('session.prompt', { sessionId: 'z1', text: '批准 写文件' });
    await bridge.call('session.prompt', { projectId: 'pj-app', text: '你好', mode: 'approve' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    await bridge.call('config.set', { sessionId: 'z1', configId: 'model', value: 'zai/glm-4.5-air' });
    await bridge.call('mode.set', { sessionId: 'z1', modeId: 'plan' });
    assert.equal(spawns[0].o.env.HOME, home);
    assert.deepEqual(snapDir(home), before);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('sqlite-read：和 node:sqlite 读出来一样（WAL 未合并、溢出页、WITHOUT ROWID、多层 B 树）；只读不写', { skip: !sqlite && '没有 node:sqlite' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqr-'));
  const f = path.join(dir, 'a.db');
  try {
    const d = new sqlite.DatabaseSync(f);
    d.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, big TEXT, n REAL, b BLOB); CREATE TABLE w ("k" TEXT, v INTEGER, PRIMARY KEY (k)) WITHOUT ROWID;');
    const ins = d.prepare('INSERT INTO t (name, big, n, b) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 1500; i++) ins.run('名字' + i, i % 100 === 0 ? 'x'.repeat(9000 + i) : 's', i / 3, Buffer.from([i & 255]));
    const iw = d.prepare('INSERT INTO w VALUES (?, ?)');
    for (let i = 0; i < 2000; i++) iw.run('key-' + String(i).padStart(5, '0') + '-'.repeat((i % 7) * 30), i * 1e10);
    assert.ok(fs.statSync(f + '-wal').size > 0, '数据还在 WAL 里');
    const before = snapDir(dir);
    const db = new SqliteFile(f);
    const got = db.rows('t').map(x => [x.id, x.name, x.big.length, x.n, x.b[0]]);
    const want = d.prepare('SELECT * FROM t').all().map(x => [x.id, x.name, x.big.length, x.n, x.b[0]]);
    assert.deepEqual(got, want);
    assert.deepEqual(db.rows('w').map(x => [x.k, x.v]).sort(), d.prepare('SELECT * FROM w').all().map(x => [x.k, x.v]).sort());
    assert.deepEqual(db.columns('w'), ['k', 'v']);
    assert.deepEqual(snapDir(dir), before);
    d.close();
    assert.throws(() => new SqliteFile(path.join(dir, 'nope.db')));
    fs.writeFileSync(path.join(dir, 'bad.db'), 'hello');
    assert.throws(() => new SqliteFile(path.join(dir, 'bad.db')), /不是 SQLite/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- phone-sync 上的 ZCode 接口 ----------
const SECRET = S.newSecret();
function req(port, method, p, body = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    r.on('error', reject); r.end(body);
  });
}
async function withServer(opts, fn) {
  const srv = S.createSyncServer({ getSecret: () => SECRET, buildPayload: () => ({}), ...opts });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.close(); srv.closeAllConnections(); }
}

test('ZCode 加解密：往返、方向绑定、标签和 Codex / Antigravity 都分开', () => {
  const env = S.encryptZcode(SECRET, { a: 1 }, 'pc');
  assert.equal(env.kind, 'zcode');
  assert.deepEqual(S.decryptZcode(SECRET, env, 'pc'), { a: 1 });
  assert.throws(() => S.decryptZcode(SECRET, env, 'phone'));
  assert.throws(() => S.decryptAgy(SECRET, { ...env, kind: 'agy' }, 'pc'));
  assert.throws(() => S.decryptCodex(SECRET, { ...env, kind: 'codex' }, 'pc'));
  assert.equal(S.ZCODE_AUTH_INFO, 'harktabs/zcode/auth/v1'); assert.equal(S.ZCODE_INFO, 'harktabs/zcode/aes-256-gcm/v1');
  assert.deepEqual(S.ZCODE_AAD, { pc: 'HarkTabs zcode v1 pc', phone: 'HarkTabs zcode v1 phone' });
  assert.notEqual(S.zcodeAuthHeader(SECRET, 'GET', '/x', '', { ts: 1, nonce: 'n'.repeat(22) }), S.agyAuthHeader(SECRET, 'GET', '/x', '', { ts: 1, nonce: 'n'.repeat(22) }));
});

test('ZCode 接口：开关关着 403 zcode_disabled、Antigravity 签名 401、rpc 往返、事件长轮询；和其他开关互不影响', async () => {
  let on = false;
  const calls = [];
  const bridge = { call: async (op, args) => { calls.push([op, args]); return { ok: true, result: { pong: op } }; },
    waitEvents: async ({ after }) => ({ epoch: 'ab', seq: after + 1, reset: false, events: [{ seq: after + 1, type: 'x' }] }) };
  await withServer({ zcode: () => on ? bridge : null, agy: () => null, codex: () => null }, async port => {
    const body = JSON.stringify(S.encryptZcode(SECRET, { op: 'status', args: { a: 1 } }, 'phone'));
    let r = await req(port, 'POST', S.ZCODE_RPC_PATH, body, { 'x-harktabs-auth': S.zcodeAuthHeader(SECRET, 'POST', S.ZCODE_RPC_PATH, body) });
    assert.equal(r.status, 403); assert.equal(r.body.error, 'zcode_disabled');
    on = true;
    r = await req(port, 'POST', S.ZCODE_RPC_PATH, body, { 'x-harktabs-auth': S.agyAuthHeader(SECRET, 'POST', S.ZCODE_RPC_PATH, body) });
    assert.equal(r.status, 401);
    r = await req(port, 'POST', S.ZCODE_RPC_PATH, body, { 'x-harktabs-auth': S.zcodeAuthHeader(SECRET, 'POST', S.ZCODE_RPC_PATH, body) });
    assert.equal(r.status, 200);
    const plain = S.decryptZcode(SECRET, r.body, 'pc');
    assert.equal(plain.ok, true); assert.deepEqual(plain.result, { pong: 'status' }); assert.ok(plain.nonce);
    assert.deepEqual(calls, [['status', { a: 1 }]]);
    const p = S.ZCODE_EVENTS_PATH + '?after=5&wait=1';
    r = await req(port, 'GET', p, '', { 'x-harktabs-auth': S.zcodeAuthHeader(SECRET, 'GET', p, '') });
    assert.equal(r.status, 200);
    assert.equal(S.decryptZcode(SECRET, r.body, 'pc').seq, 6);
    // Antigravity 路径仍然是关着的
    const ab = JSON.stringify(S.encryptAgy(SECRET, { op: 'status' }, 'phone'));
    r = await req(port, 'POST', S.AGY_RPC_PATH, ab, { 'x-harktabs-auth': S.agyAuthHeader(SECRET, 'POST', S.AGY_RPC_PATH, ab) });
    assert.equal(r.status, 403); assert.equal(r.body.error, 'agy_disabled');
  });
  await withServer({}, async port => { assert.equal((await req(port, 'POST', S.ZCODE_RPC_PATH, '{}')).status, 404, '没给 zcode 桥 → 404（老服务）'); });
});

test('normalizeConfig：zcode 默认关、档位默认批准授权', () => {
  const c = S.normalizeConfig({});
  assert.equal(c.zcode, false); assert.equal(c.zcodeMode, 'approve');
  assert.equal(S.normalizeConfig({ zcode: true, zcodeMode: 'full' }).zcodeMode, 'full');
  assert.equal(S.normalizeConfig({ zcode: 'yes', zcodeMode: 'x' }).zcode, false);
  assert.equal(S.DEFAULTS.zcode, false);
});

// ---------- 自定义安装目录：注册表卸载项自动探测（只读，注入假的 reg 输出） ----------
const REG_HKCU = [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\268ce9e6-a30b-5890-ad18-d4b3ebba5377',
  '    DisplayName    REG_SZ    ZCode 3.16.3',
  '    UninstallString    REG_SZ    "C:\\Tools\\ZCode\\Uninstall ZCode.exe" /currentuser',
  '    DisplayIcon    REG_SZ    C:\\Tools\\ZCode\\uninstallerIcon.ico',
  '',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other',
  '    DisplayName    REG_SZ    Not It',
  '    UninstallString    REG_SZ    "D:\\Other\\Uninstall ZCode helper.exe"',
  '',
  '搜索结束: 找到 3 匹配。',
].join('\r\n');
const REG_HKLM = [
  'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{ZC}',
  '    DisplayName    REG_SZ    ZCode',
  '    InstallLocation    REG_SZ    F:\\软件\\ZCode Pro\\',
  '    UninstallString    REG_SZ    F:\\软件\\ZCode Pro\\Uninstall ZCode.exe /S',
  '',
].join('\r\n');

test('parseRegQuery / regDir：卸载项的值 → 目录（带引号、带参数、图标序号、中文路径）', () => {
  const e = Z.parseRegQuery(REG_HKCU);
  assert.equal(e.length, 2);
  assert.equal(e[0].values.DisplayName, 'ZCode 3.16.3');
  assert.equal(Z.regDir(e[0].values.UninstallString), 'C:\\Tools\\ZCode');
  assert.equal(Z.regDir('E:\\x\\icon.ico,0'), 'E:\\x');
  assert.equal(Z.regDir('F:\\软件\\ZCode Pro\\Uninstall ZCode.exe /S'), 'F:\\软件\\ZCode Pro');
  assert.equal(Z.regDir('F:\\软件\\ZCode Pro\\', true), 'F:\\软件\\ZCode Pro');
  assert.equal(Z.regDir('relative\\x.exe'), '');
  assert.equal(Z.decodeReg(Buffer.from('ZCode 3.16.3')), 'ZCode 3.16.3');
});

test('zcodeRegistryDirs：只看 DisplayName 含 ZCode 的项；HKCU、HKLM、WOW6432Node 都查；查不了的键跳过', () => {
  const asked = [];
  const query = k => { asked.push(k); if (k.startsWith('HKCU')) return REG_HKCU; if (k.includes('WOW6432Node')) throw Error('找不到'); return REG_HKLM; };
  assert.deepEqual(Z.zcodeRegistryDirs({ query }), ['C:\\Tools\\ZCode', 'F:\\软件\\ZCode Pro']);
  assert.deepEqual(asked, Z.UNINSTALL_KEYS);
});

test('findZcode：固定位置都没有 → 自动探测（注册表 → Program Files），探测结果也要有 ZCode.exe 和 zcode.cjs；现有优先级不变', () => {
  const files = new Set(['C:\\Tools\\ZCode\\ZCode.exe', 'C:\\Tools\\ZCode\\resources\\glm\\zcode.cjs', 'F:\\软件\\ZCode Pro\\ZCode.exe',
    'C:\\L\\Programs\\ZCode\\ZCode.exe', 'C:\\L\\Programs\\ZCode\\resources\\glm\\zcode.cjs', 'C:\\PF\\ZCode\\ZCode.exe', 'C:\\PF\\ZCode\\resources\\glm\\zcode.cjs']);
  const fsm = { statSync: f => { if (!files.has(f)) throw Error('no'); return { isFile: () => true }; } };
  let probed = 0;
  const probe = () => { probed++; return Z.zcodeRegistryDirs({ query: k => k.startsWith('HKCU') ? REG_HKLM + '\r\n' + REG_HKCU : '' }); };
  const z = Z.findZcode({ env: { LOCALAPPDATA: 'C:\\X' }, platform: 'win32', fsm, probe });
  assert.equal(z.exe, 'C:\\Tools\\ZCode\\ZCode.exe', 'F:\\软件\\ZCode Pro 没有 zcode.cjs，跳过'); assert.equal(z.detected, true);
  assert.equal(Z.findZcode({ env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32', fsm, probe }).exe, 'C:\\L\\Programs\\ZCode\\ZCode.exe', '默认位置先于探测');
  assert.equal(probed, 1, '固定位置找到了就不探测');
  assert.equal(Z.findZcode({ env: { ZCODE_HOME: 'C:\\L\\Programs\\ZCode' }, platform: 'win32', fsm, probe }).exe, 'C:\\L\\Programs\\ZCode\\ZCode.exe');
  assert.equal(Z.findZcode({ env: { ProgramFiles: 'C:\\PF' }, platform: 'win32', fsm, probe: () => [] }).exe, 'C:\\PF\\ZCode\\ZCode.exe');
  assert.equal(Z.findZcode({ env: {}, platform: 'win32', fsm, probe: () => { throw Error('reg 坏了'); } }), null);
});

// ---------- 会话列表拿全（3.16.3 不给 limit 只回 50 个，没有 cursor） ----------
test('sessions.list：带 limit 一次拿全（超过 50 个）；握手那一页回满了不直接用', async () => {
  const { bridge, home } = makeBridge({}, { FAKE_MANY: '120' });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.threads.length, 127);
    const lists = (await fakeLog(bridge)).received.filter(m => m.method === 'session/list').map(m => m.params);
    assert.deepEqual(lists, [{}, { limit: 1000 }]);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('sessions.list：老版本不认 limit → 不带参数；app-server 只给一页 → 用桌面版索引里的 id 按 sessionIds 补齐；按 id 也取不到的（存储里没有，打不开）不显示', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const home = zHome();
  // 索引里再加 60 个（m1..m60）和一个 app-server 不认识的（only-idx），一个已删除的（m61）
  const d = new sqlite.DatabaseSync(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'));
  const T = d.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,0,?,'idle','build','glm')");
  for (let i = 1; i <= 61; i++) T.run('m' + i, '索引标题' + i, null, '', 'C:\\Users\\me', 0, 0, i === 61 ? 1 : 0, 0, 1700000000000 - i * 1000);
  T.run('only-idx', '只在索引里', 'pj-app', 'E:\\work\\app', 'E:\\work\\app', 0, 0, 0, 0, 1600000000000);
  d.close();
  const before = snapDir(home);
  const { bridge } = makeBridge({ home }, { FAKE_MANY: '61', FAKE_LIST_CAP: '50', FAKE_STRICT_OLD: '1' });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    const ids = r.result.threads.map(t => t.id);
    assert.equal(ids.length, 7 - 1 + 60, '7 个原有（z5 已删除）+ m1..m60；m61 已删除；only-idx app-server 按 id 也没有');
    assert.ok(ids.includes('m60') && !ids.includes('only-idx') && !ids.includes('m61'));
    const by = Object.fromEntries(r.result.threads.map(t => [t.id, t]));
    assert.equal(by.m60.name, '旧会话60', 'sessionIds 取到的用 app-server 的元数据');
    const lists = (await fakeLog(bridge)).received.filter(m => m.method === 'session/list').map(m => m.params);
    assert.deepEqual(lists.slice(0, 3), [{}, { limit: 1000 }, {}], '握手、带 limit 被拒、不带参数');
    assert.ok(lists.slice(3).every(p => Array.isArray(p.sessionIds) && p.sessionIds.length <= 64));
    assert.ok(bridge.noLimit);
    // 第二次：记住了不认 limit，不再试
    await bridge.call('sessions.list', {});
    const lists2 = (await fakeLog(bridge)).received.filter(m => m.method === 'session/list').map(m => m.params);
    assert.ok(!lists2.slice(lists.length).some(p => p.limit !== undefined));
    assert.deepEqual(snapDir(home), before, '只读');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('sessions.list：不支持 sessionIds 时直接用索引补（标题 / 时间 / 目录 / 项目），跳过没标题没状态的空草稿', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const home = zHome();
  const d = new sqlite.DatabaseSync(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'));
  d.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,0,?,'idle','build','glm')").run('m55', '索引里的', null, '', 'C:\\Users\\me', 0, 0, 0, 0, 1700000000000);
  d.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,0,?,'completed','build','glm')").run('only-idx', '只在索引里', 'pj-app', 'E:\\work\\app', 'E:\\work\\app', 0, 0, 0, 0, 1600000000000);
  d.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,0,?,NULL,'build','glm')").run('draft', '', null, '', 'C:\\Users\\me', 0, 0, 0, 0, 1600000000000);
  d.close();
  const { bridge } = makeBridge({ home }, { FAKE_MANY: '60', FAKE_LIST_CAP: '50', FAKE_NO_IDS: '1' });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    const t = r.result.threads.find(x => x.id === 'm55');
    assert.equal(t.name, '索引里的'); assert.equal(t.cwd, 'C:\\Users\\me');
    const o = r.result.threads.find(x => x.id === 'only-idx');
    assert.equal(o.name, '只在索引里'); assert.equal(o.cwd, 'E:\\work\\app'); assert.equal(o.project, 'pj-app'); assert.equal(o.updatedAt, 1600000000);
    assert.ok(!r.result.threads.some(x => x.id === 'draft'), '空草稿不显示');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});
