'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../hub-quota');

const NOW = 1_800_000_000_000;
const table = Q.defaultTable();
const fresh = pct => ({ remainingPct: pct, at: NOW - 60000 });
const hist = (agent, kind, ...pcts) => pcts.map(usedPct => ({ agent, kind, size: 'S', usedPct }));

test('默认表：门槛 20%、余量 5%，各订阅窗口折合额度留空待实测校准', () => {
  assert.equal(table.defaultThresholdPct, 20);
  assert.equal(table.safetyMarginPct, 5);
  for (const a of Object.values(table.agents)) assert.equal(a.windowTokens, null);
  assert.equal(table.agents.claude.remaining, 'rate-limit');
});

test('估算：同类历史 ≥3 条取中位数（可信），否则规模先验（不可信）', () => {
  const h = hist('codex', 'refactor', 4, 6, 30);
  assert.deepEqual(Q.estimate({ agent: 'codex', kind: 'refactor' }, h, table), { pct: 6, confident: true, source: '同类历史 3 条的中位数' });
  const few = Q.estimate({ agent: 'codex', kind: 'refactor', size: 'M' }, h.slice(0, 1), table);
  assert.equal(few.confident, false); assert.equal(few.pct, 15);
  assert.equal(Q.estimate({ agent: 'claude', size: 'L' }, h, table).pct, 35);
  assert.equal(Q.estimate({ agent: 'claude' }, [], table).pct, null);
});

test('派工判定：估算可信时 预计+余量 ≤ 剩余 即可派，小任务低于 20% 也能派', () => {
  const small = { pct: 6, confident: true };
  assert.equal(Q.decide({ agent: 'codex', reading: fresh(12), estimate: small }, table, NOW).ok, true);
  const tight = Q.decide({ agent: 'codex', reading: fresh(10), estimate: small }, table, NOW);
  assert.equal(tight.ok, false); assert.equal(tight.rule, 'estimate'); assert.equal(tight.needPct, 11);
});

test('派工判定：估不准时按默认门槛 20%', () => {
  const unsure = { pct: 5, confident: false };
  assert.equal(Q.decide({ agent: 'agy', reading: fresh(19), estimate: unsure }, table, NOW).ok, false);
  const ok = Q.decide({ agent: 'agy', reading: fresh(20), estimate: unsure }, table, NOW);
  assert.equal(ok.ok, true); assert.equal(ok.rule, 'threshold');
});

test('派工判定：读数过期 / 撞过限额 / Claude 没有读数靠限流识别', () => {
  const est = { pct: 5, confident: true };
  assert.equal(Q.decide({ agent: 'codex', reading: { remainingPct: 90, at: NOW - 3600000 }, estimate: est }, table, NOW).ok, false);
  assert.equal(Q.decide({ agent: 'codex', reading: { ...fresh(90), limitedUntil: NOW + 600000 }, estimate: est }, table, NOW).rule, 'limited');
  const claude = Q.decide({ agent: 'claude', reading: {}, estimate: est }, table, NOW);
  assert.equal(claude.ok, true); assert.equal(claude.rule, 'unknown');
  assert.equal(Q.decide({ agent: 'claude', reading: { limitedUntil: NOW + 1 }, estimate: est }, table, NOW).ok, false);
  assert.equal(Q.decide({ agent: 'nobody', reading: fresh(90), estimate: est }, table, NOW).ok, false);
});

test('限额中断：记下会话、worktree、最后回合，保留未提交改动；恢复后续原会话或新会话+交接摘要', () => {
  const task = { id: 'SP-20261120-01', executor: 'claude', state: 'RUNNING', worktree: { path: 'E:\\wt\\a' },
    session: { kind: 'claude', id: 'sess-1', lastTurn: { id: 't9', endedAt: NOW - 1000 } } };
  const rec = Q.interruptRecord(task, { resetAt: NOW + 3600000, at: NOW });
  assert.equal(rec.sessionId, 'sess-1'); assert.equal(rec.worktree, 'E:\\wt\\a'); assert.equal(rec.keepUncommitted, true);
  assert.equal(rec.lastTurn.id, 't9'); assert.equal(rec.previousState, 'RUNNING');
  const waiting = { ...task, state: 'QUOTA_INTERRUPTED', quota: rec };
  assert.equal(Q.resumePlan(waiting, {}, table, NOW).ready, false);
  const plan = Q.resumePlan(waiting, {}, table, NOW + 3600001);
  assert.equal(plan.ready, true); assert.equal(plan.mode, 'resume'); assert.match(plan.how, /claude -p --resume sess-1/);
  const noSession = { ...waiting, quota: { ...rec, sessionId: '' } };
  assert.equal(Q.resumePlan(noSession, {}, table, NOW + 3600001).mode, 'new-with-handoff');
  const codex = { ...waiting, executor: 'codex', quota: { ...rec, sessionKind: 'codex', resetAt: 0 } };
  assert.equal(Q.resumePlan(codex, fresh(5), table, NOW).ready, false, 'Codex 剩余低于门槛还不续');
  assert.equal(Q.resumePlan(codex, fresh(50), table, NOW).mode, 'resume');
  assert.equal(Q.resumePlan(task, {}, table, NOW).ready, false);
});

test('用量记录校验', () => {
  assert.equal(Q.normalizeUsage({ agent: 'codex', usedPct: 7.5, kind: 'k' }, NOW).usedPct, 7.5);
  assert.throws(() => Q.normalizeUsage({ agent: 'codex', usedPct: -1 }), /百分比/);
  assert.throws(() => Q.normalizeUsage({ agent: 'codex', usedPct: 120 }), /百分比/);
  assert.throws(() => Q.normalizeUsage({ agent: 'x', usedPct: 1 }), /执行者/);
});

test('额度读数：Codex 取 5 小时窗口（每周用完记限额），Antigravity 按模型取、没给模型取最少的', () => {
  const codex = { plan: 'plus', items: [{ label: '5 小时', left: 42, resetsAt: 1_800_003_600 }, { label: '每周', left: 0, resetsAt: 1_800_100_000 }], updatedAt: 1_800_000_000 };
  const r = Q.readingFrom('codex', codex, { now: NOW });
  assert.equal(r.remainingPct, 42); assert.equal(r.resetAt, 1_800_003_600_000); assert.equal(r.at, NOW); assert.equal(r.source, 'auto');
  assert.equal(r.weeklyPct, 0); assert.equal(r.limitedUntil, 1_800_100_000_000);
  const agy = { items: [{ label: 'Gemini 3 Pro', left: 70, resetsAt: 1_800_001_000 }, { label: 'Claude Opus 5.5', left: 15, resetsAt: 1_800_002_000 }], updatedAt: 1_800_000_000 };
  assert.equal(Q.readingFrom('agy', agy, { model: 'gemini 3 pro', now: NOW }).remainingPct, 70);
  const low = Q.readingFrom('agy', agy, { now: NOW });
  assert.equal(low.remainingPct, 15); assert.match(low.label, /剩余最少/);
  assert.equal(Q.readingFrom('codex', { items: [] }), null);
  assert.equal(Q.readingFrom('claude', codex), null);
});

test('合并读数：自动优先，读不到用手动值，都没有标「未知」；撞限额记录叠加', () => {
  const auto = { remainingPct: 30, at: NOW, source: 'auto' };
  assert.equal(Q.mergeReading({ auto, manualPct: 90, now: NOW }).remainingPct, 30);
  const manual = Q.mergeReading({ auto: null, autoError: 'Codex 没启动', manualPct: 55, now: NOW });
  assert.equal(manual.source, 'manual'); assert.equal(manual.remainingPct, 55); assert.match(manual.status, /手动.*Codex 没启动/);
  const none = Q.mergeReading({ now: NOW });
  assert.equal(none.known, false); assert.match(none.status, /^未知/);
  assert.equal(Q.decide({ agent: 'codex', reading: none, estimate: { pct: 5, confident: true } }, table, NOW).rule, 'unknown');
  const limited = Q.mergeReading({ auto, limit: { limitedUntil: NOW + 60000, reason: '5h' }, now: NOW });
  assert.equal(limited.limitedUntil, NOW + 60000);
  assert.equal(Q.decide({ agent: 'codex', reading: limited, estimate: { pct: 5, confident: true } }, table, NOW).rule, 'limited');
  assert.equal(Q.mergeReading({ auto, limit: { limitedUntil: NOW - 1 }, now: NOW }).limitedUntil, undefined);
});

test('续跑：不知道重置时间也没有读数时至少等一段再试', () => {
  const task = { executor: 'claude', state: 'QUOTA_INTERRUPTED', quota: { interruptedAt: NOW, resetAt: 0, sessionId: 's', sessionKind: 'claude' } };
  const wait = Q.resumePlan(task, {}, table, NOW + 60000);
  assert.equal(wait.ready, false); assert.equal(wait.wakeAt, NOW + 60 * 60000);
  assert.equal(Q.resumePlan(task, {}, table, NOW + 61 * 60000).ready, true);
  assert.equal(table.autoResume, true);
});

test('统筹 Hark 账号额度：取日额度 / 额度池里剩得少的；日额度过了重置按满；过期或没有上限 → 未知（不阻塞）', () => {
  const r = Q.harkReading({ dailyLimit: 200, dailyUsed: 170, dailyResetsAt: new Date(NOW + 3600000).toISOString(), poolLimit: 1000, poolUsed: 500, poolResetsAt: NOW + 864e5, at: NOW - 60000 }, { now: NOW });
  assert.equal(r.known, true); assert.equal(r.remainingPct, 15); assert.equal(r.dailyPct, 15); assert.equal(r.poolPct, 50); assert.equal(r.resetAt, NOW + 3600000);
  assert.equal(Q.harkGate(r, table).ok, false); assert.match(Q.harkGate(r, table).reason, /做完当前步骤即停/);
  const reset = Q.harkReading({ dailyLimit: 200, dailyUsed: 200, dailyResetsAt: NOW - 1000, at: NOW - 60000 }, { now: NOW });
  assert.equal(reset.remainingPct, 100);
  assert.equal(Q.harkReading(null).known, false);
  assert.equal(Q.harkReading({ dailyLimit: 200, dailyUsed: 1, at: NOW - 7 * 3600000 }, { now: NOW }).known, false);
  assert.equal(Q.harkReading({ at: NOW }, { now: NOW }).known, false);
  assert.equal(Q.harkGate({ known: false }, table).ok, true);
  assert.equal(Q.harkGate({ known: true, remainingPct: 20 }, table).ok, true);
  assert.equal(table.harkThresholdPct, 20); assert.equal(table.autoConfirmTtlMin, 30);
});

test('Codex「Try again at」：同一天只有钟点（过了就是明天），跨天带日期；本机时区', () => {
  const now = new Date(2026, 10, 21, 10, 0).getTime();
  assert.equal(Q.parseTryAgainAt('You’ve hit your usage limit. Try again at 3:45 PM.', { now }), new Date(2026, 10, 21, 15, 45).getTime());
  assert.equal(Q.parseTryAgainAt('… or try again at 9:05 AM.', { now }), new Date(2026, 10, 22, 9, 5).getTime());
  assert.equal(Q.parseTryAgainAt('Try again at Nov 23rd, 2026 12:30 AM.', { now }), new Date(2026, 10, 23, 0, 30).getTime());
  assert.equal(Q.parseTryAgainAt('Try again later.', { now }), 0);
});

test('Codex / Antigravity 撞限额识别：Codex 认 codexErrorInfo=usageLimitExceeded（没有类别时按文字）；rateLimitExceeded 等不算；没时间用读数，再没有按 60 分钟估', () => {
  const now = new Date(2026, 10, 21, 10, 0).getTime();
  let r = Q.agentLimit('codex', { status: 'failed', errorInfo: 'usageLimitExceeded', error: 'You’ve hit your usage limit. Try again at 3:45 PM.' }, { now });
  assert.equal(r.limited, true); assert.equal(r.estimated, false); assert.equal(r.resetAt, new Date(2026, 10, 21, 15, 45).getTime());
  assert.equal(Q.agentLimit('codex', { status: 'failed', errorInfo: 'rateLimitExceeded', error: 'rate limit' }, { now }).limited, false);
  assert.equal(Q.agentLimit('codex', { status: 'completed' }, { now }).limited, false);
  r = Q.agentLimit('codex', { status: 'failed', error: 'You’ve hit your usage limit. Try again later.' }, { now, reading: { remainingPct: 0, resetAt: now + 5000 } });
  assert.equal(r.limited, true); assert.equal(r.resetAt, now + 5000);
  r = Q.agentLimit('codex', { status: 'failed', errorInfo: { usageLimitExceeded: {} }, error: '' }, { now });
  assert.equal(r.limited, true); assert.equal(r.estimated, true); assert.equal(r.resetAt, now + 3600000);
  assert.equal(Q.agentLimit('agy', { status: 'failed', error: 'Antigravity 报错：RESOURCE_EXHAUSTED' }, { now, reading: { limitedUntil: now + 9000 } }).resetAt, now + 9000);
  assert.equal(Q.agentLimit('agy', { status: 'failed', error: 'trajectory not found' }, { now }).limited, false);
  assert.equal(Q.agentLimit('zcode', { status: 'failed', error: 'quota exceeded' }, { now }).limited, false);
});
