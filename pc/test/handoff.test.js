'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { HandoffCoordinator, parseHandoffReport } = require('../brain-handoff');

const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let n = 0; n < 80; n++) { if (check()) return; await turn(); }
  assert.ok(check(), 'condition did not become true');
}
const report = extra => JSON.stringify({ ready: true, summary: '完成现有修改；下一步运行验证。', projects: [], children: [], pendingOperations: [], ...extra });
function fixture(options = {}) {
  let now = 1000000, sequence = options.initialSequence || 0;
  const cfg = { accounts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
  const quotas = Object.fromEntries(cfg.accounts.map(a => [a.id, { dailyLimit: 100, dailyUsed: 10, poolLimit: 1000, poolUsed: 20, at: now }]));
  const store = options.store || {}, calls = [], bundles = [], conversations = new Map();
  const transport = {
    status: () => ({ ready: true, remainingPct: 1, busy: true }),
    async run(job, handlers) {
      calls.push({ ...job });
      const conv = job.resumeConversationId || 'new-' + (++sequence);
      const before = conversations.get(job.workerId + ':' + conv);
      handlers.onBeforeSend?.({ conversationId: conv, previousReplyText: before?.text || '', previousReplyId: before?.replyId || null });
      handlers.onSendAccepted?.({ conversationId: conv });
      handlers.onStarted(conv);
      conversations.set(job.workerId + ':' + conv, { conversationId: conv, settled: true, text: '', replyId: 'reply-' + (++sequence), history: { messages: [{ role: 'user', content: job.prompt }] } });
      if (options.run) {
        const override = await options.run(job, handlers, conv, conversations);
        if (override !== undefined) { conversations.get(job.workerId + ':' + conv).text = override; return override; }
      }
      const result = job.prompt.includes('交接资料请求') ? report() : '已完成';
      conversations.get(job.workerId + ':' + conv).text = result;
      return result;
    },
    async inspectConversation(accountId, conversationId) {
      if (options.inspect) return options.inspect(accountId, conversationId, conversations);
      return conversations.get(accountId + ':' + conversationId) || { conversationId, settled: true, text: '历史结果', history: {} };
    },
    async stopConversation(accountId, conversationId) {
      if (options.stop) return options.stop(accountId, conversationId, conversations);
      return { supported: false, sent: false, accepted: false };
    }
  };
  const coordinator = new HandoffCoordinator({ config: () => cfg, store, transport, quota: id => quotas[id], now: () => now,
    quotaMaxAgeMs: 120000, save() {}, changed() {}, async writeBundle(bundle, window) {
      if (options.writeBundle) return options.writeBundle(bundle, window);
      bundles.push(bundle); return { path: 'C:/handoffs/' + bundle.id + '.json' };
    } });
  const group = store.groups?.[0] || coordinator.upsertGroup({ name: '开发接力', memberIds: ['a', 'b', 'c'] });
  const create = (args = {}) => coordinator.createWindow({ groupId: group.id, accountId: 'a', title: '开发', ...args });
  const actual = id => store.windows.find(w => w.id === id);
  return { cfg, quotas, store, calls, bundles, transport, coordinator, group, create, actual, conversations, setNow(value) { now = value; } };
}

test('groups are independent of display groups; duplicate bindings are rejected, multiple projects share an account', () => {
  const f = fixture(), w1 = f.create(), w2 = f.create();
  f.coordinator.addProject(w1.id, { title: '前端', conversationId: 'front' });
  f.coordinator.addProject(w1.id, { title: '后端', conversationId: 'back' });
  f.coordinator.addProject(w2.id, { title: '文档', conversationId: 'docs' });
  assert.throws(() => f.coordinator.addProject(w2.id, { conversationId: 'front' }), /同一会话/);
  assert.throws(() => f.coordinator.removeGroup(f.group.id), /关联窗口/);
  assert.equal(f.actual(w1.id).projects.length, 2);
  f.coordinator.close();
});

test('multiple windows and projects send concurrently without an account-wide lock', async () => {
  const releases = [];
  const f = fixture({ run(job, handlers) {
    return new Promise((resolve, reject) => { releases.push(resolve); handlers.signal.addEventListener('abort', () => reject(Error('abort'))); });
  } });
  const w1 = f.create(), w2 = f.create();
  const p1 = f.coordinator.addProject(w1.id, {}), p2 = f.coordinator.addProject(w1.id, {}), p3 = f.coordinator.addProject(w2.id, {});
  f.coordinator.send(w1.id, p1.id, '前端'); f.coordinator.send(w1.id, p2.id, '后端'); f.coordinator.send(w2.id, p3.id, '文档');
  await until(() => f.calls.length === 3);
  assert.deepEqual(f.calls.map(j => j.workerId), ['a', 'a', 'a']);
  assert.ok(f.calls.every(j => j.notificationOrigin === 'direct'), 'user messages retain their normal notifications');
  releases.forEach(resolve => resolve('完成')); await until(() => f.actual(w1.id).projects.every(p => !p.operation));
  f.coordinator.close();
});

test('20 percent is not below the threshold; 19 percent hands off all window projects', async () => {
  const f = fixture(), w = f.create();
  const p1 = f.coordinator.addProject(w.id, { title: '前端', conversationId: 'front', projectId: 'old-native-project' });
  f.coordinator.addProject(w.id, { title: '后端', conversationId: 'back' });
  f.quotas.a.dailyUsed = 80; await f.coordinator.tick(); assert.equal(f.calls.length, 0); assert.equal(f.actual(w.id).accountId, 'a');
  f.quotas.a.dailyUsed = 81; await f.coordinator.tick();
  await until(() => f.actual(w.id).handoffs.length === 1);
  const current = f.actual(w.id);
  assert.equal(current.accountId, 'b'); assert.equal(current.state, 'running');
  assert.equal(f.calls.filter(j => j.workerId === 'a').length, 2);
  assert.equal(f.calls.filter(j => j.workerId === 'b').length, 4);
  assert.ok(f.calls.every(j => j.notificationOrigin === 'controlled'), 'automatic summary, acknowledgement and continuation stay silent');
  assert.equal(current.projects.find(p => p.id === p1.id).nativeProjectId, null);
  assert.ok(f.calls.filter(j => j.workerId === 'b' && j.prompt.includes('接班准备')).every(j => !j.resumeConversationId && !j.sourceConversationId && !j.projectId));
  const receiving = f.calls.filter(j => j.workerId === 'b');
  assert.ok(receiving.slice(0, 2).every(j => j.prompt.includes('只阅读并确认收悉')));
  assert.ok(receiving.slice(2).every(j => j.prompt.includes('接班继续') && j.prompt.includes('前端') && j.prompt.includes('后端')));
  assert.ok(current.projects.every(p => p.sessions.length === 2));
  assert.equal(f.bundles.length, 1); assert.match(current.bundlePath, /handoffs/);
  assert.match(f.calls[0].prompt, /后台进程/); assert.match(f.calls[0].prompt, /不能.*旧 conversationId/);
  f.coordinator.close();
});

test('missing, old and daily-reset quota never cause an automatic handoff', async () => {
  for (const change of [q => null, q => ({ ...q, dailyUsed: 99, at: 1 }), q => ({ ...q, dailyUsed: 99, dailyResetsAt: 900000 })]) {
    const f = fixture(), w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'existing' });
    f.quotas.a = change(f.quotas.a); await f.coordinator.tick();
    assert.equal(f.calls.length, 0); assert.equal(f.actual(w.id).accountId, 'a'); f.coordinator.close();
  }
});

test('fresh daily quota is required before queued messages send; transport remainingPct is not a daily quota', async () => {
  const f = fixture(), w = f.create(), p = f.coordinator.addProject(w.id, {});
  f.quotas.a.at = 1; f.coordinator.send(w.id, p.id, '等待额度'); await f.coordinator.tick();
  assert.equal(f.calls.length, 0); assert.equal(f.actual(w.id).projects[0].messages[0].state, 'queued');
  f.quotas.a.at = 1000000; await f.coordinator.tick(); await until(() => f.calls.length === 1);
  assert.equal(f.calls[0].workerId, 'a'); await until(() => !f.actual(w.id).projects[0].operation); f.coordinator.close();
});

test('a successor needs fresh daily quota strictly above reserve and a nonempty pool', async () => {
  const f = fixture(), w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'existing' });
  f.quotas.b.dailyUsed = 80; f.quotas.c.poolUsed = f.quotas.c.poolLimit;
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  assert.equal(f.actual(w.id).accountId, 'a'); assert.equal(f.actual(w.id).state, 'blocked');
  assert.equal(f.calls.length, 1); assert.equal(f.bundles.length, 0);
  f.quotas.b.dailyUsed = 79; f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.actual(w.id).accountId, 'b');
  assert.equal(f.calls.filter(j => j.workerId === 'a').length, 1, 'successful summary was not sent twice'); f.coordinator.close();
});

test('waiting for a usable successor automatically resumes after quota recovers without regenerating summaries', async () => {
  const f = fixture(), w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.quotas.b.dailyUsed = 80; f.quotas.c.poolUsed = 1000;
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  assert.equal(f.actual(w.id).state, 'blocked'); assert.equal(f.actual(w.id).waitingForAccount, true);
  await f.coordinator.tick(); assert.equal(f.calls.length, 1);
  f.quotas.b.dailyUsed = 79; await f.coordinator.tick(); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.actual(w.id).accountId, 'b'); assert.equal(f.calls.filter(j => j.workerId === 'a').length, 1); f.coordinator.close();
});

test('stop acceptance is not proof that a running conversation is settled', async () => {
  let settled = false, stops = 0;
  const f = fixture({ inspect: async (_id, conversationId) => ({ conversationId, settled, text: '已完成' }),
    stop: async () => { stops++; return { supported: true, sent: true, accepted: true }; } });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'running' });
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  assert.equal(f.calls.length, 0); assert.equal(f.actual(w.id).accountId, 'a'); assert.equal(stops, 1);
  settled = true; await f.coordinator.tick(); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.actual(w.id).accountId, 'b'); f.coordinator.close();
});

test('unsupported stopping keeps tracking the existing turn and hands off after it naturally completes', async () => {
  let finish;
  const f = fixture({ run(job, handlers, conv, conversations) {
    if (job.prompt !== '长任务') return;
    conversations.get(job.workerId + ':' + conv).settled = false;
    return new Promise((resolve, reject) => {
      finish = () => { conversations.get(job.workerId + ':' + conv).settled = true; resolve('任务已完成'); };
      handlers.signal.addEventListener('abort', () => reject(Error('tracking was aborted')));
    });
  } });
  const w = f.create(), p = f.coordinator.addProject(w.id, {});
  f.coordinator.send(w.id, p.id, '长任务'); await until(() => finish);
  f.quotas.a.dailyUsed = 81; await f.coordinator.tick();
  assert.equal(f.actual(w.id).state, 'draining'); assert.equal(f.calls.length, 1);
  assert.equal(f.actual(w.id).projects[0].operation.state, 'running');
  finish(); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.actual(w.id).accountId, 'b'); f.coordinator.close();
});

test('an explicitly stopped accepted task stays recorded as unfinished while its project transfers', async () => {
  const f = fixture({ run(job, handlers, conv, conversations) {
    if (job.prompt !== '等待停止的任务') return;
    conversations.get(job.workerId + ':' + conv).settled = false;
    return new Promise((_resolve, reject) => handlers.signal.addEventListener('abort', () => reject(Error('stopped'))));
  }, stop: async (id, conv, conversations) => {
    Object.assign(conversations.get(id + ':' + conv), { settled: true, stopped: true, text: '上一轮旧答复' });
    return { supported: true, sent: true, accepted: true };
  } });
  const w = f.create(), p = f.coordinator.addProject(w.id, {});
  f.coordinator.send(w.id, p.id, '等待停止的任务'); await until(() => f.calls.length === 1);
  f.quotas.a.dailyUsed = 81; await f.coordinator.tick();
  await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.actual(w.id).accountId, 'b');
  assert.equal(f.actual(w.id).projects[0].messages.find(m => m.role === 'user').state, 'stopped');
  assert.ok(!f.actual(w.id).projects[0].messages.some(m => m.role === 'assistant' && m.text === '上一轮旧答复')); f.coordinator.close();
});

test('summary refusal, pending operations and active children prevent a successor from starting', async () => {
  const invalid = ['plain text', report({ ready: false }), report({ pendingOperations: ['部署结果未知'] }),
    report({ children: [{ title: '后台构建', state: 'running' }] }), report({ children: [{ title: '状态未知' }] })];
  for (const result of invalid) {
    const f = fixture({ run: async job => job.prompt.includes('交接资料请求') ? result : undefined });
    const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
    f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
    assert.equal(f.actual(w.id).state, 'blocked'); assert.equal(f.actual(w.id).accountId, 'a');
    assert.equal(f.calls.filter(j => j.workerId !== 'a').length, 0); assert.equal(f.bundles.length, 0); f.coordinator.close();
  }
});

test('explicit resume can regenerate a rejected report after pending operations have been resolved', async () => {
  let resolved = false;
  const f = fixture({ run: async job => job.prompt.includes('交接资料请求') ? report({ pendingOperations: resolved ? [] : ['后台进程待确认'] }) : undefined });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick(); assert.equal(f.actual(w.id).state, 'blocked');
  await f.coordinator.tick(); assert.equal(f.calls.length, 1);
  resolved = true; f.coordinator.resume(w.id); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.calls.filter(j => j.workerId === 'a').length, 2); assert.equal(f.actual(w.id).accountId, 'b'); f.coordinator.close();
});

test('bundle write failure preserves source account and does not repeat a completed summary on retry', async () => {
  let attempts = 0;
  const f = fixture({ writeBundle: async () => { attempts++; if (attempts === 1) throw Error('磁盘写入失败'); return { path: 'saved.json' }; } });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  assert.equal(f.actual(w.id).accountId, 'a'); assert.equal(f.actual(w.id).state, 'blocked');
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick(); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.equal(f.calls.filter(j => j.workerId === 'a').length, 1); assert.equal(f.actual(w.id).bundlePath, 'saved.json'); f.coordinator.close();
});

test('a different successor after bundle writing gets a new bundle before it starts', async () => {
  let f;
  const targets = [];
  f = fixture({ writeBundle: async bundle => {
    targets.push(bundle.toAccountId);
    if (targets.length === 1) f.cfg.accounts.find(a => a.id === 'b').flag = '不可用';
    return { path: 'bundle-' + targets.length };
  } });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick();
  assert.equal(f.actual(w.id).accountId, 'a'); assert.equal(f.actual(w.id).state, 'blocked');
  f.coordinator.requestHandoff(w.id); await f.coordinator.tick(); await until(() => f.actual(w.id).handoffs.length === 1);
  assert.deepEqual(targets, ['b', 'c']); assert.equal(f.actual(w.id).bundlePath, 'bundle-2'); assert.equal(f.actual(w.id).accountId, 'c'); f.coordinator.close();
});

test('messages queued during a handoff go only to the new account and preserve their order', async () => {
  let releaseSummary;
  const f = fixture({ run(job) { if (job.prompt.includes('交接资料请求')) return new Promise(resolve => { releaseSummary = resolve; }); } });
  const w = f.create(), p = f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await until(() => releaseSummary);
  f.coordinator.send(w.id, p.id, '补充一'); f.coordinator.send(w.id, p.id, '补充二');
  assert.equal(f.calls.length, 1); releaseSummary(report());
  await until(() => f.calls.length === 3 && f.actual(w.id).projects[0].messages.filter(m => m.role === 'user').every(m => m.state === 'done'));
  assert.ok(f.calls[2].prompt.includes('补充一') && f.calls[2].prompt.includes('补充二'));
  assert.equal(f.calls[2].workerId, 'b'); assert.ok(f.calls[2].prompt.indexOf('补充一') < f.calls[2].prompt.indexOf('补充二')); f.coordinator.close();
});

test('paused windows queue messages without sending and resume once', async () => {
  const f = fixture(), w = f.create(), p = f.coordinator.addProject(w.id, {});
  f.coordinator.pause(w.id); f.coordinator.send(w.id, p.id, '暂停期间补充'); await f.coordinator.tick();
  assert.equal(f.calls.length, 0); f.coordinator.resume(w.id); await until(() => f.calls.length === 1);
  await until(() => !f.actual(w.id).projects[0].operation); await f.coordinator.tick();
  assert.equal(f.calls.length, 1); f.coordinator.close();
});

test('all receiving conversations are created before continuation, including constraints imported as content', async () => {
  const releases = [];
  const f = fixture({ run(job) { if (job.prompt.includes('接班准备')) return new Promise(resolve => releases.push(resolve)); } });
  const w = f.create(), p1 = f.coordinator.addProject(w.id, { title: '前端', conversationId: 'front' });
  f.coordinator.addProject(w.id, { title: '后端', conversationId: 'back' });
  f.actual(w.id).projects[0].messages.push({ id: 'native-user', role: 'user', content: '不要部署到生产环境', imported: true });
  f.coordinator.requestHandoff(w.id); await until(() => releases.length === 2);
  assert.ok(!f.calls.some(j => j.prompt.includes('接班继续')));
  f.coordinator.send(w.id, p1.id, '只运行测试，暂不合并');
  releases[0]('已收悉'); await turn(); assert.ok(!f.calls.some(j => j.prompt.includes('接班继续')));
  releases[1]('已收悉'); await until(() => f.actual(w.id).handoffs.length === 1);
  const continuations = f.calls.filter(j => j.prompt.includes('接班继续'));
  assert.equal(continuations.length, 2);
  assert.ok(continuations.every(j => j.prompt.includes('不要部署到生产环境') && j.prompt.includes('只运行测试，暂不合并')));
  assert.ok(continuations.every(j => j.prompt.includes('newConversationId')));
  assert.ok(f.bundles[0].projects[0].messages.some(m => m.content === '不要部署到生产环境')); f.coordinator.close();
});

test('a running continuation on the new account remains subject to the next quota handoff', async () => {
  let finish;
  const f = fixture({ run(job, handlers, conv, conversations) {
    if (job.workerId !== 'b' || !job.prompt.includes('接班继续')) return;
    conversations.get(job.workerId + ':' + conv).settled = false;
    return new Promise((resolve, reject) => {
      finish = () => { conversations.get(job.workerId + ':' + conv).settled = true; resolve('第二账号本轮已完成'); };
      handlers.signal.addEventListener('abort', () => reject(Error('aborted')));
    });
  } });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await until(() => finish);
  assert.equal(f.actual(w.id).handoffs.length, 1); assert.equal(f.actual(w.id).handoff, undefined);
  f.quotas.b.dailyUsed = 81; await f.coordinator.tick();
  assert.equal(f.actual(w.id).state, 'draining'); assert.equal(f.actual(w.id).handoff.fromAccountId, 'b');
  finish(); await until(() => f.actual(w.id).handoffs.length === 2);
  assert.equal(f.actual(w.id).accountId, 'c'); assert.deepEqual(f.actual(w.id).handoffs.map(h => h.toAccountId), ['b', 'c']); f.coordinator.close();
});

test('restart inspects an uncertain send without replaying it, then dispatches only unsent queued work', async () => {
  const f = fixture(), w = f.create(), p = f.coordinator.addProject(w.id, { conversationId: 'accepted-before-crash' });
  const actual = f.actual(w.id), project = actual.projects[0];
  project.messages.push({ id: 'sent', role: 'user', text: '已发送任务', state: 'sending', at: 1 },
    { id: 'queued', role: 'user', text: '尚未发送任务', state: 'queued', at: 2 });
  project.operation = { id: 'send-op', kind: 'message', accountId: 'a', conversationId: p.conversationId, state: 'sending', messageId: 'sent',
    sendAttempted: true, sendAccepted: true, baseline: { previousReplyId: 'old-reply', previousReplyText: '旧结果' }, prompt: '已发送任务' };
  actual.state = 'running';
  const snapshot = copy(f.store);
  const restored = fixture({ store: snapshot });
  assert.equal(restored.actual(w.id).state, 'interrupted'); assert.equal(restored.calls.length, 0, 'constructor has no background send');
  await restored.coordinator.tick(); await until(() => restored.calls.length === 1);
  assert.equal(restored.calls[0].prompt, '尚未发送任务'); assert.equal(restored.actual(w.id).projects[0].messages.find(m => m.id === 'sent').state, 'done');
  await until(() => !restored.actual(w.id).projects[0].operation); await restored.coordinator.tick(); assert.equal(restored.calls.length, 1);
  restored.coordinator.close(); f.coordinator.close();
});

test('an uncertain send without a conversation ID is blocked after restart and never replayed', async () => {
  const f = fixture(), w = f.create(), p = f.coordinator.addProject(w.id, {});
  const project = f.actual(w.id).projects[0];
  project.operation = { id: 'unknown', kind: 'message', accountId: 'a', state: 'sending', conversationId: null };
  const restored = fixture({ store: copy(f.store) }); await restored.coordinator.tick();
  assert.equal(restored.actual(w.id).state, 'blocked'); assert.equal(restored.calls.length, 0); restored.coordinator.close(); f.coordinator.close();
});

test('an idle old reply cannot swallow an uncertain user message on restart', async () => {
  const f = fixture(), w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  const p = f.actual(w.id).projects[0];
  p.messages.push({ id: 'uncertain', role: 'user', text: '新的任务', state: 'sending' });
  p.operation = { id: 'op', kind: 'message', accountId: 'a', conversationId: 'old', state: 'sending', messageId: 'uncertain',
    prompt: '新的任务', sendAttempted: true, sendAccepted: false, baseline: { previousReplyId: 'old-reply', previousReplyText: '历史结果' } };
  const restored = fixture({ store: copy(f.store), inspect: async (_id, conversationId) => ({ conversationId, settled: true, text: '历史结果', replyId: 'old-reply', history: { messages: [] } }) });
  await restored.coordinator.tick(); assert.equal(restored.actual(w.id).state, 'blocked');
  assert.equal(restored.actual(w.id).projects[0].messages[0].state, 'interrupted'); assert.equal(restored.calls.length, 0);
  restored.coordinator.close(); f.coordinator.close();
});

test('a matching old prompt before the saved reply baseline is not proof of a new accepted send', async () => {
  const f = fixture(), w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  const p = f.actual(w.id).projects[0];
  p.operation = { id: 'op', kind: 'message', accountId: 'a', conversationId: 'old', state: 'sending', prompt: '继续',
    sendAttempted: true, sendAccepted: false, baseline: { previousReplyId: 'baseline', previousReplyText: '上一轮结果' } };
  const restored = fixture({ store: copy(f.store), inspect: async (_id, conversationId) => ({ conversationId, settled: true,
    text: '别的原生请求的结果', replyId: 'new-reply', history: { messages: [{ id: 'older-user', role: 'user', content: '继续' },
      { id: 'baseline', role: 'assistant', content: '上一轮结果' }, { id: 'new-user', role: 'user', content: '别的任务' }, { id: 'new-reply', role: 'assistant', content: '别的原生请求的结果' }] } }) });
  await restored.coordinator.tick(); assert.equal(restored.actual(w.id).state, 'blocked'); assert.equal(restored.calls.length, 0);
  restored.coordinator.close(); f.coordinator.close();
});

test('restart during receiving acknowledgement never replays that accepted activation', async () => {
  const f = fixture({ run(job, handlers, conv, conversations) {
    if (!job.prompt.includes('接班准备')) return;
    Object.assign(conversations.get(job.workerId + ':' + conv), { text: '已确认收悉', replyId: 'accepted-reply' });
    return new Promise((_resolve, reject) => handlers.signal.addEventListener('abort', () => reject(Error('shutdown'))));
  } });
  const w = f.create(); f.coordinator.addProject(w.id, { conversationId: 'old' });
  f.coordinator.requestHandoff(w.id); await until(() => f.calls.some(j => j.prompt.includes('接班准备')));
  const snapshot = copy(f.store), remote = new Map([...f.conversations].map(([key, value]) => [key, copy(value)]));
  f.coordinator.close();
  const restored = fixture({ store: snapshot, initialSequence: 1000, inspect: async (id, conversationId) => remote.get(id + ':' + conversationId) });
  assert.equal(restored.calls.length, 0); await restored.coordinator.tick();
  await until(() => restored.actual(w.id).handoffs.length === 1);
  assert.equal(restored.calls.length, 1); assert.ok(restored.calls[0].prompt.includes('接班继续'));
  assert.equal(restored.actual(w.id).accountId, 'b'); restored.coordinator.close();
});

test('report parser accepts settled nested projects and rejects ambiguous children', () => {
  assert.ok(parseHandoffReport(report({ children: [{ title: '子项目', state: 'done', children: [{ state: 'stopped' }] }] })));
  assert.throws(() => parseHandoffReport(report({ children: [{ title: '子项目', state: 'done', children: [{ state: 'running' }] }] })), /未收束/);
});

function copy(value) { return structuredClone(value); }
