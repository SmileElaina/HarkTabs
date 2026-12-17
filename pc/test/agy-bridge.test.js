'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const childProcess = require('node:child_process');
const A = require('../agy-bridge');
const C = require('../codex-bridge');
const S = require('../phone-sync');
const { ApprovalHub } = require('../approvals');

const FAKE = path.join(__dirname, 'fixtures', 'fake-agy.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('等太久了'); await sleep(10); }
}
// 假时钟：只接管审批计时器
function fakeTimers() {
  const list = []; let t = 0;
  return {
    setTimeout: (fn, ms) => { const h = { fn, at: t + ms, done: false }; list.push(h); return h; },
    clearTimeout: h => { if (h) h.done = true; },
    advance(ms) { t += ms; for (const h of list) if (!h.done && h.at <= t) { h.done = true; h.fn(); } },
    pending: () => list.filter(h => !h.done).length,
  };
}
function makeBridge(opts = {}, env = {}) {
  const spawns = [];
  const bridge = new A.AgyBridge({
    findAgy: () => 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
    spawn: (cmd, args, o) => { spawns.push({ cmd, args, o }); return childProcess.spawn(process.execPath, [FAKE, ...args], { ...o, env: { ...process.env, ...env, ...(o.env === process.env ? {} : o.env) } }); },
    clientVersion: 'test', deltaMs: 20, backoffMs: [30], home: path.join(os.tmpdir(), 'harktabs-no-such-home'), appData: path.join(os.tmpdir(), 'harktabs-no-such-appdata'), ...opts,
  });
  return { bridge, spawns };
}
const fakeLog = async bridge => (await (await bridge.ensure()).request('fake/log')).received;
const eventsOf = (bridge, type) => bridge.events.list.filter(e => e.type === type);
const permReplies = log => log.filter(m => !m.method && m.result && m.result.outcome);

test('findAgy：先找 %LOCALAPPDATA%\\agy\\bin\\agy.exe，再找 PATH（Windows 只认 .exe）', () => {
  const files = new Set(['C:\\L\\agy\\bin\\agy.exe', 'D:\\tools\\agy.exe']);
  const fsm = { statSync: f => { if (!files.has(f)) throw Error('no'); return { isFile: () => true }; } };
  assert.equal(A.findAgy({ env: { LOCALAPPDATA: 'C:\\L', PATH: 'D:\\tools' }, platform: 'win32', fsm }), 'C:\\L\\agy\\bin\\agy.exe');
  assert.equal(A.findAgy({ env: { LOCALAPPDATA: 'C:\\X', Path: 'C:\\npm;"D:\\tools"' }, platform: 'win32', fsm }), 'D:\\tools\\agy.exe');
  assert.equal(A.findAgy({ env: { PATH: '' }, platform: 'win32', fsm }), '');
});

test('权限选项：永远不给 allow_always / reject_always；决定 → ACP 回应', () => {
  const opts = [{ optionId: 'a', kind: 'allow_always' }, { optionId: 'b', kind: 'allow_once', name: 'Allow' }, { optionId: 'c', kind: 'reject_once' }, { optionId: 'd', kind: 'reject_always' }];
  assert.deepEqual(A.safeOptions(opts).map(o => o.optionId), ['b', 'c']);
  assert.deepEqual(A.permissionOutcome(opts, 'accept'), { outcome: { outcome: 'selected', optionId: 'b' } });
  assert.deepEqual(A.permissionOutcome(opts, 'decline'), { outcome: { outcome: 'selected', optionId: 'c' } });
  assert.deepEqual(A.permissionOutcome(opts, 'cancel'), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(A.permissionOutcome([{ optionId: 'a', kind: 'allow_always' }], 'accept'), { outcome: { outcome: 'cancelled' } }, '没有 allow_once 也不会退而选 always');
  assert.deepEqual(A.permissionOutcome([{ optionId: 'a', kind: 'allow_once' }], 'decline'), { outcome: { outcome: 'cancelled' } }, '没有 reject_once → cancelled');
});

test('工具调用 → 条目：命令 / 改文件（diff）/ 其他工具', () => {
  assert.deepEqual(A.toolItem('x', { kind: 'execute', status: 'completed', rawInput: { command: ['npm', 'test'] }, rawOutput: { exitCode: 0, stdout: 'ok' } }),
    { id: 'x', kind: 'command', command: 'npm test', cwd: '', status: 'completed', output: 'ok', exitCode: 0 });
  const f = A.toolItem('y', { kind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: 'a.js', oldText: '1\n2\n3', newText: '1\nX\n3' }] });
  assert.equal(f.kind, 'fileChange'); assert.equal(f.status, 'inProgress');
  assert.deepEqual(f.files, [{ path: 'a.js', kind: 'update', diff: '@@ -2,1 +2,1 @@\n-2\n+X' }]);
  assert.deepEqual(A.toolItem('z', { kind: 'fetch', title: '读网页', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: '404' } }] }),
    { id: 'z', kind: 'tool', name: '读网页', status: 'failed', summary: '404' });
});

test('初始化 + status：懒启动、agy acp、不用 shell、jsonrpc 2.0、客户端能力 fs/terminal 都是 false', async () => {
  const { bridge, spawns } = makeBridge({ getMode: () => 'full' });
  try {
    assert.equal(spawns.length, 0, '没请求前不启动');
    const r = await bridge.call('status', {});
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(spawns[0].args, ['acp']);
    assert.equal(spawns[0].o.shell, false); assert.equal(spawns[0].o.windowsHide, true);
    assert.equal(r.result.running, true); assert.equal(r.result.agyVersion, '1.5.9'); assert.equal(r.result.mode, 'full');
    assert.equal(r.result.image, true); assert.equal(r.result.loadSession, true);
    const init = (await fakeLog(bridge))[0];
    assert.equal(init.method, 'initialize'); assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.params.protocolVersion, 1);
    assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  } finally { bridge.shutdown(); }
});

test('sessions.list：按 cursor 翻完所有页、新 → 旧', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    const ids = r.result.threads.map(t => t.id);
    assert.deepEqual(ids, ['s2', 's1', 's3', 'replay-1', 's7']);
    const s2 = r.result.threads[0];
    assert.equal(s2.name, '写测试'); assert.equal(s2.cwd, 'E:\\work\\app'); assert.equal(s2.updatedAt, Date.parse('2026-11-16T10:00:00Z') / 1000);
    assert.equal(s2.running, false); assert.equal(s2.source, 'antigravity');
    assert.equal(r.result.nextCursor, null);
    const calls = (await fakeLog(bridge)).filter(m => m.method === 'session/list').map(m => m.params);
    assert.deepEqual(calls, [{}, { cursor: 'p1' }, { cursor: 'p2' }]);
  } finally { bridge.shutdown(); }
});

test('sessions.list：页数有上限（50 页）', async () => {
  const { bridge } = makeBridge({}, { FAKE_ENDLESS: '1' });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.threads.length, 50);
    assert.equal((await fakeLog(bridge)).filter(m => m.method === 'session/list').length, 50);
  } finally { bridge.shutdown(); }
});

test('session.open：回放按用户消息分回合；没回放 → historyMissing；不存在的拒绝', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('session.open', { sessionId: 'replay-1' });
    assert.equal(r.ok, true, r.error);
    const [t2, t1] = r.result.turns;
    assert.equal(r.result.historyMissing, false);
    assert.deepEqual(t1.items.map(i => [i.kind, i.text ?? i.command]), [['user', '第一句'], ['agent', '收到'], ['command', 'npm test'], ['agent', '测试过了']]);
    assert.equal(t1.items[2].status, 'completed'); assert.equal(t1.items[2].output, 'ok');
    assert.deepEqual(t2.items.map(i => [i.kind, i.text]), [['user', '第二句\n[图片]'], ['agent', '好的']]);
    assert.equal(t1.status, 'completed');
    assert.deepEqual(r.result.modes.available.map(m => m.id), ['default', 'accept-edits', 'auto', 'plan']);
    const load = (await fakeLog(bridge)).find(m => m.method === 'session/load');
    assert.deepEqual(load.params, { sessionId: 'replay-1', cwd: 'D:\\proj\\site', mcpServers: [] });
    assert.equal(eventsOf(bridge, 'item.started').length, 0, '回放不发事件');

    const e = await bridge.call('session.open', { sessionId: 's2' });
    assert.equal(e.ok, true, e.error);
    assert.deepEqual(e.result.turns, []); assert.equal(e.result.historyMissing, true);
    assert.equal(e.result.thread.name, '修登录（新）', 'session_info_update 改了标题');

    assert.equal((await bridge.call('session.open', { sessionId: 'nope' })).code, 'not_found');
    assert.equal((await bridge.call('session.open', { sessionId: '../x' })).code, 'bad_args');
  } finally { bridge.shutdown(); }
});

test('session.new：要完整路径、成功发 thread.updated', async () => {
  const { bridge } = makeBridge();
  try {
    assert.equal((await bridge.call('session.new', {})).code, 'bad_args');
    assert.equal((await bridge.call('session.new', { cwd: 'rel\\dir' })).code, 'bad_args');
    const r = await bridge.call('session.new', { cwd: 'E:\\work\\app' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.threadId, 'new-1'); assert.equal(r.result.modes.currentModeId, 'default');
    assert.equal(eventsOf(bridge, 'thread.updated').at(-1).data.thread.cwd, 'E:\\work\\app');
    const news = (await fakeLog(bridge)).filter(m => m.method === 'session/new');
    assert.deepEqual(news.map(m => m.params), [{ cwd: 'E:\\work\\app', mcpServers: [] }]);
    const o = await bridge.call('session.open', { sessionId: 'new-1' });
    assert.equal(o.result.historyMissing, false, '新对话本来就没历史，不提示');
  } finally { bridge.shutdown(); }
});

test('session.prompt：先 load、批准授权下保留 accept-edits（不再切回 default）、事件流（增量合并）、图片、运行中再发 → busy', async () => {
  const { bridge } = makeBridge({ getMode: () => 'approve' });
  try {
    await bridge.call('sessions.list', {});
    const img = { mimeType: 'image/png', data: Buffer.from('png').toString('base64') };
    assert.equal((await bridge.call('session.prompt', { sessionId: 's1', text: 'x', images: [{ mimeType: 'text/html', data: 'AA==' }] })).code, 'bad_args');
    assert.equal((await bridge.call('session.prompt', { sessionId: 's1', text: '  ' })).code, 'bad_args');
    const r = await bridge.call('session.prompt', { sessionId: 's1', text: '你好', images: [img] });
    assert.equal(r.ok, true, r.error);
    const turnId = r.result.turnId;
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const log = await fakeLog(bridge);
    const methods = log.filter(m => m.method && m.method !== 'session/list').map(m => m.method);
    assert.deepEqual(methods.slice(1), ['session/load', 'session/prompt'], 'accept-edits 是用户选的，批准授权也不改');
    assert.deepEqual(log.find(m => m.method === 'session/prompt').params.prompt, [{ type: 'text', text: '你好' }, { type: 'image', mimeType: 'image/png', data: img.data }]);
    const evs = bridge.events.list.filter(e => e.turnId === turnId);
    assert.equal(evs[0].type, 'turn.started');
    assert.deepEqual(evs.find(e => e.type === 'item.completed').data.item, { id: `${turnId}-u`, kind: 'user', text: '你好\n[图片]' });
    const agentText = evs.filter(e => e.type === 'item.delta' && e.data.kind === 'agent').map(e => e.data.text).join('');
    assert.equal(agentText, '你好！');
    assert.ok(evs.filter(e => e.type === 'item.delta' && e.data.kind === 'agent').length <= 2, '100ms 内的增量合并');
    assert.ok(evs.some(e => e.type === 'item.delta' && e.data.kind === 'reasoning'));
    assert.deepEqual(eventsOf(bridge, 'turn.completed')[0].data, { status: 'completed' });
    assert.equal(eventsOf(bridge, 'thread.updated').at(-1).data.thread.running, false);
    // 打开时能看到本进程里的这一轮
    const o = await bridge.call('session.open', { sessionId: 's1' });
    assert.deepEqual(o.result.turns[0].items.map(i => i.kind), ['user', 'reasoning', 'agent']);
    assert.equal(o.result.turns[0].items[2].text, '你好！');
    // 运行中再发 → busy
    await bridge.call('session.prompt', { sessionId: 's1', text: '慢慢做' });
    assert.equal((await bridge.call('session.prompt', { sessionId: 's1', text: '再来' })).code, 'busy');
    await bridge.call('session.cancel', { sessionId: 's1' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    assert.equal(eventsOf(bridge, 'turn.completed')[1].data.status, 'interrupted');
    assert.ok((await fakeLog(bridge)).some(m => m.method === 'session/cancel' && m.params.sessionId === 's1' && m.id === undefined), 'cancel 是通知');
  } finally { bridge.shutdown(); }
});

test('新对话直接发送（cwd）；出错转成中文提示，不崩', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('session.prompt', { cwd: 'D:\\proj\\site', text: '出错一下' });
    assert.equal(r.ok, true, r.error);
    const done = await until(() => eventsOf(bridge, 'turn.completed')[0]);
    assert.equal(done.data.status, 'failed');
    assert.match(done.data.error, /桌面版/); assert.match(done.data.error, /session is locked by another client/);
    const err = eventsOf(bridge, 'item.completed').find(e => e.data.item.id.endsWith('-err'));
    assert.match(err.data.item.text, /^出错了：/);
    assert.equal((await bridge.call('status', {})).result.running, true, '桥还活着');
  } finally { bridge.shutdown(); }
});

test('审批：手机先答（允许一次）→ 电脑卡片撤掉；电脑先答（拒绝）；选项里没有 always', async () => {
  const hub = new ApprovalHub();
  const offers = [];
  const { bridge } = makeBridge({ offerApproval: ({ kind, dialog, ttlMs }) => { const o = hub.offer({ accountId: 'acc1', kind, dialog, ttlMs }); offers.push({ kind, dialog }); return o; } });
  try {
    await bridge.call('sessions.list', {});
    const s = await bridge.call('session.prompt', { sessionId: 's2', text: '要批准' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal(req.threadId, 's2'); assert.equal(req.turnId, s.result.turnId);
    assert.equal(req.data.kind, 'command'); assert.equal(req.data.command, 'rm -rf build'); assert.equal(req.data.reason, '删除构建目录');
    assert.equal(req.data.allowSession, false); assert.equal(req.data.canAccept, true);
    assert.deepEqual(req.data.options.map(o => o.kind), ['allow_once', 'reject_once']);
    assert.equal(hub.list().length, 1, '电脑上也有卡片');
    assert.equal(offers[0].kind, 'agy'); assert.deepEqual(offers[0].dialog.buttons, ['拒绝', '允许']);
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'acceptForSession' })).code, 'bad_args');
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'accept' })).ok, true);
    assert.equal(hub.list().length, 0, '手机答了，电脑卡片撤掉');
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'decline' })).code, 'gone', '只算第一次');
    assert.deepEqual(eventsOf(bridge, 'approval.resolved')[0].data, { requestId: req.data.requestId, decision: 'accept', by: 'phone' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const tool = eventsOf(bridge, 'item.completed').find(e => e.data.item.id === 'tc-call-1');
    assert.equal(tool.data.item.status, 'completed'); assert.equal(tool.data.item.exitCode, 0);

    await bridge.call('session.prompt', { sessionId: 's2', text: '再批准一次' });
    await until(() => hub.list().length === 1);
    hub.answer(hub.list()[0].id, 0, 'pc');
    await until(() => eventsOf(bridge, 'approval.resolved').length === 2);
    assert.deepEqual(eventsOf(bridge, 'approval.resolved')[1].data.decision, 'decline');
    assert.equal(eventsOf(bridge, 'approval.resolved')[1].data.by, 'pc');
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    const replies = permReplies(await fakeLog(bridge)).map(m => m.result.outcome.optionId);
    assert.deepEqual(replies, ['opt-once', 'opt-reject']);
  } finally { bridge.shutdown(); }
});

test('审批：10 分钟没人答 → reject_once（假时钟）', async () => {
  const timers = fakeTimers();
  const { bridge } = makeBridge({ timers });
  try {
    assert.equal(bridge.approvalTtlMs, 10 * 60000);
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's2', text: '批准' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    timers.advance(10 * 60000 - 1);
    assert.equal(eventsOf(bridge, 'approval.resolved').length, 0);
    timers.advance(1);
    assert.deepEqual(eventsOf(bridge, 'approval.resolved')[0].data, { requestId: req.data.requestId, decision: 'decline', by: 'timeout' });
    await until(async () => permReplies(await fakeLog(bridge)).length === 1);
    assert.equal(permReplies(await fakeLog(bridge))[0].result.outcome.optionId, 'opt-reject');
    // 只有 always 选项（没有 reject_once）时超时 → cancelled
    assert.deepEqual(A.permissionOutcome([{ optionId: 'x', kind: 'reject_always' }], 'decline'), { outcome: { outcome: 'cancelled' } });
  } finally { bridge.shutdown(); }
});

test('完全访问：桥自动选 allow_once（绝不选 allow_always），不出审批卡片；没有 allow_once 时还是问人', async () => {
  const offers = [];
  const { bridge } = makeBridge({ getMode: () => 'approve', offerApproval: x => { offers.push(x); return null; } });
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's2', text: '批准', mode: 'full' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal(eventsOf(bridge, 'approval.request').length, 0);
    assert.equal(offers.length, 0);
    let replies = permReplies(await fakeLog(bridge));
    assert.deepEqual(replies.map(m => m.result.outcome), [{ outcome: 'selected', optionId: 'opt-once' }]);
    assert.equal((await fakeLog(bridge)).some(m => m.method === 'session/set_mode'), false, '完全访问也不改 agy 的模式 / 配置');

    await bridge.call('session.prompt', { sessionId: 's2', text: '批准 只拒绝', mode: 'full' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal(req.data.canAccept, false); assert.deepEqual(offers[0].dialog.buttons, ['拒绝']);
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'accept' })).code, 'bad_args');
    await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'decline' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    replies = permReplies(await fakeLog(bridge));
    assert.equal(replies.some(m => /always/.test(m.result.outcome.optionId || '')), false);
  } finally { bridge.shutdown(); }
});

test('停止：session/cancel 之后挂着的审批回 cancelled，回合 interrupted', async () => {
  const hub = new ApprovalHub();
  const { bridge } = makeBridge({ offerApproval: ({ kind, dialog, ttlMs }) => hub.offer({ accountId: 'a', kind, dialog, ttlMs }) });
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's3', text: '慢批准' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal((await bridge.call('session.cancel', { sessionId: 's3' })).ok, true);
    assert.deepEqual(eventsOf(bridge, 'approval.resolved')[0].data, { requestId: req.data.requestId, decision: 'cancel', by: 'pc' });
    assert.equal(hub.list().length, 0);
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal(eventsOf(bridge, 'turn.completed')[0].data.status, 'interrupted');
    assert.deepEqual(permReplies(await fakeLog(bridge))[0].result, { outcome: { outcome: 'cancelled' } });
    assert.deepEqual((await bridge.call('session.cancel', { sessionId: 's3' })).result, {}, '没在运行也不报错');
  } finally { bridge.shutdown(); }
});

test('改文件：diff → fileChange 条目；plan；agent 发来不支持的请求回 -32601', async () => {
  const { bridge } = makeBridge();
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's2', text: '改文件 读文件' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const fc = eventsOf(bridge, 'item.completed').find(e => e.data.item.id === 'tc-call-2').data.item;
    assert.equal(fc.kind, 'fileChange');
    assert.deepEqual(fc.files.map(f => [f.path, f.kind]), [['E:\\work\\app\\a.js', 'update'], ['E:\\work\\app\\new.js', 'add']]);
    assert.match(fc.files[0].diff, /-b\n\+B/);
    const plan = bridge.events.list.find(e => e.data?.item?.type === 'plan').data.item;
    assert.equal(plan.summary, '☑ 读代码\n▶ 改代码');
    const err = (await fakeLog(bridge)).find(m => !m.method && m.error);
    assert.equal(err.error.code, -32601);
  } finally { bridge.shutdown(); }
});

test('mode.get / mode.set：只接受这个对话有的模式', async () => {
  const { bridge } = makeBridge({ getMode: () => 'full' });
  try {
    await bridge.call('session.open', { sessionId: 's3' });
    const g = await bridge.call('mode.get', { sessionId: 's3' });
    assert.equal(g.result.mode, 'full'); assert.equal(g.result.sessionMode, 'default');
    assert.equal((await bridge.call('mode.set', { sessionId: 's3', modeId: 'yolo' })).code, 'bad_args');
    assert.deepEqual((await bridge.call('mode.set', { sessionId: 's3', modeId: 'plan' })).result, { sessionMode: 'plan' });
    assert.equal(eventsOf(bridge, 'mode.updated').at(-1).data.modeId, 'plan');
  } finally { bridge.shutdown(); }
});

test('崩溃：退避重启、epoch 变、要重新 load；空闲 30 分钟关掉', async () => {
  const { bridge, spawns } = makeBridge({ idleMs: 400, idleCheckMs: 20 }); // Windows CI 起进程慢：空闲时间给宽一点，免得重启还没等到就被空闲关掉
  try {
    assert.deepEqual(A.BACKOFF_MS, [1000, 2000, 4000, 8000, 16000, 32000, 60000]);
    assert.equal(A.IDLE_MS, 30 * 60000);
    await bridge.call('session.open', { sessionId: 's3' });
    assert.equal(bridge.sessions.get('s3').loaded, true);
    const rpc = await bridge.ensure();
    const ep = bridge.events.epoch;
    rpc.request('fake/crash').catch(() => {});
    await until(() => spawns.length === 2 && bridge.running, 10000);
    assert.notEqual(bridge.events.epoch, ep);
    assert.equal(bridge.sessions.get('s3').loaded, false, '新进程要重新 load');
    const st = eventsOf(bridge, 'bridge.status').map(e => e.data);
    assert.equal(st[0].running, false); assert.match(st[0].error, /意外退出/); assert.equal(st.at(-1).running, true);
    await bridge.call('session.open', { sessionId: 's3' });
    assert.equal((await fakeLog(bridge)).filter(m => m.method === 'session/load').length, 1, '新进程里又 load 了一次');
    // 空闲 → 关掉，不重启
    await until(() => !bridge.running && !bridge.proc, 3000);
    await sleep(80);
    assert.equal(spawns.length, 2);
    assert.equal((await bridge.call('sessions.list', {})).ok, true);
    assert.equal(spawns.length, 3, '再来请求 → 懒启动');
  } finally { bridge.shutdown(); }
});

test('运行中的回合遇到崩溃：回合 failed，不崩', async () => {
  const { bridge } = makeBridge();
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's2', text: '慢' });
    (await bridge.ensure()).request('fake/crash').catch(() => {});
    const done = await until(() => eventsOf(bridge, 'turn.completed')[0]);
    assert.equal(done.data.status, 'failed');
    assert.equal(bridge.sessions.get('s2').active, null);
  } finally { bridge.shutdown(); }
});

test('找不到 agy：status 不报错但 running=false；其他 op 报 agy_missing', async () => {
  const bridge = new A.AgyBridge({ findAgy: () => '', spawn: () => { throw Error('不该启动'); } });
  try {
    const s = await bridge.call('status', {});
    assert.equal(s.ok, true); assert.equal(s.result.running, false); assert.match(s.result.error, /没找到 Antigravity/);
    assert.equal((await bridge.call('sessions.list', {})).code, 'agy_missing');
    assert.equal((await bridge.call('nope', {})).code, 'unknown_op');
  } finally { bridge.shutdown(); }
});

test('不碰 ~/.gemini：HOME 指到临时目录，全程没有写任何文件', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
  fs.mkdirSync(path.join(home, '.gemini'));
  fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), '{"x":1}\n');
  const snap = () => { const out = []; const walk = d => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n), st = fs.statSync(f); out.push([path.relative(home, f), st.mtimeMs, st.isFile() ? fs.readFileSync(f, 'utf8') : '']); if (st.isDirectory()) walk(f); } }; walk(home); return out; };
  const before = snap();
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local') };
  const { bridge, spawns } = makeBridge({ env, getMode: () => 'full' });
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.open', { sessionId: 's1' });
    await bridge.call('session.prompt', { sessionId: 's1', text: '批准', mode: 'full' });
    await bridge.call('session.prompt', { cwd: 'E:\\work\\x', text: '你好', mode: 'approve' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 2);
    await bridge.call('mode.set', { sessionId: 's1', modeId: 'plan' });
    assert.equal(spawns[0].o.env.HOME, home, '子进程用同一个环境，桥自己不改环境');
    assert.deepEqual(snap(), before);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

// ---------- phone-sync 上的 Antigravity 接口 ----------
const SECRET = S.newSecret();
function req(port, method, p, body = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    r.on('error', reject); r.end(body);
  });
}
const signed = (method, p, body = '') => ({ 'x-harktabs-auth': S.agyAuthHeader(SECRET, method, p, body) });
async function withServer(opts, fn) {
  const srv = S.createSyncServer({ getSecret: () => SECRET, buildPayload: () => ({}), ...opts });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.close(); srv.closeAllConnections(); }
}

test('Antigravity 加解密：往返、方向绑定、标签和 Codex / 批准卡片都分开', () => {
  const env = S.encryptAgy(SECRET, { op: 'status', args: {} }, 'phone');
  assert.equal(env.kind, 'agy');
  assert.deepEqual(S.decryptAgy(SECRET, env, 'phone'), { op: 'status', args: {} });
  assert.throws(() => S.decryptAgy(SECRET, env, 'pc'));
  assert.throws(() => S.decryptCodex(SECRET, { ...env, kind: 'codex' }, 'phone'), '和 Codex 的密钥不通用');
  assert.equal(S.AGY_AUTH_INFO, 'harktabs/agy/auth/v1'); assert.equal(S.AGY_INFO, 'harktabs/agy/aes-256-gcm/v1');
  assert.deepEqual(S.AGY_AAD, { pc: 'HarkTabs agy v1 pc', phone: 'HarkTabs agy v1 phone' });
  const h = S.agyAuthHeader(SECRET, 'POST', S.AGY_RPC_PATH, 'b');
  assert.equal(S.checkAgyAuth(SECRET, { method: 'POST', path: S.AGY_RPC_PATH, header: h, body: 'b' }).ok, true);
  assert.equal(S.checkCodexAuth(SECRET, { method: 'POST', path: S.AGY_RPC_PATH, header: h, body: 'b' }).reason, 'mac');
});

test('Antigravity 接口：开关关着 403 agy_disabled、Codex 签名 401、rpc 往返、事件长轮询；和 Codex 开关互不影响', async () => {
  let enabled = false;
  const events = new C.EventLog();
  const calls = [];
  const fakeBridge = {
    call: async (op, args) => { calls.push({ op, args }); return { ok: true, result: { op } }; },
    waitEvents: ({ after, waitMs, epoch, signal }) => events.wait(after, { waitMs, epoch, signal }),
  };
  await withServer({ agy: () => enabled ? fakeBridge : null, codex: () => null, agyPollMs: 300 }, async port => {
    const body = JSON.stringify(S.encryptAgy(SECRET, { op: 'sessions.list', args: {} }, 'phone'));
    const off = await req(port, 'POST', S.AGY_RPC_PATH, body, signed('POST', S.AGY_RPC_PATH, body));
    assert.equal(off.status, 403); assert.equal(off.body.error, 'agy_disabled');
    enabled = true;
    assert.equal((await req(port, 'GET', S.AGY_RPC_PATH)).status, 405);
    const ok = await req(port, 'POST', S.AGY_RPC_PATH, body, signed('POST', S.AGY_RPC_PATH, body));
    assert.equal(ok.status, 200);
    const plain = S.decryptAgy(SECRET, ok.body, 'pc');
    assert.equal(plain.ok, true); assert.deepEqual(plain.result, { op: 'sessions.list' }); assert.equal(typeof plain.nonce, 'string');
    // Codex 的签名 / 加密不通用
    const codexSigned = { 'x-harktabs-auth': S.codexAuthHeader(SECRET, 'POST', S.AGY_RPC_PATH, body) };
    assert.equal((await req(port, 'POST', S.AGY_RPC_PATH, body, codexSigned)).status, 401);
    const cbody = JSON.stringify(S.encryptCodex(SECRET, { op: 'status', args: {} }, 'phone'));
    assert.equal((await req(port, 'POST', S.AGY_RPC_PATH, cbody, signed('POST', S.AGY_RPC_PATH, cbody))).status, 400);
    // Codex 开关关着，不影响 agy
    const cb = JSON.stringify(S.encryptCodex(SECRET, { op: 'status', args: {} }, 'phone'));
    assert.equal((await req(port, 'POST', S.CODEX_RPC_PATH, cb, { 'x-harktabs-auth': S.codexAuthHeader(SECRET, 'POST', S.CODEX_RPC_PATH, cb) })).body.error, 'codex_disabled');
    // 事件
    events.push('turn.started', { threadId: 's1', turnId: 't1' }, { status: 'inProgress' });
    const p1 = `${S.AGY_EVENTS_PATH}?after=0&wait=5`;
    const e1 = S.decryptAgy(SECRET, (await req(port, 'GET', p1, '', signed('GET', p1))).body, 'pc');
    assert.equal(e1.seq, 1); assert.equal(e1.events[0].type, 'turn.started');
    const p2 = `${S.AGY_EVENTS_PATH}?after=1&wait=10&epoch=${events.epoch}`;
    const t0 = Date.now();
    assert.deepEqual(S.decryptAgy(SECRET, (await req(port, 'GET', p2, '', signed('GET', p2))).body, 'pc').events, []);
    assert.ok(Date.now() - t0 < 2000);
    // 大请求体（带图片）也收：1MB
    const big = JSON.stringify(S.encryptAgy(SECRET, { op: 'session.prompt', args: { text: 'x', images: [{ mimeType: 'image/png', data: 'A'.repeat(1024 * 1024) }] } }, 'phone'));
    assert.equal((await req(port, 'POST', S.AGY_RPC_PATH, big, signed('POST', S.AGY_RPC_PATH, big))).status, 200);
    assert.equal(calls.at(-1).args.images[0].data.length, 1024 * 1024);
  });
  await withServer({}, async port => { assert.equal((await req(port, 'GET', S.AGY_EVENTS_PATH)).status, 404); });
});

test('Antigravity 接口 + 真桥：手机端到端列对话', async () => {
  const { bridge } = makeBridge();
  try {
    await withServer({ agy: () => bridge }, async port => {
      const body = JSON.stringify(S.encryptAgy(SECRET, { op: 'sessions.list', args: {} }, 'phone'));
      const plain = S.decryptAgy(SECRET, (await req(port, 'POST', S.AGY_RPC_PATH, body, signed('POST', S.AGY_RPC_PATH, body))).body, 'pc');
      assert.equal(plain.ok, true, plain.error);
      assert.deepEqual(plain.result.threads.map(t => t.id), ['s2', 's1', 's3', 'replay-1', 's7']);
    });
  } finally { bridge.shutdown(); }
});

test('normalizeConfig：antigravity 默认关、档位默认批准授权', () => {
  assert.equal(S.normalizeConfig({}).antigravity, false);
  assert.equal(S.normalizeConfig({}).agyMode, 'approve');
  assert.equal(S.normalizeConfig({ antigravity: true, agyMode: 'full' }).agyMode, 'full');
  assert.equal(S.normalizeConfig({ antigravity: 'yes', agyMode: 'x' }).antigravity, false);
  assert.equal(S.normalizeConfig({ agyMode: 'x' }).agyMode, 'approve');
});

// ---------- 重开后恢复模型 / 模式；选模型（config.set） ----------
test('批准授权：只有自动放行类模式（auto / yolo / bypass…）才切回 default；plan、accept-edits 保留', async () => {
  for (const m of ['auto', 'auto_edit', 'yolo', 'bypassPermissions', 'full-access']) assert.ok(A.AUTO_MODE.test(m), m);
  for (const m of ['default', 'plan', 'accept-edits', 'acceptEdits']) assert.ok(!A.AUTO_MODE.test(m), m);
  const { bridge } = makeBridge({ getMode: () => 'approve' });
  try {
    await bridge.call('sessions.list', {});
    await bridge.call('session.prompt', { sessionId: 's7', text: '你好' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const sm = (await fakeLog(bridge)).filter(m => m.method === 'session/set_mode');
    assert.deepEqual(sm.map(m => m.params), [{ sessionId: 's7', modeId: 'default' }]);
  } finally { bridge.shutdown(); }
});

test('configOptions：拍平分组、只要 select；session.open / session.new 带回；thread.updated 里有模型和思考强度', async () => {
  const flat = A.configOptionsOf([{ id: 'm', category: 'model', currentValue: 'a', options: [{ group: 'g', options: [{ value: 'a', name: 'A' }, { value: 'b' }] }, { value: 'a', name: 'dup' }] }, { id: 'x', type: 'boolean' }, {}]);
  assert.deepEqual(flat, [{ id: 'm', name: 'm', category: 'model', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'b' }] }]);
  const { bridge } = makeBridge();
  try {
    const o = (await bridge.call('session.open', { sessionId: 's3' })).result;
    assert.deepEqual(o.configOptions.map(c => c.id), ['model', 'thought']);
    assert.deepEqual(o.configOptions[0].options.map(v => v.value), ['gemini-3-pro', 'gemini-3-flash', 'claude-sonnet']);
    assert.equal(o.thread.model, 'Gemini 3 Pro'); assert.equal(o.thread.effort, 'medium');
    const n = (await bridge.call('session.new', { cwd: 'E:\\work\\app' })).result;
    assert.equal(n.configOptions.length, 2);
  } finally { bridge.shutdown(); }
});

test('config.set：只接受有的设置和选项；记住后 agy 重开（load 被重置成默认）自动恢复模型 / 思考强度 / 模式', async () => {
  const { bridge } = makeBridge({ getMode: () => 'full' });
  try {
    await bridge.call('session.open', { sessionId: 's3' });
    assert.equal((await bridge.call('config.set', { sessionId: 's3', configId: 'nope', value: 'x' })).code, 'bad_args');
    assert.equal((await bridge.call('config.set', { sessionId: 's3', configId: 'model', value: 'gpt-9' })).code, 'bad_args');
    const r = await bridge.call('config.set', { sessionId: 's3', configId: 'model', value: 'claude-sonnet' });
    assert.ok(r.ok, r.error);
    assert.equal(r.result.configOptions.find(c => c.id === 'model').currentValue, 'claude-sonnet');
    await bridge.call('config.set', { sessionId: 's3', configId: 'thought', value: 'high' });
    await bridge.call('mode.set', { sessionId: 's3', modeId: 'plan' });
    assert.equal(eventsOf(bridge, 'thread.updated').at(-1).data.thread.model, 'Claude Sonnet');
    // agy 崩了重开：新进程里 load 回来是默认值 → 桥自动重设
    const rpc = await bridge.ensure();
    rpc.request('fake/crash').catch(() => {});
    await until(() => bridge.running && !bridge.sessions.get('s3').loaded);
    const o = (await bridge.call('session.open', { sessionId: 's3' })).result;
    assert.equal(o.configOptions.find(c => c.id === 'model').currentValue, 'claude-sonnet');
    assert.equal(o.configOptions.find(c => c.id === 'thought').currentValue, 'high');
    assert.equal(o.modes.currentModeId, 'plan');
    const log = await fakeLog(bridge);
    assert.deepEqual(log.filter(m => m.method === 'session/set_config_option').map(m => m.params.value), ['claude-sonnet', 'high'], '新进程里重设了两项');
    assert.deepEqual(log.filter(m => m.method === 'session/set_mode').map(m => m.params.modeId), ['plan']);
    assert.ok(eventsOf(bridge, 'config.updated').some(e => e.data.restored));
    assert.equal(eventsOf(bridge, 'config.reset').length, 0);
    // 完全访问发送：plan 不被改掉
    await bridge.call('session.prompt', { sessionId: 's3', text: '你好' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    assert.equal(bridge.sessions.get('s3').modes.currentModeId, 'plan');
  } finally { bridge.shutdown(); }
});

test('恢复失败：发 config.reset 提示，不崩', async () => {
  const { bridge } = makeBridge({}, { FAKE_SET_FAIL: '1' });
  try {
    await bridge.call('session.open', { sessionId: 's3' });
    assert.equal((await bridge.call('config.set', { sessionId: 's3', configId: 'model', value: 'claude-sonnet' })).code, 'agy_error');
    // 手动塞一个想要的值（模拟之前设成功过），重新 load
    const s = bridge.sessions.get('s3'); s.want.config.model = 'claude-sonnet'; s.loaded = false;
    const o = await bridge.call('session.open', { sessionId: 's3' });
    assert.ok(o.ok, o.error);
    assert.match(eventsOf(bridge, 'config.reset').at(-1).data.text, /Model.*重置为默认/);
  } finally { bridge.shutdown(); }
});

// ---------- 桌面版项目分组（只读 ~/.gemini 和 %APPDATA%\Antigravity） ----------
let sqlite = null;
try { sqlite = require('node:sqlite'); } catch {}
const snapDir = root => { const out = []; const walk = d => { for (const n of fs.readdirSync(d).sort()) { const f = path.join(d, n), st = fs.statSync(f); out.push([path.relative(root, f), st.size, st.mtimeMs]); if (st.isDirectory()) walk(f); } }; walk(root); return out; };
// 造一个像真机那样的 Antigravity 桌面版目录（项目 JSON、对话索引库、app_storage.json）
function agyHome({ db = true, cliDb = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-'));
  const pdir = path.join(home, '.gemini', 'config', 'projects');
  fs.mkdirSync(pdir, { recursive: true });
  const proj = (id, o) => fs.writeFileSync(path.join(pdir, id + '.json'), JSON.stringify({ id, permissionGrants: {}, settings: {}, isWorkspaceOnly: false, ...o }, null, 2).replace(/": /g, '":  '));
  proj('p-app', { name: 'App', projectResources: { resources: [{ folderUri: 'file:///e%3A/work/app' }] } });
  proj('p-site', { name: 'Site', projectResources: { resources: [{ folderUri: 'file:///d%3A/proj/site' }] } });
  proj('p-game', { name: 'DemoGame', projectResources: { resources: [{ folderUri: 'file:///e%3A/Projects/DemoGame' }] } });
  proj('p-swarm', { name: 'swarm/swarm_board', sidecar: { kind: 'x' }, projectResources: { resources: [{ folderUri: 'file:///c%3A/Users/me' }] } });
  fs.writeFileSync(path.join(pdir, 'broken.json'), '{ 坏的');
  const appData = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(path.join(appData, 'Antigravity'), { recursive: true });
  fs.writeFileSync(path.join(appData, 'Antigravity', 'app_storage.json'), JSON.stringify({ projectsOrder: JSON.stringify(['stale-id', 'p-site', 'p-app']), account: { email: 'secret@example.com' } }));
  const mk = (sub, rows) => {
    fs.mkdirSync(path.join(home, '.gemini', sub), { recursive: true });
    const d = new sqlite.DatabaseSync(path.join(home, '.gemini', sub, 'conversation_summaries.db'));
    d.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, last_modified_time INTEGER, app_data_dir TEXT, group_id TEXT)');
    const ins = d.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)');
    for (const [id, pid] of rows) ins.run(id, 't', pid, '[]', 1, '', '');
    d.close();
  };
  if (sqlite && db) mk('antigravity', [['s3', 'outside-of-project'], ['replay-1', 'p-app'], ['s7', 'p-swarm']]);
  if (sqlite && cliDb) mk('antigravity-cli', [['s1', 'p-site'], ['replay-1', 'p-site']]);
  return { home, appData };
}

test('fsPathOf / displayPath：file URI 和 agy 的 "/e%3A/…" cwd 都能还原', () => {
  assert.equal(A.fsPathOf('file:///e%3A/Projects/DemoGame'), 'e:/Projects/DemoGame');
  assert.equal(A.fsPathOf('/e%3A/Projects/DemoGame'), 'e:/Projects/DemoGame');
  assert.equal(A.fsPathOf('E:\\work\\app'), 'E:\\work\\app');
  assert.equal(A.displayPath('file:///e%3A/Projects/Demo%20Game'), 'E:\\Projects\\Demo Game');
  assert.equal(A.fsPathOf('file:///home/me/x'), '/home/me/x');
});

test('桌面版项目：按 projectsOrder 排、隐藏 sidecar、库里的归属优先（outside-of-project → 最近）、CLI 库补缺、其余按 cwd；全程不写文件', { skip: !sqlite && '没有 node:sqlite，造不了测试库' }, async () => {
  const { home, appData } = agyHome();
  const before = snapDir(home);
  const { bridge } = makeBridge({ home, appData }, { FAKE_URI_CWD: '1' });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    assert.equal(r.result.projectsSource, 'desktop');
    assert.deepEqual(r.result.projects.map(p => [p.id, p.name, p.roots[0]]), [['p-site', 'Site', 'D:\\proj\\site'], ['p-app', 'App', 'E:\\work\\app'], ['p-game', 'DemoGame', 'E:\\Projects\\DemoGame']],
      'projectsOrder 里的旧 id 跳过；不在顺序里的按名字；sidecar 项目不显示');
    const proj = Object.fromEntries(r.result.threads.map(t => [t.id, t.project]));
    assert.deepEqual(proj, { s2: 'p-app', s1: 'p-site', s3: null, 'replay-1': 'p-app', s7: null, s8: 'p-game' },
      's1 只在 CLI 库里（p-site）；replay-1 两个库都有，桌面版优先；s3 明确不属于项目；s7 归内部项目 → 最近；s8 的 cwd 是 URI 样子也能匹配');
    assert.ok(!JSON.stringify(r.result).includes('secret@example.com'), '账号邮箱不外发');
    const p = await bridge.call('projects.list', {});
    assert.equal(p.result.projects.length, 3);
    // 在项目里新对话：cwd = 项目第一个文件夹
    const n = await bridge.call('session.new', { projectId: 'p-game' });
    assert.equal(n.ok, true, n.error);
    assert.equal(n.result.thread.cwd, 'E:\\Projects\\DemoGame');
    assert.equal(n.result.thread.project, 'p-game');
    assert.equal((await bridge.call('session.new', { projectId: 'nope' })).code, 'bad_args');
    assert.deepEqual(snapDir(home), before, '没有写 ~/.gemini 或 %APPDATA%\\Antigravity（包括 -shm / -wal）');
  } finally { bridge.shutdown(); try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} }
});

test('桌面版项目：库坏了只按 cwd 分；没有项目目录 → projectsSource none（全部放最近），不报错', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const { home, appData } = agyHome({ cliDb: false });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'), 'not sqlite');
  fs.rmSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db-wal'), { force: true });
  fs.rmSync(path.join(appData, 'Antigravity', 'app_storage.json'));
  const { bridge } = makeBridge({ home, appData });
  try {
    const r = await bridge.call('sessions.list', {});
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.result.projects.map(p => p.id), ['p-app', 'p-site', 'p-game'].sort((a, b) => ({ 'p-app': 'App', 'p-site': 'Site', 'p-game': 'DemoGame' })[a].localeCompare(({ 'p-app': 'App', 'p-site': 'Site', 'p-game': 'DemoGame' })[b])), '没有顺序 → 按名字');
    const proj = Object.fromEntries(r.result.threads.map(t => [t.id, t.project]));
    assert.deepEqual(proj, { s2: 'p-app', s1: 'p-app', s3: 'p-site', 'replay-1': 'p-site', s7: null });
    fs.rmSync(path.join(home, '.gemini', 'config'), { recursive: true });
    const r2 = await bridge.call('sessions.list', { refresh: true });
    assert.equal(r2.result.projectsSource, 'none'); assert.deepEqual(r2.result.projects, []);
    assert.ok(r2.result.threads.every(t => t.project === null));
  } finally { bridge.shutdown(); try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} }
});

// ---------- 桌面版对话：历史读明文记录、目录未知（只读） ----------
const TRANSCRIPT = [
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: 'Wed 2026-11-11 1:30 PM (UTC+08:00)',
    content: '<USER_REQUEST>\n怎么设置中文？\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: …\n</ADDITIONAL_METADATA>', media: [{ mime_type: 'image/png', uri: 'C:/x.png' }] },
  { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: 'Wed 2026-11-11 1:30 PM (UTC+08:00)', thinking: '先查文档',
    tool_calls: [{ name: 'read_file', args: { Path: '"C:\\\\docs\\\\a.md"' } }, { name: 'run_command', args: { CommandLine: '"npm test"', Cwd: '"E:\\\\w"' } }] },
  { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: 'Wed 2026-11-11 1:30 PM (UTC+08:00)', content: 'Created At: 2026-11-11T14:30:13+09:00\nCompleted At: 2026-11-11T14:30:13+09:00\n文档内容' },
  { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'ERROR', created_at: 'Wed 2026-11-11 1:31 PM (UTC+08:00)', content: '1 failed', error: 'exit 1' },
  { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: 'Wed 2026-11-11 1:32 PM (UTC+08:00)', content: '\n\n在设置里改语言。' },
  { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: 'Wed 2026-11-11 1:32 PM (UTC+08:00)', content: '内部' },
  { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: 'Wed 2026-11-11 2:05 PM (UTC+08:00)', content: '<USER_REQUEST>\n谢谢\n</USER_REQUEST>' },
  { step_index: 7, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', created_at: 'Wed 2026-11-11 2:05 PM (UTC+08:00)', error: { userErrorMessage: '额度用完了' } },
].map(o => JSON.stringify(o)).join('\n') + '\n{坏的一行\n';

test('agyTime / transcriptTurns：桌面版明文记录 → 回合（用户原话、思考、工具 + 结果、回复、出错；跳过系统消息和坏行）', () => {
  assert.equal(A.agyTime('Wed 2026-11-11 1:30 PM (UTC+08:00)'), Date.UTC(2026, 10, 11, 5, 30) / 1000);
  assert.equal(A.agyTime('Wed 2026-11-11 12:05 AM (UTC-05:00)'), Date.UTC(2026, 10, 11, 5, 5) / 1000);
  assert.equal(A.userRequestText('<A>x</A>\n只有这句'), '只有这句');
  const turns = A.transcriptTurns(TRANSCRIPT, 'dt-x');
  assert.equal(turns.length, 2);
  const [t1, t2] = turns;
  assert.deepEqual(t1.items.map(i => [i.kind, i.text ?? i.command ?? i.name]), [['user', '怎么设置中文？\n[图片]'], ['reasoning', '先查文档'], ['tool', 'read_file'], ['command', 'npm test'], ['agent', '在设置里改语言。']]);
  assert.equal(t1.items[2].summary, '文档内容', '去掉 Created At / Completed At 头');
  assert.equal(t1.items[3].status, 'failed'); assert.equal(t1.items[3].output, '1 failed'); assert.equal(t1.items[3].cwd, 'E:\\w');
  assert.equal(t1.startedAt, Date.UTC(2026, 10, 11, 5, 30) / 1000); assert.equal(t1.completedAt, Date.UTC(2026, 10, 11, 5, 32) / 1000);
  assert.deepEqual(t2.items.map(i => [i.kind, i.text]), [['user', '谢谢'], ['agent', '出错了：额度用完了']]);
  assert.deepEqual(A.transcriptTurns(TRANSCRIPT, 'dt-x').map(t => t.items.map(i => i.id)), turns.map(t => t.items.map(i => i.id)), '每次读 id 一样');
  assert.deepEqual(A.transcriptTurns('不是 json\n', 'p'), []);
});

function desktopHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-'));
  const launch = path.join(home, 'launch'); fs.mkdirSync(launch);
  const g = path.join(home, '.gemini', 'antigravity');
  const logs = path.join(g, 'brain', 's9', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), TRANSCRIPT);
  if (sqlite) {
    const d = new sqlite.DatabaseSync(path.join(g, 'conversation_summaries.db'));
    d.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, last_modified_time INTEGER)');
    const ins = d.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)');
    ins.run('s9', '随便问问', 'outside-of-project', '', 1);
    ins.run('s3', '网站', 'outside-of-project', JSON.stringify(['file:///d%3A/proj/real%20site']), 1);
    d.close();
  }
  return { home, launch };
}

test('桌面版对话：agy 不回放 → 读明文记录当历史；cwd 等于 agy 启动目录 → 目录未知（不当真实目录）；load / 续聊用明确的启动目录；不写文件', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const { home, launch } = desktopHome();
  const before = snapDir(path.join(home, '.gemini'));
  const { bridge, spawns } = makeBridge({ home, appData: path.join(home, 'nope'), launchCwd: launch }, { FAKE_LAUNCH_SESSION: '1' });
  try {
    const l = await bridge.call('sessions.list', {});
    assert.equal(l.ok, true, l.error);
    assert.equal(spawns[0].o.cwd, launch, 'agy 用明确的启动目录，不继承 HarkTabs 的');
    const th = Object.fromEntries(l.result.threads.map(t => [t.id, t]));
    assert.equal(th.s9.cwd, ''); assert.equal(th.s9.cwdUnknown, true, '启动目录不是对话的真实目录');
    assert.equal(th.s3.cwd, 'D:\\proj\\real site', '索引库里的 workspace_uris 优先'); assert.equal(th.s3.cwdUnknown, undefined);
    assert.equal(th.s1.cwd, 'E:\\work\\app', '索引库没有 → 用 session/list 的');

    const o = await bridge.call('session.open', { sessionId: 's9' });
    assert.equal(o.ok, true, o.error);
    assert.equal(o.result.historyMissing, false); assert.equal(o.result.historySource, 'desktop-transcript');
    assert.equal(o.result.turns.length, 2);
    assert.deepEqual(o.result.turns[1].items.map(i => i.kind), ['user', 'reasoning', 'tool', 'command', 'agent']);
    assert.match(o.result.cwdNote, /没有固定的文件夹/);
    const load = (await fakeLog(bridge)).find(m => m.method === 'session/load' && m.params.sessionId === 's9');
    assert.equal(load.params.cwd, launch);

    assert.ok((await fakeLog(bridge)).filter(m => m.method === 'session/load').every(m => m.params.cwd !== ''));

    // 没有记录的对话：historyMissing + 清楚的提示
    const e = await bridge.call('session.open', { sessionId: 's2' });
    assert.equal(e.result.historyMissing, true); assert.equal(e.result.historyNote, A.HISTORY_ONLY_ON_PC);
    assert.deepEqual(snapDir(path.join(home, '.gemini')), before, '没有写 ~/.gemini（包括 -shm / -wal）');
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('新对话的文件夹即使等于 agy 启动目录也照样用（是手机明确选的）', async () => {
  const launch = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-launch-'));
  const { bridge } = makeBridge({ launchCwd: launch });
  try {
    const n = await bridge.call('session.new', { cwd: launch });
    assert.equal(n.ok, true, n.error);
    await bridge.call('sessions.list', {});
    assert.equal(bridge.sessions.get(n.result.threadId).cwd, launch);
    assert.ok(!bridge.sessions.get(n.result.threadId).cwdUnknown);
  } finally {
    bridge.shutdown();
    // Windows：假 agy 进程退出前还占着 cwd（rmdir 报 EBUSY）。异步删、带重试；临时目录删不掉也不算测试失败
    await sleep(200);
    await fs.promises.rm(launch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => {});
  }
});

test('桌面版对话续聊：走桌面版的 agentapi send-message（不走 agy 的 session/prompt），轮询桌面版记录把回复推给手机', { skip: !sqlite && '没有 node:sqlite' }, async () => {
  const { home, launch } = desktopHome();
  const g = path.join(home, '.gemini', 'antigravity');
  fs.mkdirSync(path.join(g, 'bin'), { recursive: true });
  const exe = path.join(home, 'language_server.exe'); fs.writeFileSync(exe, '');
  fs.writeFileSync(path.join(g, 'bin', 'agentapi.bat'), `@echo off\r\n"${exe}" agentapi %*\r\n`);
  const logs = path.join(g, 'brain', 's9', '.system_generated', 'logs', 'transcript.jsonl');
  const calls = [];
  let ls = null;
  const execFile = (cmd, args, o, cb) => {
    calls.push({ cmd, args, env: o.env });
    setTimeout(() => {
      fs.appendFileSync(logs, [
        { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: 'Wed 2026-11-11 3:00 PM (UTC+08:00)', content: `The following is a <SYSTEM_MESSAGE>…\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=x sender=system priority=MESSAGE_PRIORITY_HIGH content=${args[3]}\n</SYSTEM_MESSAGE>` },
        { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: 'Wed 2026-11-11 3:00 PM (UTC+08:00)', content: '收到2' },
      ].map(x => JSON.stringify(x)).join('\n') + '\n');
      cb(null, JSON.stringify({ response: { sendMessage: { recipientId: args[2], content: args[3] } } }), '');
    }, 5);
  };
  const { bridge } = makeBridge({ home, appData: path.join(home, 'nope'), launchCwd: launch, execFile, desktopLs: () => ls, desktopPollMs: 10 }, { FAKE_LAUNCH_SESSION: '1' });
  try {
    const o = await bridge.call('session.open', { sessionId: 's9' });
    assert.equal(o.ok, true, o.error);
    assert.match(o.result.historyNote, /发进桌面版的同一段对话/);
    // 桌面版没开 → 说清楚，不发
    const no = await bridge.call('session.prompt', { sessionId: 's9', text: '你好' });
    assert.equal(no.ok, false); assert.match(no.error.message || String(no.error), /桌面版没开/);
    ls = { pid: 1, port: 51401, csrf: 'tok' };
    const img = await bridge.call('session.prompt', { sessionId: 's9', text: 'x', images: [{ mimeType: 'image/png', data: 'AAAA' }] });
    assert.equal(img.ok, false, '图片发不了');
    const p = await bridge.call('session.prompt', { sessionId: 's9', text: '第二条测试' });
    assert.equal(p.ok, true, p.error);
    await until(() => eventsOf(bridge, 'turn.completed').length);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ['agentapi', 'send-message', 's9', '第二条测试']);
    assert.equal(calls[0].cmd, exe);
    assert.equal(calls[0].env.ANTIGRAVITY_LS_ADDRESS, '127.0.0.1:51401'); assert.equal(calls[0].env.ANTIGRAVITY_CSRF_TOKEN, 'tok');
    assert.equal(eventsOf(bridge, 'turn.completed')[0].data.status, 'completed');
    assert.ok(eventsOf(bridge, 'item.completed').some(e => e.data.item.kind === 'agent' && e.data.item.text === '收到2'));
    assert.ok(!(await fakeLog(bridge)).some(m => m.method === 'session/prompt'), '没走 agy 的 session/prompt');
    const o2 = await bridge.call('session.open', { sessionId: 's9' });
    assert.deepEqual(o2.result.turns[0].items.map(i => [i.kind, i.text]), [['user', '第二条测试'], ['agent', '收到2']], '再打开：桌面版记录里这条显示成用户的话，不重复');
  } finally {
    bridge.shutdown();
    await sleep(150);
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 80 }).catch(() => {});
  }
});

test('readDesktopHistory：transcript.jsonl 里 truncated_fields 截断的长回复会从 transcript_full.jsonl 补全', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trunc-'));
  try {
    const dir = path.join(home, '.gemini', 'antigravity', 'brain', 'conv-full', '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const fullReply = '总结开始：' + '详细内容'.repeat(1200) + '：合并 PR #260 完成';
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '请汇报进度' }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: fullReply.slice(0, 100) + '…', truncated_fields: ['content'] })
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '请汇报进度' }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: fullReply })
    ].join('\n') + '\n');
    const h = A.readAgyTranscript({ home, id: 'conv-full' });
    assert.equal(h.turns.length, 1);
    assert.equal(h.turns[0].items.find(i => i.kind === 'agent').text, fullReply);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('findDesktopLs：只认 pid 还活着的 hub_*.json，取最新的', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ls-'));
  try {
    const d = path.join(home, '.gemini', 'antigravity', 'daemon'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'hub_1.json'), JSON.stringify({ pid: 11, httpPort: 1, csrfToken: 'a' }));
    fs.writeFileSync(path.join(d, 'hub_2.json'), JSON.stringify({ pid: 22, httpPort: 2, csrfToken: 'b' }));
    fs.writeFileSync(path.join(d, 'other.json'), '{}');
    assert.deepEqual(A.findDesktopLs({ home, alive: pid => pid === 22 }).port, 2);
    assert.equal(A.findDesktopLs({ home, alive: () => false }), null);
    assert.equal(A.findDesktopLs({ home: path.join(home, 'none') }), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
