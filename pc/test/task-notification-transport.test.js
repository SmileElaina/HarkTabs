'use strict';

// Pure Node fixtures. Every HTTP response and coordinator transport is local to
// this test; no Electron process, real account, session, or network is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const { HarkTransport } = require('../brain-hark');
const { BrainEngine } = require('../brain-engine');
const { HandoffCoordinator } = require('../brain-handoff');
const { normalize } = require('../brain-policy');
const { TaskNotificationPolicy } = require('../brain-task-notifications');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function until(check) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(check(), 'expected asynchronous operation did not occur');
}

function fixture(fetch, { modern = true } = {}) {
  const store = {}, origins = [], events = [];
  let order = 0;
  const policy = new TaskNotificationPolicy({ store });
  const transport = new HarkTransport({ config: () => ({ startUrl: 'https://hark.example.test' }), store,
    sessionFor: () => ({ fetch }), quota: () => null, save() {}, changed() {}, pollIntervalMs: 1,
    onTaskOrigin(accountId, conversationId, origin) {
      const record = { ...origin, order: origin.order ?? ++order };
      order = Math.max(order, record.order);
      origins.push({ accountId, conversationId, ...record }); events.push('origin:' + record.source);
      if (conversationId) policy.mark(accountId, conversationId, record);
      return record;
    }
  });
  transport.observeRequest('worker', { method: 'GET', url: 'https://hark.example.test/api/messages/history?conversationId=seed&v=2', headers: {} });
  transport.observeRequest('worker', { method: 'POST', url: 'https://hark.example.test/api/messages/send', headers: {},
    postData: JSON.stringify(modern ? { timezone: 'Asia/Tokyo', conversationId: 'seed', message: 'captured fixture message',
      idempotencyKey: 'seed-key', responseMessageId: 'seed-response', expectedUserId: 'fixture-user' } : { conversationId: null, message: 'captured fixture message' }) });
  origins.length = 0; events.length = 0; store.taskOrigins = {};
  return { transport, store, origins, events, policy };
}
const controlled = { id: 'automatic-turn', workerId: 'worker', prompt: 'perform fixture task', notificationOrigin: 'controlled', notificationKind: 'collaboration' };
function reply(conversationId) { return Response.json({ conversationId, messages: [{ id: 'new-answer', role: 'assistant', content: 'fixture complete', isStreaming: false }] }); }

test('a newly created controlled conversation is attributed after preflight and before the message POST', async () => {
  const f = fixture(async (url, options) => {
    if (url.endsWith('/api/conversations')) { f.events.push('create'); return Response.json({ id: 'fresh-chat' }); }
    if (url.endsWith('/api/messages/send')) {
      f.events.push('send');
      assert.equal(JSON.parse(options.body).conversationId, 'fresh-chat');
      assert.equal(f.policy.controlled('worker', 'fresh-chat'), true, 'even an immediate completion can already be classified');
      return Response.json({ conversationId: 'fresh-chat', status: 'completed' });
    }
    if (url.endsWith('/status')) return Response.json({ statuses: { 'fresh-chat': 'unread' } });
    return reply('fresh-chat');
  });
  assert.equal(await f.transport.run(controlled, { onBeforeSend: baseline => {
    assert.equal(baseline.conversationId, 'fresh-chat'); assert.equal(f.origins.length, 0); f.events.push('preflight');
  } }), 'fixture complete');
  assert.deepEqual(f.events, ['create', 'preflight', 'origin:controlled', 'send']);
  assert.equal(f.origins.length, 1);
  assert.deepEqual({ ...f.origins[0], order: undefined }, { accountId: 'worker', conversationId: 'fresh-chat', source: 'controlled', kind: 'collaboration', turnId: 'automatic-turn', order: undefined });
  assert.equal(f.policy.controlled('worker', 'fresh-chat'), true, 'finishing does not unmute a still-unread automatic turn');
});

test('failed or canceled onBeforeSend preflight never attributes or sends a controlled turn', async t => {
  for (const mode of ['throw', 'reject', 'abort']) await t.test(mode, async () => {
    let sends = 0;
    const controller = new AbortController();
    const f = fixture(async url => {
      if (url.endsWith('/api/conversations')) return Response.json({ id: 'not-sent' });
      if (url.endsWith('/api/messages/send')) sends++;
      throw Error('unexpected fixture fetch');
    });
    const onBeforeSend = mode === 'throw' ? () => { throw Error('fixture preflight denied'); } :
      mode === 'reject' ? async () => { throw Error('fixture preflight denied'); } : () => controller.abort();
    await assert.rejects(f.transport.run(controlled, { signal: controller.signal, onBeforeSend }), mode === 'abort' ? /停止发送/ : /fixture preflight denied/);
    assert.equal(sends, 0); assert.deepEqual(f.origins, []); assert.deepEqual(f.store.taskOrigins, {});
  });
});

test('the notification send phase ends only after successful HTTP acceptance of that exact turn', async () => {
  for (const status of [200, 403]) {
    const accepted = [];
    const f = fixture(async url => {
      if (url.endsWith('/api/conversations')) return Response.json({ id: 'accepted-chat' });
      if (url.endsWith('/api/messages/send')) {
        assert.equal(accepted.length, 0);
        assert.equal(f.origins.length, 1);
        return Response.json({ conversationId: 'accepted-chat' }, { status });
      }
      if (url.endsWith('/status')) return Response.json({ statuses: { 'accepted-chat': 'unread' } });
      return reply('accepted-chat');
    });
    f.transport.onTaskAccepted = (accountId, conversationId, origin) => accepted.push({ accountId, conversationId, order: origin.order });
    const sending = f.transport.run(controlled);
    if (status === 200) {
      await sending;
      assert.deepEqual(accepted, [{ accountId: 'worker', conversationId: 'accepted-chat', order: f.origins[0].order }]);
    } else { await assert.rejects(sending, /HTTP 403/); assert.deepEqual(accepted, []); }
  }
});

test('an observed native message preserves its original request sequence and identity', () => {
  const f = fixture(async () => { throw Error('native observation must not fetch'); });
  f.transport.observeRequest('worker', { method: 'POST', url: 'https://hark.example.test/api/messages/send', headers: {},
    postData: JSON.stringify({ conversationId: 'existing-chat', message: 'direct user takeover' }),
    taskOriginOrder: 42, taskOriginRequestId: 'native-request-42' });
  assert.deepEqual(f.origins, [{ accountId: 'worker', conversationId: 'existing-chat', source: 'direct', kind: 'native-message', order: 42, turnId: 'native-request-42' }]);
  assert.equal(f.policy.controlled('worker', 'existing-chat'), false);
});

test('history, status, creation, stop, invalid data, and foreign origins are not native-message takeovers', () => {
  const f = fixture(async () => { throw Error('request observation must not fetch'); });
  const requests = [
    { method: 'GET', path: '/api/messages/history?conversationId=chat&v=2' },
    { method: 'GET', path: '/api/conversations/status' },
    { method: 'POST', path: '/api/conversations', body: { title: 'new native conversation' } },
    { method: 'POST', path: '/api/conversations/chat/stop', body: { conversationId: 'chat' } },
    { method: 'POST', path: '/api/messages/send', raw: '{invalid-json' },
    { method: 'POST', path: '/api/messages/send', body: { message: 'not yet bound to a conversation' } },
    { method: 'POST', path: '/api/messages/send', origin: 'https://foreign.example.test', body: { conversationId: 'chat', message: 'unrelated request' } }
  ];
  for (const request of requests) f.transport.observeRequest('worker', {
    method: request.method, url: (request.origin || 'https://hark.example.test') + request.path, headers: {},
    ...(request.raw || request.body ? { postData: request.raw || JSON.stringify(request.body) } : {}),
    taskOriginOrder: 90, taskOriginRequestId: 'not-a-user-turn'
  });
  assert.deepEqual(f.origins, []); assert.deepEqual(f.store.taskOrigins, {});
});

test('completing an old controlled run cannot overwrite a newer direct takeover of the same conversation', async () => {
  const waiting = deferred(); let statusRequested = false;
  const f = fixture(async url => {
    if (url.endsWith('/api/conversations')) return Response.json({ id: 'same-chat' });
    if (url.endsWith('/api/messages/send')) return Response.json({ conversationId: 'same-chat' });
    if (url.endsWith('/status')) { statusRequested = true; await waiting.promise; return Response.json({ statuses: { 'same-chat': 'unread' } }); }
    return reply('same-chat');
  });
  const running = f.transport.run(controlled);
  await until(() => statusRequested);
  f.transport.observeRequest('worker', { method: 'POST', url: 'https://hark.example.test/api/messages/send', headers: {},
    postData: JSON.stringify({ conversationId: 'same-chat', message: 'user now owns this turn' }),
    taskOriginOrder: 100, taskOriginRequestId: 'new-user-turn' });
  waiting.resolve(); assert.equal(await running, 'fixture complete');
  assert.deepEqual(f.origins.map(origin => origin.source), ['controlled', 'direct']);
  assert.deepEqual(f.store.taskOrigins.worker['same-chat'], { source: 'direct', kind: 'native-message', turnId: 'new-user-turn', order: 100 });
});

test('late legacy conversation binding retains its reserved order instead of stealing a newer direct turn', async () => {
  const accepted = deferred(); let sent = false;
  const f = fixture(async url => {
    if (url.endsWith('/api/messages/send')) { sent = true; await accepted.promise; return Response.json({ conversationId: 'legacy-chat' }); }
    if (url.endsWith('/status')) return Response.json({ statuses: { 'legacy-chat': 'unread' } });
    return reply('legacy-chat');
  }, { modern: false });
  const running = f.transport.run(controlled);
  await until(() => sent);
  assert.equal(f.origins[0].conversationId, null, 'legacy sends reserve their order before the response supplies an ID');
  const reservedOrder = f.origins[0].order;
  f.transport.observeRequest('worker', { method: 'POST', url: 'https://hark.example.test/api/messages/send', headers: {},
    postData: JSON.stringify({ conversationId: 'legacy-chat', message: 'new user request' }),
    taskOriginOrder: reservedOrder + 1, taskOriginRequestId: 'newer-native-request' });
  accepted.resolve(); assert.equal(await running, 'fixture complete');
  assert.equal(f.origins.at(-1).conversationId, 'legacy-chat'); assert.equal(f.origins.at(-1).order, reservedOrder);
  assert.equal(f.policy.controlled('worker', 'legacy-chat'), false);
  assert.equal(f.store.taskOrigins.worker['legacy-chat'].turnId, 'newer-native-request');
});

test('BrainEngine marks dispatched worker turns as controlled collaboration', async t => {
  const cfg = normalize({ accounts: [{ id: 'master' }, { id: 'worker' }], brain: { schemaVersion: 3, enabled: true,
    teams: [{ id: 'team', name: 'fixture', enabled: true, memberIds: ['master', 'worker'], masterIds: ['master'] }] } });
  const store = {}, calls = [];
  const engine = new BrainEngine({ config: () => cfg, store, save() {}, changed() {}, transport: {
    status: () => ({ ready: true, remainingPct: 90 }),
    async run(job, handlers) { calls.push(job); handlers.onStarted('worker-conversation'); return 'fixture result'; }
  } });
  t.after(() => engine.close());
  const connection = engine.createConnection('master', 'master-conversation');
  const job = await engine.spawn(connection.id, { target: 'worker', task: 'fixture child task', requestId: 'fixture-request' });
  await until(() => store.jobs.find(j => j.id === job.id)?.state === 'done');
  assert.equal(calls.length, 1); assert.equal(calls[0].id, job.id);
  assert.equal(calls[0].notificationOrigin, 'controlled'); assert.equal(calls[0].notificationKind, 'collaboration');
});

test('handoff distinguishes direct requests and queued user continuations from internal handoff turns', async t => {
  const now = 1000000, store = {}, calls = [];
  const cfg = { accounts: [{ id: 'a' }, { id: 'b' }] };
  const coordinator = new HandoffCoordinator({ config: () => cfg, store, now: () => now, save() {}, changed() {},
    quota: () => ({ dailyLimit: 100, dailyUsed: 10, poolLimit: 1000, poolUsed: 0, at: now }),
    transport: {
      status: () => ({ ready: true }),
      async run(job, handlers) {
        calls.push(job);
        const conversationId = job.resumeConversationId || 'fixture-handoff-chat';
        await handlers.onBeforeSend({ conversationId, previousReplyText: '', previousReplyId: null });
        await handlers.onSendAccepted({ conversationId }); handlers.onStarted(conversationId);
        return 'fixture response';
      }
    }
  });
  t.after(() => coordinator.close());
  const group = coordinator.upsertGroup({ name: 'fixture', memberIds: ['a', 'b'] });
  const created = coordinator.createWindow({ groupId: group.id, accountId: 'a' });
  const project = coordinator.addProject(created.id, {}), w = store.windows.find(w => w.id === created.id), p = w.projects.find(p => p.id === project.id);
  for (const [kind, messageIds, expected] of [
    ['message', [], 'direct'], ['summary', [], 'controlled'], ['activation', [], 'controlled'],
    ['continuation', [], 'controlled'], ['continuation', ['queued-user-message'], 'direct']
  ]) {
    if (messageIds.length) p.messages.push({ id: messageIds[0], role: 'user', text: 'new user requirement', state: 'queued' });
    await coordinator.perform(w, p, kind, 'fixture prompt', null, messageIds, 'fixture-handoff');
    assert.equal(calls.at(-1).notificationOrigin, expected, kind + ' notification source');
    assert.equal(calls.at(-1).notificationKind, kind);
  }
  assert.equal(calls.length, 5);
});
