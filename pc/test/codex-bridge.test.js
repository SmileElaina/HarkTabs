'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const childProcess = require('node:child_process');
const C = require('../codex-bridge');
const S = require('../phone-sync');
const { ApprovalHub } = require('../approvals');

const FAKE = path.join(__dirname, 'fixtures', 'fake-codex-app-server.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('等太久了'); await sleep(10); }
}

// 用假 app-server 建一个桥；spawn 记下调用参数
function makeBridge(opts = {}, env = {}) {
  const spawns = [];
  const bridge = new C.CodexBridge({
    findCodex: () => 'C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\abc\\codex.exe',
    spawn: (cmd, args, o) => { spawns.push({ cmd, args, o }); return childProcess.spawn(process.execPath, [FAKE, ...args], { ...o, env: { ...process.env, ...env } }); },
    clientVersion: 'test', deltaMs: 20, backoffMs: [30], ...opts,
  });
  return { bridge, spawns };
}
const fakeLog = async bridge => (await (await bridge.ensure()).request('fake/log')).received;
const eventsOf = (bridge, type) => bridge.events.list.filter(e => e.type === type);

test('findCodex: 取 LOCALAPPDATA 下最新的 codex.exe，再找 PATH（Windows 只认 .exe）', () => {
  const files = { 'C:\\L\\OpenAI\\Codex\\bin\\old\\codex.exe': 1, 'C:\\L\\OpenAI\\Codex\\bin\\new\\codex.exe': 5, 'D:\\tools\\codex.exe': 1 };
  const fsm = {
    readdirSync: d => { if (d === 'C:\\L\\OpenAI\\Codex\\bin') return ['old', 'new', 'empty']; throw Error('no'); },
    statSync: f => { if (!(f in files)) throw Error('no'); return { isFile: () => true, mtimeMs: files[f] }; },
  };
  assert.equal(C.findCodex({ env: { LOCALAPPDATA: 'C:\\L', PATH: '' }, platform: 'win32', fsm }), 'C:\\L\\OpenAI\\Codex\\bin\\new\\codex.exe');
  assert.equal(C.findCodex({ env: { LOCALAPPDATA: 'C:\\X', Path: 'C:\\npm;"D:\\tools"' }, platform: 'win32', fsm }), 'D:\\tools\\codex.exe');
  assert.equal(C.findCodex({ env: { PATH: '' }, platform: 'win32', fsm }), '');
});

test('lineSplitter: 半行拼接、\\r\\n、空行', () => {
  const out = []; const feed = C.lineSplitter(l => out.push(l));
  feed('{"a":1}\r\n{"b"'); feed(':2}\n\n'); feed('{"c":3}');
  assert.deepEqual(out, ['{"a":1}', '{"b":2}']);
  feed('\n'); assert.deepEqual(out.at(-1), '{"c":3}');
});

test('权限档 → turn/start 覆盖参数', () => {
  assert.deepEqual(C.modeParams('approve'), { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'workspaceWrite' } });
  assert.deepEqual(C.modeParams('full'), { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
  assert.deepEqual(C.modeParams('乱写'), C.modeParams('approve'));
});

test('初始化 + status：懒启动、不用 shell、initialize → initialized、版本和额度', async () => {
  const { bridge, spawns } = makeBridge({ getMode: () => 'full' });
  try {
    assert.equal(spawns.length, 0, '没请求前不启动');
    const r = await bridge.call('status', {});
    assert.equal(r.ok, true);
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].args, ['app-server']);
    assert.equal(spawns[0].o.shell, false);
    assert.equal(spawns[0].o.windowsHide, true);
    const s = r.result;
    assert.equal(s.running, true);
    assert.equal(s.codexVersion, '0.167.0-alpha.4.1');
    assert.match(s.codexPath, /codex\.exe$/);
    assert.deepEqual(s.account, { type: 'chatgpt', planType: 'plus' });
    assert.equal(s.mode, 'full');
    assert.deepEqual(s.limits.primary, { usedPercent: 12, windowMins: 300, resetsAt: 1763310000 });
    assert.equal(s.limits.secondary.windowMins, 10080);
    assert.equal(s.limits.resetCredits, 2);
    assert.equal(s.limits.planType, 'plus');
    assert.equal(typeof s.lastSeq, 'number');
    const log = await fakeLog(bridge);
    assert.equal(log[0].method, 'initialize');
    assert.equal(log[0].params.clientInfo.name, 'harktabs');
    assert.equal(log[0].jsonrpc, undefined, '省略 jsonrpc 字段');
    assert.equal(log[1].method, 'initialized');
    assert.equal(log[1].id, undefined);
  } finally { bridge.shutdown(); }
});

test('threads.list → thread/list 映射（预览截断、状态、来源），半行拼接', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('threads.list', { search: ' 登录 ', limit: 999 });
    assert.equal(r.ok, true, r.error);
    const [a, b] = r.result.threads;
    assert.equal(r.result.nextCursor, 'next-1');
    assert.equal(a.id, 't1'); assert.equal(a.name, '会话 t1'); assert.equal(a.preview.length, 200); assert.ok(a.preview.endsWith('…'));
    assert.equal(a.cwd, 'E:\\work\\t1'); assert.equal(a.source, 'vscode'); assert.equal(a.updatedAt, 1763300000);
    assert.equal(a.status, 'notLoaded'); assert.equal(a.running, false);
    assert.equal(b.name, ''); assert.equal(b.status, 'running'); assert.equal(b.running, true); assert.equal(b.source, 'desk');
    const call = (await fakeLog(bridge)).find(m => m.method === 'thread/list');
    assert.deepEqual(call.params, { limit: 50, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], searchTerm: '登录' });
  } finally { bridge.shutdown(); }
});

test('thread.turns：itemsView=full、新→旧、条目精简；非 full 的回合补拉 thread/items/list', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('thread.turns', { threadId: 't1' });
    assert.equal(r.ok, true, r.error);
    const [b, a] = r.result.turns;
    assert.equal(r.result.nextCursor, 'turn-cursor');
    assert.equal(b.id, 'turn-b'); assert.equal(b.status, 'completed'); assert.equal(b.startedAt, 1763300100);
    const k = Object.fromEntries(b.items.map(i => [i.id, i]));
    assert.deepEqual(k.u1, { id: 'u1', kind: 'user', text: '帮我看看\n[图片]' });
    assert.deepEqual(k.r1, { id: 'r1', kind: 'reasoning', text: '先读文件\n再改' });
    assert.equal(k.c1.kind, 'command'); assert.equal(k.c1.exitCode, 0); assert.equal(k.c1.output.length, 4000); assert.ok(k.c1.output.endsWith('END'));
    assert.equal(k.f1.files[0].kind, 'update'); assert.equal(k.f1.files[1].kind, 'add'); assert.equal(k.f1.files[1].diff.length, 4000);
    assert.deepEqual(k.m1, { id: 'm1', kind: 'tool', name: 'hark.read', status: 'failed', summary: '没权限' });
    assert.deepEqual(k.a1, { id: 'a1', kind: 'agent', text: '好了' });
    assert.deepEqual(k.x1, { id: 'x1', kind: 'other', type: 'contextCompaction', summary: '' });
    assert.deepEqual(a.items.map(i => i.text), ['第一句', '收到']);
    const log = await fakeLog(bridge);
    assert.deepEqual(log.find(m => m.method === 'thread/turns/list').params, { threadId: 't1', limit: 20, itemsView: 'full', sortDirection: 'desc' });
    assert.equal(log.find(m => m.method === 'thread/items/list').params.turnId, 'turn-a');
    assert.equal(log.some(m => m.method === 'thread/resume'), false, '读历史不用 resume');
    assert.equal((await bridge.call('thread.turns', { threadId: '../x' })).code, 'bad_args');
  } finally { bridge.shutdown(); }
});

test('thread.send：新开（带档位）、续聊先 resume、运行中改用 turn/steer、interrupt', async () => {
  const { bridge } = makeBridge({ getMode: () => 'approve' });
  try {
    assert.equal((await bridge.call('thread.send', { text: 'hi', cwd: 'relative\\dir' })).code, 'bad_args');
    const n = await bridge.call('thread.send', { text: '你好', cwd: 'E:\\work\\proj', mode: 'full' });
    assert.equal(n.ok, true, n.error);
    assert.equal(n.result.threadId, 'new-thread');
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);

    // 续聊：先 resume（excludeTurns），再 turn/start；没给 mode 用电脑记住的档位
    const s = await bridge.call('thread.send', { threadId: 't1', text: '慢慢做' });
    assert.equal(s.ok, true, s.error);
    await until(() => bridge.activeTurns.get('t1') === s.result.turnId);
    // 运行中再发 → steer
    const st = await bridge.call('thread.send', { threadId: 't1', text: '顺便加个测试', mode: 'full' });
    assert.equal(st.ok, true, st.error);
    assert.equal(st.result.turnId, s.result.turnId);
    assert.equal(st.result.steered, true);
    // 停止
    assert.equal((await bridge.call('thread.interrupt', { threadId: 't1' })).ok, true);
    await until(() => eventsOf(bridge, 'turn.completed').some(e => e.turnId === s.result.turnId && e.data.status === 'interrupted'));
    assert.equal(bridge.activeTurns.has('t1'), false);

    const log = await fakeLog(bridge);
    const starts = log.filter(m => m.method === 'turn/start');
    assert.deepEqual(log.find(m => m.method === 'thread/start').params, { cwd: 'E:\\work\\proj', approvalPolicy: 'never' });
    assert.equal(starts[0].params.approvalPolicy, 'never'); assert.deepEqual(starts[0].params.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.deepEqual(starts[0].params.input, [{ type: 'text', text: '你好', text_elements: [] }]);
    assert.equal(starts[1].params.approvalPolicy, 'untrusted'); assert.deepEqual(starts[1].params.sandboxPolicy, { type: 'workspaceWrite' });
    assert.deepEqual(log.find(m => m.method === 'thread/resume').params, { threadId: 't1', excludeTurns: true });
    assert.deepEqual(log.find(m => m.method === 'turn/steer').params, { threadId: 't1', input: [{ type: 'text', text: '顺便加个测试', text_elements: [] }], expectedTurnId: s.result.turnId });
    assert.deepEqual(log.find(m => m.method === 'turn/interrupt').params, { threadId: 't1', turnId: s.result.turnId });
    assert.equal(starts.length, 2, 'steer 不另开回合');

    // 事件：增量合并、开始 / 完成
    const deltas = eventsOf(bridge, 'item.delta').filter(e => e.threadId === 'new-thread');
    assert.equal(deltas.map(e => e.data.text).join(''), '你好！');
    assert.ok(deltas.length < 3, '100ms 内的增量被合并');
    assert.equal(deltas[0].data.kind, 'agent');
    const started = eventsOf(bridge, 'item.started').find(e => e.threadId === 'new-thread');
    assert.equal(started.data.item.kind, 'agent');
    // 写锁冲突 → busy，报错原文保留
    const busy = await bridge.call('thread.send', { threadId: 'locked-thread', text: 'x' });
    assert.equal(busy.ok, false); assert.equal(busy.code, 'busy'); assert.match(busy.error, /thread-writer-lock/);
  } finally { bridge.shutdown(); }
});

test('审批：请求 → 事件 + 电脑卡片 → 手机 answer 回传；卡片被撤', async () => {
  const hub = new ApprovalHub();
  const offers = [];
  const { bridge } = makeBridge({ offerApproval: ({ kind, dialog, ttlMs }) => { const o = hub.offer({ accountId: 'acc1', kind, dialog, ttlMs }); offers.push({ o, dialog, ttlMs }); return o; } });
  try {
    const s = await bridge.call('thread.send', { threadId: 't1', text: '要批准' });
    assert.equal(s.ok, true, s.error);
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal(req.threadId, 't1'); assert.equal(req.turnId, s.result.turnId);
    assert.equal(req.data.kind, 'command'); assert.equal(req.data.command, 'rm -rf build'); assert.equal(req.data.cwd, 'E:\\work'); assert.equal(req.data.reason, '要清理');
    assert.equal(hub.list().length, 1, '电脑上也有卡片');
    assert.deepEqual(offers[0].dialog.buttons, ['拒绝', '允许', '本会话都允许']);
    assert.match(offers[0].dialog.detail, /rm -rf build/);
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: '随便' })).code, 'bad_args');
    const a = await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'acceptForSession' });
    assert.equal(a.ok, true, a.error);
    assert.equal(hub.list().length, 0, '手机答了，电脑卡片撤掉');
    assert.equal((await bridge.call('approval.answer', { requestId: req.data.requestId, decision: 'accept' })).code, 'gone', '只算第一次');
    const res = eventsOf(bridge, 'approval.resolved')[0];
    assert.deepEqual(res.data, { requestId: req.data.requestId, decision: 'acceptForSession', by: 'phone' });
    await until(() => eventsOf(bridge, 'turn.completed').length === 1);
    const reply = (await fakeLog(bridge)).find(m => !m.method && m.result && m.result.decision);
    assert.deepEqual(reply.result, { decision: 'acceptForSession' });

    // 第二次：电脑卡片先答（拒绝）
    await bridge.call('thread.send', { threadId: 't1', text: '再批准一次' });
    await until(() => hub.list().length === 1);
    const card = hub.list()[0];
    hub.answer(card.id, 0, 'pc');
    await until(() => eventsOf(bridge, 'approval.resolved').length === 2);
    assert.deepEqual(eventsOf(bridge, 'approval.resolved')[1].data.decision, 'decline');
    assert.equal(eventsOf(bridge, 'approval.resolved')[1].data.by, 'pc');
  } finally { bridge.shutdown(); }
});

test('审批：文件修改带文件列表；10 分钟无人答 → decline（timeout）', async () => {
  const { bridge } = makeBridge({ approvalTtlMs: 80 });
  try {
    await bridge.call('thread.send', { threadId: 't1', text: '改文件' });
    const req = await until(() => eventsOf(bridge, 'approval.request')[0]);
    assert.equal(req.data.kind, 'fileChange');
    assert.deepEqual(req.data.files, [{ path: 'E:\\work\\x.txt', kind: 'add', diff: '+hello' }]);
    const res = await until(() => eventsOf(bridge, 'approval.resolved')[0]);
    assert.deepEqual(res.data, { requestId: req.data.requestId, decision: 'decline', by: 'timeout' });
    await until(async () => (await fakeLog(bridge)).some(m => !m.method && m.result?.decision === 'decline'));
  } finally { bridge.shutdown(); }
});

test('审批回应格式：权限 / 旧版方法 / humanCommand', () => {
  assert.deepEqual(C.approvalResponse('item/permissions/requestApproval', 'acceptForSession', { permissions: { network: { enabled: true }, fileSystem: null } }),
    { permissions: { network: { enabled: true } }, scope: 'session' });
  assert.deepEqual(C.approvalResponse('item/permissions/requestApproval', 'decline', { permissions: { network: {} } }), { permissions: {} });
  assert.deepEqual(C.approvalResponse('execCommandApproval', 'accept'), { decision: 'approved' });
  assert.deepEqual(C.approvalResponse('applyPatchApproval', 'acceptForSession'), { decision: 'approved_for_session' });
  assert.deepEqual(C.approvalResponse('execCommandApproval', 'cancel'), { decision: 'abort' });
  assert.deepEqual(C.approvalResponse('execCommandApproval', 'decline').decision.denied.rejection.length > 0, true);
  assert.deepEqual(C.approvalResponse('item/commandExecution/requestApproval', 'acceptForSession', { kind: 'humanCommand' }), { decision: 'accept' });
  const d = C.describeApproval('execCommandApproval', { conversationId: 'th', command: ['git', 'commit', '-m', 'a b'], cwd: 'C:\\x', callId: 'c' });
  assert.equal(d.command, 'git commit -m "a b"'); assert.equal(d.threadId, 'th');
  assert.deepEqual(C.describeApproval('applyPatchApproval', { conversationId: 'th', callId: 'c', fileChanges: { 'a.txt': { type: 'delete', content: 'x' } } }).files, [{ path: 'a.txt', kind: 'delete', diff: 'x' }]);
});

test('不支持的服务端请求回 JSON-RPC 错误；额度推送 → limits.updated；状态变化 → thread.updated', async () => {
  const { bridge } = makeBridge();
  try {
    const rpc = await bridge.ensure();
    await bridge.call('threads.list', {});
    await rpc.request('fake/request', { method: 'item/tool/requestUserInput', params: { threadId: 't1' } });
    await until(async () => (await fakeLog(bridge)).some(m => !m.method && m.error?.code === -32601));
    await rpc.request('fake/notify', { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 9 }, secondary: null } } });
    const lim = await until(() => eventsOf(bridge, 'limits.updated')[0]);
    assert.equal(lim.data.limits.primary.usedPercent, 77); assert.equal(lim.data.limits.secondary, null);
    await rpc.request('fake/notify', { method: 'thread/status/changed', params: { threadId: 't1', status: { type: 'active', activeFlags: ['waitingOnApproval'] } } });
    const tu = await until(() => eventsOf(bridge, 'thread.updated')[0]);
    assert.equal(tu.data.thread.id, 't1'); assert.equal(tu.data.thread.status, 'running'); assert.equal(tu.data.thread.name, '会话 t1');
  } finally { bridge.shutdown(); }
});

test('额度兜底：rateLimits 读不到时读最新 rollout（只读）', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  const dir = path.join(home, 'sessions', '2026', '11', '16'); fs.mkdirSync(dir, { recursive: true });
  const old = path.join(home, 'sessions', '2026', '11', '15'); fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'rollout-old.jsonl'), JSON.stringify({ timestamp: '2026-11-15T00:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1 } } } }) + '\n');
  const f = path.join(dir, 'rollout-2026-11-16T10-00-00-abc.jsonl');
  const line = (ts, pctv) => JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { plan_type: 'plus', primary: { used_percent: pctv, window_minutes: 300, resets_at: 1763310000 }, secondary: { used_percent: 50.5, window_minutes: 10080, resets_in_seconds: 100 } } } });
  fs.writeFileSync(f, [line('2026-11-16T01:00:00Z', 10), JSON.stringify({ type: 'response_item', payload: {} }), line('2026-11-16T02:00:00Z', 33), '{"type":"turn_context"'].join('\n'));
  const now = Date.now() / 1000; fs.utimesSync(path.join(old, 'rollout-old.jsonl'), now - 1000, now - 1000);
  const before = fs.statSync(f).mtimeMs;
  const r = C.readRolloutLimits(home);
  assert.equal(r.primary.usedPercent, 33); assert.equal(r.primary.windowMins, 300); assert.equal(r.planType, 'plus');
  assert.equal(r.secondary.resetsAt, Date.parse('2026-11-16T02:00:00Z') / 1000 + 100);
  assert.equal(fs.statSync(f).mtimeMs, before, '没有写文件');
  const { bridge } = makeBridge({ codexHome: home }, { FAKE_NO_LIMITS: '1' });
  try {
    const l = await bridge.call('limits', {});
    assert.equal(l.ok, true, l.error);
    assert.equal(l.result.primary.usedPercent, 33);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('事件：编号、环形缓存、补发、reset（太旧 / epoch 变 / 编号超前）、长轮询', async () => {
  const log = new C.EventLog({ size: 3 });
  for (let i = 0; i < 5; i++) log.push('x', {}, { i });
  assert.equal(log.seq, 5);
  assert.deepEqual(log.since(3).events.map(e => e.seq), [4, 5]);
  assert.equal(log.since(2).reset, false, '紧挨着最旧一条可以补发');
  assert.equal(log.since(1).reset, true, '早于缓存');
  assert.equal(log.since(9).reset, true, '比最新还大（桥换过进程）');
  assert.equal(log.since(5, 'other-epoch').reset, true);
  assert.equal(log.since(5, log.epoch).reset, false);
  const ep = log.epoch;
  log.restart();
  assert.notEqual(log.epoch, ep);
  assert.equal(log.since(4).reset, true, '重启前的编号');
  log.push('y');
  assert.deepEqual(log.since(5).events.map(e => e.type), ['y']);
  // 长轮询：有新事件立刻返回；没有就等到超时
  const t0 = Date.now();
  const p = log.wait(6, { waitMs: 2000 });
  setTimeout(() => log.push('z'), 30);
  const r = await p;
  assert.deepEqual(r.events.map(e => e.type), ['z']);
  assert.ok(Date.now() - t0 < 1500);
  const empty = await log.wait(7, { waitMs: 40 });
  assert.deepEqual(empty.events, []); assert.equal(empty.reset, false);
});

test('崩溃：自动重启（退避）、epoch 变、bridge.status；空闲关闭', async () => {
  const { bridge, spawns } = makeBridge({ idleMs: 50, idleCheckMs: 20 });
  try {
    const rpc = await bridge.ensure();
    const ep = bridge.events.epoch, seq = bridge.events.seq;
    rpc.request('fake/crash').catch(() => {});
    await until(() => spawns.length === 2 && bridge.running);
    assert.notEqual(bridge.events.epoch, ep);
    assert.equal(bridge.events.since(seq - 1).reset, true);
    const st = bridge.events.list.filter(e => e.type === 'bridge.status').map(e => e.data);
    assert.equal(st[0].running, false); assert.match(st[0].error, /意外退出/); assert.equal(st.at(-1).running, true);
    // 空闲 → 关掉（不是崩溃，不换 epoch，不重启）
    const ep2 = bridge.events.epoch;
    await until(() => !bridge.running && !bridge.proc, 3000);
    await sleep(80);
    assert.equal(spawns.length, 2);
    assert.equal(bridge.events.epoch, ep2);
    // 再来请求 → 懒启动
    assert.equal((await bridge.call('threads.list', {})).ok, true);
    assert.equal(spawns.length, 3);
  } finally { bridge.shutdown(); }
});

test('找不到 codex：status 不报错但 running=false；其他 op 报 codex_missing', async () => {
  const bridge = new C.CodexBridge({ findCodex: () => '', spawn: () => { throw Error('不该启动'); }, codexHome: path.join(os.tmpdir(), 'nope-' + Date.now()) });
  try {
    const s = await bridge.call('status', {});
    assert.equal(s.ok, true); assert.equal(s.result.running, false); assert.match(s.result.error, /没找到 Codex/);
    assert.equal((await bridge.call('threads.list', {})).code, 'codex_missing');
    assert.equal((await bridge.call('nope', {})).code, 'unknown_op');
  } finally { bridge.shutdown(); }
});

// ---------- P1.1：分组 / 重命名 / 归档 / 分叉 ----------
test('threads.list 新字段：section / projectId / archived / branch / model / effort；archived、sectionId 参数', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('threads.list', {});
    assert.equal(r.ok, true, r.error);
    const [a, b] = r.result.threads;
    assert.deepEqual(a.section, { id: 'sec-a', name: '置顶', color: '#7b68ee' });
    assert.equal(a.projectId, 'proj-harktabs'); assert.equal(a.archived, false);
    assert.equal(a.branch, 'main'); assert.equal(a.model, 'gpt-5.5'); assert.equal(a.effort, 'high'); assert.equal(a.createdAt, 1763200000);
    assert.equal(b.section, null); assert.equal(b.projectId, null); assert.equal(b.branch, ''); assert.equal(b.model, ''); assert.equal(b.effort, '');
    const ar = await bridge.call('threads.list', { archived: true });
    assert.deepEqual(ar.result.threads.map(t => [t.id, t.archived]), [['old-1', true]]);
    await bridge.call('threads.list', { sectionId: null });
    await bridge.call('threads.list', { sectionId: 'sec-b' });
    assert.equal((await bridge.call('threads.list', { sectionId: '../x' })).code, 'bad_args');
    const calls = (await fakeLog(bridge)).filter(m => m.method === 'thread/list').map(m => m.params);
    assert.equal(calls[0].archived, undefined, '默认不传 archived');
    assert.equal('sectionId' in calls[0], false, '默认不传 sectionId（= 所有分组）');
    assert.equal(calls[1].archived, true);
    assert.equal(calls[2].sectionId, null); assert.equal('sectionId' in calls[2], true, 'null = 只要没分组的');
    assert.equal(calls[3].sectionId, 'sec-b');
  } finally { bridge.shutdown(); }
});

test('sections.list：翻完所有页、保持顺序、颜色和图标', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('sections.list', {});
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.result.sections, [
      { id: 'sec-a', name: '置顶', color: '#7b68ee' },
      { id: 'sec-b', name: 'cos 准备', color: 'pink', icon: 'star' },
      { id: 'sec-c', name: '杂项' },
    ]);
    const calls = (await fakeLog(bridge)).filter(m => m.method === 'threadSection/list');
    assert.deepEqual(calls.map(c => c.params), [{ limit: 100 }, { limit: 100, cursor: '2' }]);
  } finally { bridge.shutdown(); }
});

test('section.create / update / delete → threadSection/*，发 section.changed', async () => {
  const { bridge } = makeBridge();
  try {
    await bridge.call('sections.list', {});
    assert.equal((await bridge.call('section.create', { name: '  ' })).code, 'bad_args');
    assert.equal((await bridge.call('section.create', { name: 'x', color: 'rgb(1,2,3)' })).code, 'bad_args');
    const c = await bridge.call('section.create', { name: ' 工作 ', color: '#2f9e74' });
    assert.equal(c.ok, true, c.error);
    assert.deepEqual(c.result.section, { id: 'sec-new-1', name: '工作', color: '#2f9e74' });
    const c2 = await bridge.call('section.create', { name: '无色' });
    assert.deepEqual(c2.result.section, { id: 'sec-new-2', name: '无色' });

    // 改名不改色：不传 appearance；改色：保留原来的图标
    const u1 = await bridge.call('section.update', { sectionId: 'sec-b', name: 'cos 正片' });
    assert.deepEqual(u1.result.section, { id: 'sec-b', name: 'cos 正片', color: 'pink', icon: 'star' });
    const u2 = await bridge.call('section.update', { sectionId: 'sec-b', name: 'cos 正片', color: '#d9653f' });
    assert.deepEqual(u2.result.section, { id: 'sec-b', name: 'cos 正片', color: '#d9653f', icon: 'star' });
    const u3 = await bridge.call('section.update', { sectionId: 'sec-c', name: '杂项', color: null });
    assert.equal(u3.ok, true, u3.error);
    assert.equal((await bridge.call('section.update', { sectionId: 'nope', name: 'x' })).code, 'codex_error');

    // 删除：会话不删，只是移出分组
    await bridge.call('threads.list', {});
    assert.equal((await bridge.call('section.delete', { sectionId: 'sec-a' })).ok, true);
    assert.equal(bridge.threads.get('t1').section, null);
    const after = await bridge.call('threads.list', {});
    assert.equal(after.result.threads[0].section, null);

    const log = await fakeLog(bridge);
    assert.deepEqual(log.find(m => m.method === 'threadSection/create').params, { name: '工作', appearance: { color: '#2f9e74' } });
    assert.deepEqual(log.filter(m => m.method === 'threadSection/create')[1].params, { name: '无色' });
    const ups = log.filter(m => m.method === 'threadSection/update').map(m => m.params);
    assert.deepEqual(ups[0], { sectionId: 'sec-b', name: 'cos 正片' });
    assert.deepEqual(ups[1], { sectionId: 'sec-b', name: 'cos 正片', appearance: { color: '#d9653f', icon: 'star' } });
    assert.deepEqual(ups[2], { sectionId: 'sec-c', name: '杂项', appearance: null });
    assert.deepEqual(log.find(m => m.method === 'threadSection/delete').params, { sectionId: 'sec-a' });
    const ch = eventsOf(bridge, 'section.changed').map(e => e.data.reason);
    assert.deepEqual(ch, ['create', 'create', 'update', 'update', 'update', 'delete']);
  } finally { bridge.shutdown(); }
});

test('thread.move / rename / archive / unarchive / fork → 官方接口 + thread.updated', async () => {
  const { bridge } = makeBridge();
  try {
    await bridge.call('sections.list', {});
    await bridge.call('threads.list', {});
    assert.equal((await bridge.call('thread.move', { threadId: 't2' })).code, 'bad_args', '没给 sectionId');
    const mv = await bridge.call('thread.move', { threadId: 't2', sectionId: 'sec-b', beforeThreadId: 't1' });
    assert.equal(mv.ok, true, mv.error);
    await until(() => eventsOf(bridge, 'section.changed').some(e => e.threadId === 't2'));
    const tu = eventsOf(bridge, 'thread.updated').filter(e => e.threadId === 't2').at(-1);
    assert.deepEqual(tu.data.thread.section, { id: 'sec-b', name: 'cos 准备', color: 'pink', icon: 'star' });
    assert.equal((await bridge.call('thread.move', { threadId: 't2', sectionId: null })).ok, true);
    await until(() => eventsOf(bridge, 'section.changed').some(e => e.threadId === 't2' && e.data.sectionId === null));

    assert.equal((await bridge.call('thread.rename', { threadId: 't1', name: '' })).code, 'bad_args');
    assert.equal((await bridge.call('thread.rename', { threadId: 't1', name: ' 修复登录页白屏 ' })).ok, true);
    await until(() => eventsOf(bridge, 'thread.updated').some(e => e.threadId === 't1' && e.data.thread.name === '修复登录页白屏'));

    assert.equal((await bridge.call('thread.archive', { threadId: 't1' })).ok, true);
    await until(() => eventsOf(bridge, 'thread.updated').some(e => e.threadId === 't1' && e.data.thread.archived === true));
    assert.equal((await bridge.call('thread.unarchive', { threadId: 't1' })).ok, true);
    assert.equal(bridge.threads.get('t1').archived, false);

    const fk = await bridge.call('thread.fork', { threadId: 't1' });
    assert.equal(fk.ok, true, fk.error);
    assert.equal(fk.result.threadId, 'fork-of-t1');
    assert.ok(eventsOf(bridge, 'thread.updated').some(e => e.threadId === 'fork-of-t1'));

    const log = await fakeLog(bridge);
    assert.deepEqual(log.find(m => m.method === 'thread/section/move').params, { threadId: 't2', sectionId: 'sec-b', beforeThreadId: 't1' });
    assert.deepEqual(log.filter(m => m.method === 'thread/section/move')[1].params, { threadId: 't2', sectionId: null });
    assert.deepEqual(log.find(m => m.method === 'thread/name/set').params, { threadId: 't1', name: '修复登录页白屏' });
    assert.deepEqual(log.find(m => m.method === 'thread/archive').params, { threadId: 't1' });
    assert.deepEqual(log.find(m => m.method === 'thread/unarchive').params, { threadId: 't1' });
    assert.deepEqual(log.find(m => m.method === 'thread/fork').params, { threadId: 't1', excludeTurns: true });
  } finally { bridge.shutdown(); }
});

test('运行中的会话不能归档（busy）', async () => {
  const { bridge } = makeBridge();
  try {
    const s = await bridge.call('thread.send', { threadId: 't1', text: '慢慢做' });
    await until(() => bridge.activeTurns.get('t1') === s.result.turnId);
    assert.equal((await bridge.call('thread.archive', { threadId: 't1' })).code, 'busy');
    assert.equal((await fakeLog(bridge)).some(m => m.method === 'thread/archive'), false);
  } finally { bridge.shutdown(); }
});

test('老版本 codex 没有分组接口 → code:"unsupported"', async () => {
  const { bridge } = makeBridge({}, { FAKE_NO_SECTIONS: '1' });
  try {
    for (const [op, args] of [['sections.list', {}], ['section.create', { name: 'x' }], ['section.update', { sectionId: 's', name: 'x' }],
      ['section.delete', { sectionId: 's' }], ['thread.move', { threadId: 't1', sectionId: null }]]) {
      const r = await bridge.call(op, args);
      assert.equal(r.code, 'unsupported', op);
      assert.match(r.error, /不支持/);
    }
    assert.equal((await bridge.call('thread.rename', { threadId: 't1', name: 'x' })).ok, true, '其他接口不受影响');
  } finally { bridge.shutdown(); }
});

test('桥不碰 ~/.codex：分组 / 重命名 / 归档全程没有写文件', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-ro-'));
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-5.5"\n');
  const snap = () => fs.readdirSync(home).map(n => [n, fs.statSync(path.join(home, n)).mtimeMs, fs.readFileSync(path.join(home, n), 'utf8')]);
  const before = snap();
  const { bridge } = makeBridge({ codexHome: home });
  try {
    await bridge.call('sections.list', {});
    await bridge.call('section.create', { name: '新组', color: '#7b68ee' });
    await bridge.call('thread.move', { threadId: 't1', sectionId: 'sec-new-1' });
    await bridge.call('thread.rename', { threadId: 't1', name: '改名' });
    await bridge.call('thread.archive', { threadId: 't2' });
    assert.deepEqual(snap(), before);
  } finally { bridge.shutdown(); fs.rmSync(home, { recursive: true, force: true }); }
});

// ---------- phone-sync 上的 Codex 接口 ----------
const SECRET = S.newSecret();
function req(port, method, p, body = '', headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    r.on('error', reject); r.end(body);
  });
}
const signed = (method, p, body = '', secret = SECRET) => ({ 'x-harktabs-auth': S.codexAuthHeader(secret, method, p, body) });
async function withServer(opts, fn) {
  const srv = S.createSyncServer({ getSecret: () => SECRET, buildPayload: () => ({}), ...opts });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.close(); srv.closeAllConnections(); }
}

test('Codex 加解密：往返、方向绑定、标签和批准卡片分开', () => {
  const env = S.encryptCodex(SECRET, { op: 'status', args: {} }, 'phone');
  assert.equal(env.kind, 'codex'); assert.equal(env.app, 'HarkTabs'); assert.equal(env.alg, 'A256GCM'); assert.equal(env.v, 1);
  assert.deepEqual(S.decryptCodex(SECRET, env, 'phone'), { op: 'status', args: {} });
  assert.throws(() => S.decryptCodex(SECRET, env, 'pc'), '方向不能互换');
  assert.throws(() => S.decryptCodex(S.newSecret(), env, 'phone'), '密钥不对');
  assert.throws(() => S.decryptApprovals(SECRET, { ...env, kind: 'approvals' }, 'phone'), '和批准卡片的密钥不通用');
  assert.notEqual(S.codexMac(SECRET, 'GET', '/x', 1, 'n'.repeat(16), ''), S.approvalsMac(SECRET, 'GET', '/x', 1, 'n'.repeat(16), ''));
  const h = S.codexAuthHeader(SECRET, 'POST', S.CODEX_RPC_PATH, 'b');
  assert.equal(S.checkCodexAuth(SECRET, { method: 'POST', path: S.CODEX_RPC_PATH, header: h, body: 'b' }).ok, true);
  assert.equal(S.checkCodexAuth(SECRET, { method: 'POST', path: S.CODEX_RPC_PATH, header: h, body: 'c' }).reason, 'mac');
  assert.equal(S.checkApprovalsAuth(SECRET, { method: 'POST', path: S.CODEX_RPC_PATH, header: h, body: 'b' }).reason, 'mac', '批准卡片的签名不通用');
});

test('Codex 接口：开关关着 403、签名校验失败 401 + 限流、rpc 往返、事件长轮询', async () => {
  let enabled = false;
  const calls = [];
  const events = new C.EventLog();
  const fakeBridge = {
    call: async (op, args) => { calls.push({ op, args }); return op === 'status' ? { ok: true, result: { running: true } } : { ok: false, error: '不认识', code: 'unknown_op' }; },
    waitEvents: ({ after, waitMs, epoch, signal }) => events.wait(after, { waitMs, epoch, signal }),
  };
  const limiter = new S.FailLimiter();
  await withServer({ codex: () => enabled ? fakeBridge : null, limiter, codexPollMs: 300 }, async port => {
    const body = JSON.stringify(S.encryptCodex(SECRET, { op: 'status', args: {} }, 'phone'));
    assert.equal((await req(port, 'POST', S.CODEX_RPC_PATH, body, signed('POST', S.CODEX_RPC_PATH, body))).status, 403, '没开关');
    enabled = true;
    assert.equal((await req(port, 'GET', S.CODEX_RPC_PATH)).status, 405);
    // 正常 rpc
    const ok = await req(port, 'POST', S.CODEX_RPC_PATH, body, signed('POST', S.CODEX_RPC_PATH, body));
    assert.equal(ok.status, 200);
    const plain = S.decryptCodex(SECRET, ok.body, 'pc');
    assert.equal(plain.ok, true); assert.deepEqual(plain.result, { running: true }); assert.equal(typeof plain.nonce, 'string');
    assert.deepEqual(calls[0], { op: 'status', args: {} });
    // 用批准卡片的签名 → 401；随便写的 → 401
    const wrong = { 'x-harktabs-auth': S.approvalsAuthHeader(SECRET, 'POST', S.CODEX_RPC_PATH, body) };
    assert.equal((await req(port, 'POST', S.CODEX_RPC_PATH, body, wrong)).status, 401);
    // 明文请求体（没加密）→ 400
    const raw = JSON.stringify({ op: 'status' });
    assert.equal((await req(port, 'POST', S.CODEX_RPC_PATH, raw, signed('POST', S.CODEX_RPC_PATH, raw))).status, 400);
    // 事件：立刻有
    events.push('turn.started', { threadId: 't1', turnId: 'u1' }, { status: 'inProgress' });
    const p1 = `${S.CODEX_EVENTS_PATH}?after=0&wait=5`;
    const e1 = S.decryptCodex(SECRET, (await req(port, 'GET', p1, '', signed('GET', p1))).body, 'pc');
    assert.equal(e1.seq, 1); assert.equal(e1.reset, false); assert.equal(e1.events[0].type, 'turn.started'); assert.equal(e1.epoch, events.epoch);
    // 长轮询：最多等 codexPollMs
    const p2 = `${S.CODEX_EVENTS_PATH}?after=1&wait=10&epoch=${events.epoch}`;
    const t0 = Date.now();
    const e2 = S.decryptCodex(SECRET, (await req(port, 'GET', p2, '', signed('GET', p2))).body, 'pc');
    assert.deepEqual(e2.events, []); assert.ok(Date.now() - t0 < 2000);
    // epoch 不对 → reset
    const p3 = `${S.CODEX_EVENTS_PATH}?after=1&epoch=abcdef`;
    assert.equal(S.decryptCodex(SECRET, (await req(port, 'GET', p3, '', signed('GET', p3))).body, 'pc').reset, true);
    // 重放同一个签名头 → 401
    const h = signed('GET', p3);
    assert.equal((await req(port, 'GET', p3, '', h)).status, 200);
    assert.equal((await req(port, 'GET', p3, '', h)).status, 401);
    // 连续失败 → 429（和其他接口共用限流）
    for (let i = 0; i < 5; i++) await req(port, 'GET', S.CODEX_EVENTS_PATH, '', { 'x-harktabs-auth': 'bad' });
    assert.equal((await req(port, 'POST', S.CODEX_RPC_PATH, body, signed('POST', S.CODEX_RPC_PATH, body))).status, 429);
  });
  // 不传 codex → 404
  await withServer({}, async port => { assert.equal((await req(port, 'GET', S.CODEX_EVENTS_PATH)).status, 404); });
});

test('Codex 接口 + 真桥：手机端到端发 status', async () => {
  const { bridge } = makeBridge();
  try {
    await withServer({ codex: () => bridge }, async port => {
      const body = JSON.stringify(S.encryptCodex(SECRET, { op: 'threads.list', args: { limit: 5 } }, 'phone'));
      const r = await req(port, 'POST', S.CODEX_RPC_PATH, body, signed('POST', S.CODEX_RPC_PATH, body));
      const plain = S.decryptCodex(SECRET, r.body, 'pc');
      assert.equal(plain.ok, true, plain.error);
      assert.deepEqual(plain.result.threads.map(t => t.id), ['t1', 't2']);
    });
  } finally { bridge.shutdown(); }
});

test('normalizeConfig：codex 默认关、档位默认批准授权', () => {
  assert.equal(S.normalizeConfig({}).codex, false);
  assert.equal(S.normalizeConfig({}).codexMode, 'approve');
  assert.equal(S.normalizeConfig({ codex: true, codexMode: 'full' }).codex, true);
  assert.equal(S.normalizeConfig({ codex: 'yes', codexMode: 'x' }).codexMode, 'approve');
  assert.equal(S.normalizeConfig({ codex: 'yes' }).codex, false);
});

// ---------- P1.2：桌面版项目列表 / 无项目会话 ----------
test('路径归一与项目匹配：\\\\?\\ 前缀、大小写、斜杠、最长根优先、明确归属优先', () => {
  assert.equal(C.normPath('\\\\?\\E:\\Work\\A\\'), 'e:\\work\\a');
  assert.equal(C.normPath('e:/work/a'), 'e:\\work\\a');
  assert.equal(C.normPath('/home/me/x/'), '/home/me/x');
  assert.ok(C.underRoot('E:\\work\\a\\sub', 'e:/work/a'));
  assert.ok(!C.underRoot('E:\\work\\ab', 'E:\\work\\a'));
  const info = { projects: [{ id: 'p1', roots: ['E:\\work'] }, { id: 'p2', roots: ['E:\\work\\inner'] }], assign: new Map([['tA', 'p1']]), projectless: new Set(['tB']) };
  assert.equal(C.matchProject({ id: 'x', cwd: 'E:\\work\\inner\\z' }, info), 'p2');
  assert.equal(C.matchProject({ id: 'tA', cwd: 'E:\\work\\inner' }, info), 'p1', '桌面版明确归属优先');
  assert.equal(C.matchProject({ id: 'tB', cwd: 'E:\\work' }, info), null, '明确无项目');
  assert.equal(C.matchProject({ id: 'y', cwd: 'C:\\Users\\me\\Documents\\Codex\\2026-11-16\\ui' }, info), null);
  assert.equal(C.matchProject({ id: 'z', cwd: 'D:\\x', projectId: 'p2' }, info), 'p2', 'app-server 的 projectId 优先');
});

test('桌面版状态文件：新版 local-projects + project-order + 归属；老版 saved-workspace-roots', () => {
  const nu = C.projectsFromGlobalState({
    'local-projects': { L2: { id: 'srv2', name: 'QuantLab', rootPaths: ['E:\\q'] }, L1: { id: 'srv1', name: 'DemoApp', rootPaths: ['E:\\s'] }, L3: { name: '', rootPaths: ['E:\\s'] } },
    'project-order': JSON.stringify(['L1', 'L2']),
    'thread-project-assignments': { t9: { projectKind: 'local', projectId: 'L2', cwd: 'E:\\q' } },
    'projectless-thread-ids': ['t8'],
  });
  assert.deepEqual(nu.projects.map(p => p.id), ['L1', 'L2'], '按 project-order，根目录重复的去掉');
  assert.equal(nu.assign.get('t9'), 'L2'); assert.ok(nu.projectless.has('t8'));
  const old = C.projectsFromGlobalState({ 'electron-saved-workspace-roots': ['E:\\a', 'E:\\b'], 'project-order': ['E:\\b', 'E:\\a'], 'electron-workspace-root-labels': { 'E:\\a': '甲' } });
  assert.deepEqual(old.projects.map(p => p.name), ['b', '甲']);
});

test('threads.list：带上桌面版项目（project/list，去重），会话按根目录归项目；拿不到就 source:none', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proj-'));
  const { bridge } = makeBridge({ codexHome: home, homeDir: home }, { FAKE_PROJECTS: '1' });
  try {
    const r = (await bridge.call('threads.list', {})).result;
    assert.equal(r.projectsSource, 'app-server');
    assert.deepEqual(r.projects.map(p => p.name), ['HarkTabs', 'QuantLab']);
    assert.equal(r.threads.find(t => t.id === 't1').project, 'proj-harktabs');
    assert.equal(r.threads.find(t => t.id === 't2').project, 'proj-q', '大小写 / 斜杠不同也认');
    const p = (await bridge.call('projects.list', {})).result;
    assert.equal(p.projects.length, 2);
    // 选了项目新开 → cwd = 项目根目录
    await bridge.call('thread.send', { text: 'hi', projectId: 'proj-q' });
    const start = (await fakeLog(bridge)).filter(m => m.method === 'thread/start').pop();
    assert.equal(start.params.cwd, 'E:\\WORK\\T2');
    assert.equal((await bridge.call('thread.send', { text: 'hi', projectId: 'nope' })).code, 'bad_args');
  } finally { bridge.shutdown(); }
  const b2 = makeBridge({ codexHome: home, homeDir: home }).bridge;
  try {
    const r = (await b2.call('threads.list', {})).result;
    assert.equal(r.projectsSource, 'none'); assert.deepEqual(r.projects, []);
    assert.ok(r.threads.every(t => t.project === null));
  } finally { b2.shutdown(); }
});

test('不选项目新开：和桌面版一样建 文档/Codex/日期/slug，不写 ~/.codex', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-pl-'));
  const codexHome = path.join(home, '.codex'); fs.mkdirSync(codexHome);
  const { bridge } = makeBridge({ codexHome, homeDir: home, now: () => new Date(2026, 10, 16, 10).getTime() });
  try {
    const r = await bridge.call('thread.send', { text: 'Fix the UI bug 请帮忙' });
    assert.ok(r.ok, r.error);
    const start = (await fakeLog(bridge)).filter(m => m.method === 'thread/start').pop();
    assert.equal(start.params.cwd, path.join(home, 'Documents', 'Codex', '2026-11-16', 'fix-the-ui-bug'));
    assert.ok(fs.statSync(start.params.cwd).isDirectory());
    await bridge.call('thread.send', { text: '中文标题' });
    const s2 = (await fakeLog(bridge)).filter(m => m.method === 'thread/start').pop();
    assert.equal(path.basename(s2.params.cwd), 'new-chat');
    assert.deepEqual(fs.readdirSync(codexHome), [], '~/.codex 里什么都没写');
  } finally { bridge.shutdown(); }
  // config.toml 里设了无项目根目录（只读）
  fs.writeFileSync(path.join(home, 'config.toml'), "[desktop]\nprojectlessWorkspaceRoot = 'D:\\chats'\n");
  assert.equal(C.readProjectlessRoot(home), 'D:\\chats');
});

// ---------- P1.3：选模型 + 推理强度 ----------
test('models.list：model/list 翻页、去掉隐藏的、推理强度按模型声明的原样保留（自定义模型可能有 ultra 这类）；缓存', async () => {
  const { bridge } = makeBridge();
  try {
    const r = await bridge.call('models.list', {});
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.result.models.map(m => m.id), ['gpt-5.5', 'gpt-5.5-mini']);
    const d = r.result.models[0];
    assert.equal(d.isDefault, true); assert.equal(d.displayName, 'GPT-5.5'); assert.equal(d.defaultEffort, 'medium');
    assert.deepEqual(d.efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(r.result.models[1].efforts, ['low', 'bogus']);
    await bridge.call('models.list', {});
    const calls = (await fakeLog(bridge)).filter(m => m.method === 'model/list');
    assert.equal(calls.length, 2, '第二次走缓存（两次请求都是第一次的翻页）');
    assert.equal(calls[0].params.includeHidden, false);
  } finally { bridge.shutdown(); }
  const b2 = makeBridge({}, { FAKE_NO_MODELS: '1' }).bridge;
  try { assert.equal((await b2.call('models.list', {})).code, 'unsupported'); } finally { b2.shutdown(); }
});

test('readRolloutTurnContext：读 rollout 尾部最后一个回合实际的推理强度', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-tc-')), f = path.join(dir, 'rollout-x.jsonl');
  fs.writeFileSync(f, [JSON.stringify({ type: 'turn_context', payload: { model: 'm1', effort: 'low' } }), JSON.stringify({ type: 'event_msg', payload: { type: 'x' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'deepseek', effort: 'ultra' } }), ''].join('\n'));
  assert.deepEqual(C.readRolloutTurnContext(f), { model: 'deepseek', effort: 'ultra' });
  assert.equal(C.readRolloutTurnContext(path.join(dir, 'none.jsonl')), null);
});

test('thread.send 带 model / effort：新会话 thread/start 带 model，每回合 turn/start 带 model + effort；不传就不带', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-model-'));
  const { bridge } = makeBridge({ codexHome: home, homeDir: home });
  try {
    const r = await bridge.call('thread.send', { text: 'hi', cwd: 'E:\\work', model: 'gpt-5.5-mini', effort: 'low' });
    assert.ok(r.ok, r.error);
    let log = await fakeLog(bridge);
    assert.equal(log.filter(m => m.method === 'thread/start').pop().params.model, 'gpt-5.5-mini');
    const ts = log.filter(m => m.method === 'turn/start').pop().params;
    assert.equal(ts.model, 'gpt-5.5-mini'); assert.equal(ts.effort, 'low');
    // 老会话：resume 响应里的模型记进缓存；不传 model / effort 时 turn/start 不带
    await new Promise(res => setTimeout(res, 50));
    const r2 = await bridge.call('thread.send', { text: 'again', threadId: 't9' });
    assert.ok(r2.ok, r2.error);
    log = await fakeLog(bridge);
    const ts2 = log.filter(m => m.method === 'turn/start').pop().params;
    assert.ok(!('model' in ts2) && !('effort' in ts2));
    assert.ok(eventsOf(bridge, 'thread.updated').map(e => e.data.thread).some(t => t.id === 't9' && t.model === 'gpt-5.5' && t.effort === 'medium'), 'thread/resume 的模型发了 thread.updated');
    assert.equal((await bridge.call('thread.send', { text: 'x', threadId: 't9', effort: 'tu rbo!' })).code, 'bad_args');
    assert.equal((await bridge.call('thread.send', { text: 'x', threadId: 't9', model: 'a b' })).code, 'bad_args');
  } finally { bridge.shutdown(); }
});

test('turn/completed 带上 TurnError.codexErrorInfo 的类别名（统筹中心据此识别撞订阅限额）', () => {
  const { CodexBridge, errorInfoOf } = require('../codex-bridge');
  assert.strictEqual(errorInfoOf({ message: 'x', codexErrorInfo: 'usageLimitExceeded' }), 'usageLimitExceeded');
  assert.strictEqual(errorInfoOf({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }), 'httpConnectionFailed');
  assert.strictEqual(errorInfoOf({ message: 'x', codexErrorInfo: null }), '');
  assert.strictEqual(errorInfoOf(null), '');
  const bridge = new CodexBridge({ getMode: () => 'approve' });
  bridge.onNotification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'u1', status: 'failed', error: { message: "You've hit your usage limit. Try again at 3:45 PM.", codexErrorInfo: 'usageLimitExceeded' } } } });
  const e = bridge.events.list.find(x => x.type === 'turn.completed');
  assert.deepStrictEqual(e.data, { status: 'failed', error: "You've hit your usage limit. Try again at 3:45 PM.", errorInfo: 'usageLimitExceeded' });
  bridge.shutdown?.();
});
