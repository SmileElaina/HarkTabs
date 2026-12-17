'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createLocalAgents } = require('../local-agents');

function fake(results) {
  const calls = [];
  return { calls, events: new EventEmitter(), call: async (op, args) => { calls.push([op, args]); return results[op] || { ok: true, result: {} }; } };
}

test('三家操作名统一', async () => {
  const codex = fake({ 'threads.list': { ok: true, result: { threads: [{ id: 'a', updatedAt: 1 }, { id: 'b', updatedAt: 5 }] } },
    'thread.turns': { ok: true, result: { turns: [{ id: 't2' }, { id: 't1' }] } }, 'thread.send': { ok: true, result: { threadId: 'b', turnId: 'x' } } });
  // Antigravity 和 ZCode 的 turnsOut 同样按「新 → 旧」返回，open 后统一反转为「旧 → 新」
  const agy = fake({ 'session.open': { ok: true, result: { turns: [{ id: 't2' }, { id: 't1' }], historyNote: 'n' } } });
  const zcode = fake({ 'session.open': { ok: true, result: { turns: [{ id: 'z2' }, { id: 'z1' }] } } });
  const la = createLocalAgents({ bridgeOf: k => ({ codex, agy, zcode })[k] || null });
  const l = await la.call('codex', 'list');
  assert.deepStrictEqual(l.result.threads.map(t => [t.id, t.kind]), [['b', 'codex'], ['a', 'codex']]);
  assert.deepStrictEqual((await la.call('codex', 'open', { id: 'b' })).result.turns.map(t => t.id), ['t1', 't2']);
  assert.strictEqual(codex.calls[1][1].threadId, 'b');
  const o = await la.call('agy', 'open', { id: 's1' });
  assert.deepStrictEqual(o.result.turns.map(t => t.id), ['t1', 't2']); assert.strictEqual(o.result.note, 'n');
  assert.deepStrictEqual((await la.call('zcode', 'open', { id: 's2' })).result.turns.map(t => t.id), ['z1', 'z2']);
  assert.deepStrictEqual(agy.calls[0], ['session.open', { sessionId: 's1', limit: 30 }]);
  assert.strictEqual((await la.call('codex', 'send', { id: 'b', text: 'hi' })).result.id, 'b');
  await la.call('agy', 'send', { text: 'hi', cwd: 'E:\\x' });
  assert.deepStrictEqual(agy.calls[1], ['session.prompt', { text: 'hi', cwd: 'E:\\x' }]);
  await la.call('agy', 'cancel', { id: 's1' });
  assert.deepStrictEqual(agy.calls[2], ['session.cancel', { sessionId: 's1' }]);
});

test('拒绝坏输入和不可用的 agent', async () => {
  const la = createLocalAgents({ bridgeOf: () => null });
  assert.strictEqual((await la.call('codex', 'list')).code, 'unavailable');
  assert.strictEqual((await la.call('evil', 'list')).ok, false);
  const la2 = createLocalAgents({ bridgeOf: () => fake({}) });
  assert.strictEqual((await la2.call('codex', 'open', { id: '../x' })).ok, false);
  assert.strictEqual((await la2.call('codex', 'send', { text: '  ' })).ok, false);
  assert.strictEqual((await la2.call('codex', 'rm')).code, 'unknown_op');
});

test('事件只转发需要的类型，换桥后重新挂', () => {
  let b = fake({}); const got = [];
  const la = createLocalAgents({ bridgeOf: () => b });
  la.watch('zcode', e => got.push(e));
  b.events.emit('event', { type: 'item.delta', threadId: 't' });
  b.events.emit('event', { type: 'limits.updated' });
  assert.deepStrictEqual(got, [{ kind: 'zcode', type: 'item.delta', threadId: 't' }]);
  assert.ok(la.inUse('zcode'));
  const old = b; b = fake({}); la.watch('zcode', e => got.push(e));
  assert.strictEqual(old.events.listenerCount('event'), 0);
  b.events.emit('event', { type: 'turn.started' }); assert.strictEqual(got.length, 2);
  la.unwatchAll(); assert.ok(!la.inUse('zcode'));
});

test('模型：Codex 跟着消息走，另外两家改会话设置', async () => {
  const codex = fake({ 'models.list': { ok: true, result: { models: [{ id: 'gpt-5.1', displayName: 'GPT-5.1', isDefault: true, defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] }] } },
    'thread.send': { ok: true, result: { threadId: 'b' } } });
  const cfg = [{ id: 'model', name: '模型', category: 'model', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }, { id: 'mode', category: 'mode', options: [] }];
  const zcode = fake({ 'config.set': { ok: true, result: { configOptions: cfg } }, 'session.open': { ok: true, result: { turns: [], configOptions: cfg } } });
  const la = createLocalAgents({ bridgeOf: k => ({ codex, zcode })[k] || null });
  assert.deepStrictEqual((await la.call('codex', 'models')).result.models[0], { value: 'gpt-5.1', name: 'GPT-5.1', isDefault: true, defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] });
  await la.call('codex', 'send', { id: 'b', text: 'hi', model: 'gpt-5.1', effort: 'high' });
  assert.deepStrictEqual(codex.calls[1], ['thread.send', { text: 'hi', model: 'gpt-5.1', effort: 'high', threadId: 'b' }]);
  await la.call('zcode', 'send', { id: 's', text: 'hi', model: 'x' });
  assert.deepStrictEqual(zcode.calls[0], ['session.prompt', { text: 'hi', sessionId: 's' }]);
  assert.deepStrictEqual((await la.call('zcode', 'open', { id: 's' })).result.configOptions.map(c => c.id), ['model']);
  const r = await la.call('zcode', 'setConfig', { id: 's', configId: 'model', value: 'b' });
  assert.deepStrictEqual(zcode.calls.at(-1), ['config.set', { sessionId: 's', configId: 'model', value: 'b' }]);
  assert.strictEqual(r.result.configOptions.length, 1);
  assert.strictEqual((await la.call('codex', 'setConfig', { id: 'b', configId: 'model', value: 'x' })).ok, false);
});

test('统筹中心的回合监听（observe）：只收回合开始 / 结束，不影响页面的 watch；新的监听替换旧的；桥重建后挂到新桥', () => {
  let b = fake({});
  const la = createLocalAgents({ bridgeOf: () => b });
  const page = [], hub1 = [], hub2 = [];
  la.watch('codex', e => page.push(e.type));
  assert.strictEqual(la.observe('codex', e => hub1.push(e)), true);
  b.events.emit('event', { type: 'item.delta', threadId: 't' });
  b.events.emit('event', { type: 'turn.completed', threadId: 't', turnId: 'u', data: { status: 'failed', errorInfo: 'usageLimitExceeded' } });
  assert.deepStrictEqual(hub1, [{ kind: 'codex', type: 'turn.completed', threadId: 't', turnId: 'u', data: { status: 'failed', errorInfo: 'usageLimitExceeded' } }]);
  assert.deepStrictEqual(page, ['item.delta', 'turn.completed'], '页面监听照常');
  la.observe('codex', e => hub2.push(e.type));
  const old = b; b = fake({});
  la.observe('codex', e => hub2.push(e.type));
  old.events.emit('event', { type: 'turn.started' });
  b.events.emit('event', { type: 'turn.started' });
  assert.strictEqual(hub1.length, 1); assert.deepStrictEqual(hub2, ['turn.started']);
  la.unobserveAll();
  b.events.emit('event', { type: 'turn.started' });
  assert.strictEqual(hub2.length, 1);
  assert.strictEqual(createLocalAgents({ bridgeOf: () => null }).observe('codex', () => {}), false);
});
