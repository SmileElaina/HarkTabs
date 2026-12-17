'use strict';
// 本地统筹中心 · 电脑 MCP 的 hub_* 工具在 HarkTabs 这边的处理（POST /dispatch，和确认框同一个本机通道、同一个令牌）。
// hark_mcp.py 只做参数校验和角色的第一道检查；这里按配置文件里的密钥重新检查：
//  - board（只读看板）：任何启用的本地连接密钥都能用（普通连接只能看，不能操作）
//  - 其余动作：只有角色为「统筹中心」（role = hub）的启用密钥
//  - 改库 / 建删 worktree / 网关提交：还必须持有协调者锁（coordinator 租约，绑定这把密钥；密钥轮换或吊销后自动作废）
// 每次动作写进这把密钥自己的审计文件（dispatch\audit\<密钥 id>.jsonl）。
// 确认框内容只由这里按任务记录生成，不用请求里的文字。
// 派一轮任务（hub_run start、自动续跑、续不上改交接）前也弹同一套确认卡片：信任期内自动放行；自动续跑在信任期外等人回答（看板「待确认」，不算失败次数），
// 被拒绝的回合记成「已拒绝」，不运行，worktree 保留。统筹 Hark 账号额度低于门槛时不接新的统筹工作（读不到不阻塞）。
// Codex / Antigravity 的回合经本地 Agent 桥的回合事件（漏掉时查回合列表）判完成 / 中途撞限额。
const { STATES, STATE_TEXT, EXECUTORS } = require('./hub-store');
const quota = require('./hub-quota');

const HUB_ACTIONS = ['task_list', 'task_get', 'task_create', 'task_update', 'lock', 'worktree_create', 'worktree_remove', 'pump', 'commit',
  'quota_check', 'usage_record', 'quota_interrupt', 'resume_plan', 'audit', 'run_start', 'run_poll', 'run_cancel'];
// 新的统筹工作：统筹 Hark 账号额度低于门槛时不接（进行中的步骤照常）
const NEW_WORK = new Set(['task_create', 'worktree_create', 'run_start']);
const NEEDS_COORDINATOR = new Set(['task_create', 'task_update', 'worktree_create', 'worktree_remove', 'commit', 'usage_record', 'quota_interrupt',
  'run_start', 'run_poll', 'run_cancel']);
// 统筹中心自己（定时轮询 Claude 运行、限额恢复后自动续跑）写库时的身份；审计记在 audit\harktabs-auto.jsonl
const AUTO = Object.freeze({ keyId: 'harktabs-auto', keyName: 'HarkTabs 自动', accountId: '' });
// 发给执行者的提示：命中禁止路径或像密钥的文字就整条拒绝（不改写、不打码）
const PROMPT_BLOCK = [
  [/Docs[\\/]+blank\.txt/i, 'Docs/blank.txt'],
  [/自用-自研RPG插件-AGENTS禁止阅读/, '禁止阅读的 .ini'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥'],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/, 'GitHub 令牌'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, 'API 密钥'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS 密钥'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack 令牌'],
  [/[\\/]\.claude[\\/]+settings\.json|harktabs_vm(?!\w)|known_hosts_harktabs_vm/i, '凭据 / 代理配置文件']
];
function checkPrompt(text) {
  for (const [re, what] of PROMPT_BLOCK) if (re.test(text)) throw Error(`提示里出现了不能发给执行者的内容（${what}），已拒绝；请改写后再发`);
  return text;
}
// 可以开始一次 Claude 运行的任务状态（PREPARED 会先经 DISPATCHED）
const RUN_FROM = new Set(['PREPARED', 'DISPATCHED', 'REVISE', 'HANDOFF', 'TURN_ENDED', 'QUOTA_INTERRUPTED', 'BLOCKED']);
// task_update 里调用方可以改的字段（worktree / quota / 分支 / 仓库只由统筹中心自己写）
const UPDATABLE = ['title', 'stage', 'acceptanceClass', 'owner', 'note', 'executor', 'route', 'baseSha', 'headSha', 'session', 'risk', 'estimate', 'receipt', 'state', 'expectRev'];

const visible = (s, max) => {
  const t = String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, c => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
  return t.length > max ? t.slice(0, max) + '…' : t;
};
const dialog = (message, lines, allow = '允许') => ({ type: 'warning', title: 'HarkTabs', buttons: ['拒绝', allow], defaultId: 0, cancelId: 0, noLink: true, message, detail: lines.join('\n') });
function worktreeCreateDialog(key, task, plan) {
  return dialog('Hark 请求新建 worktree', [`连接：${visible(key, 120)}（统筹中心）`, `任务：${visible(task.id, 40)} ${visible(task.title, 200)}`,
    `执行者：${EXECUTORS[task.executor] || task.executor}`, `分支：${visible(plan.branch, 120)}（从 ${visible(plan.baseRef, 80)} 新建）`, `位置：${visible(plan.path, 400)}`,
    plan.fetch ? '会先 git fetch origin。' : '', '', '只新建分支和 worktree，不推送、不改 main。不是你让 Hark 做的，请点「拒绝」。'].filter(x => x !== ''), '允许新建');
}
function worktreeRemoveDialog(key, task, info) {
  const safe = info.clean && info.merged;
  return dialog('Hark 请求删除 worktree', [`连接：${visible(key, 120)}（统筹中心）`, `任务：${visible(task.id, 40)} ${visible(task.title, 200)}`,
    `位置：${visible(info.path, 400)}`, `分支：${visible(info.branch, 120)}（保留，不删除）`,
    `工作区：${info.clean ? '干净' : `有 ${info.dirtyCount || '?'} 处未提交改动`}`, `HEAD ${visible((info.head || '').slice(0, 12), 20)}：${info.merged ? (info.mergedBy === 'squash' ? '已合入 main（squash 合并：改动文件内容与 main 一致）' : '已合入 main') : '尚未合入 main（或判不出）'}`, '',
    safe ? '只执行 git worktree remove（不加 --force）。' : '⚠ 这个 worktree 不是「干净且已合入 main」，所以每次都要你确认，信任期也不会自动放行。git 仍会拒绝删除有未提交改动的 worktree。',
    '不是你让 Hark 做的，请点「拒绝」。'], '允许删除');
}
function commitDialog(key, task, message) {
  return dialog('Hark 请求在本机提交（不推送）', [`连接：${visible(key, 120)}（统筹中心）`, `任务：${visible(task.id, 40)} ${visible(task.title, 200)}`,
    `worktree：${visible(task.worktree?.path || task.slug, 400)}`, `分支：${visible(task.branch, 120)}`, '', '提交说明：', visible(message, 1500), '',
    '经网关在这台电脑上提交，只提交不推送；main / master / 分离 HEAD 会被网关拒绝。'], '允许提交');
}
// 派一轮任务（Claude 派工 / 续跑 / 交接，或自动续跑 Codex / Antigravity）前的确认卡片：和建 worktree、网关提交同一套卡片与信任期。
// 只显示执行者、任务、worktree、方式和提示开头约 300 字；不显示代理配置、密钥（提示在这之前已经过 checkPrompt 扫描）
const MODE_TEXT = { dispatch: '派工（新会话）', resume: '续跑（--resume 原会话）', handoff: '新会话 + 交接摘要（续不上原会话）' };
const egressLine = e => e && e.ip ? `出口 IP：${visible(e.ip, 45)}${e.country ? '（' + visible(e.country, 40) + '）' : ''}${e.status === 'allowed' ? '，在允许列表里' : ''}（VM 经代理的实测结果）` : '';
function runDialog(who, task, { type = 'dispatch', prompt = '', resumeSessionId = '', auto = false, fallback = false, egress = null } = {}) {
  const ex = EXECUTORS[task.executor] || task.executor;
  const how = task.executor === 'claude' ? (type === 'resume' ? `续跑：是（claude -p --resume ${visible(resumeSessionId, 80)}）` : type === 'handoff' ? '续跑：否（新会话 + 交接摘要，同分支、同 worktree）' : '续跑：否（新会话）')
    : (type === 'resume' ? `续跑：是（续原会话 ${visible(resumeSessionId, 80)}${fallback ? '；续不上则新会话 + 交接摘要' : ''}）` : '续跑：否（新会话 + 交接摘要，同 worktree）');
  const text = String(prompt || '');
  return dialog(auto ? `HarkTabs 请求自动续跑（限额已恢复）` : `Hark 请求给 ${ex} 派一轮任务`, [
    auto ? `发起：HarkTabs 自动续跑（统筹中心「${visible(who, 120)}」的信任期内自动放行）` : `连接：${visible(who, 120)}（统筹中心）`,
    `执行者：${ex}${task.executor === 'claude' ? '（VM 内 claude -p）' : ''}`, `任务：${visible(task.id, 40)} ${visible(task.title, 200)}`,
    `worktree：${visible(task.worktree?.name || task.slug, 120)}（分支 ${visible(task.branch, 120)}）`, how, ...(egressLine(egress) ? [egressLine(egress)] : []), '',
    `提示（共 ${text.length} 字，前 300 字）：`, visible(text.replace(/\s+/g, ' ').trim(), 300), '',
    '执行者只在这个 worktree 里改文件，不提交、不推送。拒绝后这一回合标为「已拒绝」，不运行，worktree 保留。不是你让 Hark 做的，请点「拒绝」。'], '允许运行');
}

// 出口 IP 允许列表为空时：显示 VM 经代理观测到的出口 IP，用户可以「确认并记住此 IP」（只记 IP，这一回合不运行；信任期不自动放行）
function egressDialog(who, task, e) {
  return dialog('Hark 请求记住 Claude Code 的出口 IP', [`连接：${visible(who, 120)}（统筹中心）`, `任务：${visible(task.id, 40)} ${visible(task.title, 200)}`, '',
    `VM 经代理访问 ${visible(e.url || '', 120)} 观测到的出口 IP：${visible(e.ip, 45)}${e.country ? '（国家 / 地区：' + visible(e.country, 40) + '）' : ''}`,
    '出口 IP 允许列表（executors.claude.expectedEgressIps）还是空的，所以这一回合不会运行。', '',
    '确认后把这个 IP 记进允许列表，以后只有 VM 经代理的出口 IP 在列表里时才运行 Claude Code。',
    '如果这不是你的代理节点的 IP（例如是宿主机或本地网络的 IP），请点「拒绝」并检查 VM 的代理。'], '确认并记住此 IP');
}

// grant(request) → { enabled, permission, role, keyFp, keyName, accountId }（由 HarkTabs 读配置得出）
// confirm(dialog, { trust, kind }) → true / false；trust=false 时信任期不自动放行。每次请求由确认通道传入（ctx.confirm）
// readings(agent, { model }) → localAgents 的额度结果（{ plan, items, updatedAt }）或 null；读不到就抛错（错误文字会显示为「未知」的原因）
// claude：hub-claude.js 的 createClaudeRunner()；agents.send(kind, { id | cwd, text, model, effort }) → { ok, result: { id } }（续 Codex / Antigravity 会话）
// autoConfirm({ keyId, keyFp, kind, dialog }) → approvalHub.offer 的结果 { id, auto, promise, cancel }，或 null（这把密钥已不是有效的统筹密钥 / 没绑账号）。
//  自动续跑不在 MCP 请求里，用这个直接在统筹密钥绑定的账号上放卡片（信任期内自动放行）；没人回答就保持等待
// harkQuota(accountId) → HarkTabs 额度记录 { dailyLimit, dailyUsed, … , at } 或 null（统筹 Hark 账号自己的额度）
// onWake()：确认卡片有了回答 / 执行者回合结束时调用，让 main.js 尽快跑一次 tick
function createHubRunner({ store, git, grant, log = () => {}, now = Date.now, readings = async () => null, claude = null, agents = null, autoConfirm = null, harkQuota = null, onWake = () => {} } = {}) {
  if (!store || !git || typeof grant !== 'function') throw Error('hub runner needs store, git and grant');
  const lastReadings = {};
  // Claude 运行里 rate_limit_event 带的 5 小时用量（Claude Pro 没有别的读数）
  let claudeObserved = null;
  // 最近一次出口 IP 检查（看板显示）
  let lastEgress = null;
  async function readingFor(agent, { model = '', manualPct } = {}) {
    let auto = null, autoError = '';
    if (['codex', 'agy'].includes(agent)) {
      try { auto = quota.readingFrom(agent, await readings(agent, { model }), { model, now: now() }); if (!auto) autoError = '额度接口没有返回数据'; }
      catch (error) { autoError = String(error?.message || error).slice(0, 120); }
    } else if (agent === 'claude' && claudeObserved && now() - claudeObserved.at <= 6 * 3600000 && !(claudeObserved.resetAt && claudeObserved.resetAt <= now())) auto = { ...claudeObserved };
    else autoError = agent === 'claude' ? 'Claude Pro 没有额度读数，靠限流识别' : '这个执行者没有额度读数';
    const r = quota.mergeReading({ auto, autoError, manualPct: Number.isFinite(manualPct) ? manualPct : undefined, limit: store.limits()[agent], now: now() });
    lastReadings[agent] = { ...r, checkedAt: now() };
    return r;
  }
  // 同一个任务同一时刻只做一件事（MCP 调用和定时轮询 / 自动续跑会交错）
  const busy = new Set();
  async function exclusive(id, fn) {
    if (busy.has(id)) throw Error('这个任务正在处理中，请稍后再试');
    busy.add(id);
    try { return await fn(); } finally { busy.delete(id); }
  }
  const runSummary = run => ({ runId: run.runId, status: run.status, startedAt: run.startedAt, endedAt: run.endedAt || 0, outcome: run.outcome?.kind || '',
    reason: run.outcome?.reason || '', sessionId: run.parse?.sessionId || '', usage: run.parse?.result?.usage || null, costUsd: run.parse?.result?.costUsd ?? null,
    numTurns: run.parse?.result?.numTurns || 0, resumeOf: run.resumeOf || '', packet: run.packet || '', type: run.type || '', executor: run.executor || '' });
  // 被拒绝的回合：记成「已拒绝」，不运行、不删 worktree。auto=true（自动续跑被拒）时任务改「受阻」，免得下次检查又弹卡片
  function rejectRun(task, { type, by, auto = false, reason = '电脑上的用户拒绝了（或没有及时回应）' }) {
    const run = { executor: task.executor, runId: `${task.id}-x${(task.runs?.length || 0) + 1}-${now().toString(36)}`, status: 'rejected', startedAt: now(), endedAt: now(),
      type, outcome: { kind: 'rejected', reason }, by: by?.keyId || '' };
    const runs = [...(task.runs || []), runSummary(run)].slice(-20);
    const changes = auto ? { state: 'BLOCKED', note: `自动续跑被拒绝：${reason}。worktree 和未提交的改动都保留，等人处理` } : {};
    const t = store.update(task.id, changes, by || AUTO, { run, runs, pendingConfirm: null });
    store.audit((by || AUTO).keyId, { action: 'run_rejected', ok: false, id: task.id, type, auto });
    return t;
  }
  // 开始一次 Claude 运行（VM 内）。type：dispatch（派工）/ resume（续原会话）/ handoff（新会话 + 交接摘要）
  // approve(info) → true / false：运行前的确认（MCP 调用走确认通道的卡片；自动续跑在调用前已经确认过）
  // remember(egress) → true / false：允许列表为空时问用户「确认并记住此 IP」（只有 MCP 调用有；自动续跑没有，直接拒绝）
  async function startClaude(task, { prompt, type = 'dispatch', resumeSessionId = '', by, approve = async () => false, remember = null }) {
    if (!claude) throw Error('这个 HarkTabs 没有接 Claude Code 执行器');
    if (task.executor !== 'claude') throw Error('这个任务的执行者不是 Claude Code（用本地 Agent 派给 ' + task.executor + '）');
    if (!task.worktree?.path || !task.worktree?.name) throw Error('这个任务还没有 worktree，请先 hub_worktree_create');
    if (task.run && ['starting', 'running'].includes(task.run.status)) throw Error('这个任务已有运行中的回合：' + task.run.runId);
    if (!RUN_FROM.has(task.state)) throw Error(`任务在「${STATE_TEXT[task.state] || task.state}」，不能开始运行`);
    const reading = await readingFor('claude');
    if (reading.limitedUntil > now()) throw Error(`Claude 撞过限额，约 ${Math.ceil((reading.limitedUntil - now()) / 60000)} 分钟后恢复；到点会自动续跑「限额中断」的任务`);
    checkPrompt(String(prompt || ''));
    // 出口 IP 检查（确认卡片之前，卡片上显示实测 IP）：不在允许列表 / 代理不通 → 拒绝；列表为空 → 问是否记住，这一回合不运行
    let egress = null;
    if (typeof claude.checkEgress === 'function') {
      egress = await claude.checkEgress(store.config());
      lastEgress = { ...egress };
      const brief = { status: egress.status, ip: egress.ip || '', country: egress.country || '', at: egress.at || now(), reason: egress.reason || '' };
      if (!['allowed', 'off'].includes(egress.status)) store.update(task.id, {}, by || AUTO, { egress: brief });
      else if (task.egress) store.update(task.id, {}, by || AUTO, { egress: null });
      if (egress.status === 'empty') {
        const ok = typeof remember === 'function' && await remember(egress);
        store.audit((by || AUTO).keyId, { action: 'egress_remember', ok: !!ok, id: task.id, ip: egress.ip });
        if (ok) {
          store.rememberEgressIp(egress.ip);
          lastEgress = { ...egress, status: 'allowed', reason: '已记住' };
          store.update(task.id, {}, by || AUTO, { egress: null });
          throw Error(`已记住出口 IP ${egress.ip}${egress.country ? '（' + egress.country + '）' : ''}。这一回合没有运行（允许列表为空时只记 IP），请再调用一次开始运行`);
        }
        throw Error(typeof remember === 'function' ? `没有记住出口 IP ${egress.ip}（电脑上拒绝了或没有及时回应），这一回合没有运行` : egress.reason);
      }
      if (!['allowed', 'off'].includes(egress.status)) throw Error(egress.reason);
    }
    if (!await approve({ type, prompt, resumeSessionId, egress })) {
      rejectRun(task, { type, by });
      throw Error('电脑上的用户拒绝了（或没有及时回应），这一回合已标为「已拒绝」，没有运行；worktree 保留');
    }
    const config = store.config();
    const packet = store.savePacket(task.id, type, prompt);
    const runId = `${task.id}-r${(task.runs?.length || 0) + 1}-${now().toString(36)}`;
    const run = await claude.start(config, { task, runId, prompt, resumeSessionId, egress });
    run.packet = packet.file;
    run.type = type;
    run.by = by?.keyId || '';
    let t = task;
    if (t.state === 'PREPARED') t = store.update(t.id, { state: 'DISPATCHED' }, by);
    return store.update(t.id, { state: 'RUNNING' }, by, { run, packet, pendingConfirm: null });
  }
  // 交接摘要：新会话接着做（续不上原会话时）。只拼任务字段和最近一份派工单原文
  function handoffPrompt(task) {
    const last = [...(task.packets || [])].reverse().find(p => p.type === 'dispatch');
    const original = last ? store.readPacket(task.id, last.file) : '';
    const q = task.quota || {};
    return [`[交接摘要] 任务 ${task.id}：${task.title}`, `分支：${task.branch}（同一个 worktree：${task.worktree?.name || task.slug}）`,
      `上一个会话${q.sessionId ? ' ' + q.sessionId : ''}因为额度限制中断，无法续接，这是新会话。`,
      '先查看工作区里已有的未提交改动和最近的提交，确认做到哪一步，再继续；不要重做已完成的部分。', '',
      original ? '原派工单：\n' + original.slice(0, 12000) : '（没有找到原派工单原文，请按任务标题和工作区现状继续，不确定时停下说明。）'].join('\n');
  }

  // ---- 自动发起的回合（限额恢复后续跑、续不上改交接）的确认 ----
  // 和 MCP 调用同一套卡片与信任期：卡片放在统筹密钥绑定的账号上；信任期内自动放行，否则等人回答（不算续跑失败次数）
  const pending = new Map(); // 任务 id → { result: undefined | 选择 | null(没人回答), info, cardId }
  function confirmKeys(task) {
    const out = [], seen = new Set();
    const add = (keyId, keyFp = '', keyName = '') => { if (keyId && !seen.has(keyId) && keyId !== AUTO.keyId) { seen.add(keyId); out.push({ keyId, keyFp, keyName }); } };
    const lease = store.leases()?.coordinator; // 先找现在持有协调者锁的统筹密钥（指纹也要对上）
    if (lease && lease.expiresAt > now()) add(lease.keyId, lease.keyFp, lease.keyName);
    add(task.run?.by); add(task.dispatch?.source?.keyId, '', task.dispatch?.source?.keyName);
    return out;
  }
  // 返回 'approved' / 'pending' / 'rejected'；info = { type, prompt, resumeSessionId, fallback }
  async function autoGate(task, info) {
    const p = pending.get(task.id);
    if (p) {
      if (p.result === undefined) return { status: 'pending', info: p.info };
      pending.delete(task.id);
      if (p.result !== null) return { status: p.result === 1 ? 'approved' : 'rejected', info: p.info };
      // 卡片到时没人回答：重新放一张（照样不算失败次数）
    }
    const ttlMs = Math.max(1, Math.min(Number(store.config().quota?.autoConfirmTtlMin) || 30, 30)) * 60000;
    let offer = null, who = '';
    if (typeof autoConfirm === 'function') {
      for (const k of confirmKeys(task)) {
        const name = k.keyName || k.keyId;
        try { offer = await autoConfirm({ keyId: k.keyId, keyFp: k.keyFp, kind: 'hub_run', ttlMs, dialog: runDialog(name, task, { ...info, auto: true }) }); }
        catch (error) { log('WARN', `统筹中心：放确认卡片失败 ${error.message}`); offer = null; }
        if (offer) { who = name; break; }
      }
    }
    if (!offer) {
      const reason = typeof autoConfirm === 'function' ? '没有有效的统筹密钥（或密钥没绑 Hark 账号）可以确认' : '没有确认通道';
      if (task.pendingConfirm?.reason !== reason) store.update(task.id, {}, AUTO, { pendingConfirm: { since: task.pendingConfirm?.since || now(), mode: info.type, reason } });
      return { status: 'pending', info };
    }
    if (offer.auto) {
      const r = await offer.promise;
      store.audit(AUTO.keyId, { action: 'run_confirm', ok: r?.choice === 1, id: task.id, via: 'trust', key: who });
      return { status: r?.choice === 1 ? 'approved' : 'rejected', info };
    }
    const entry = { result: undefined, info, cardId: offer.id };
    pending.set(task.id, entry);
    offer.promise.then(r => { entry.result = r ? r.choice : null; try { onWake(); } catch {} }, () => { entry.result = null; });
    store.update(task.id, {}, AUTO, { pendingConfirm: { since: now(), mode: info.type, reason: '等电脑上确认（信任期外）', cardId: String(offer.id || '').slice(0, 40) } });
    return { status: 'pending', info };
  }

  // 运行结束：写结果、改状态、清理 VM 上的计划任务（运行目录保留作日志）
  async function finishClaude(task, run, outcome) {
    const config = store.config();
    const p = run.parse || {};
    if (p.window5h && Number.isFinite(p.window5h.utilization)) observeClaude(p.window5h);
    const session = p.sessionId ? { kind: 'claude', id: p.sessionId, model: p.model || task.session?.model || '', startedAt: task.session?.id === p.sessionId ? task.session.startedAt : run.startedAt,
      lastTurn: { id: p.lastMessageId || run.runId, endedAt: run.endedAt || now() } } : undefined;
    const runs = [...(task.runs || []), runSummary(run)].slice(-20);
    const changes = session ? { session } : {};
    let result;
    if (outcome.kind === 'ok') result = store.update(task.id, { ...changes, state: 'TURN_ENDED' }, AUTO, { run, runs });
    else if (outcome.kind === 'limited') {
      store.setLimit('claude', { limitedUntil: outcome.resetAt, reason: outcome.reason, source: 'claude-run' });
      const withSession = session ? store.update(task.id, changes, AUTO) : task;
      const rec = { ...quota.interruptRecord(withSession, { resetAt: outcome.resetAt, reason: outcome.reason + (outcome.estimated ? '（重置时间是估计的）' : ''), at: now() }),
        resumeAttempts: task.quota?.resumeAttempts || 0 };
      result = store.update(task.id, { state: 'QUOTA_INTERRUPTED' }, AUTO, { run, runs, quota: rec });
    } else if (outcome.kind === 'error' && outcome.resumeGone && run.resumeOf) {
      // 续不上原会话：新会话 + 交接摘要（同分支、同 worktree）。这也是自动发起的新回合：同样先确认（信任期内自动放行）
      const saved = store.update(task.id, { ...changes, state: 'HANDOFF' }, AUTO, { run, runs, quota: { ...(task.quota || {}), autoHandoff: true } });
      result = await autoHandoff(saved);
    } else result = store.update(task.id, { ...changes, state: 'BLOCKED', note: `Claude 回合${outcome.kind === 'cancelled' ? '已取消' : '出错'}：${outcome.reason || ''}`.slice(0, 4000) }, AUTO, { run, runs });
    try { await claude.stop(config, run, { kill: false }); } catch (error) { log('WARN', `统筹中心：清理 VM 计划任务失败 ${error.message}`); }
    store.audit(AUTO.keyId, { action: 'run_end', ok: outcome.kind === 'ok', id: task.id, runId: run.runId, outcome: outcome.kind, resetAt: outcome.resetAt || 0 });
    return result;
  }
  function observeClaude(w) {
    claudeObserved = { remainingPct: Math.max(0, Math.min(100, Math.round((1 - w.utilization) * 100))), resetAt: w.resetAt || 0, at: now(), source: 'auto', label: '5 小时（Claude 运行时的 rate_limit_event）', stale: false };
  }
  // 续不上原会话后的交接回合（HANDOFF + quota.autoHandoff）：确认后开始；在等确认就留在「换执行者」
  async function autoHandoff(task) {
    const prompt = handoffPrompt(task);
    try { checkPrompt(prompt); } catch (error) { return store.update(task.id, { state: 'BLOCKED', note: `续跑失败：${String(error.message).slice(0, 300)}` }, AUTO, { quota: { ...(task.quota || {}), autoHandoff: false } }); }
    const gate = await autoGate(task, { type: 'handoff', prompt, resumeSessionId: '' });
    if (gate.status === 'pending') return store.get(task.id);
    if (gate.status === 'rejected') return rejectRun(store.get(task.id), { type: 'handoff', auto: true });
    try {
      const cur = store.get(task.id);
      const r = await startClaude({ ...cur }, { prompt: gate.info.prompt, type: 'handoff', by: AUTO, approve: async () => true });
      return store.update(task.id, {}, AUTO, { quota: { ...(r.quota || {}), autoHandoff: false } });
    } catch (error) { return store.update(task.id, { state: 'BLOCKED', note: `续跑失败：${String(error.message).slice(0, 300)}` }, AUTO, { quota: { ...(store.get(task.id).quota || {}), autoHandoff: false }, pendingConfirm: null }); }
  }
  async function pollClaude(task) {
    const config = store.config();
    const r = await claude.poll(config, task.run, { onLine: line => store.runLog(task.id, task.run.runId, line) });
    if (r.outcome) return finishClaude(task, r.run, r.outcome);
    if (r.run.parse?.window5h && Number.isFinite(r.run.parse.window5h.utilization)) observeClaude(r.run.parse.window5h);
    const fresh = store.get(task.id);
    const changes = {};
    if (r.run.parse?.sessionId && fresh.session?.id !== r.run.parse.sessionId) changes.session = { kind: 'claude', id: r.run.parse.sessionId, model: r.run.parse.model || '', startedAt: r.run.startedAt, lastTurn: null };
    return { task: store.update(task.id, changes, AUTO, { run: r.run }), more: r.more };
  }

  // ---- Codex / Antigravity / ZCode 的回合（经本地 Agent 桥） ----
  // 回合开始时记 task.run = { executor, runId: turnId, sessionId, status: 'running' }；桥的 turn.completed 事件（或定时查回合列表）判结果：
  //  completed → 回合结束；failed 且是限额（Codex codexErrorInfo = usageLimitExceeded / 文字，Antigravity 按文字）→ 限额中断 + 记重置时间；
  //  其它 failed → 受阻；interrupted → 受阻（被人停了）
  const AGENT_KINDS = ['codex', 'agy', 'zcode'];
  function agentRunStarted(taskId, kind, sent, mode) {
    const cur = store.get(taskId);
    const sessionId = String(sent?.result?.id || cur.session?.id || '');
    const run = { executor: kind, runId: String(sent?.result?.turnId || `${taskId}-a${(cur.runs?.length || 0) + 1}-${now().toString(36)}`).slice(0, 200), turnId: String(sent?.result?.turnId || ''),
      sessionId, status: 'running', startedAt: now(), type: mode === 'resume' ? 'resume' : 'handoff', lastCheckAt: now() };
    observe(kind);
    return run;
  }
  async function finishAgent(task, turn) {
    const kind = task.executor, run = task.run?.executor === kind && task.run.status === 'running' ? task.run : { executor: kind, sessionId: task.session?.id || '', startedAt: 0 };
    const ended = { ...run, runId: run.runId || String(turn.turnId || `${task.id}-turn`).slice(0, 200), status: 'done', endedAt: now(), turnId: turn.turnId || run.turnId || '' };
    let reading = null;
    if (turn.status === 'failed' && ['codex', 'agy'].includes(kind)) { try { reading = await readingFor(kind, { model: task.route?.model || task.session?.model || '' }); } catch {} }
    const lim = quota.agentLimit(kind, turn, { now: now(), reading, fallbackWaitMin: store.config().executors?.claude?.fallbackWaitMin || 60 });
    const outcome = lim.limited ? { kind: 'limited', resetAt: lim.resetAt, estimated: lim.estimated, reason: lim.reason }
      : turn.status === 'completed' ? { kind: 'ok' } : turn.status === 'interrupted' ? { kind: 'cancelled', reason: '回合被中断' } : { kind: 'error', reason: String(turn.error || turn.status || '出错').slice(0, 300) };
    ended.outcome = outcome;
    const runs = [...(task.runs || []), runSummary(ended)].slice(-20);
    const session = task.session?.id ? { ...task.session, lastTurn: { id: ended.turnId || ended.runId, endedAt: now() } } : undefined;
    const changes = session ? { session } : {};
    let result;
    if (outcome.kind === 'ok') result = store.update(task.id, { ...changes, state: 'TURN_ENDED' }, AUTO, { run: ended, runs });
    else if (outcome.kind === 'limited') {
      store.setLimit(kind === 'zcode' ? 'zcode' : kind, { limitedUntil: outcome.resetAt, reason: outcome.reason, source: kind + '-turn' });
      const withSession = session ? store.update(task.id, changes, AUTO) : task;
      const rec = { ...quota.interruptRecord(withSession, { resetAt: outcome.resetAt, reason: outcome.reason + (outcome.estimated ? '（重置时间是估计的）' : ''), at: now() }), resumeAttempts: task.quota?.resumeAttempts || 0 };
      result = store.update(task.id, { state: 'QUOTA_INTERRUPTED' }, AUTO, { run: ended, runs, quota: rec });
    } else result = store.update(task.id, { ...changes, state: 'BLOCKED', note: `${EXECUTORS[kind] || kind} 回合${outcome.kind === 'cancelled' ? '被中断' : '出错'}：${outcome.reason || ''}`.slice(0, 4000) }, AUTO, { run: ended, runs });
    store.audit(AUTO.keyId, { action: 'run_end', ok: outcome.kind === 'ok', id: task.id, runId: ended.runId, outcome: outcome.kind, resetAt: outcome.resetAt || 0 });
    try { onWake(); } catch {}
    return result;
  }
  // 找到这个回合所属的统筹任务（同执行者、同会话、执行中、有运行中的回合）
  //  统筹中心自己发起的回合（task.run）按会话 + 回合 ID 对；别处派出去、只用 task_update 记了会话的「执行中」任务按会话对
  function agentTaskFor(kind, threadId, turnId) {
    if (!threadId) return null;
    return store.list({ state: 'RUNNING' }).find(t => {
      if (t.executor !== kind) return false;
      if (t.run?.executor === kind && t.run.status === 'running') return (t.run.sessionId || t.session?.id) === threadId && (!t.run.turnId || !turnId || t.run.turnId === turnId);
      return t.session?.id === threadId && t.session?.kind === kind;
    }) || null;
  }
  // 桥的事件（local-agents observe 转来的 { kind, type, threadId, turnId, data }）
  async function onAgentEvent(e) {
    if (!e || !AGENT_KINDS.includes(e.kind)) return null;
    if (e.type === 'turn.started') {
      const t = agentTaskFor(e.kind, e.threadId, '');
      if (t && e.turnId && !t.run?.turnId) {
        const base = t.run?.executor === e.kind ? t.run : { executor: e.kind, sessionId: e.threadId, status: 'running', startedAt: now(), lastCheckAt: now() };
        store.update(t.id, {}, AUTO, { run: { ...base, status: 'running', turnId: String(e.turnId).slice(0, 200), runId: String(e.turnId).slice(0, 200) } });
      }
      return null;
    }
    if (e.type !== 'turn.completed') return null;
    const t = agentTaskFor(e.kind, e.threadId, e.turnId);
    if (!t) return null;
    if (busy.has(t.id)) { setTimeout(() => { onAgentEvent(e).catch(() => {}); }, 250).unref?.(); return null; }
    try { return await exclusive(t.id, () => finishAgent(t, { status: e.data?.status || 'completed', error: e.data?.error || '', errorInfo: e.data?.errorInfo ?? null, turnId: e.turnId || '' })); }
    catch (error) { log('WARN', `统筹中心：处理 ${t.id} 回合结束失败 ${error.message}`); return null; }
  }
  const observed = new Set();
  function observe(kind) {
    if (!agents || typeof agents.observe !== 'function' || !AGENT_KINDS.includes(kind)) return false;
    try { const ok = agents.observe(kind, e => { onAgentEvent({ ...e, kind }).catch(() => {}); }); if (ok) observed.add(kind); return ok; } catch { return false; }
  }
  // 漏掉事件时的后备（HarkTabs 重启、桥重启、桌面版外部发起回合）：定时看这个会话最新一个回合的状态
  async function checkAgent(task) {
    if (!agents || typeof agents.open !== 'function') return null;
    const run = task.run?.executor === task.executor ? task.run : { executor: task.executor, sessionId: task.session?.id || '', startedAt: task.updatedAt || 0 };
    const sid = run.sessionId || task.session?.id;
    if (!sid) return null;
    const r = await agents.open(task.executor, { id: sid });
    store.update(task.id, {}, AUTO, { run: { ...run, status: run.status || 'running', lastCheckAt: now() } });
    if (!r?.ok) return null;
    const turns = Array.isArray(r.result?.turns) ? r.result.turns : [];
    const byId = run.turnId ? turns.find(x => x.id === run.turnId) : null;
    const last = byId || turns.at(-1);
    if (!last || !last.status || ['inProgress', 'running', 'pending'].includes(last.status) || r.result?.thread?.running) return null;
    // 没有匹配上回合 ID（例如外部会话或 ZCode 重建了历史回合 ID）时，只认在这一回合开始之后结束的
    if (!byId) {
      const rawEnd = Number(last.completedAt) || 0;
      const endMs = rawEnd > 1e12 ? rawEnd : rawEnd * 1000;
      if (!endMs || endMs + 1000 < (run.startedAt || 0)) return null;
    }
    return finishAgent(store.get(task.id), { status: last.status, error: last.error || '', errorInfo: last.errorInfo ?? null, turnId: last.id || '' });
  }

  // 限额恢复后自动续跑一条任务（先确认：信任期内自动放行，否则等人回答；等待期间不算失败次数）
  async function resumeOne(task, table) {
    const reading = await readingFor(task.executor, { model: task.route?.model || task.session?.model || '' });
    const plan = quota.resumePlan(task, reading, table, now());
    if (!plan.ready) return { waiting: true, wakeAt: plan.wakeAt || 0 };
    const attempts = (task.quota?.resumeAttempts || 0) + 1;
    const max = table.resumeMaxAttempts ?? 3;
    if (attempts > max) {
      store.update(task.id, { state: 'BLOCKED', note: `自动续跑已试 ${max} 次仍未成功，等人处理（worktree 未清理）` }, AUTO, { pendingConfirm: null });
      return { blocked: true };
    }
    if (!task.worktree?.path) return { error: '没有 worktree，不能续跑' };
    const resume = plan.mode === 'resume';
    const prompt = resume ? table.resumePrompt : handoffPrompt(task);
    checkPrompt(prompt);
    const gate = await autoGate(task, { type: resume ? 'resume' : 'handoff', prompt, resumeSessionId: resume ? plan.sessionId : '', fallback: task.executor !== 'claude' });
    if (gate.status === 'pending') return { waiting: true, confirm: 'pending' };
    if (gate.status === 'rejected') { rejectRun(store.get(task.id), { type: gate.info.type, auto: true }); return { rejected: true }; }
    const marked = store.update(task.id, {}, AUTO, { quota: { ...store.get(task.id).quota, resumeAttempts: attempts, lastResumeAt: now() }, pendingConfirm: null });
    try {
      if (task.executor === 'claude') {
        const r = await startClaude(marked, { prompt: gate.info.prompt, type: gate.info.type, resumeSessionId: gate.info.resumeSessionId, by: AUTO, approve: async () => true });
        store.audit(AUTO.keyId, { action: 'auto_resume', ok: true, id: task.id, mode: plan.mode });
        return { resumed: r.state };
      }
      if (!agents) throw Error('没有接本地 Agent');
      observe(task.executor);
      const extra = task.executor === 'codex' ? { model: task.route?.model || '', effort: task.route?.effort || '' } : {};
      let mode = plan.mode, sent = null;
      if (resume) {
        sent = await agents.send(task.executor, { id: plan.sessionId, text: gate.info.prompt, ...extra });
        if (sent?.ok) store.update(task.id, {}, AUTO, { packet: store.savePacket(task.id, 'resume', gate.info.prompt) });
      }
      if (!sent?.ok) {
        mode = 'new-with-handoff';
        const text = resume ? handoffPrompt(marked) : gate.info.prompt;
        checkPrompt(text);
        sent = await agents.send(task.executor, { cwd: task.worktree?.path, text, ...extra });
        if (!sent?.ok) throw Error(sent?.error || '本地 Agent 没有接受消息');
        store.update(task.id, {}, AUTO, { packet: store.savePacket(task.id, 'handoff', text) });
      }
      const id = String(sent.result?.id || plan.sessionId || '');
      const cur = store.get(task.id);
      const run = agentRunStarted(task.id, task.executor, { result: { ...sent.result, id } }, mode);
      store.update(task.id, { state: 'RUNNING', ...(id ? { session: { kind: task.executor, id, model: cur.session?.model || '', startedAt: mode === 'resume' ? cur.session?.startedAt || now() : now(), lastTurn: null } } : {}) }, AUTO, { run });
      store.audit(AUTO.keyId, { action: 'auto_resume', ok: true, id: task.id, mode });
      return { resumed: 'RUNNING', mode };
    } catch (error) {
      const cur = store.get(task.id);
      store.update(task.id, {}, AUTO, { quota: { ...cur.quota, lastResumeError: String(error.message).slice(0, 300) } });
      store.audit(AUTO.keyId, { action: 'auto_resume', ok: false, id: task.id, error: String(error.message).slice(0, 300) });
      log('WARN', `统筹中心：自动续跑 ${task.id} 失败 ${error.message}`);
      return { error: error.message };
    }
  }
  // 定时调用（main.js）：轮询运行中的 Claude 回合，检查「限额中断」的任务是否该续跑，查 Codex / Antigravity 回合是否结束。返回建议的下次间隔（毫秒）
  async function tick() {
    let config;
    try { config = store.config(); } catch (error) { log('WARN', '统筹中心：读取配置失败', error.message); return { nextMs: 60000 }; }
    const pollMs = Math.max(5, Math.min(Number(config.executors?.claude?.pollSec) || 15, 600)) * 1000;
    const agentCheckMs = 120000;
    let nextMs = 60000;
    const done = [];
    for (const t of store.list()) {
      if (busy.has(t.id)) continue;
      try {
        if (claude && t.run?.executor === 'claude' && ['starting', 'running'].includes(t.run.status)) {
          const due = (t.run.lastPollAt || 0) + pollMs - now();
          if (due > 0) { nextMs = Math.min(nextMs, due); continue; }
          const r = await exclusive(t.id, () => pollClaude(t));
          nextMs = Math.min(nextMs, r?.more ? 1000 : pollMs);
          done.push({ id: t.id, polled: true });
        } else if (t.state === 'RUNNING' && AGENT_KINDS.includes(t.executor) && ((t.run?.executor === t.executor && t.run.status === 'running') || t.session?.id)) {
          observe(t.executor); // 桥重建后重新挂上监听；外部派出的会话同样定时轮询兜底
          const due = (t.run?.lastCheckAt || 0) + agentCheckMs - now();
          if (due > 0) { nextMs = Math.min(nextMs, due); continue; }
          const r = await exclusive(t.id, () => checkAgent(t));
          if (r) done.push({ id: t.id, ended: r.state });
        } else if (t.state === 'QUOTA_INTERRUPTED' && config.quota?.autoResume !== false) {
          const r = await exclusive(t.id, () => resumeOne(t, config.quota));
          if (r.wakeAt) nextMs = Math.min(nextMs, Math.max(1000, r.wakeAt - now() + 1000));
          if (r.resumed) nextMs = Math.min(nextMs, pollMs);
          done.push({ id: t.id, ...r });
        } else if (t.state === 'HANDOFF' && t.quota?.autoHandoff && claude && t.executor === 'claude') {
          const r = await exclusive(t.id, () => autoHandoff(t));
          done.push({ id: t.id, handoff: r?.state || '' });
        }
      } catch (error) { log('WARN', `统筹中心：处理 ${t.id} 失败 ${error.message}`); }
    }
    return { nextMs: Math.max(1000, nextMs), done };
  }
  const validKey = cache => (keyId, keyFp) => { const g = cache(keyId); return !!g && g.enabled && g.role === 'hub' && g.keyFp === keyFp; };
  const json = v => JSON.stringify(v, null, 2);
  const needTask = id => { const t = store.get(String(id || '')); if (!t) throw Error('任务不存在：' + id); return t; };

  async function handle(request = {}, ctx = {}) {
    const confirm = typeof ctx.confirm === 'function' ? ctx.confirm : async () => false; // 没有确认通道 = 拒绝
    const action = String(request.action || '');
    const args = request.args && typeof request.args === 'object' && !Array.isArray(request.args) ? request.args : {};
    const g = grant(request) || {};
    const keyId = String(request.keyId || '');
    if (!g.enabled || !keyId) throw Error('这把密钥已停用或不存在');
    if (action === 'board') {
      if (!['read', 'write', 'full'].includes(g.permission) && g.role !== 'hub') throw Error('这把密钥不能查看统筹中心');
      return json({ ...store.board(validKey(id => grantById(request, id))), quota: quotaBoard() });
    }
    if (!HUB_ACTIONS.includes(action)) throw Error('未知的统筹中心操作');
    if (g.role !== 'hub') throw Error('只有「统筹中心」角色的连接能使用这个工具（普通连接只能用 hub_board 查看）');
    const holder = { keyId, keyFp: g.keyFp, keyName: g.keyName || request.key || keyId, accountId: g.accountId || '' };
    const valid = validKey(id => grantById(request, id));
    const by = { keyId, keyName: holder.keyName, accountId: holder.accountId };
    let result, auditArgs = {};
    try {
      if (NEEDS_COORDINATOR.has(action) && !store.holds('coordinator', holder, valid)) throw Error('请先用 hub_lock 取得协调者锁（coordinator），同一时刻只有一个统筹连接能改库');
      if (NEW_WORK.has(action)) {
        const gate = quota.harkGate(harkReadingFor(holder.accountId), store.config().quota);
        if (!gate.ok) throw Error(gate.reason);
      }
      switch (action) {
        case 'task_list': result = store.list({ state: STATES.includes(args.state) ? args.state : undefined }); break;
        case 'task_get': result = needTask(args.id); break;
        case 'task_create': {
          const input = {};
          for (const k of ['title', 'slug', 'executor', 'stage', 'acceptanceClass', 'owner', 'note', 'route', 'estimate', 'risk', 'repo']) if (args[k] !== undefined) input[k] = args[k];
          result = store.create(input, by); auditArgs = { id: result.id, branch: result.branch }; break;
        }
        case 'task_update': {
          const t = needTask(args.id), changes = {};
          const src = args.changes && typeof args.changes === 'object' ? args.changes : {};
          for (const k of Object.keys(src)) { if (!UPDATABLE.includes(k)) throw Error('不能修改字段：' + k); changes[k] = src[k]; }
          if (changes.state === 'QUOTA_INTERRUPTED') throw Error('「限额中断」请用 hub_quota（action=interrupt）标记，会同时记下会话和 worktree');
          result = store.update(t.id, changes, by); auditArgs = { id: t.id, fields: Object.keys(changes), state: result.state }; break;
        }
        case 'lock': {
          const name = String(args.name || 'coordinator'), op = String(args.op || 'status');
          auditArgs = { name, op };
          if (op === 'acquire' && name.startsWith('worktree:') && !store.holds('coordinator', holder, valid)) throw Error('worktree 锁只能由持有协调者锁的连接分配');
          if (op === 'acquire') result = store.acquire(name, holder, { ttlMs: Number(args.ttlMin) * 60000 || undefined, validKey: valid });
          else if (op === 'release') result = { released: store.release(name, holder) };
          else if (op === 'status') result = store.leases(valid);
          else throw Error('op 只能是 acquire / release / status');
          break;
        }
        case 'worktree_create': {
          const t = needTask(args.id); auditArgs = { id: t.id };
          if (t.worktree?.path) throw Error('这个任务已经有 worktree：' + t.worktree.path);
          const config = store.config();
          const plan = await git.planCreate(config, t);
          // 创建：信任期内（这把统筹密钥绑定的账号）可以免确认
          if (!await confirm(worktreeCreateDialog(holder.keyName, t, plan), { trust: true, kind: 'hub_worktree_create' })) throw Error('电脑上的用户拒绝了（或没有及时回应），没有新建');
          const made = await git.create(plan);
          result = store.update(t.id, { baseSha: made.baseSha, ...(t.state === 'ROUTED' ? { state: 'PREPARED' } : {}) }, by, { worktree: { name: made.name, path: made.path, createdAt: made.createdAt } });
          auditArgs = { id: t.id, path: made.path, branch: made.branch, baseSha: made.baseSha }; break;
        }
        case 'worktree_remove': {
          const t = needTask(args.id); auditArgs = { id: t.id };
          const info = await git.inspect(store.config(), t);
          if (!info.registered) throw Error('主仓库里没有登记这个 worktree，不删除：' + info.path);
          const safe = info.clean && info.merged;
          // 删除：只有「干净且已合入 main」在信任期内可以免确认，其余每次确认
          if (!await confirm(worktreeRemoveDialog(holder.keyName, t, info), { trust: safe, kind: 'hub_worktree_remove' })) throw Error('电脑上的用户拒绝了（或没有及时回应），没有删除');
          const done = await git.remove(info);
          result = store.update(t.id, {}, by, { worktree: { ...(t.worktree || {}), path: '', removedFrom: info.path, removedAt: now() } });
          auditArgs = { id: t.id, path: info.path, clean: info.clean, merged: info.merged, branchKept: done.branchKept }; break;
        }
        case 'commit': {
          const t = needTask(args.id), message = String(args.message || '').replace(/\r\n/g, '\n').trim();
          auditArgs = { id: t.id };
          if (!t.worktree?.path) throw Error('这个任务还没有 worktree');
          if (!message || message.length > 4000) throw Error('请填写提交说明（4000 字以内）');
          if (!await confirm(commitDialog(holder.keyName, t, message), { trust: true, kind: 'hub_commit' })) throw Error('电脑上的用户拒绝了（或没有及时回应），没有提交');
          const file = store.tmpFile('commit', message + '\n');
          try { result = await git.commit(store.config(), t, file); }
          finally { try { require('node:fs').unlinkSync(file); } catch {} }
          auditArgs = { id: t.id, code: result.code }; break;
        }
        case 'pump': result = await git.pump(store.config()); auditArgs = { code: result.code }; break;
        case 'quota_check': {
          const table = store.config().quota;
          const agent = String(args.agent || '');
          if (!quota.AGENTS.includes(agent)) throw Error('执行者只能是 ' + quota.AGENTS.join(' / '));
          const est = quota.estimate({ agent, size: args.size, kind: args.kind }, store.usage(), table);
          // 自动读 Codex / Antigravity 的额度；读不到时用手动传入的 remainingPct；都没有就是「未知」
          const reading = await readingFor(agent, { model: String(args.model || ''), manualPct: Number.isFinite(args.remainingPct) ? args.remainingPct : undefined });
          result = { estimate: est, reading, decision: quota.decide({ agent, reading, estimate: est }, table, now()) }; break;
        }
        case 'usage_record': result = store.recordUsage(args); auditArgs = { agent: result.agent, taskId: result.taskId, usedPct: result.usedPct }; break;
        case 'quota_interrupt': {
          const t = needTask(args.id);
          if (args.sessionId) store.update(t.id, { session: { ...(t.session || {}), kind: t.executor, id: String(args.sessionId), lastTurn: args.lastTurn || t.session?.lastTurn || null } }, by);
          const fresh = needTask(t.id);
          result = store.update(t.id, { state: 'QUOTA_INTERRUPTED' }, by, { quota: quota.interruptRecord(fresh, { resetAt: args.resetAt, reason: args.reason, at: now() }) });
          // 记下这个执行者撞限额到什么时候：在这之前不派新任务，到点自动续跑
          if (Number(args.resetAt) > now() && quota.AGENTS.includes(t.executor)) store.setLimit(t.executor, { limitedUntil: Number(args.resetAt), reason: String(args.reason || '撞到限额'), source: 'manual' });
          auditArgs = { id: t.id, sessionId: result.quota.sessionId }; break;
        }
        case 'resume_plan': { const t = needTask(args.id); result = quota.resumePlan(t, await readingFor(t.executor, { model: t.route?.model || '' }), store.config().quota, now()); break; }
        case 'run_start': {
          const t = needTask(args.id); auditArgs = { id: t.id };
          const prompt = String(args.prompt || '').replace(/\r\n/g, '\n');
          const resume = args.resume === true;
          if (resume && !t.session?.id) throw Error('这个任务还没有会话 ID，不能续原会话');
          // 派一轮前在电脑上确认：和建 worktree / 网关提交同一套卡片，信任期（这把统筹密钥绑定的账号）内自动放行
          const approve = info => confirm(runDialog(holder.keyName, t, info), { trust: true, kind: 'hub_run' });
          const remember = e => confirm(egressDialog(holder.keyName, t, e), { trust: false, kind: 'hub_egress' });
          result = await exclusive(t.id, () => startClaude(t, { prompt, type: resume ? 'resume' : 'dispatch', resumeSessionId: resume ? t.session.id : '', by, approve, remember }));
          auditArgs = { id: t.id, runId: result.run?.runId, resume }; break;
        }
        case 'run_poll': {
          const t = needTask(args.id); auditArgs = { id: t.id };
          if (!t.run || !['starting', 'running'].includes(t.run.status)) { result = { task: t, note: '没有运行中的回合' }; break; }
          if (!claude) throw Error('这个 HarkTabs 没有接 Claude Code 执行器');
          const r = await exclusive(t.id, () => pollClaude(t));
          result = r.task ? r.task : r; break;
        }
        case 'run_cancel': {
          const t = needTask(args.id); auditArgs = { id: t.id };
          if (!t.run || !['starting', 'running'].includes(t.run.status)) throw Error('没有运行中的回合');
          if (!claude) throw Error('这个 HarkTabs 没有接 Claude Code 执行器');
          result = await exclusive(t.id, async () => {
            await claude.stop(store.config(), t.run, { kill: true });
            const r = await claude.poll(store.config(), t.run, { onLine: line => store.runLog(t.id, t.run.runId, line) });
            const outcome = r.outcome || { kind: 'cancelled', reason: '已取消' };
            return finishClaude(t, r.outcome ? r.run : { ...r.run, status: 'done', endedAt: now(), outcome }, outcome);
          });
          auditArgs = { id: t.id, runId: t.run.runId }; break;
        }
        case 'audit': result = store.readAudit(keyId, Math.max(1, Math.min(Number(args.limit) || 50, 500))); break;
      }
      if (!['task_list', 'task_get', 'audit', 'resume_plan', 'quota_check'].includes(action) && !(action === 'lock' && args.op === 'status')) store.audit(keyId, { action, ok: true, ...auditArgs });
      return json(result);
    } catch (error) {
      try { store.audit(keyId, { action, ok: false, error: String(error?.message || error).slice(0, 300), ...auditArgs }); } catch {}
      log('WARN', `统筹中心：${action} 失败 ${error?.message || error}`);
      throw error;
    }
  }
  // 校验租约持有者用：按 keyId 读这把密钥现在的状态（被吊销 / 轮换 / 改成普通角色后，它持有的锁自动作废）
  function grantById(request, keyId) { return grant({ ...request, keyId }); }
  // 看板上的额度：各执行者最近一次读数（不在这里主动读，免得拉起 Codex / Antigravity 进程）+ 撞限额记录；统筹 Hark 账号只占位
  function quotaBoard() {
    const limits = store.limits();
    const agents = {};
    for (const a of quota.AGENTS) {
      const r = lastReadings[a];
      const l = limits[a] && limits[a].limitedUntil > now() ? limits[a] : null;
      agents[a] = { remainingPct: r?.remainingPct ?? null, resetAt: r?.resetAt || 0, source: r?.source || 'none', status: r?.status || '未读取', checkedAt: r?.checkedAt || 0,
        limitedUntil: l?.limitedUntil || 0, limitReason: l?.reason || '' };
    }
    // 统筹 Hark 账号：持有协调者锁的那把统筹密钥绑定的账号
    const lease = store.leases()?.coordinator;
    const accountId = lease && lease.expiresAt > now() ? lease.accountId || '' : '';
    const r = harkReadingFor(accountId);
    const gate = quota.harkGate(r, store.config().quota);
    return { agents, hark: { accountId, known: !!r.known, remainingPct: r.known ? r.remainingPct : null, dailyPct: r.dailyPct ?? null, poolPct: r.poolPct ?? null, resetAt: r.resetAt || 0,
      status: accountId ? r.status : '未知（没有统筹连接持有协调者锁）', accepting: gate.ok, note: gate.reason, thresholdPct: store.config().quota?.harkThresholdPct ?? 20 } };
  }
  function harkReadingFor(accountId) {
    if (!accountId || typeof harkQuota !== 'function') return { known: false, status: '未知' };
    let q = null;
    try { q = harkQuota(accountId); } catch { q = null; }
    return quota.harkReading(q, { now: now(), staleMs: (Number(store.config().quota?.harkStaleMin) || 360) * 60000 });
  }
  // 看板：最近一次出口 IP 检查（只有 IP / 国家 / 结果，不含代理配置）
  function egressBoard() {
    const list = store.config().executors?.claude?.expectedEgressIps;
    return { check: store.config().executors?.claude?.egressCheck !== false, allowed: Array.isArray(list) ? list.slice(0, 20) : [],
      last: lastEgress ? { status: lastEgress.status, ip: lastEgress.ip || '', country: lastEgress.country || '', at: lastEgress.at || 0, reason: lastEgress.reason || '' } : null };
  }
  return { handle, tick, readingFor, quotaBoard, egressBoard, onAgentEvent, HUB_ACTIONS };
}

module.exports = { createHubRunner, checkPrompt, AUTO, worktreeCreateDialog, worktreeRemoveDialog, commitDialog, runDialog, egressDialog, HUB_ACTIONS, UPDATABLE, STATE_TEXT };
