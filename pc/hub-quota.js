'use strict';
// 本地统筹中心 · 额度派工规则（2026-11-20 用户定）
//  派工前先估算任务消耗（任务规模 + 同类历史任务的实际用量），对照该执行 Agent 5 小时窗口剩余：
//    估算可信：预计消耗 + 安全余量 ≤ 剩余 → 可派（小任务剩余低于 20% 也能派）
//    估算不可信（没有足够同类历史）：剩余 ≥ 默认门槛 20% 才派
//  中途撞限额：Agent 终止，任务标「限额中断」，记下会话 ID、worktree、最后回合，保留 worktree 里未提交的改动；
//    限额恢复后续跑：有会话 ID 就续原会话（Claude --resume、Codex 续同一 thread），续不上则新会话 + 交接摘要。
// 所有数值都是「占该 Agent 5 小时窗口的百分比」。各订阅窗口的折合额度（tokens）先留空：
//  社区估计只作初值、放在可配置表里，跑起来后用实测用量（usage.jsonl）校准。这里不内置任何未经核实的数字。
// 统筹用的 Hark 账号额度另算（harkReading / harkGate）：读得到就显示，低于门槛时做完当前步骤即停、不接新统筹工作；读不到标「未知」不阻塞。

const SIZES = Object.freeze(['S', 'M', 'L', 'XL']);
const AGENTS = Object.freeze(['claude', 'codex', 'agy', 'zcode']);

function defaultTable() {
  return {
    version: 1,
    defaultThresholdPct: 20,   // 估算不可信时的默认门槛
    safetyMarginPct: 5,        // 估算可信时额外留的余量
    minHistory: 3,             // 同类历史任务至少几条才算「估算可信」
    staleMs: 15 * 60000,       // 剩余额度读数超过这么久算过期（按未知处理）
    // 限额恢复后自动续跑：HarkTabs 定时检查「限额中断」的任务，到点且额度允许就续原会话（续不上则新会话 + 交接摘要）
    autoResume: true,
    resumeMaxAttempts: 3,      // 自动续跑最多试几次，之后标「受阻」等人处理
    unknownResetWaitMin: 60,   // 撞限额时不知道重置时间、也没有读数：至少等这么久再试
    resumePrompt: '上一回合因为额度限制中断了。请从中断的地方继续这个任务：先查看工作区里已有的未提交改动，不要重做已完成的部分。',
    // 自动续跑前的确认卡片（信任期内自动放行）：多久没人回答就撤下、下次检查时重新放一张（分钟）
    autoConfirmTtlMin: 30,
    // 统筹 Hark 账号自己的额度：日额度 / 额度池里剩得少的那个低于这个百分比 → 不接新统筹工作（建任务、建 worktree、派新回合），
    // 进行中的步骤（轮询、提交、更新、取消、删除）照常；读数超过 harkStaleMin 分钟算「未知」，不阻塞
    harkThresholdPct: 20,
    harkStaleMin: 360,
    // 按规模的先验（占 5 小时窗口 %）。初值，待实测校准
    sizePriorPct: { S: 5, M: 15, L: 35, XL: 60 },
    agents: {
      // remaining：剩余额度从哪里读。codex-limits = codex-bridge 的 5h 额度；agy-user-status = GetUserStatus 各模型剩余比例；
      // rate-limit = 没有官方读数，只靠限流报错识别 + 手动标记（Claude Pro）
      claude: { plan: 'Claude Pro', remaining: 'rate-limit', windowTokens: null, windowSource: '待填：社区估计初值，实测后校准', enabled: true },
      codex: { plan: 'ChatGPT Plus', remaining: 'codex-limits', windowTokens: null, windowSource: '待填：社区估计初值，实测后校准', enabled: true },
      agy: { plan: 'Gemini Pro', remaining: 'agy-user-status', windowTokens: null, windowSource: '待填：社区估计初值，实测后校准', enabled: true },
      zcode: { plan: '', remaining: 'none', windowTokens: null, windowSource: 'ZCode 没有额度读数', enabled: true }
    }
  };
}

const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null; };
const median = xs => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// 一条实际用量：usedPct = 这个任务在该 Agent 窗口里实际用掉的百分比（开工前剩余 − 收工后剩余，跨窗口重置时由调用方折算）；
// tokens 可选（stream-json / 会话日志里的 usage 累计）
function normalizeUsage(e = {}, at = Date.now()) {
  if (!AGENTS.includes(e.agent)) throw Error('执行者只能是 ' + AGENTS.join(' / '));
  const usedPct = Number(e.usedPct);
  if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) throw Error('请填写实际用掉的额度百分比（0–100）');
  return { at, agent: e.agent, taskId: String(e.taskId || '').slice(0, 40), kind: String(e.kind || '').slice(0, 40),
    size: SIZES.includes(e.size) ? e.size : '', usedPct, tokens: num(e.tokens, 0, 1e12) };
}

// 估算：同一 Agent、同一类任务（kind 相同；没有 kind 时按同规模）的历史 ≥ minHistory 条 → 取中位数，可信；
// 否则用规模先验（有少量历史时取二者较大值），不可信
function estimate({ agent, size = '', kind = '' } = {}, history = [], table = defaultTable()) {
  const same = history.filter(h => h.agent === agent && (kind ? h.kind === kind : size && h.size === size)).map(h => h.usedPct).filter(Number.isFinite);
  const prior = table.sizePriorPct?.[size];
  if (same.length >= (table.minHistory || 3)) return { pct: median(same), confident: true, source: `同类历史 ${same.length} 条的中位数` };
  if (same.length) return { pct: Math.max(median(same), prior ?? 0), confident: false, source: `同类历史只有 ${same.length} 条` + (prior !== undefined ? '，与规模先验取大' : '') };
  if (prior !== undefined) return { pct: prior, confident: false, source: `规模 ${size} 的先验（待校准）` };
  return { pct: null, confident: false, source: '没有规模也没有同类历史' };
}

// 剩余额度读数：{ remainingPct, at, limitedUntil }。limitedUntil：撞过限额、在这之前不派（限流识别或手动标记）
// 返回 { ok, rule: 'estimate' | 'threshold' | 'limited' | 'unknown' | 'disabled', needPct, reason }
function decide({ agent, reading = {}, estimate: est = { pct: null, confident: false } } = {}, table = defaultTable(), now = Date.now()) {
  const a = table.agents?.[agent];
  if (!a) return { ok: false, rule: 'disabled', reason: '额度表里没有这个执行者：' + agent };
  if (a.enabled === false) return { ok: false, rule: 'disabled', reason: `${agent} 已在额度表里停用` };
  if (reading.limitedUntil && reading.limitedUntil > now) return { ok: false, rule: 'limited', reason: `撞过限额，约 ${Math.ceil((reading.limitedUntil - now) / 60000)} 分钟后恢复` };
  const fresh = Number.isFinite(reading.remainingPct) && Number.isFinite(reading.at) && now - reading.at <= (table.staleMs || 15 * 60000);
  if (!fresh) {
    // 没有官方读数的（Claude Pro）：只靠限流识别，没撞限额就可以派；其他的读数缺失 / 过期就先刷新再派
    if (a.remaining === 'rate-limit' || a.remaining === 'none') return { ok: true, rule: 'unknown', reason: '没有额度读数，靠限流识别（撞限额会标「限额中断」）' };
    return { ok: false, rule: 'unknown', reason: '额度读数缺失或已过期，请先刷新' };
  }
  const remaining = reading.remainingPct;
  const threshold = table.defaultThresholdPct ?? 20, margin = table.safetyMarginPct ?? 5;
  if (est.confident && Number.isFinite(est.pct)) {
    const need = est.pct + margin;
    return need <= remaining ? { ok: true, rule: 'estimate', needPct: need, reason: `预计 ${est.pct}% + 余量 ${margin}% ≤ 剩余 ${remaining}%` }
      : { ok: false, rule: 'estimate', needPct: need, reason: `预计 ${est.pct}% + 余量 ${margin}% > 剩余 ${remaining}%` };
  }
  return remaining >= threshold ? { ok: true, rule: 'threshold', needPct: threshold, reason: `估算不确定，剩余 ${remaining}% ≥ 默认门槛 ${threshold}%` }
    : { ok: false, rule: 'threshold', needPct: threshold, reason: `估算不确定，剩余 ${remaining}% < 默认门槛 ${threshold}%` };
}

// 中途撞限额：返回写进任务的 quota 记录（任务状态由调用方改成 QUOTA_INTERRUPTED）。worktree 和未提交改动一律保留
function interruptRecord(task, { resetAt = 0, reason = '', at = Date.now() } = {}) {
  return { interruptedAt: at, resetAt: Number(resetAt) || 0, reason: String(reason || '撞到 5 小时限额').slice(0, 300),
    sessionId: task?.session?.id || '', sessionKind: task?.session?.kind || task?.executor || '', lastTurn: task?.session?.lastTurn || null,
    worktree: task?.worktree?.path || '', keepUncommitted: true, previousState: task?.state || '' };
}

// 限额恢复后怎么续跑。ready=false 时 reason 说明还在等什么
function resumePlan(task, reading = {}, table = defaultTable(), now = Date.now()) {
  const q = task?.quota;
  if (task?.state !== 'QUOTA_INTERRUPTED' || !q) return { ready: false, reason: '任务不在「限额中断」' };
  if (q.resetAt && q.resetAt > now) return { ready: false, reason: `限额约 ${Math.ceil((q.resetAt - now) / 60000)} 分钟后恢复`, wakeAt: q.resetAt };
  const d = decide({ agent: task.executor, reading, estimate: { pct: null, confident: false } }, table, now);
  if (!d.ok && d.rule !== 'unknown') return { ready: false, reason: d.reason };
  // 不知道重置时间、也没有额度读数：至少等 unknownResetWaitMin，避免一恢复就又撞限额
  const minWait = (q.interruptedAt || 0) + (table.unknownResetWaitMin ?? 60) * 60000;
  if (!q.resetAt && d.rule === 'unknown' && minWait > now) return { ready: false, reason: `不知道限额何时恢复，约 ${Math.ceil((minWait - now) / 60000)} 分钟后再试`, wakeAt: minWait };
  if (q.sessionId && q.sessionKind === task.executor) {
    const how = task.executor === 'claude' ? `claude -p --resume ${q.sessionId}` : task.executor === 'codex' ? `续 Codex thread ${q.sessionId}` : `续会话 ${q.sessionId}`;
    return { ready: true, mode: 'resume', sessionId: q.sessionId, how, fallback: 'new-with-handoff', reason: d.reason };
  }
  return { ready: true, mode: 'new-with-handoff', sessionId: '', how: '新会话 + 交接摘要（同分支、同 worktree）', reason: d.reason };
}

// ---- 额度读数（从各执行者现成的额度接口来） ----
// localAgents.call(kind, 'quota') 的结果：{ plan, items: [{ label, left(剩余 %), resetsAt(秒) }], updatedAt(秒), stale }
//  codex：取「5 小时」那一项（没有就取第一项）；每周额度用完时记 limitedUntil = 每周重置时间
//  agy：各模型各一项。给了模型名就取名字匹配的那项，否则取剩余最少的那项（保守）
// 返回 { remainingPct, resetAt(毫秒), at(毫秒), source: 'auto', label, stale, weeklyPct?, limitedUntil? }；读不出来返回 null
function readingFrom(agent, q, { model = '', now = Date.now() } = {}) {
  const items = Array.isArray(q?.items) ? q.items.filter(i => Number.isFinite(Number(i?.left))) : [];
  if (!items.length) return null;
  const at = Number(q.updatedAt) > 0 ? Number(q.updatedAt) * 1000 : now;
  const ms = s => Number(s) > 0 ? Number(s) * 1000 : 0;
  if (agent === 'codex') {
    const five = items.find(i => i.label === '5 小时') || items[0];
    const week = items.find(i => i.label === '每周');
    const r = { remainingPct: Number(five.left), resetAt: ms(five.resetsAt), at, source: 'auto', label: five.label, stale: !!q.stale };
    if (week) { r.weeklyPct = Number(week.left); if (r.weeklyPct <= 0 && ms(week.resetsAt) > now) r.limitedUntil = ms(week.resetsAt); }
    return r;
  }
  if (agent === 'agy') {
    const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
    const want = norm(model);
    const hit = want ? items.find(i => norm(i.label) === want) || items.find(i => norm(i.label).includes(want) || want.includes(norm(i.label))) : null;
    const pick = hit || items.reduce((a, b) => (Number(b.left) < Number(a.left) ? b : a));
    return { remainingPct: Number(pick.left), resetAt: ms(pick.resetsAt), at, source: 'auto', label: pick.label + (hit ? '' : '（剩余最少的模型）'), stale: false };
  }
  return null;
}
// 合并：自动读数优先；读不到时用手动传入的值；都没有就是「未知」。limit：撞限额记录 { limitedUntil, reason }
function mergeReading({ auto = null, autoError = '', manualPct, limit = null, now = Date.now() } = {}) {
  let r;
  if (auto && Number.isFinite(auto.remainingPct)) r = { ...auto, known: true, status: auto.stale ? '自动读数（可能不是最新）' : '自动读数' };
  else if (Number.isFinite(manualPct)) r = { remainingPct: Number(manualPct), at: now, source: 'manual', known: true, status: '自动读取失败，用手动传入的值' + (autoError ? `（${autoError}）` : '') };
  else r = { source: 'none', known: false, status: '未知' + (autoError ? `（${autoError}）` : '') };
  if (limit && Number(limit.limitedUntil) > now && !(Number(r.limitedUntil) > Number(limit.limitedUntil))) { r.limitedUntil = Number(limit.limitedUntil); r.limitReason = limit.reason || ''; }
  return r;
}

// ---- 统筹 Hark 账号额度 ----
// q：HarkTabs 额度记录 { dailyLimit, dailyUsed, dailyResetsAt, poolLimit, poolUsed, poolResetsAt, at }（主进程 data.quota[账号]）
// 返回 { known, remainingPct?, dailyPct?, poolPct?, resetAt?, at?, status }；日额度过了重置时间按用量 0 算
function harkReading(q, { now = Date.now(), staleMs = 6 * 3600000 } = {}) {
  if (!q || typeof q !== 'object') return { known: false, status: '未知（还没读到这个账号的额度）' };
  const at = Number(q.at) || 0;
  if (!at || now - at > staleMs) return { known: false, at, status: '未知（额度读数已过期）' };
  const t = v => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0; };
  const pct = (limit, used, resetAt) => {
    const L = Number(limit), U = Number(used);
    if (!Number.isFinite(L) || L <= 0 || !Number.isFinite(U)) return null;
    if (resetAt && resetAt <= now) return 100;
    return Math.max(0, Math.min(100, Math.round((L - U) / L * 100)));
  };
  const dailyReset = t(q.dailyResetsAt), poolReset = t(q.poolResetsAt);
  const dailyPct = pct(q.dailyLimit, q.dailyUsed, dailyReset), poolPct = pct(q.poolLimit, q.poolUsed, poolReset);
  const parts = [dailyPct, poolPct].filter(v => v !== null);
  if (!parts.length) return { known: false, at, status: '未知（额度记录里没有上限）' };
  const remainingPct = Math.min(...parts);
  const resetAt = remainingPct === dailyPct ? dailyReset : poolReset;
  return { known: true, remainingPct, dailyPct, poolPct, resetAt, at, status: `剩余 ${remainingPct}%` + (dailyPct !== null && poolPct !== null ? `（日额度 ${dailyPct}%，额度池 ${poolPct}%）` : '') };
}
// 能不能接新统筹工作：读不到 → 不阻塞
function harkGate(reading, table = defaultTable()) {
  const th = table.harkThresholdPct ?? 20;
  if (!reading?.known) return { ok: true, rule: 'unknown', reason: '统筹 Hark 账号额度未知，不阻塞' };
  return reading.remainingPct >= th ? { ok: true, rule: 'threshold', reason: `统筹 Hark 账号剩余 ${reading.remainingPct}% ≥ ${th}%` }
    : { ok: false, rule: 'threshold', reason: `统筹 Hark 账号额度剩余 ${reading.remainingPct}% < ${th}%：做完当前步骤即停，不接新的统筹工作（建任务、建 worktree、派新回合）` };
}

// ---- Codex / Antigravity 回合中途撞限额识别 ----
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
// Codex 的「Try again at 3:45 PM.」「Try again at Nov 21st, 2026 3:45 PM.」（codex-rs/protocol/src/error.rs format_retry_timestamp：
// 本机时区；同一天只有钟点）。返回毫秒，读不出返回 0
function parseTryAgainAt(text, { now = Date.now() } = {}) {
  const s = String(text || '');
  const full = /try again at\s+([A-Za-z]{3,5})\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(s);
  const hm = (h, ap) => { h = Number(h) % 12; return ap.toUpperCase() === 'PM' ? h + 12 : h; };
  if (full) {
    const mo = MONTHS[full[1].toLowerCase()];
    if (mo === undefined) return 0;
    const t = new Date(Number(full[3]), mo, Number(full[2]), hm(full[4], full[6]), Number(full[5])).getTime();
    return Number.isFinite(t) ? t : 0;
  }
  const clock = /try again at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(s);
  if (!clock) return 0;
  const d = new Date(now);
  let t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hm(clock[1], clock[3]), Number(clock[2])).getTime();
  if (t <= now) t += 86400000;
  return t;
}
const AGENT_LIMIT_TEXT = {
  codex: /usage limit|hit your (?:\S+ )?limit|quota exceeded|usage not included/i,
  // Antigravity 撞限额时的报错原文没有公开格式，按常见的 Google / ACP 说法识别（待实测校准）
  agy: /RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted)|exhausted (?:your|the) quota|usage limit|rate[ _-]?limit|too many requests|\b429\b|out of (?:credits|quota)/i
};
// turn：{ status, error, errorInfo }（bridge 的 turn.completed）；reading：这时读到的额度（readingFrom 的结果，可没有）
// 返回 { limited, resetAt, estimated, reason }
function agentLimit(kind, turn = {}, { now = Date.now(), reading = null, fallbackWaitMin = 60 } = {}) {
  if (turn.status !== 'failed') return { limited: false };
  const text = String(turn.error || '');
  const info = typeof turn.errorInfo === 'string' ? turn.errorInfo : turn.errorInfo && typeof turn.errorInfo === 'object' ? Object.keys(turn.errorInfo)[0] || '' : '';
  const hit = kind === 'codex' ? info === 'usageLimitExceeded' || (!info && AGENT_LIMIT_TEXT.codex.test(text)) : AGENT_LIMIT_TEXT[kind]?.test(text);
  if (!hit) return { limited: false };
  let resetAt = kind === 'codex' ? parseTryAgainAt(text, { now }) : 0, estimated = false;
  // 文字里没有时间：用这时的额度读数（用完的那个窗口的重置时间）
  if (!(resetAt > now) && reading) {
    if (Number(reading.limitedUntil) > now) resetAt = Number(reading.limitedUntil);
    else if (Number(reading.remainingPct) <= 0 && Number(reading.resetAt) > now) resetAt = Number(reading.resetAt);
  }
  if (!(resetAt > now)) { resetAt = now + fallbackWaitMin * 60000; estimated = true; }
  return { limited: true, resetAt, estimated, reason: (text || info || '撞到限额').replace(/\s+/g, ' ').slice(0, 300) };
}

module.exports = { harkReading, harkGate, parseTryAgainAt, agentLimit, readingFrom, mergeReading, SIZES, AGENTS, defaultTable, normalizeUsage, estimate, decide, interruptRecord, resumePlan, median };
