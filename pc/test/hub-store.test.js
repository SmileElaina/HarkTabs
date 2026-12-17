'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const H = require('../hub-store');

function fixture(t, extra = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-store-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 10, 20, 13, 0, 0);
  const store = H.createHubStore({ userData, now: () => clock, ...extra });
  return { userData, store, tick: ms => { clock += ms; }, now: () => clock };
}
const hubKey = { keyId: 'k-hub', keyFp: 'fp1', keyName: '统筹 A', accountId: 'acc1' };

test('调控库建在 dispatch 目录，按执行者命名分支，派工来源记在任务里', t => {
  const { userData, store } = fixture(t);
  const task = store.create({ title: '开局平衡', slug: 'balance-v1-opening-gaps', executor: 'claude', stage: '实现' }, { keyId: 'k-hub', keyName: '统筹 A', accountId: 'acc1' });
  assert.equal(store.root, path.join(userData, 'dispatch'));
  assert.match(task.id, /^HT-\d{8}-01$/);
  assert.equal(task.branch, 'claude/balance-v1-opening-gaps');
  assert.equal(task.state, 'DRAFT');
  assert.equal(task.dispatch.source.keyId, 'k-hub');
  assert.ok(fs.existsSync(path.join(userData, 'dispatch', 'tasks.json')));
  assert.ok(fs.existsSync(path.join(userData, 'dispatch', 'config.json')));
  assert.equal(store.create({ title: '第二个', slug: 'other', executor: 'codex' }).id.slice(-2), '02');
  assert.equal(store.get(task.id).title, '开局平衡');
  // 同名进行中任务不能再建；非法短名、执行者拒绝
  assert.throws(() => store.create({ title: 'x', slug: 'balance-v1-opening-gaps', executor: 'codex' }), /同名/);
  assert.throws(() => store.create({ title: 'x', slug: 'Bad_Name', executor: 'codex' }), /短名/);
  assert.throws(() => store.create({ title: 'x', slug: 'a--b', executor: 'codex' }), /短名/);
  assert.throws(() => store.create({ title: 'x', slug: 'ok', executor: 'gpt' }), /执行者/);
  const lines = fs.readFileSync(path.join(userData, 'dispatch', 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
});

test('转交换执行者不改分支名；分支 / 仓库 / worktree 不能经普通更新修改', t => {
  const { store } = fixture(t);
  const task = store.create({ title: 't', slug: 'handover', executor: 'codex' });
  const moved = store.update(task.id, { executor: 'claude' });
  assert.equal(moved.executor, 'claude');
  assert.equal(moved.branch, 'codex/handover');
  assert.throws(() => store.update(task.id, { branch: 'claude/handover' }), /不能修改/);
  assert.equal(store.update(task.id, { worktree: { path: 'C:\\evil' } }).worktree, null, '普通更新不会写 worktree');
  assert.throws(() => store.update(task.id, { title: 'x', expectRev: 1 }), /已被更新/);
  assert.equal(store.update(task.id, { title: 'x', expectRev: moved.rev + 1 }).title, 'x');
});

test('状态机：按方案迁移；限额中断只能从执行中进入；终态只能到已集成', () => {
  assert.equal(H.canMove('DRAFT', 'ROUTED'), true);
  assert.equal(H.canMove('DRAFT', 'RUNNING'), false);
  assert.equal(H.canMove('RUNNING', 'QUOTA_INTERRUPTED'), true);
  assert.equal(H.canMove('DRAFT', 'QUOTA_INTERRUPTED'), false);
  assert.equal(H.canMove('QUOTA_INTERRUPTED', 'RUNNING'), true);
  assert.equal(H.canMove('QUOTA_INTERRUPTED', 'HANDOFF'), true);
  assert.equal(H.canMove('IN_REVIEW', 'REVISE'), true);
  assert.equal(H.canMove('REVISE', 'RUNNING'), true);
  assert.equal(H.canMove('PREPARED', 'BLOCKED'), true);
  assert.equal(H.canMove('BLOCKED', 'RUNNING'), true);
  assert.equal(H.canMove('CLOSED_RECEIVED', 'INTEGRATED'), true);
  assert.equal(H.canMove('CLOSED_RECEIVED', 'RUNNING'), false);
  assert.equal(H.canMove('INTEGRATED', 'BLOCKED'), false);
  assert.equal(H.canMove('RUNNING', 'NOPE'), false);
});

test('回执五项分立、审查结论和 SHA 校验', t => {
  const { store } = fixture(t);
  const task = store.create({ title: 't', slug: 'receipt', executor: 'agy' });
  const r = store.update(task.id, { receipt: { build: 'done', install: 'pending', review: { reviewer: 'codex', model: 'gpt', sha: 'ABCDEF1', verdict: 'ACCEPT' } } });
  assert.equal(r.receipt.build, 'done');
  assert.equal(r.receipt.review.sha, 'abcdef1');
  assert.throws(() => store.update(task.id, { receipt: { build: 'ok' } }), /回执/);
  assert.throws(() => store.update(task.id, { receipt: { review: { verdict: 'LGTM' } } }), /审查结论/);
  assert.throws(() => store.update(task.id, { headSha: 'not-a-sha' }), /SHA/);
});

test('租约锁绑定密钥 id + 指纹：别的密钥拿不到，轮换（指纹变）或到期后作废', t => {
  const { store, tick } = fixture(t);
  const lease = store.acquire('coordinator', hubKey, { ttlMs: 10 * 60000 });
  assert.equal(lease.keyId, 'k-hub');
  assert.equal(store.holds('coordinator', hubKey), true);
  const other = { keyId: 'k-2', keyFp: 'fp2', keyName: '统筹 B' };
  assert.throws(() => store.acquire('coordinator', other), /正由「统筹 A」持有/);
  assert.throws(() => store.release('coordinator', other), /不是这把密钥/);
  // 轮换：同一 id、新指纹 → 不算持有；校验函数认为旧指纹无效时别人可以接手
  assert.equal(store.holds('coordinator', { ...hubKey, keyFp: 'fp-new' }), false);
  const valid = (id, fp) => !(id === 'k-hub' && fp === 'fp1');
  assert.equal(store.acquire('coordinator', other, { validKey: valid }).keyId, 'k-2');
  tick(31 * 60000);
  assert.equal(store.holds('coordinator', other), false, '默认 30 分钟到期');
  assert.equal(store.acquire('coordinator', hubKey).keyId, 'k-hub');
  assert.throws(() => store.acquire('main', hubKey), /锁名/);
  assert.throws(() => store.acquire('worktree:../x', hubKey), /锁名/);
  assert.equal(store.acquire('worktree:balance-v1', hubKey).keyId, 'k-hub');
  assert.deepEqual(Object.keys(store.leases()).sort(), ['coordinator', 'worktree:balance-v1']);
  assert.equal(store.release('coordinator', hubKey), true);
});

test('审计按密钥分开记录', t => {
  const { userData, store } = fixture(t);
  store.audit('k-hub', { action: 'task_create', ok: true });
  store.audit('k-2', { action: 'lock', ok: false });
  store.audit('../evil', { action: 'x' });
  assert.equal(store.readAudit('k-hub').length, 1);
  assert.equal(store.readAudit('k-2')[0].action, 'lock');
  assert.ok(fs.existsSync(path.join(userData, 'dispatch', 'audit', '_unknown.jsonl')));
  assert.deepEqual(store.readAudit('../evil'), []);
});

test('调控库不能放在仓库 / worktree 目录或 Git 工作树里', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repos = { sp: { main: path.join(base, 'main'), worktrees: path.join(base, 'worktrees') } };
  assert.throws(() => H.assertOutsideRepos(path.join(base, 'main', 'x'), repos), /仓库或 worktree/);
  assert.throws(() => H.assertOutsideRepos(path.join(base, 'worktrees', 'a', 'dispatch'), repos), /仓库或 worktree/);
  fs.mkdirSync(path.join(base, 'proj', '.git'), { recursive: true });
  assert.throws(() => H.assertOutsideRepos(path.join(base, 'proj', 'dispatch'), {}), /Git 工作树/);
  assert.doesNotThrow(() => H.assertOutsideRepos(path.join(base, 'appdata', 'HarkTabs', 'dispatch'), repos));
  // 放进 Git 工作树的 userData：第一次使用就拒绝，不写任何文件
  const store = H.createHubStore({ userData: path.join(base, 'proj', 'data') });
  assert.throws(() => store.create({ title: 'x', slug: 'x', executor: 'codex' }), /Git 工作树/);
  assert.equal(fs.existsSync(path.join(base, 'proj', 'data', 'dispatch', 'tasks.json')), false);
});

test('配置：缺的部分用默认补齐，用户改过的值保留；Claude Code 默认不启用、经 SSH 在 VM 里运行', t => {
  const { userData, store } = fixture(t);
  fs.mkdirSync(path.join(userData, 'dispatch'), { recursive: true });
  fs.writeFileSync(path.join(userData, 'dispatch', 'config.json'), JSON.stringify({ pump: { intervalSec: 90 }, quota: { defaultThresholdPct: 25 } }));
  const c = store.config();
  assert.equal(c.pump.intervalSec, 90);
  assert.equal(c.pump.script, '');
  assert.equal(c.pump.enabled, false);
  assert.equal(c.gateway.script, '');
  assert.equal(c.quota.defaultThresholdPct, 25);
  assert.equal(c.quota.safetyMarginPct, 5);
  assert.equal(c.executors.claude.enabled, false);
  assert.equal(c.executors.claude.transport, 'ssh-vm');
  assert.equal(c.executors.claude.host, '');
  assert.equal(c.executors.claude.user, '');
  assert.equal(c.executors.claude.command, 'claude');
  assert.equal(c.executors.claude.egressCheck, true); assert.deepEqual(c.executors.claude.expectedEgressIps, []);
  assert.equal(c.executors.claude.proxyEnv, 'HTTPS_PROXY');
  assert.equal(c.quota.autoResume, true);
});

test('只读看板不含审计和密钥，只给持有者名字', t => {
  const { store } = fixture(t);
  store.create({ title: '看板', slug: 'board', executor: 'codex' });
  store.acquire('coordinator', hubKey);
  const b = store.board();
  assert.equal(b.tasks.length, 1);
  assert.equal(b.tasks[0].stateText, '草稿');
  assert.deepEqual(Object.keys(b.leases.coordinator).sort(), ['expiresAt', 'holder', 'since']);
  assert.ok(!JSON.stringify(b).includes('fp1'));
});
