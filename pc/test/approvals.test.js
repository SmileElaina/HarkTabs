'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ApprovalHub } = require('../approvals');
const W = require('../pc-workspaces');

const dlg = (n = 3) => ({ message: 'Hark 请求在工作区外写入文件', detail: '连接：手机\n位置：D:\\x', buttons: ['拒绝', '允许一次', '允许并加入工作区'].slice(0, n), defaultId: 0, cancelId: 0, type: 'warning' });

test('offer → list → answer resolves once with choice and via', async () => {
  const hub = new ApprovalHub();
  let changes = 0; hub.on('change', () => changes++);
  const o = hub.offer({ accountId: 'a1', kind: 'file_write', dialog: dlg() });
  assert.equal(changes, 1);
  const [item] = hub.list('a1');
  assert.deepEqual(Object.keys(item).sort(), ['accountId', 'buttons', 'cancelId', 'createdAt', 'defaultId', 'detail', 'expiresAt', 'id', 'kind', 'message'].sort());
  assert.equal(item.id, o.id); assert.equal(item.kind, 'file_write'); assert.deepEqual(item.buttons, ['拒绝', '允许一次', '允许并加入工作区']);
  assert.equal(item.expiresAt - item.createdAt, 120000);
  assert.deepEqual(hub.list('other'), []);
  assert.equal(hub.list().length, 1);
  assert.equal(hub.answer(o.id, 2, 'phone'), true);
  assert.equal(hub.answer(o.id, 1, 'pc'), false, 'second answer ignored');
  assert.deepEqual(await o.promise, { choice: 2, via: 'phone' });
  assert.deepEqual(hub.list(), []);
  assert.equal(changes, 2);
});

test('answer validates choice range and id', async () => {
  const hub = new ApprovalHub();
  const o = hub.offer({ accountId: 'a1', kind: 'app_input', dialog: dlg(2) });
  for (const bad of [2, -1, 1.5, '1', null, undefined, NaN]) assert.equal(hub.answer(o.id, bad), false, String(bad));
  assert.equal(hub.answer('nope', 1), false);
  assert.equal(hub.answer(o.id, 1), true);
  assert.deepEqual(await o.promise, { choice: 1, via: 'pc' });
});

test('cancel and ttl resolve null; list is oldest first', async () => {
  let t = 1000;
  const hub = new ApprovalHub({ now: () => t });
  const a = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg(2) });
  t = 2000;
  const b = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg(2), ttlMs: 30 });
  assert.deepEqual(hub.list('a1').map(x => x.id), [a.id, b.id]);
  a.cancel();
  assert.equal(await a.promise, null);
  assert.equal(await b.promise, null, 'expired');
  assert.equal(hub.answer(b.id, 1), false);
  assert.deepEqual(hub.list(), []);
});

test('needs account and at least two buttons; bad defaultId/cancelId fall back', () => {
  const hub = new ApprovalHub();
  assert.throws(() => hub.offer({ kind: 'x', dialog: dlg() }));
  assert.throws(() => hub.offer({ accountId: 'a', dialog: { buttons: ['只一个'] } }));
  const o = hub.offer({ accountId: 'a', dialog: { buttons: ['拒绝', '允许'], defaultId: 9, cancelId: 'x' } });
  const it = hub.get(o.id);
  assert.equal(it.cancelId, 0); assert.equal(it.defaultId, 0);
  hub.cancelAll();
  assert.equal(hub.has(o.id), false);
});

test('existing dialog builders fit the card template', () => {
  const hub = new ApprovalHub();
  for (const d of [W.confirmDialog({ kind: 'run_command', key: 'k', cwd: 'C:\\', command: 'dir' }), W.fileWriteDialog({ op: 'write_file', key: 'k', paths: ['D:\\a\\b.txt'], command: 'x' }, ['D:\\a']),
    W.appAccessDialog({ key: 'k', exe: 'notepad.exe', title: 't' }), W.appInputDialog({ key: 'k', exe: 'notepad.exe', title: 't', preview: 'hi' })]) {
    const o = hub.offer({ accountId: 'a', kind: 'k', dialog: d });
    const it = hub.get(o.id);
    assert.deepEqual(it.buttons, d.buttons); assert.equal(it.message, d.message); assert.equal(it.cancelId, d.cancelId); assert.equal(it.defaultId, d.defaultId);
    o.cancel();
  }
});

test('pc-confirm passes the access key id through (sliced) for card routing', async () => {
  const http = require('node:http');
  const { createConfirmServer } = require('../pc-confirm');
  const seen = [];
  const server = createConfirmServer({ ask: async r => { seen.push(r); return true; } });
  const url = new URL(await server.start());
  const post = body => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: url.port, path: '/confirm', method: 'POST',
      headers: { authorization: 'Bearer ' + server.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve(JSON.parse(b)));
    });
    req.on('error', reject); req.end(data);
  });
  try {
    assert.deepEqual(await post({ kind: 'run_command', key: '手机', key_id: 'k-123', command: 'dir', cwd: 'C:\\' }), { approved: true });
    assert.deepEqual(await post({ kind: 'run_command', key: '手机', key_id: 'x'.repeat(500), command: 'dir', cwd: 'C:\\' }), { approved: true });
    assert.deepEqual(await post({ kind: 'run_command', key: '手机', key_id: 5, command: 'dir', cwd: 'C:\\' }), { approved: true });
    assert.deepEqual(seen.map(r => r.keyId.length), [5, 200, 0]);
    assert.equal(seen[0].keyId, 'k-123');
  } finally { server.close(); }
});

// ---- 按账号限时信任 ----
const { TRUST_MINUTES, validTrustMs } = require('../approvals');
// 假计时器：只记下来，测试里手动触发
function fakeTimers() {
  const list = [];
  return { list, setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; list.push(t); return t; }, clearTimeout: t => { if (t) t.cleared = true; } };
}

test('trust: answering with trustMs allows once, then same account auto-allows without a card', async () => {
  let t = 1000;
  const timers = fakeTimers();
  const hub = new ApprovalHub({ now: () => t, timers });
  const autos = [], trusts = [];
  hub.on('auto', a => autos.push(a)); hub.on('trust', x => trusts.push(x));
  const o = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg() });
  assert.equal(hub.answer(o.id, 1, 'phone', 15 * 60000), true);
  assert.deepEqual(await o.promise, { choice: 1, via: 'phone', trustMs: 15 * 60000 });
  assert.equal(hub.trustUntil('a1'), 1000 + 15 * 60000);
  assert.deepEqual(trusts.map(x => [x.accountId, x.reason, x.via]), [['a1', 'set', 'phone']]);
  t += 60000;
  const versionBefore = hub.version;
  const p = hub.offer({ accountId: 'a1', kind: 'file_write', dialog: dlg() });
  assert.equal(p.auto, true);
  assert.deepEqual(await p.promise, { choice: 1, via: 'trust' }, 'allow once, never the remember button');
  assert.deepEqual(hub.list(), [], 'no card shown');
  assert.equal(hub.version, versionBefore);
  assert.equal(autos.length, 1);
  assert.equal(autos[0].accountId, 'a1'); assert.equal(autos[0].kind, 'file_write'); assert.equal(autos[0].remainingMs, 14 * 60000);
  // 拒绝排在 1 号（cancelId = 1）的对话框不自动允许，照常放卡片
  const q = hub.offer({ accountId: 'a1', kind: 'x', dialog: { buttons: ['允许', '拒绝'], cancelId: 1, defaultId: 1 } });
  assert.equal(q.auto, undefined); assert.equal(hub.list('a1').length, 1); q.cancel();
});

test('trust: other accounts are not affected', async () => {
  const hub = new ApprovalHub({ timers: fakeTimers() });
  assert.ok(hub.setTrust('a1', 60 * 60000));
  const o = hub.offer({ accountId: 'a2', kind: 'codex', dialog: dlg(2) });
  assert.equal(o.auto, undefined);
  assert.equal(hub.list('a2').length, 1);
  assert.equal(hub.trustUntil('a2'), 0);
  o.cancel(); assert.equal(await o.promise, null);
});

test('trust: expires (lazily and via timer) and refreshes listeners', async () => {
  let t = 0;
  const timers = fakeTimers();
  const hub = new ApprovalHub({ now: () => t, timers });
  const reasons = []; hub.on('trust', x => reasons.push(x.reason));
  let changes = 0; hub.on('change', () => changes++);
  hub.setTrust('a1', 15 * 60000);
  hub.setTrust('a2', 15 * 60000);
  assert.equal(timers.list[0].ms, 15 * 60000);
  t = 15 * 60000; // 到期那一刻就失效
  assert.equal(hub.trustUntil('a1'), 0, 'lazy expiry');
  const o = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg() });
  assert.equal(o.auto, undefined, 'expired trust shows a card again');
  o.cancel();
  timers.list[1].fn(); // a2 的计时器到点
  assert.equal(hub.trusts.has('a2'), false);
  assert.deepEqual(reasons, ['set', 'set', 'expired', 'expired']);
  assert.ok(changes >= 4);
});

test('trust: cancel takes effect immediately', async () => {
  const timers = fakeTimers();
  const hub = new ApprovalHub({ timers });
  hub.setTrust('a1', 240 * 60000);
  assert.equal(hub.cancelTrust('a1'), true);
  assert.equal(timers.list[0].cleared, true);
  assert.equal(hub.cancelTrust('a1'), false);
  assert.equal(hub.trustUntil('a1'), 0);
  const o = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg() });
  assert.equal(o.auto, undefined); assert.equal(hub.list('a1').length, 1);
  o.cancel();
});

test('trust: only 15 / 60 / 240 minutes, only with allow-once; bad values reject the whole answer', async () => {
  assert.deepEqual([...TRUST_MINUTES], [15, 60, 240]);
  const hub = new ApprovalHub({ timers: fakeTimers() });
  const o = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg() });
  for (const bad of [0, 1, 60000, 5 * 60000, 30 * 60000, 24 * 3600000, -900000, 900000.5, '900000', NaN, Infinity, {}, true]) {
    assert.equal(validTrustMs(bad), false, String(bad));
    assert.equal(hub.answer(o.id, 1, 'pc', bad), false, 'bad trust ' + String(bad));
  }
  assert.equal(hub.answer(o.id, 2, 'pc', 15 * 60000), false, 'trust only with allow-once');
  assert.equal(hub.answer(o.id, 0, 'pc', 15 * 60000), false, 'not with deny');
  assert.equal(hub.has(o.id), true, 'card still waiting');
  assert.equal(hub.trustUntil('a1'), 0);
  assert.equal(hub.setTrust('a1', 10 * 60000), 0);
  assert.equal(hub.setTrust('', 15 * 60000), 0);
  assert.equal(hub.answer(o.id, 1, 'pc', 60 * 60000), true);
  assert.deepEqual(await o.promise, { choice: 1, via: 'pc', trustMs: 3600000 });
  assert.ok(hub.trustUntil('a1') > 0);
});

test('trust: cards already queued for the same account are released too, other accounts stay', async () => {
  const hub = new ApprovalHub({ timers: fakeTimers() });
  const autos = []; hub.on('auto', a => autos.push(a));
  const a = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: dlg() });
  const b = hub.offer({ accountId: 'a1', kind: 'file_write', dialog: dlg() });
  const c = hub.offer({ accountId: 'a2', kind: 'file_write', dialog: dlg() });
  const d = hub.offer({ accountId: 'a1', kind: 'x', dialog: { buttons: ['允许', '拒绝'], cancelId: 1, defaultId: 1 } });
  assert.equal(hub.answer(a.id, 1, 'pc', 60 * 60000), true);
  assert.deepEqual(await a.promise, { choice: 1, via: 'pc', trustMs: 60 * 60000 });
  assert.deepEqual(await b.promise, { choice: 1, via: 'trust' });
  assert.deepEqual(autos.map(x => [x.kind, x.queued]), [['file_write', true]]);
  assert.deepEqual(hub.list().map(x => x.accountId).sort(), ['a1', 'a2'], 'other account and no-allow-once card stay');
  c.cancel(); d.cancel();
});
