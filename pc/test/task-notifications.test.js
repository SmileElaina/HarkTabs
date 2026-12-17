'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TaskNotificationPolicy } = require('../brain-task-notifications');

function classify(value) {
  const status = String(value ?? '').trim().toLowerCase();
  if (!status) return null;
  if (status === 'unread') return 'done';
  if (status === 'needs_input' || /needs?[_ -]?input|approval/.test(status)) return 'input';
  if (/error|fail|abort|cancel/.test(status)) return 'error';
  return 'running';
}
function fixture(legacySource = () => false) {
  const store = {}; let changes = 0;
  const policy = new TaskNotificationPolicy({ store, legacySource, changed: () => { changes++; } });
  return { store, policy, changes: () => changes };
}

test('controlled done/input are hidden per conversation; direct tasks on the same account remain visible', () => {
  const f = fixture();
  f.policy.mark('same-account', 'worker-done', 'controlled'); f.policy.mark('same-account', 'worker-input', 'controlled');
  f.policy.mark('same-account', 'direct-done', 'direct');
  const raw = { 'worker-done': 'unread', 'worker-input': 'needs_input', 'direct-done': 'unread', unrelated: 'needs_input' };
  const result = f.policy.filter('same-account', raw, classify);
  assert.deepEqual(result, { 'direct-done': 'unread', unrelated: 'needs_input' });
  assert.equal(Object.keys(raw).length, 4, 'filter does not mutate a response used by other consumers');
  assert.deepEqual(f.policy.filter('other-account', raw, classify), raw);
});

test('old done/input statuses and acknowledgements are pruned without deleting task records', () => {
  const f = fixture(); f.policy.mark('a', 'controlled', 'controlled');
  const internalJobs = [{ accountId: 'a', conversationId: 'controlled', state: 'done' }];
  const state = { st: { controlled: 'unread', direct: 'needs_input' }, ack: { controlled: 'done', direct: 'input' },
    base: true, busy: false, next: 123, jobs: internalJobs };
  const changes = f.changes();
  assert.equal(f.policy.prune('a', state, classify), true);
  assert.deepEqual(state.st, { direct: 'needs_input' }); assert.deepEqual(state.ack, { direct: 'input' });
  assert.equal(state.jobs, internalJobs); assert.equal(internalJobs[0].state, 'done');
  assert.equal(state.base, true); assert.equal(state.next, 123);
  assert.equal(f.changes(), changes, 'pruning during view rendering does not trigger a push recursion');
  assert.equal(f.policy.prune('a', state, classify), false);
});

test('stale controlled done/input acks disappear even if their statuses are already absent', () => {
  const f = fixture(); f.policy.mark('a', 'old-done', 'controlled'); f.policy.mark('a', 'old-input', 'controlled');
  const state = { st: {}, ack: { 'old-done': 'done', 'old-input': 'input', direct: 'done' } };
  assert.equal(f.policy.prune('a', state, classify), true); assert.deepEqual(state.ack, { direct: 'done' });
});

test('completion remains silent after a controlled job has ended and after a restart', () => {
  const f = fixture(); f.policy.mark('a', 'job', { source: 'controlled', kind: 'collaboration', turnId: 'turn-1' });
  const persisted = JSON.parse(JSON.stringify(f.store));
  const restarted = new TaskNotificationPolicy({ store: persisted, legacySource: () => false });
  assert.equal(restarted.controlled('a', 'job'), true);
  assert.deepEqual(restarted.filter('a', { job: 'unread' }, classify), {});
  assert.deepEqual(persisted.taskOrigins.a.job, { source: 'controlled', kind: 'collaboration', turnId: 'turn-1' });
});

test('direct takeover overrides legacy ownership immediately, and a later dispatch can take over again', () => {
  const f = fixture((id, conv) => id === 'a' && conv === 'same-chat');
  assert.equal(f.policy.controlled('a', 'same-chat'), true);
  f.policy.mark('a', 'same-chat', 'direct');
  assert.equal(f.policy.controlled('a', 'same-chat'), false);
  assert.deepEqual(f.policy.filter('a', { 'same-chat': 'needs_input' }, classify), { 'same-chat': 'needs_input' });
  f.policy.mark('a', 'same-chat', { source: 'controlled', kind: 'handoff', turnId: 'next' });
  assert.equal(f.policy.controlled('a', 'same-chat'), true);
  assert.deepEqual(f.policy.filter('a', { 'same-chat': 'unread' }, classify), {});
});

test('running and error indications remain visible for controlled conversations', () => {
  const f = fixture();
  for (const conv of ['running', 'error', 'failed', 'ack-running']) f.policy.mark('a', conv, 'controlled');
  const raw = { running: 'working', error: 'error', failed: 'canceled', 'ack-running': 'working' };
  assert.deepEqual(f.policy.filter('a', raw, classify), raw);
  const state = { st: { ...raw }, ack: { running: 'running', error: 'error', failed: 'error', 'ack-running': 'done' } };
  f.policy.prune('a', state, classify);
  assert.deepEqual(state.st, raw); assert.deepEqual(state.ack, { running: 'running', error: 'error', failed: 'error' });
});

test('object statuses and serialized cache statuses work with the existing string classifier', () => {
  const f = fixture();
  for (const conv of ['done', 'input', 'running', 'error']) f.policy.mark('a', conv, 'controlled');
  const raw = { done: { status: 'unread', extra: 1 }, input: { status: 'needs_input' }, running: { status: 'working' }, error: { status: 'failed' } };
  const filtered = f.policy.filter('a', raw, classify);
  assert.deepEqual(filtered, { running: raw.running, error: raw.error });
  assert.equal(filtered.running, raw.running, 'raw values are preserved');
  const state = { st: Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, JSON.stringify(v)])),
    ack: { done: 'done', input: 'input', error: 'error' } };
  f.policy.prune('a', state, classify);
  assert.deepEqual(Object.keys(state.st), ['running', 'error']); assert.deepEqual(state.ack, { error: 'error' });
});

test('legacy sources can be read without mutation and explicit origins always win', () => {
  for (const legacy of [true, 'controlled', { source: 'controlled', kind: 'old-job' }]) {
    const f = fixture(() => legacy);
    assert.equal(f.policy.controlled('a', 'legacy'), true); assert.deepEqual(f.store.taskOrigins, {}); assert.equal(f.changes(), 0);
    f.policy.mark('a', 'legacy', 'direct'); assert.equal(f.policy.controlled('a', 'legacy'), false);
  }
  assert.equal(fixture(() => 'direct').policy.controlled('a', 'direct'), false);
});

test('marks persist only origin metadata and notify on a meaningful change', () => {
  const f = fixture();
  assert.deepEqual(f.store, { taskOrigins: {} });
  f.policy.mark('a', 'conv', { source: 'controlled', kind: 'handoff', turnId: 'turn-1', prompt: 'not stored' });
  assert.equal(f.changes(), 1); assert.equal(f.store.taskOrigins.a.conv.prompt, undefined);
  f.policy.mark('a', 'conv', { source: 'controlled', kind: 'handoff', turnId: 'turn-1' }); assert.equal(f.changes(), 1);
  f.policy.mark('a', 'conv', 'direct'); assert.equal(f.changes(), 2);
  assert.throws(() => f.policy.mark('a', '', 'controlled'), /账号与会话/);
  assert.throws(() => f.policy.mark('a', 'conv', 'account-role'), /来源无效/);
});

test('late native requests and duplicate body observations cannot overwrite a newer controlled turn', () => {
  const f = fixture();
  f.policy.mark('a', 'chat', { source: 'direct', order: 10 });
  f.policy.mark('a', 'chat', { source: 'controlled', kind: 'handoff', order: 20 });
  f.policy.mark('a', 'chat', { source: 'direct', order: 10 });
  f.policy.mark('a', 'chat', { source: 'direct', order: 15 });
  f.policy.mark('a', 'chat', { source: 'direct', order: 20 });
  assert.equal(f.policy.controlled('a', 'chat'), true); assert.equal(f.changes(), 2);
  assert.deepEqual(f.store.taskOrigins.a.chat, { source: 'controlled', kind: 'handoff', order: 20 });
  f.policy.mark('a', 'chat', { source: 'direct', order: 21 });
  f.policy.mark('a', 'chat', { source: 'controlled', order: 20 });
  assert.equal(f.policy.controlled('a', 'chat'), false); assert.equal(f.changes(), 3);
});

test('ordering is per conversation and persists across restarts', () => {
  const f = fixture();
  f.policy.mark('a', 'first', { source: 'direct', order: 100 });
  f.policy.mark('a', 'second', { source: 'controlled', order: 1 });
  f.policy.mark('b', 'first', { source: 'controlled', order: 1 });
  const store = JSON.parse(JSON.stringify(f.store));
  const restarted = new TaskNotificationPolicy({ store });
  restarted.mark('a', 'first', { source: 'controlled', order: 99 });
  assert.equal(restarted.controlled('a', 'first'), false);
  assert.equal(restarted.controlled('a', 'second'), true); assert.equal(restarted.controlled('b', 'first'), true);
  restarted.mark('a', 'first', { source: 'controlled', order: 101 }); assert.equal(restarted.controlled('a', 'first'), true);
  restarted.mark('a', 'first', 'direct'); assert.equal(restarted.controlled('a', 'first'), false, 'unordered callers retain compatibility');
});

test('a changed origin identifies the affected account and conversation to the host', () => {
  const changes = [], policy = new TaskNotificationPolicy({ store: {}, changed: (...args) => changes.push(args) });
  policy.mark('account', 'conversation', { source: 'controlled', order: 1 });
  policy.mark('account', 'conversation', { source: 'direct', order: 2 });
  policy.mark('account', 'conversation', { source: 'controlled', order: 1 });
  assert.deepEqual(changes, [['account', 'conversation'], ['account', 'conversation']]);
});
