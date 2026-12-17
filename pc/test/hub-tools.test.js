'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHubStore } = require('../hub-store');
const { createHubGit } = require('../hub-git');
const { createHubRunner } = require('../hub-tools');
const { ApprovalHub } = require('../approvals');
const { createConfirmServer } = require('../pc-confirm');
const access = require('../mcp-access');

function tmp(t, prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
const KEYS = {
  hub: { enabled: true, permission: 'full', role: 'hub', keyFp: 'fp-hub', keyName: '统筹 A', accountId: 'acc1' },
  hub2: { enabled: true, permission: 'full', role: 'hub', keyFp: 'fp-hub2', keyName: '统筹 B', accountId: 'acc2' },
  normal: { enabled: true, permission: 'full', role: 'normal', keyFp: 'fp-n', keyName: '普通', accountId: 'acc1' },
  off: { enabled: false, permission: 'full', role: 'hub', keyFp: 'fp-off' }
};
function setup(t, git = {}) {
  const userData = tmp(t, 'hub-tools-');
  const store = createHubStore({ userData });
  const keys = JSON.parse(JSON.stringify(KEYS));
  const confirms = [];
  const runner = createHubRunner({ store, git: { planCreate: async () => { throw Error('no git'); }, ...git }, grant: r => keys[r.keyId] || { enabled: false } });
  const call = (keyId, action, args = {}, answer = true) => runner.handle({ keyId, key: keys[keyId]?.keyName, action, args },
    { confirm: async (dialog, opts) => { confirms.push({ dialog, ...opts }); return answer; } });
  return { userData, store, keys, confirms, call, runner };
}
const parse = s => JSON.parse(s);

test('普通连接只能看只读看板，统筹工具只对 hub 角色开放；停用的密钥什么都不能用', async t => {
  const { call } = setup(t);
  assert.ok(parse(await call('normal', 'board')).tasks);
  await assert.rejects(call('normal', 'task_list'), /统筹中心/);
  await assert.rejects(call('normal', 'lock', { op: 'acquire' }), /统筹中心/);
  await assert.rejects(call('off', 'board'), /停用/);
  await assert.rejects(call('nobody', 'board'), /停用/);
  await assert.rejects(call('hub', 'rm_rf'), /未知/);
  assert.deepEqual(parse(await call('hub', 'task_list')), []);
});

test('改库要先持有协调者锁；锁绑定 hub 密钥，另一把统筹密钥拿不到；审计按密钥分开', async t => {
  const { call, store, keys } = setup(t);
  await assert.rejects(call('hub', 'task_create', { title: 't', slug: 'a', executor: 'codex' }), /协调者锁/);
  await call('hub', 'lock', { op: 'acquire', name: 'coordinator', ttlMin: 30 });
  const task = parse(await call('hub', 'task_create', { title: '任务', slug: 'feature-x', executor: 'codex', estimate: { size: 'S' } }));
  assert.equal(task.branch, 'codex/feature-x');
  assert.equal(task.dispatch.source.keyName, '统筹 A');
  await assert.rejects(call('hub2', 'lock', { op: 'acquire', name: 'coordinator' }), /正由「统筹 A」持有/);
  await assert.rejects(call('hub2', 'task_update', { id: task.id, changes: { title: 'x' } }), /协调者锁/);
  await assert.rejects(call('hub2', 'lock', { op: 'acquire', name: 'worktree:feature-x' }), /协调者锁/);
  // 轮换统筹 A 的密钥（指纹变）→ 原锁作废，统筹 B 可以接手
  keys.hub.keyFp = 'fp-hub-rotated';
  await call('hub2', 'lock', { op: 'acquire', name: 'coordinator' });
  await assert.rejects(call('hub', 'task_update', { id: task.id, changes: { title: 'x' } }), /协调者锁/);
  assert.ok(store.readAudit('hub').some(e => e.action === 'task_create' && e.ok));
  assert.ok(store.readAudit('hub2').some(e => e.action === 'task_update' && e.ok === false));
  assert.equal(store.readAudit('hub').some(e => e.action === 'task_update' && e.ok), false);
  // 把统筹 B 改成普通角色：它持有的锁也作废
  keys.hub2.role = 'normal';
  keys.hub.keyFp = 'fp-hub';
  await call('hub', 'lock', { op: 'acquire', name: 'coordinator' });
});

test('task_update 只收白名单字段；限额中断走专门的动作并记下会话与 worktree', async t => {
  const { call } = setup(t);
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: '任务', slug: 'q', executor: 'claude' }));
  await assert.rejects(call('hub', 'task_update', { id: task.id, changes: { worktree: { path: 'C:\\x' } } }), /不能修改字段/);
  await assert.rejects(call('hub', 'task_update', { id: task.id, changes: { state: 'QUOTA_INTERRUPTED' } }), /hub_quota/);
  for (const state of ['ROUTED', 'PREPARED', 'DISPATCHED', 'RUNNING']) await call('hub', 'task_update', { id: task.id, changes: { state } });
  const stopped = parse(await call('hub', 'quota_interrupt', { id: task.id, sessionId: 'sess-42', resetAt: Date.now() + 3600000, reason: '5h 限额' }));
  assert.equal(stopped.state, 'QUOTA_INTERRUPTED');
  assert.equal(stopped.quota.sessionId, 'sess-42');
  assert.equal(stopped.quota.keepUncommitted, true);
  assert.equal(parse(await call('hub', 'resume_plan', { id: task.id })).ready, false);
  const check = parse(await call('hub', 'quota_check', { agent: 'codex', size: 'S', remainingPct: 12 }));
  assert.equal(check.decision.ok, false, '估不准时按 20% 门槛');
  await call('hub', 'usage_record', { agent: 'codex', kind: 'fix', usedPct: 4 });
  await call('hub', 'usage_record', { agent: 'codex', kind: 'fix', usedPct: 5 });
  await call('hub', 'usage_record', { agent: 'codex', kind: 'fix', usedPct: 6 });
  const sure = parse(await call('hub', 'quota_check', { agent: 'codex', kind: 'fix', remainingPct: 12 }));
  assert.equal(sure.estimate.confident, true);
  assert.equal(sure.decision.ok, true, '同类历史够了：5% + 5% ≤ 12%');
});

test('worktree：创建吃信任期；删除只有干净且已合入 main 才吃信任期；拒绝就什么都不做', async t => {
  const calls = [];
  let inspectResult = { registered: true, clean: true, merged: true, path: '/wt/a', head: 'abc1234', branch: 'claude/a', main: '/main' };
  const git = {
    planCreate: async (config, task) => ({ path: '/wt/' + task.slug, name: task.slug, branch: task.branch, baseRef: 'origin/main', fetch: true, main: '/main' }),
    create: async plan => { calls.push(['create', plan.branch]); return { baseSha: 'a'.repeat(40), path: plan.path, name: plan.name, branch: plan.branch, createdAt: 1 }; },
    inspect: async () => inspectResult,
    remove: async info => { calls.push(['remove', info.path]); return { removed: info.path, branchKept: info.branch }; }
  };
  const { call, confirms } = setup(t, git);
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: '任务', slug: 'a', executor: 'claude' }));
  await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
  await assert.rejects(call('hub', 'worktree_create', { id: task.id }, false), /拒绝/);
  assert.equal(calls.length, 0);
  const made = parse(await call('hub', 'worktree_create', { id: task.id }));
  assert.equal(made.worktree.path, '/wt/a'); assert.equal(made.state, 'PREPARED'); assert.equal(made.baseSha, 'a'.repeat(40));
  assert.equal(confirms.at(-1).trust, true); assert.equal(confirms.at(-1).kind, 'hub_worktree_create');
  assert.match(confirms.at(-1).dialog.detail, /claude\/a/);
  await assert.rejects(call('hub', 'worktree_create', { id: task.id }), /已经有 worktree/);
  inspectResult = { ...inspectResult, clean: false, dirtyCount: 2 };
  await assert.rejects(call('hub', 'worktree_remove', { id: task.id }, false), /拒绝/);
  assert.equal(confirms.at(-1).trust, false, '不干净：每次确认');
  assert.match(confirms.at(-1).dialog.detail, /信任期也不会自动放行/);
  inspectResult = { ...inspectResult, clean: true, merged: false };
  await assert.rejects(call('hub', 'worktree_remove', { id: task.id }, false), /拒绝/);
  assert.equal(confirms.at(-1).trust, false, '未合入 main：每次确认');
  inspectResult = { ...inspectResult, merged: true };
  const removed = parse(await call('hub', 'worktree_remove', { id: task.id }));
  assert.equal(confirms.at(-1).trust, true);
  assert.equal(removed.worktree.path, ''); assert.equal(removed.worktree.removedFrom, '/wt/a');
  assert.deepEqual(calls, [['create', 'claude/a'], ['remove', '/wt/a']]);
  inspectResult = { ...inspectResult, registered: false };
  await assert.rejects(call('hub', 'worktree_remove', { id: task.id }), /没有登记/);
});

test('网关提交：要 worktree 和确认；提交说明经临时文件交给网关，用完删掉', async t => {
  let seen = null;
  const git = { commit: async (config, task, file) => { seen = { file, text: fs.readFileSync(file, 'utf8'), slug: task.slug }; return { code: 0, output: 'committed' }; },
    planCreate: async (c, task) => ({ path: '/wt/' + task.slug, name: task.slug, branch: task.branch, baseRef: 'origin/main', fetch: false, main: '/m' }),
    create: async plan => ({ baseSha: 'b'.repeat(40), path: plan.path, name: plan.name, branch: plan.branch, createdAt: 1 }) };
  const { call, confirms } = setup(t, git);
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: '任务', slug: 'c', executor: 'codex' }));
  await assert.rejects(call('hub', 'commit', { id: task.id, message: 'x' }), /还没有 worktree/);
  await call('hub', 'worktree_create', { id: task.id });
  await assert.rejects(call('hub', 'commit', { id: task.id, message: '' }), /提交说明/);
  const r = parse(await call('hub', 'commit', { id: task.id, message: '修复开局缺口\n\n细节' }));
  assert.equal(r.code, 0);
  assert.equal(seen.text, '修复开局缺口\n\n细节\n'); assert.equal(seen.slug, 'c');
  assert.equal(fs.existsSync(seen.file), false);
  assert.equal(confirms.at(-1).kind, 'hub_commit'); assert.equal(confirms.at(-1).trust, true);
});

test('hub-git：脚本只能从 HarkTabs 的 bin 目录运行，且只在 Windows 上', async t => {
  const bin = tmp(t, 'hub-bin-');
  fs.writeFileSync(path.join(bin, 'pump.ps1'), '# pump');
  const exec = async (file, args) => ({ code: 0, stdout: JSON.stringify([file, ...args]), stderr: '' });
  const linux = createHubGit({ exec, binDir: bin, platform: 'linux' });
  await assert.rejects(linux.pump({ pump: { script: path.join(bin, 'pump.ps1') } }), /只在 Windows/);
  const win = createHubGit({ exec, binDir: bin, platform: 'win32' });  // 只测位置检查，不会真的运行 powershell
  await assert.rejects(win.pump({ pump: { script: path.join(os.tmpdir(), 'elsewhere.ps1') } }), /只能放在/);
  await assert.rejects(win.pump({ pump: { script: path.join(bin, 'missing.ps1') } }), /找不到/);
});

test('hub-git：真实 git 仓库里新建 / 检查 / 删除 worktree（分支保留，不加 --force）', async t => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('没有 git'); return; }
  const base = tmp(t, 'hub-git-');
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(base, 'origin.git'));
  g(path.join(base, 'origin.git'), 'init', '--bare', '-b', 'main');
  g(base, 'clone', '-q', path.join(base, 'origin.git'), 'main');
  const main = path.join(base, 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n'); g(main, 'add', '.'); g(main, 'commit', '-qm', 'init'); g(main, 'push', '-q', 'origin', 'main');
  const config = { repos: { sp: { main, worktrees: path.join(base, 'worktrees'), baseRef: 'origin/main', fetch: true } } };
  fs.mkdirSync(config.repos.sp.worktrees);
  const hg = createHubGit({ binDir: path.join(base, 'bin') });
  const task = { repo: 'sp', slug: 'feat-a', branch: 'claude/feat-a' };
  const plan = await hg.planCreate(config, task);
  assert.equal(plan.path, path.join(base, 'worktrees', 'feat-a'));
  const made = await hg.create(plan);
  assert.equal(made.baseSha, g(main, 'rev-parse', 'origin/main'));
  assert.equal(g(plan.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'claude/feat-a');
  await assert.rejects(hg.planCreate(config, task), /已经有文件夹/);
  let info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.registered, true); assert.equal(info.clean, true); assert.equal(info.merged, true);
  fs.writeFileSync(path.join(plan.path, 'b.txt'), 'b\n');
  info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.clean, false);
  await assert.rejects(hg.remove(info), /worktree remove/, '有未提交改动时 git 自己拒绝');
  g(plan.path, 'add', '.'); g(plan.path, 'commit', '-qm', 'b');
  info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.clean, true); assert.equal(info.merged, false, '新提交还没合入 main');
  g(main, 'merge', '-q', '--ff-only', 'claude/feat-a');
  info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.merged, true);
  await hg.remove(info);
  assert.equal(fs.existsSync(plan.path), false);
  assert.equal(g(main, 'branch', '--list', 'claude/feat-a').replace('*', '').trim(), 'claude/feat-a', '分支保留');
  await assert.rejects(hg.planCreate(config, task), /分支已存在/);
  await assert.rejects(hg.inspect(config, { ...task, worktree: { path: path.join(base, 'main') } }), /不符/);
  assert.throws(() => hg.worktreePath(config.repos.sp, '../main'), /短名/);
});

test('批准卡片：trust=false 的卡片不吃信任期，也不能在这张卡片上开信任', async () => {
  const hub = new ApprovalHub();
  const dlg = { message: 'm', detail: 'd', buttons: ['拒绝', '允许删除'], defaultId: 0, cancelId: 0 };
  const first = hub.offer({ accountId: 'a1', kind: 'hub_worktree_create', dialog: dlg });
  assert.equal(hub.answer(first.id, 1, 'pc', 15 * 60000), true);
  const auto = hub.offer({ accountId: 'a1', kind: 'hub_worktree_create', dialog: dlg });
  assert.equal(auto.auto, true, '信任期内创建自动允许');
  const strict = hub.offer({ accountId: 'a1', kind: 'hub_worktree_remove', dialog: dlg, trust: false });
  assert.equal(strict.auto, undefined);
  assert.equal(hub.list('a1')[0].noTrust, true);
  assert.equal(hub.answer(strict.id, 1, 'pc', 15 * 60000), false, '这张卡片不能开信任');
  hub.setTrust('a1', 60 * 60000);
  assert.equal(hub.list('a1').length, 1, '重新设置信任也不会放行它');
  assert.equal(hub.answer(strict.id, 1, 'pc'), true);
  assert.deepEqual(await strict.promise, { choice: 1, via: 'pc' });
});

test('mcp-access：密钥角色 normal / hub；hub 必须是独立的本地连接；生成密钥不复制 hub 角色；轮换后指纹变', t => {
  const cwd = tmp(t, 'hub-keys-');
  fs.writeFileSync(path.join(cwd, 'hark_mcp.py'), fs.readFileSync(path.join(__dirname, '..', 'hark-mcp', 'hark_mcp.py')));
  fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({ roots: [cwd], port: 8765, keys: {} }));
  const service = { cwd, cmd: 'py -u hark_mcp.py', port: 8765 };
  const a = access.create(service, { name: '统筹', accountId: 'acc', permission: 'full', role: 'hub' });
  const view = () => access.describe(service).keys.find(k => k.id === a.id);
  assert.equal(view().role, 'hub');
  assert.match(view().fingerprint, /^[0-9a-f]{16}$/);
  const before = view().fingerprint;
  access.rotate(service, a.id);
  assert.notEqual(view().fingerprint, before);
  assert.equal(view().role, 'hub', '轮换保留角色');
  assert.equal(access.duplicate(service, a.id).role, 'normal');
  assert.throws(() => access.update(service, { id: a.id, permission: 'none' }), /本地连接/);
  assert.throws(() => access.update(service, { id: a.id, collaboration: { url: 'http://127.0.0.1:1/mcp', token: 't' } }), /单独一把密钥/);
  assert.throws(() => access.update(service, { id: a.id, role: 'admin' }), /角色无效/);
  assert.equal(access.update(service, { id: a.id, role: 'normal' }).role, 'normal');
  const b = access.create(service, { name: '普通', permission: 'read' });
  assert.equal(b.role, 'normal');
  access.revoke(service, a.id);
  assert.equal(view(), undefined);
});

test('确认通道 POST /dispatch：令牌检查、字段白名单、确认框排队', async t => {
  const seen = [];
  const server = createConfirmServer({ ask: async request => { seen.push(request); return true; },
    dispatch: async (request, { confirm }) => { const ok = await confirm({ message: 'm', buttons: ['拒绝', '允许'] }, { trust: false, kind: 'hub_worktree_remove' }); return JSON.stringify({ request, ok }); } });
  await server.start();
  t.after(() => server.close());
  const url = server.url.replace(/\/confirm$/, '/dispatch');
  const post = (body, token = server.token) => fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({ action: 'board' }, 'wrong')).status, 401);
  const r = await (await post({ action: 'task_list', key: '统筹', key_id: 'k1', service: 'computer', args: { state: 'RUNNING' }, evil: 1 })).json();
  assert.equal(r.ok, true);
  const out = JSON.parse(r.text);
  assert.deepEqual(out.request, { action: 'task_list', key: '统筹', keyId: 'k1', service: 'computer', args: { state: 'RUNNING' } });
  assert.equal(out.ok, true);
  assert.equal(seen[0].kind, 'hub_worktree_remove'); assert.equal(seen[0].trust, false); assert.equal(seen[0].keyId, 'k1');
  // /dispatch 能带 20000 字的 Claude 提示（约 60KB），再大就拒绝；/confirm 仍是 32KB
  const big = await (await post({ action: 'run_start', key_id: 'k1', args: { prompt: '长'.repeat(20000) } })).json();
  assert.equal(big.ok, true);
  assert.equal((await post({ action: 'run_start', args: { prompt: '长'.repeat(40000) } }).catch(() => ({ status: 413 }))).status, 413);
  assert.equal((await fetch(server.url, { method: 'POST', headers: { Authorization: 'Bearer ' + server.token }, body: JSON.stringify({ command: 'x'.repeat(40000) }) }).catch(() => ({ status: 413 }))).status, 413);
});

// ---- 第二阶段：额度读数、Claude Code 执行器、自动续跑 ----
// autoConfirm 默认：信任期内（自动放行）
const trusted = async () => ({ id: '', auto: true, promise: Promise.resolve({ choice: 1, via: 'trust' }), cancel: () => false });
function setup2(t, { readings = async () => null, claude = null, agents = null, autoConfirm = trusted, harkQuota = null, confirmAnswer = true } = {}) {
  const userData = tmp(t, 'hub-tools2-');
  let clock = Date.UTC(2026, 10, 20, 13, 0);
  const store = createHubStore({ userData, now: () => clock });
  const keys = JSON.parse(JSON.stringify(KEYS));
  const git = {
    planCreate: async (c, task) => ({ path: '/wt/' + task.slug, name: task.slug, branch: task.branch, baseRef: 'origin/main', fetch: false, main: '/m' }),
    create: async plan => ({ baseSha: 'c'.repeat(40), path: plan.path, name: plan.name, branch: plan.branch, createdAt: 1 })
  };
  const confirms = [];
  const runner = createHubRunner({ store, git, grant: r => keys[r.keyId] || { enabled: false }, now: () => clock, readings, claude, agents, autoConfirm, harkQuota });
  const call = (keyId, action, args = {}) => runner.handle({ keyId, key: keys[keyId]?.keyName, action, args },
    { confirm: async (dialog, opts) => { confirms.push({ dialog, ...opts }); return typeof confirmAnswer === 'function' ? confirmAnswer(dialog, opts) : confirmAnswer; } });
  const ready = async (slug, executor) => {
    const task = parse(await call('hub', 'task_create', { title: '任务 ' + slug, slug, executor }));
    await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
    return parse(await call('hub', 'worktree_create', { id: task.id }));
  };
  return { store, runner, call, ready, confirms, keys, tick: ms => { clock += ms; }, now: () => clock };
}
// 假 Claude 执行器：start 记下参数；poll 依次返回脚本里排好的结果
function fakeClaude() {
  const f = { starts: [], stops: [], polls: [] };
  f.start = async (config, { task, runId, prompt, resumeSessionId }) => { f.starts.push({ slug: task.slug, runId, prompt, resumeSessionId }); return { executor: 'claude', runId, vmDir: 'C:\\r\\' + runId, status: 'starting', startedAt: 0, offset: 0, resumeOf: resumeSessionId, parse: { sessionId: '' } }; };
  f.poll = async (config, run, { onLine } = {}) => { const next = f.polls.shift(); if (!next) return { run }; onLine?.('{"type":"x"}'); return next(run); };
  f.stop = async (config, run, opts) => { f.stops.push({ runId: run.runId, ...opts }); return true; };
  return f;
}
const SID = '11111111-2222-3333-4444-555555555555';
const done = (kind, extra = {}) => run => { const r = { ...run, status: 'done', endedAt: 5, parse: { sessionId: SID, model: 'sonnet', lastMessageId: 'msg_9', result: { usage: { output_tokens: 9 }, costUsd: 0.5 } }, outcome: { kind, ...extra } }; return { run: r, outcome: r.outcome }; };

test('quota_check：自动读 Codex / Antigravity 额度；读不到用手动值；都没有标「未知」不派', async t => {
  let fail = false;
  const asked = [];
  const { call, runner } = setup2(t, { readings: async (agent, o) => { asked.push([agent, o.model]); if (fail) throw Error('Codex 没启动'); return { items: [{ label: '5 小时', left: 64, resetsAt: 1_900_000_000 }], updatedAt: 0 }; } });
  let r = parse(await call('hub', 'quota_check', { agent: 'codex', size: 'S', remainingPct: 3 }));
  assert.equal(r.reading.remainingPct, 64); assert.equal(r.reading.source, 'auto'); assert.equal(r.decision.ok, true);
  fail = true;
  r = parse(await call('hub', 'quota_check', { agent: 'codex', size: 'S', remainingPct: 12 }));
  assert.equal(r.reading.source, 'manual'); assert.equal(r.decision.ok, false, '手动 12% < 20%');
  r = parse(await call('hub', 'quota_check', { agent: 'agy', size: 'S', model: 'Gemini 3 Pro' }));
  assert.equal(r.reading.known, false); assert.match(r.reading.status, /未知/); assert.equal(r.decision.ok, false);
  assert.deepEqual(asked.at(-1), ['agy', 'Gemini 3 Pro']);
  r = parse(await call('hub', 'quota_check', { agent: 'claude', size: 'S' }));
  assert.equal(r.decision.ok, true); assert.equal(r.decision.rule, 'unknown');
  const board = parse(await call('normal', 'board'));
  assert.equal(board.quota.agents.codex.source, 'manual');
  assert.match(board.quota.hark.status, /未知/); assert.equal(board.quota.hark.accepting, true);
  assert.equal(typeof runner.tick, 'function');
});

test('Claude 运行：派工 → 运行中 → 回合结束；会话 ID、用量、派工单原文都记下；提示扫描拒绝敏感内容', async t => {
  const claude = fakeClaude();
  const { call, store, runner } = setup2(t, { claude });
  await call('hub', 'lock', { op: 'acquire' });
  const codexTask = parse(await call('hub', 'task_create', { title: 'c', slug: 'cx', executor: 'codex' }));
  await assert.rejects(call('hub', 'run_start', { id: codexTask.id, prompt: 'x' }), /不是 Claude Code/);
  const task = await setup2Ready(call, 'feat-a');
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: '先读 Docs/blank.txt' }), /不能发给执行者/);
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: 'token ghp_' + 'a'.repeat(30) }), /GitHub 令牌/);
  assert.equal(claude.starts.length, 0);
  const running = parse(await call('hub', 'run_start', { id: task.id, prompt: '实现开局缺口' }));
  assert.equal(running.state, 'RUNNING'); assert.equal(running.run.status, 'starting');
  assert.equal(claude.starts[0].slug, 'feat-a'); assert.equal(claude.starts[0].resumeSessionId, '');
  assert.equal(running.packets.at(-1).type, 'dispatch');
  assert.equal(store.readPacket(task.id, running.packets.at(-1).file), '实现开局缺口');
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: 'again' }), /运行中的回合/);
  claude.polls.push(run => ({ run: { ...run, status: 'running', lastPollAt: 1, parse: { sessionId: SID } }, more: false }), done('ok'));
  await runner.tick();
  assert.equal(store.get(task.id).session.id, SID, '运行中就记下会话 ID');
  await runner.tick();
  const ended = store.get(task.id);
  assert.equal(ended.state, 'TURN_ENDED'); assert.equal(ended.session.lastTurn.id, 'msg_9');
  assert.equal(ended.runs.at(-1).outcome, 'ok'); assert.deepEqual(ended.runs.at(-1).usage, { output_tokens: 9 });
  assert.deepEqual(claude.stops.at(-1), { runId: ended.run.runId, kill: false }, '结束后注销 VM 计划任务（不杀进程）');
  const resumed = parse(await call('hub', 'run_start', { id: task.id, prompt: '继续改', resume: true }));
  assert.equal(claude.starts.at(-1).resumeSessionId, SID); assert.equal(resumed.packets.at(-1).type, 'resume');
  assert.ok(store.readAudit('harktabs-auto').some(e => e.action === 'run_end' && e.ok));
});
async function setup2Ready(call, slug) {
  const task = parse(await call('hub', 'task_create', { title: '任务 ' + slug, slug, executor: 'claude' }));
  await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
  return parse(await call('hub', 'worktree_create', { id: task.id }));
}

test('Claude 撞限额：标「限额中断」、记重置时间、保留 worktree；不到点不派；到点自动 --resume 续跑；续不上改新会话 + 交接摘要', async t => {
  const claude = fakeClaude();
  const { call, store, runner, tick, now } = setup2(t, { claude });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-b');
  await call('hub', 'run_start', { id: task.id, prompt: '原派工单：做 B' });
  claude.polls.push(done('limited', { resetAt: now() + 3600000, reason: "You've hit your limit" }));
  await runner.tick();
  let cur = store.get(task.id);
  assert.equal(cur.state, 'QUOTA_INTERRUPTED');
  assert.equal(cur.quota.sessionId, SID); assert.equal(cur.quota.worktree, '/wt/feat-b'); assert.equal(cur.quota.keepUncommitted, true);
  assert.equal(store.limits().claude.limitedUntil, now() + 3600000);
  const other = await setup2Ready(call, 'feat-c');
  await assert.rejects(call('hub', 'run_start', { id: other.id, prompt: 'x' }), /撞过限额/);
  let r = await runner.tick();
  assert.equal(claude.starts.length, 1, '没到点不续跑');
  assert.equal(r.nextMs, 60000, '离重置还远：按 1 分钟检查');
  tick(3600000 - 20000);
  r = await runner.tick();
  assert.equal(r.nextMs, 21000, '快到重置时间：到点后 1 秒醒来');
  tick(-(3600000 - 20000));
  tick(3600001);
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.equal(claude.starts.at(-1).resumeSessionId, SID);
  assert.match(claude.starts.at(-1).prompt, /额度限制中断/);
  assert.equal(cur.quota.resumeAttempts, 1);
  // 续不上原会话：新会话 + 交接摘要（带原派工单原文）
  claude.polls.push(done('error', { resumeGone: true, reason: 'No conversation found' }));
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.equal(claude.starts.at(-1).resumeSessionId, '');
  assert.match(claude.starts.at(-1).prompt, /\[交接摘要\][\s\S]*原派工单：做 B/);
  assert.equal(cur.packets.at(-1).type, 'handoff');
  // 普通出错：受阻
  claude.polls.push(done('error', { reason: 'boom' }));
  await runner.tick();
  assert.equal(store.get(task.id).state, 'BLOCKED');
  assert.match(store.get(task.id).note, /boom/);
});

test('自动续跑 Codex：先续原会话，续不上用新会话 + 交接摘要（cwd = worktree）；试满次数后受阻', async t => {
  const sent = [];
  let accept = () => ({ ok: false, error: 'thread gone' });
  const agents = { send: async (kind, args) => { sent.push({ kind, ...args }); return accept(args); } };
  const { call, store, runner, tick } = setup2(t, { agents, readings: async () => ({ items: [{ label: '5 小时', left: 80, resetsAt: 0 }], updatedAt: 0 }) });
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: 'cx', slug: 'cx-a', executor: 'codex', route: { model: 'gpt-5.5', effort: 'high' } }));
  await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
  await call('hub', 'worktree_create', { id: task.id });
  for (const state of ['DISPATCHED', 'RUNNING']) await call('hub', 'task_update', { id: task.id, changes: { state } });
  await call('hub', 'quota_interrupt', { id: task.id, sessionId: 'thread-1', resetAt: 0, reason: '5h' });
  accept = args => args.id ? { ok: false, error: 'thread gone' } : { ok: true, result: { id: 'thread-2' } };
  await runner.tick();
  assert.deepEqual(sent.map(s => s.id || s.cwd), ['thread-1', '/wt/cx-a']);
  assert.equal(sent[0].model, 'gpt-5.5'); assert.equal(sent[0].effort, 'high');
  let cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.equal(cur.session.id, 'thread-2');
  assert.match(sent[1].text, /交接摘要/);
  // 再撞限额，一直续不上：试满 3 次后受阻
  await call('hub', 'quota_interrupt', { id: task.id, sessionId: 'thread-2', resetAt: 0 });
  accept = () => ({ ok: false, error: 'down' });
  for (let i = 0; i < 4; i++) { await runner.tick(); tick(1000); }
  cur = store.get(task.id);
  assert.equal(cur.state, 'BLOCKED'); assert.match(cur.note, /自动续跑已试 3 次/);
  assert.ok(store.readAudit('harktabs-auto').some(e => e.action === 'auto_resume' && e.ok === false));
});

test('hub-git：squash 合并按改动文件内容判定为已合入；main 之后又改过同一文件就判不出（每次确认）', async t => {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { t.skip('没有 git'); return; }
  const base = tmp(t, 'hub-squash-');
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd, encoding: 'utf8' }).trim();
  const main = path.join(base, 'main');
  fs.mkdirSync(main); g(main, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n'); fs.writeFileSync(path.join(main, 'gone.txt'), 'g\n'); g(main, 'add', '.'); g(main, 'commit', '-qm', 'init');
  const config = { repos: { sp: { main, worktrees: path.join(base, 'worktrees'), baseRef: 'main', fetch: false } } };
  fs.mkdirSync(config.repos.sp.worktrees);
  const hg = createHubGit({ binDir: path.join(base, 'bin') });
  const task = { repo: 'sp', slug: 'sq', branch: 'claude/sq' };
  const plan = await hg.planCreate(config, task);
  await hg.create(plan);
  fs.writeFileSync(path.join(plan.path, 'a.txt'), 'a2\n'); g(plan.path, 'commit', '-qam', 'one');
  fs.writeFileSync(path.join(plan.path, 'b.txt'), 'b\n'); fs.rmSync(path.join(plan.path, 'gone.txt')); g(plan.path, 'add', '-A'); g(plan.path, 'commit', '-qm', 'two');
  fs.writeFileSync(path.join(main, 'other.txt'), 'o\n'); g(main, 'add', '.'); g(main, 'commit', '-qm', 'main moved');
  let info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.merged, false);
  g(main, 'merge', '-q', '--squash', 'claude/sq'); g(main, 'commit', '-qm', 'squash sq');
  info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.merged, true); assert.equal(info.mergedBy, 'squash');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a3\n'); g(main, 'commit', '-qam', 'later edit');
  info = await hg.inspect(config, { ...task, worktree: { path: plan.path } });
  assert.equal(info.merged, false, '判不出时按未合入');
  const fresh = { repo: 'sp', slug: 'ff', branch: 'claude/ff' };
  const p2 = await hg.planCreate(config, fresh); await hg.create(p2);
  info = await hg.inspect(config, { ...fresh, worktree: { path: p2.path } });
  assert.equal(info.mergedBy, 'ancestor');
});

// ---- 第三阶段：派工确认、自动续跑确认、Codex / Antigravity 回合结束监听、统筹 Hark 账号额度 ----
test('hub_run start：派一轮前弹确认卡片（执行者、任务、worktree、是否续跑、提示开头 300 字，不含代理凭据）；拒绝 → 回合「已拒绝」、不运行、worktree 保留', async t => {
  const claude = fakeClaude();
  let answer = false;
  const { call, store, confirms } = setup2(t, { claude, confirmAnswer: (dialog, opts) => opts.kind !== 'hub_run' || answer });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-r');
  const long = '实现开局缺口。' + '细节'.repeat(400);
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: long }), /已拒绝/);
  const card = confirms.at(-1);
  assert.equal(card.kind, 'hub_run'); assert.equal(card.trust, true, '吃信任期');
  const d = card.dialog.detail;
  assert.match(card.dialog.message, /Claude Code/);
  assert.match(d, /执行者：Claude Code/); assert.match(d, new RegExp(task.id)); assert.match(d, /worktree：feat-r（分支 claude\/feat-r）/);
  assert.match(d, /续跑：否（新会话）/); assert.match(d, /共 \d+ 字，前 300 字/);
  assert.ok(d.length < long.length, '只放开头摘要');
  assert.doesNotMatch(d, /HTTPS_PROXY|settings\.json|harktabs_vm/);
  assert.equal(claude.starts.length, 0, '拒绝了就不运行');
  let cur = store.get(task.id);
  assert.equal(cur.state, 'PREPARED', '状态不变'); assert.equal(cur.run.status, 'rejected'); assert.equal(cur.runs.at(-1).outcome, 'rejected');
  assert.equal(cur.worktree.path, '/wt/feat-r', 'worktree 保留'); assert.equal((cur.packets || []).length, 0, '没发出去就不存派工单');
  assert.ok(store.readAudit('hub').some(e => e.action === 'run_rejected'));
  const board = parse(await call('normal', 'board'));
  assert.equal(board.tasks[0].run.status, 'rejected');
  // 敏感提示在弹卡片之前就拒绝（卡片里不会出现）
  const n = confirms.length;
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: 'see Docs/blank.txt' }), /不能发给执行者/);
  assert.equal(confirms.length, n);
  answer = true;
  await call('hub', 'run_start', { id: task.id, prompt: '做吧' });
  assert.equal(claude.starts.length, 1);
});

test('hub_run start 续跑：卡片写明 --resume 和会话 ID', async t => {
  const claude = fakeClaude();
  const { call, store, confirms, runner } = setup2(t, { claude });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-s');
  await call('hub', 'run_start', { id: task.id, prompt: '第一轮' });
  claude.polls.push(done('ok'));
  await runner.tick();
  await call('hub', 'run_start', { id: task.id, prompt: '继续', resume: true });
  assert.match(confirms.at(-1).dialog.detail, new RegExp(`续跑：是（claude -p --resume ${SID}）`));
  assert.equal(store.get(task.id).run.type, 'resume');
});

// 可控的确认卡片：autoConfirm 返回挂起的 promise，测试里手动回答
function manualConfirm() {
  const m = { offers: [], valid: true };
  m.autoConfirm = async ({ keyId, keyFp, kind, dialog, ttlMs }) => {
    if (!m.valid) return null;
    let resolve; const promise = new Promise(r => { resolve = r; });
    const o = { id: 'card' + (m.offers.length + 1), keyId, keyFp, kind, dialog, ttlMs, resolve, promise, cancel: () => resolve(null) };
    m.offers.push(o);
    return { id: o.id, promise, cancel: o.cancel };
  };
  return m;
}
const flush = () => new Promise(r => setImmediate(r));

test('自动续跑（Claude）：信任期外放卡片等批准，期间「待确认」、不算失败次数；批准后 --resume；卡片放在持有协调者锁的统筹密钥上', async t => {
  const claude = fakeClaude();
  const m = manualConfirm();
  const { call, store, runner, tick, now } = setup2(t, { claude, autoConfirm: m.autoConfirm });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-p');
  await call('hub', 'run_start', { id: task.id, prompt: '原派工单' });
  claude.polls.push(done('limited', { resetAt: now() + 60000, reason: 'limit' }));
  await runner.tick();
  tick(61000);
  for (let i = 0; i < 3; i++) { await runner.tick(); tick(1000); }
  assert.equal(m.offers.length, 1, '只放一张卡片，等回答时不重复放');
  assert.equal(m.offers[0].keyId, 'hub'); assert.equal(m.offers[0].keyFp, 'fp-hub'); assert.equal(m.offers[0].kind, 'hub_run');
  assert.equal(m.offers[0].ttlMs, 30 * 60000);
  assert.match(m.offers[0].dialog.message, /自动续跑/); assert.match(m.offers[0].dialog.detail, new RegExp(`--resume ${SID}`));
  let cur = store.get(task.id);
  assert.equal(cur.state, 'QUOTA_INTERRUPTED'); assert.equal(cur.quota.resumeAttempts || 0, 0, '等确认不算续跑次数');
  assert.equal(claude.starts.length, 1);
  const board = parse(await call('normal', 'board'));
  assert.equal(board.tasks[0].confirm.text, '待确认'); assert.equal(board.tasks[0].confirm.mode, 'resume');
  m.offers[0].resolve({ choice: 1, via: 'pc' });
  await flush();
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.equal(claude.starts.at(-1).resumeSessionId, SID);
  assert.equal(cur.quota.resumeAttempts, 1); assert.equal(cur.pendingConfirm, undefined);
  assert.equal(parse(await call('normal', 'board')).tasks[0].confirm, null);
});

test('自动续跑：卡片没人回答就重新放；被拒绝 → 回合「已拒绝」、任务受阻、不运行、worktree 保留；没有有效统筹密钥 → 保持待确认', async t => {
  const claude = fakeClaude();
  const m = manualConfirm();
  const { call, store, runner, tick, now, keys } = setup2(t, { claude, autoConfirm: m.autoConfirm });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-q');
  await call('hub', 'run_start', { id: task.id, prompt: '原派工单' });
  claude.polls.push(done('limited', { resetAt: now() + 60000, reason: 'limit' }));
  await runner.tick();
  tick(61000);
  await runner.tick();
  m.offers[0].resolve(null); // 到时没人回答
  await flush();
  await runner.tick();
  assert.equal(m.offers.length, 2, '重新放一张');
  assert.equal(store.get(task.id).state, 'QUOTA_INTERRUPTED');
  m.offers[1].resolve({ choice: 0, via: 'phone' });
  await flush();
  await runner.tick();
  const cur = store.get(task.id);
  assert.equal(cur.state, 'BLOCKED'); assert.match(cur.note, /自动续跑被拒绝/);
  assert.equal(cur.run.status, 'rejected'); assert.equal(cur.runs.at(-1).outcome, 'rejected');
  assert.equal(cur.worktree.path, '/wt/feat-q'); assert.equal(claude.starts.length, 1, '没有运行');
  assert.ok(store.readAudit('harktabs-auto').some(e => e.action === 'run_rejected' && e.auto));
  // 另一条：统筹密钥失效 → 放不了卡片，保持「待确认」并说明原因
  m.valid = false;
  const t2 = await setup2Ready(call, 'feat-q2');
  await call('hub', 'run_start', { id: t2.id, prompt: 'x' });
  claude.polls.push(done('limited', { resetAt: now() + 60000, reason: 'limit' }));
  await runner.tick();
  tick(61000);
  await runner.tick(); await runner.tick();
  const c2 = store.get(t2.id);
  assert.equal(c2.state, 'QUOTA_INTERRUPTED'); assert.match(c2.pendingConfirm.reason, /没有有效的统筹密钥/);
  assert.equal(c2.quota.resumeAttempts || 0, 0);
  void keys;
});

test('自动续跑确认与 ApprovalHub 同一套信任期：信任期内自动放行，到期后放卡片', async t => {
  const claude = fakeClaude();
  const hubCards = new ApprovalHub();
  const autoConfirm = async ({ kind, dialog, ttlMs }) => hubCards.offer({ accountId: 'acc1', kind, dialog, ttlMs, trust: true });
  const { call, store, runner, tick, now } = setup2(t, { claude, autoConfirm });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-t');
  await call('hub', 'run_start', { id: task.id, prompt: '原派工单' });
  hubCards.setTrust('acc1', 15 * 60000);
  claude.polls.push(done('limited', { resetAt: now() + 60000, reason: 'limit' }));
  await runner.tick();
  tick(61000);
  await runner.tick();
  assert.equal(store.get(task.id).state, 'RUNNING', '信任期内自动放行');
  assert.equal(hubCards.list().length, 0);
  hubCards.cancelTrust('acc1');
  claude.polls.push(done('limited', { resetAt: now() + 60000, reason: 'limit' }));
  await runner.tick();
  tick(61000);
  await runner.tick();
  assert.equal(hubCards.list('acc1').length, 1, '信任期外放卡片');
  assert.equal(hubCards.list('acc1')[0].kind, 'hub_run');
  assert.equal(hubCards.list('acc1')[0].noTrust, undefined, '这张卡片可以开信任');
  hubCards.answer(hubCards.list('acc1')[0].id, 1, 'pc');
  await flush();
  await runner.tick();
  assert.equal(store.get(task.id).state, 'RUNNING');
});

test('续不上原会话改新会话 + 交接：同样先确认；信任期外留在「换执行者」等批准', async t => {
  const claude = fakeClaude();
  const m = manualConfirm();
  const { call, store, runner } = setup2(t, { claude, autoConfirm: m.autoConfirm });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-h');
  await call('hub', 'run_start', { id: task.id, prompt: '原派工单：做 H' });
  claude.polls.push(done('ok'));
  await runner.tick();
  await call('hub', 'run_start', { id: task.id, prompt: '继续', resume: true });
  claude.polls.push(done('error', { resumeGone: true, reason: 'No conversation found' }));
  await runner.tick();
  let cur = store.get(task.id);
  assert.equal(cur.state, 'HANDOFF'); assert.ok(cur.pendingConfirm);
  assert.match(m.offers[0].dialog.detail, /续跑：否（新会话 \+ 交接摘要/);
  m.offers[0].resolve({ choice: 1 });
  await flush();
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.match(claude.starts.at(-1).prompt, /\[交接摘要\][\s\S]*原派工单：做 H/);
  assert.equal(cur.quota.autoHandoff, false);
});

test('Codex 回合结束监听：完成 → 回合结束；codexErrorInfo=usageLimitExceeded → 限额中断 + 按「Try again at」记重置时间；漏掉事件时按回合列表补判', async t => {
  const sent = [], listeners = {};
  let turns = [];
  const agents = {
    send: async (kind, args) => { sent.push({ kind, ...args }); return { ok: true, result: { id: args.id || 'thread-9', turnId: 'turn-' + sent.length } }; },
    observe: (kind, fn) => { listeners[kind] = fn; return true; },
    open: async () => ({ ok: true, result: { turns } })
  };
  const { call, store, runner, tick, now } = setup2(t, { agents, readings: async () => ({ items: [{ label: '5 小时', left: 80, resetsAt: 0 }], updatedAt: 0 }) });
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: 'cx', slug: 'cx-e', executor: 'codex' }));
  await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
  await call('hub', 'worktree_create', { id: task.id });
  for (const state of ['DISPATCHED', 'RUNNING']) await call('hub', 'task_update', { id: task.id, changes: { state } });
  await call('hub', 'quota_interrupt', { id: task.id, sessionId: 'thread-1', resetAt: 0 });
  await runner.tick();
  let cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING'); assert.equal(cur.run.executor, 'codex'); assert.equal(cur.run.turnId, 'turn-1');
  assert.equal(typeof listeners.codex, 'function', '挂上了回合监听');
  await runner.onAgentEvent({ kind: 'codex', type: 'turn.completed', threadId: 'thread-1', turnId: 'turn-other', data: { status: 'completed' } });
  assert.equal(store.get(task.id).state, 'RUNNING', '别的回合不算');
  await runner.onAgentEvent({ kind: 'codex', type: 'turn.completed', threadId: 'thread-1', turnId: 'turn-1', data: { status: 'completed' } });
  cur = store.get(task.id);
  assert.equal(cur.state, 'TURN_ENDED'); assert.equal(cur.session.lastTurn.id, 'turn-1'); assert.equal(cur.runs.at(-1).outcome, 'ok');
  // 再派一轮（别处派的，只用 task_update 记会话）：中途撞限额
  await call('hub', 'task_update', { id: task.id, changes: { state: 'RUNNING' } });
  const d = new Date(now()); d.setHours(15, 45, 0, 0); if (d.getTime() <= now()) d.setDate(d.getDate() + 1);
  await runner.onAgentEvent({ kind: 'codex', type: 'turn.completed', threadId: 'thread-1', turnId: 'turn-x',
    data: { status: 'failed', errorInfo: 'usageLimitExceeded', error: 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 3:45 PM.' } });
  cur = store.get(task.id);
  assert.equal(cur.state, 'QUOTA_INTERRUPTED'); assert.equal(cur.quota.resetAt, d.getTime()); assert.equal(cur.quota.sessionId, 'thread-1');
  assert.equal(store.limits().codex.limitedUntil, d.getTime()); assert.equal(store.limits().codex.source, 'codex-turn');
  // 漏掉事件：到点续跑后，定时查回合列表发现已结束
  tick(d.getTime() - now() + 1000);
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'RUNNING');
  const turnId = cur.run.turnId;
  turns = [{ id: turnId, status: 'failed', error: 'stream disconnected', errorInfo: 'responseStreamDisconnected' }];
  tick(121000);
  await runner.tick();
  cur = store.get(task.id);
  assert.equal(cur.state, 'BLOCKED'); assert.match(cur.note, /stream disconnected/);
});

test('Antigravity 回合撞限额：按报错文字识别，重置时间取这时读到的额度（用完的那个模型）', async t => {
  const listeners = {};
  let left = 80;
  const agents = { send: async (kind, args) => ({ ok: true, result: { id: args.id || 's-2', turnId: 'agy-t1' } }), observe: (k, fn) => { listeners[k] = fn; return true; } };
  const { call, store, runner, now } = setup2(t, { agents, readings: async () => ({ items: [{ label: 'Gemini 3 Pro', left, resetsAt: Math.floor((now() + 7200000) / 1000) }], updatedAt: 0 }) });
  await call('hub', 'lock', { op: 'acquire' });
  const task = parse(await call('hub', 'task_create', { title: 'g', slug: 'agy-e', executor: 'agy' }));
  await call('hub', 'task_update', { id: task.id, changes: { state: 'ROUTED' } });
  await call('hub', 'worktree_create', { id: task.id });
  for (const state of ['DISPATCHED', 'RUNNING']) await call('hub', 'task_update', { id: task.id, changes: { state, session: { kind: 'agy', id: 's-1' } } });
  left = 0;
  await runner.onAgentEvent({ kind: 'agy', type: 'turn.completed', threadId: 's-1', turnId: 'x', data: { status: 'failed', error: 'Antigravity 报错：RESOURCE_EXHAUSTED: quota exceeded for model' } });
  const cur = store.get(task.id);
  assert.equal(cur.state, 'QUOTA_INTERRUPTED');
  assert.equal(cur.quota.resetAt, Math.floor((now() + 7200000) / 1000) * 1000);
  assert.equal(store.limits().agy.source, 'agy-turn');
  void listeners;
});

test('统筹 Hark 账号额度：能读到就显示；低于门槛不接新统筹工作（进行中的步骤照常）；读不到「未知」不阻塞', async t => {
  const claude = fakeClaude();
  let q = null;
  const { call, store } = setup2(t, { claude, harkQuota: id => (id === 'acc1' ? q : null) });
  await call('hub', 'lock', { op: 'acquire' });
  let board = parse(await call('normal', 'board'));
  assert.equal(board.quota.hark.known, false); assert.equal(board.quota.hark.accepting, true);
  const task = await setup2Ready(call, 'feat-k');
  const at = Date.UTC(2026, 10, 20, 13, 0);
  q = { dailyLimit: 1000, dailyUsed: 950, dailyResetsAt: at + 3600000, poolLimit: 10000, poolUsed: 1000, poolResetsAt: at + 86400000 * 10, at: at - 60000 };
  board = parse(await call('normal', 'board'));
  assert.equal(board.quota.hark.remainingPct, 5); assert.equal(board.quota.hark.dailyPct, 5); assert.equal(board.quota.hark.poolPct, 90);
  assert.equal(board.quota.hark.accepting, false);
  await assert.rejects(call('hub', 'task_create', { title: 'n', slug: 'new-one', executor: 'claude' }), /做完当前步骤即停/);
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: 'x' }), /统筹 Hark 账号额度/);
  assert.equal(claude.starts.length, 0);
  // 进行中的步骤照常
  await call('hub', 'task_update', { id: task.id, changes: { note: '收尾' } });
  await call('hub', 'commit', { id: task.id, message: 'x' }).catch(e => assert.doesNotMatch(e.message, /Hark 账号额度/));
  // 读数过期 → 未知，不阻塞
  q = { ...q, at: at - 7 * 3600000 };
  board = parse(await call('normal', 'board'));
  assert.equal(board.quota.hark.known, false); assert.match(board.quota.hark.status, /过期/);
  await call('hub', 'task_create', { title: 'n', slug: 'new-two', executor: 'claude' });
  assert.ok(store.readAudit('hub').some(e => e.action === 'task_create' && e.ok === false && /Hark 账号额度/.test(e.error)));
});

// ---- 出口 IP 检查 ----
// 假执行器加 checkEgress：按现在的配置（允许列表）判定观测到的 IP
function egressClaude(obs) {
  const f = fakeClaude();
  const C = require('../hub-claude');
  f.obs = obs; f.checks = 0;
  f.checkEgress = async config => {
    f.checks++;
    const cl = config?.executors?.claude || {};
    const testCfg = { ...config, executors: { ...config?.executors, claude: { ...cl, user: cl.user || 'vmuser', host: cl.host || '172.20.0.10' } } };
    return C.egressVerdict(C.settings(testCfg), f.obs, 1000);
  };
  const start = f.start;
  f.start = async (config, opts) => { f.egressSeen = opts.egress; return start(config, opts); };
  return f;
}
test('出口 IP：列表为空 → 卡片「确认并记住此 IP」（信任期不放行），记住后本回合不运行；再派就带着 IP 进确认卡片', async t => {
  const claude = egressClaude({ r: 'ok', ip: '203.0.113.7', country: 'US' });
  const { call, store, confirms } = setup2(t, { claude });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-eg');
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: '做事' }), /已记住出口 IP 203\.0\.113\.7（US）。这一回合没有运行/);
  const card = confirms.at(-1);
  assert.equal(card.kind, 'hub_egress'); assert.equal(card.trust, false, '记 IP 每次都要人点');
  assert.deepEqual(card.dialog.buttons, ['拒绝', '确认并记住此 IP']);
  assert.match(card.dialog.detail, /203\.0\.113\.7（国家 \/ 地区：US）/);
  assert.equal(claude.starts.length, 0);
  assert.deepEqual(store.config().executors.claude.expectedEgressIps, ['203.0.113.7']);
  assert.equal(store.get(task.id).egress, undefined, '记住后清掉任务上的提示');
  const running = parse(await call('hub', 'run_start', { id: task.id, prompt: '做事' }));
  assert.equal(running.state, 'RUNNING');
  const run = confirms.at(-1);
  assert.equal(run.kind, 'hub_run'); assert.match(run.dialog.detail, /出口 IP：203\.0\.113\.7（US），在允许列表里/);
  assert.equal(claude.egressSeen.status, 'allowed', '查过的结果交给执行器，免得再查一次');
  assert.ok(store.readAudit('hub').some(e => e.action === 'egress_remember' && e.ok && e.ip === '203.0.113.7'));
});
test('出口 IP：拒绝记住 → 不运行、不改配置；不在列表 / 代理不通 → 拒绝，看板显示观测到的 IP', async t => {
  const claude = egressClaude({ r: 'ok', ip: '203.0.113.7', country: 'US' });
  let answer = true;
  const { call, store, confirms } = setup2(t, { claude, confirmAnswer: (d, o) => typeof answer === 'function' ? answer(d, o) : answer });
  await call('hub', 'lock', { op: 'acquire' });
  const task = await setup2Ready(call, 'feat-eg2');
  answer = d => d.buttons[1] !== '确认并记住此 IP';
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: '做事' }), /没有记住出口 IP 203\.0\.113\.7/);
  assert.deepEqual(store.config().executors.claude.expectedEgressIps, []);
  assert.equal(store.get(task.id).egress.status, 'empty');
  store.rememberEgressIp('192.0.2.1');
  claude.obs = { r: 'ok', ip: '198.51.100.9', country: 'CN' };
  const before = confirms.length;
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: '做事' }), /198\.51\.100\.9（CN） 不在允许列表/);
  assert.equal(confirms.length, before, '不在列表直接拒绝，不弹派工卡片');
  let board = parse(await call('normal', 'board'));
  const row = board.tasks.find(x => x.id === task.id);
  assert.equal(row.egress.status, 'unlisted'); assert.equal(row.egress.ip, '198.51.100.9'); assert.equal(row.egress.country, 'CN');
  claude.obs = { r: 'fetch-failed', code: '7' };
  await assert.rejects(call('hub', 'run_start', { id: task.id, prompt: '做事' }), /不回落直连/);
  assert.equal(claude.starts.length, 0);
  board = parse(await call('normal', 'board'));
  assert.equal(board.tasks.find(x => x.id === task.id).egress.status, 'failed');
});
test('出口 IP：rememberEgressIp 只改允许列表，其它配置原样保留；不是 IP 就拒绝', t => {
  const store = createHubStore({ userData: tmp(t, 'hub-eg-') });
  const c0 = store.config();
  assert.deepEqual(store.rememberEgressIp(' 203.0.113.7 '), ['203.0.113.7']);
  assert.deepEqual(store.rememberEgressIp('203.0.113.7'), ['203.0.113.7'], '不重复');
  assert.deepEqual(store.rememberEgressIp('2001:DB8::1'), ['203.0.113.7', '2001:db8::1']);
  assert.throws(() => store.rememberEgressIp('not-an-ip'), /不是有效的 IP/);
  const c1 = store.config();
  assert.equal(c1.executors.claude.host, c0.executors.claude.host); assert.deepEqual(c1.repos, c0.repos);
});
