'use strict';
// 本地统筹中心 · 调控库（%APPDATA%\HarkTabs\dispatch\，预览模式在预览数据目录下）。
// 只由 HarkTabs 主进程读写；Hark 账号经电脑 MCP 的 hub_* 工具（只对「统筹中心」角色的密钥开放）间接访问。
// 这个目录在 HarkTabs 数据目录里，电脑 MCP 的文件工具永远不能直接读写它（永久禁止列表）。
// 绝不写进任何业务仓库的 main/ 或 worktree：根目录在任何已配置仓库或 Git 工作树之内时拒绝使用。
//
// 文件：
//   config.json   仓库位置、网关 / 邮箱脚本、执行者（Claude Code 经 SSH 在 VM 里运行）、额度表
//   tasks.json    任务记录（见 normalizeTask）
//   leases.json   租约锁：coordinator（协调者，同一时刻只一个统筹密钥写库）和 worktree:<名>（每个 worktree 一个写入方）
//   events.jsonl  任务状态迁移
//   usage.jsonl   各执行 Agent 实际额度用量（估算派工用）
//   limits.json   各执行 Agent 撞限额的记录（limitedUntil：在这之前不派、不续跑）
//   packets/<任务>/<序号>-<类型>.md  派工单 / 续跑 / 交接摘要原文（发出去的提示），任务里只记哈希
//   runs/<任务>/<运行 ID>.jsonl     Claude Code 运行的 stream-json 原始行（宿主机副本）
//   audit/<密钥 id>.jsonl  每把密钥各自的统筹操作审计
//   tmp/          网关提交说明等临时文件
// 网关脚本自己的 ready\ locks\ 目录不在这里管理，只读不改。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const quota = require('./hub-quota');
const claudeExec = require('./hub-claude');

const STATES = Object.freeze(['DRAFT', 'ROUTED', 'PREPARED', 'DISPATCHED', 'RUNNING', 'TURN_ENDED', 'VERIFYING', 'DELIVERED', 'IN_REVIEW',
  'ACCEPTED', 'REVISE', 'ESCALATED', 'BLOCKED', 'HANDOFF', 'QUOTA_INTERRUPTED', 'CLOSED_RECEIVED', 'CLOSED_NO_OUTPUT', 'INTEGRATED']);
const STATE_TEXT = Object.freeze({ DRAFT: '草稿', ROUTED: '已定路由', PREPARED: '分支就绪', DISPATCHED: '已派工', RUNNING: '执行中', TURN_ENDED: '回合结束',
  VERIFYING: '核验中', DELIVERED: '已交付', IN_REVIEW: '审查中', ACCEPTED: '审查通过', REVISE: '返修', ESCALATED: '待作者', BLOCKED: '受阻',
  HANDOFF: '换执行者', QUOTA_INTERRUPTED: '限额中断', CLOSED_RECEIVED: '已收回', CLOSED_NO_OUTPUT: '无产出关闭', INTEGRATED: '已集成' });
const TERMINAL = new Set(['CLOSED_RECEIVED', 'CLOSED_NO_OUTPUT', 'INTEGRATED']);
// 允许的迁移（方案 2.2）。BLOCKED / QUOTA_INTERRUPTED / HANDOFF 是旁路；终态只能 → INTEGRATED（由集成人填写 main 结果 SHA）
const FLOW = {
  DRAFT: ['ROUTED'], ROUTED: ['PREPARED', 'DRAFT'], PREPARED: ['DISPATCHED'], DISPATCHED: ['RUNNING', 'TURN_ENDED'],
  RUNNING: ['TURN_ENDED'], TURN_ENDED: ['VERIFYING', 'RUNNING'], VERIFYING: ['DELIVERED', 'RUNNING'], DELIVERED: ['IN_REVIEW'],
  IN_REVIEW: ['ACCEPTED', 'REVISE', 'ESCALATED'], REVISE: ['RUNNING', 'DISPATCHED'], ACCEPTED: ['CLOSED_RECEIVED', 'INTEGRATED'],
  ESCALATED: ['REVISE', 'ACCEPTED'], HANDOFF: ['DISPATCHED', 'RUNNING'], QUOTA_INTERRUPTED: ['RUNNING', 'DISPATCHED', 'HANDOFF'],
  CLOSED_RECEIVED: ['INTEGRATED'], CLOSED_NO_OUTPUT: [], INTEGRATED: []
};
const ACTIVE = new Set(['DISPATCHED', 'RUNNING', 'TURN_ENDED']); // 撞限额 / 换执行者只能从这些状态进入
function canMove(from, to) {
  if (!STATES.includes(from) || !STATES.includes(to)) return false;
  if (from === to) return true;
  if (TERMINAL.has(from)) return FLOW[from].includes(to);
  if (to === 'BLOCKED' || to === 'CLOSED_NO_OUTPUT') return true;
  if (from === 'BLOCKED') return !TERMINAL.has(to); // 解除受阻：回到任何未结束的状态
  if (to === 'QUOTA_INTERRUPTED') return ACTIVE.has(from);
  if (to === 'HANDOFF') return ACTIVE.has(from) || from === 'QUOTA_INTERRUPTED' || from === 'REVISE';
  return FLOW[from].includes(to);
}

// 执行者：分支前缀按执行者（claude/<任务>、codex/<任务>…），转交给别的执行者不改名
const EXECUTORS = Object.freeze({ claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', zcode: 'ZCode' });
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SHA = /^[0-9a-f]{7,64}$/;
function slugOf(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!SLUG.test(s) || s.includes('--')) throw Error('任务短名只能用小写字母、数字和单个连字符（1–64 个字符），例如 balance-v1-opening-gaps');
  return s;
}
function branchFor(executor, slug) {
  if (!Object.hasOwn(EXECUTORS, executor)) throw Error('执行者只能是 ' + Object.keys(EXECUTORS).join(' / '));
  return `${executor}/${slugOf(slug)}`;
}

const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n) : '';
const optSha = v => { if (v === undefined || v === null || v === '') return ''; const s = String(v).toLowerCase(); if (!SHA.test(s)) throw Error('SHA 格式不对'); return s; };
const RECEIPT_KEYS = ['mainMerge', 'acceptanceList', 'build', 'install', 'gameAesthetic'];
const RECEIPT_VALUES = ['', 'pending', 'done', 'n/a', 'failed'];
const VERDICTS = ['', 'ACCEPT', 'REVISE', 'ESCALATE_TO_AUTHOR'];

// 任务记录。字段说明见 MCP_GUIDE.md「本地统筹中心」。未知字段丢弃；字符串截断；不合法的值整次更新失败
function normalizeTask(input = {}, previous = null) {
  const t = previous ? JSON.parse(JSON.stringify(previous)) : {};
  const set = (k, v) => { if (v !== undefined) t[k] = v; };
  set('title', input.title === undefined ? undefined : str(input.title, 200));
  if (!t.title) throw Error('请填写任务标题');
  set('stage', input.stage === undefined ? undefined : str(input.stage, 40));
  set('acceptanceClass', input.acceptanceClass === undefined ? undefined : str(input.acceptanceClass, 40));
  set('owner', input.owner === undefined ? undefined : str(input.owner, 80));
  set('note', input.note === undefined ? undefined : str(input.note, 4000));
  if (input.executor !== undefined) {
    if (!Object.hasOwn(EXECUTORS, input.executor)) throw Error('执行者只能是 ' + Object.keys(EXECUTORS).join(' / '));
    t.executor = input.executor; // 换执行者不改分支名
  }
  if (input.route !== undefined) {
    const r = input.route || {};
    t.route = { entry: str(r.entry, 40), model: str(r.model, 80), effort: str(r.effort, 20), reason: str(r.reason, 400),
      override: r.override ? { by: str(r.override.by, 80), reason: str(r.override.reason, 400), at: Number(r.override.at) || 0 } : null };
  }
  if (input.baseSha !== undefined) t.baseSha = optSha(input.baseSha);
  if (input.headSha !== undefined) t.headSha = optSha(input.headSha);
  if (input.session !== undefined) {
    const s = input.session || {};
    // 会话 ID：Claude 用于 --resume，Codex 用于续同一 thread；lastTurn 记最后一个回合（限额中断时用）
    t.session = s ? { kind: Object.hasOwn(EXECUTORS, s.kind) ? s.kind : t.executor, id: str(s.id, 200), model: str(s.model, 80),
      startedAt: Number(s.startedAt) || 0, lastTurn: s.lastTurn ? { id: str(s.lastTurn.id, 200), endedAt: Number(s.lastTurn.endedAt) || 0 } : null } : null;
    if (t.session?.id) {
      t.sessions = Array.isArray(t.sessions) ? t.sessions : [];
      if (!t.sessions.some(x => x.id === t.session.id && x.kind === t.session.kind)) t.sessions.push({ kind: t.session.kind, id: t.session.id, model: t.session.model, role: 'implementer', start: t.session.startedAt || Date.now(), end: 0 });
      t.sessions = t.sessions.slice(-30);
    }
  }
  if (input.risk !== undefined) t.risk = (Array.isArray(input.risk) ? input.risk : []).slice(0, 20).map(x => str(x, 200)).filter(Boolean);
  if (input.estimate !== undefined) {
    const e = input.estimate || {};
    t.estimate = { size: quota.SIZES.includes(e.size) ? e.size : '', kind: str(e.kind, 40) };
  }
  if (input.receipt !== undefined) {
    const r = input.receipt || {}, out = { ...(t.receipt || {}) };
    for (const k of RECEIPT_KEYS) if (r[k] !== undefined) { if (!RECEIPT_VALUES.includes(r[k])) throw Error(`回执 ${k} 只能是 ${RECEIPT_VALUES.filter(Boolean).join(' / ')}`); out[k] = r[k]; }
    if (r.review !== undefined) {
      const v = r.review || {};
      if (!VERDICTS.includes(v.verdict || '')) throw Error('审查结论只能是 ACCEPT / REVISE / ESCALATE_TO_AUTHOR');
      out.review = { reviewer: str(v.reviewer, 80), model: str(v.model, 80), sha: optSha(v.sha), verdict: v.verdict || '' };
    }
    if (r.mainSha !== undefined) out.mainSha = optSha(r.mainSha);
    t.receipt = out;
  }
  return t;
}

function atomicWrite(file, content) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  catch (error) { try { fs.unlinkSync(temporary); } catch {} throw error; }
}
const pathKey = (p, platform) => { const r = path.resolve(String(p)); return platform === 'win32' ? r.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : r.replace(/\/+$/, ''); };
const inside = (child, parent, platform) => { const c = pathKey(child, platform), p = pathKey(parent, platform), sep = platform === 'win32' ? '\\' : '/'; return c === p || c.startsWith(p + sep); };
// 调控库不能在任何 Git 工作树里（向上找 .git），也不能在已配置仓库的 main / worktrees 目录里
function assertOutsideRepos(root, repos = {}, { platform = process.platform, exists = fs.existsSync } = {}) {
  for (const repo of Object.values(repos || {})) for (const dir of [repo?.main, repo?.worktrees]) {
    if (dir && (inside(root, dir, platform) || inside(dir, root, platform))) throw Error('调控库不能放在仓库或 worktree 目录里：' + dir);
  }
  let dir = path.resolve(root);
  for (;;) {
    if (exists(path.join(dir, '.git'))) throw Error('调控库不能放在 Git 工作树里：' + dir);
    const up = path.dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

function defaultConfig(userData) {
  return {
    version: 1,
    // 业务仓库和 worktree 容器（请在 %APPDATA%\HarkTabs\dispatch\config.json 中填写实际 main 与 worktrees 路径）
    repos: { default: { main: '', worktrees: '', baseRef: 'origin/main', fetch: true } },
    // 宿主机脚本只从 HarkTabs 数据目录的 bin\ 运行，不从 VM 可写的交换区运行（按需填写脚本完整路径）
    gateway: { script: '' },
    pump: { script: '', args: [], enabled: false, intervalSec: 30 },
    // 执行者接口。Claude Code：宿主机经 SSH → VM 计划任务（Interactive）里跑 claude -p --output-format stream-json（见 hub-claude.js）；
    // 默认不启用，用户确认 VM 准备好后把 enabled 改成 true
    executors: {
      claude: claudeExec.defaults(),
      codex: { transport: 'local-agents', enabled: true },
      agy: { transport: 'local-agents', enabled: true },
      zcode: { transport: 'local-agents', enabled: true }
    },
    quota: quota.defaultTable()
  };
}
// 读配置：缺的部分用默认值补齐（不覆盖用户改过的值）
function mergeConfig(base, saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(saved)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? mergeConfig(base[k], v) : v;
  }
  return out;
}

const LEASE_DEFAULT_MS = 30 * 60000, LEASE_MAX_MS = 4 * 3600000;
const LEASE_NAME = /^(coordinator|worktree:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)$/;
const KEY_ID = /^[A-Za-z0-9._-]{1,200}$/;

function createHubStore({ userData, root = path.join(userData, 'dispatch'), now = Date.now, platform = process.platform } = {}) {
  if (!userData) throw Error('userData is required');
  const file = n => path.join(root, n);
  let checked = false;
  function ensure() {
    if (!checked) { assertOutsideRepos(root, readConfigRaw().repos, { platform }); checked = true; }
    fs.mkdirSync(path.join(root, 'audit'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  }
  const readJson = (n, fallback) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw Error(`${n} 读取失败：${e.message}`); } };
  function readConfigRaw() { return mergeConfig(defaultConfig(userData), (() => { try { return JSON.parse(fs.readFileSync(file('config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } })()); }
  function config() {
    ensure();
    const c = readConfigRaw();
    if (!fs.existsSync(file('config.json'))) atomicWrite(file('config.json'), JSON.stringify(c, null, 2));
    return c;
  }
  const appendLine = (n, obj) => { ensure(); fs.appendFileSync(file(n), JSON.stringify(obj) + '\n', { encoding: 'utf8', mode: 0o600 }); };
  function loadTasks() { const d = readJson('tasks.json', { version: 1, seq: {}, tasks: [] }); d.tasks = Array.isArray(d.tasks) ? d.tasks : []; d.seq ||= {}; return d; }
  function saveTasks(d) { ensure(); atomicWrite(file('tasks.json'), JSON.stringify(d, null, 2)); }
  function nextId(d) {
    const day = new Date(now()); const ymd = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
    const n = (d.seq[ymd] || 0) + 1; d.seq = { [ymd]: n }; // 只留当天的计数
    return `HT-${ymd}-${String(n).padStart(2, '0')}`;
  }
  function event(type, task, extra = {}) { appendLine('events.jsonl', { at: now(), type, task: task.id, state: task.state, rev: task.rev, ...extra }); }

  // ---- 任务 ----
  function list({ state } = {}) { return loadTasks().tasks.filter(t => !state || t.state === state); }
  function get(id) { return loadTasks().tasks.find(t => t.id === id) || null; }
  function create(input = {}, by = {}) {
    const d = loadTasks();
    const repos = config().repos || {};
    const repo = input.repo || Object.keys(repos).find(k => repos[k]?.main && repos[k]?.worktrees) || Object.keys(repos)[0] || '';
    if (!Object.hasOwn(repos, repo)) throw Error('没有配置这个仓库：' + repo);
    const slug = slugOf(input.slug);
    const executor = input.executor;
    const branch = branchFor(executor, slug);
    if (d.tasks.some(t => t.slug === slug && t.repo === repo && !TERMINAL.has(t.state))) throw Error('已有同名进行中的任务：' + slug);
    const t = normalizeTask({ ...input, executor }, null);
    Object.assign(t, { id: nextId(d), repo, slug, branch, worktree: null, state: 'DRAFT', rev: 1, createdAt: now(), updatedAt: now(),
      // 派工来源记在派工记录里（分支名不带来源）
      dispatch: { source: { keyId: str(by.keyId, 200), keyName: str(by.keyName, 80), accountId: str(by.accountId, 200), at: now() } },
      sessions: t.sessions || [], packets: [], receipt: t.receipt || {} });
    d.tasks.push(t); saveTasks(d); event('create', t, { by: by.keyId || '' });
    return t;
  }
  // changes 里可带 state（按状态机检查）、expectRev（乐观并发：不等就拒绝）。
  // internal：只由统筹中心自己写的字段（worktree、quota 限额中断记录），不接受 MCP 调用方传入
  function update(id, changes = {}, by = {}, internal = {}) {
    const d = loadTasks(), i = d.tasks.findIndex(t => t.id === id);
    if (i < 0) throw Error('任务不存在：' + id);
    const old = d.tasks[i];
    if (changes.expectRev !== undefined && changes.expectRev !== old.rev) throw Error(`任务已被更新（当前版本 ${old.rev}），请先重新读取`);
    if (changes.slug !== undefined || changes.branch !== undefined || changes.repo !== undefined) throw Error('分支名和仓库在创建后不能修改（转交不改名）');
    const t = normalizeTask(changes, old);
    if (changes.state !== undefined) {
      if (!STATES.includes(changes.state)) throw Error('未知状态：' + changes.state);
      if (!canMove(old.state, changes.state)) throw Error(`不能从「${STATE_TEXT[old.state]}」改为「${STATE_TEXT[changes.state]}」`);
      t.state = changes.state;
    }
    if (internal.worktree !== undefined) t.worktree = internal.worktree;
    if (internal.quota !== undefined) t.quota = internal.quota;
    if (internal.run !== undefined) t.run = internal.run;
    if (internal.runs !== undefined) t.runs = internal.runs;
    // 最近一次没通过的出口 IP 检查（{ status, ip, country, at, reason }）；null = 清掉
    if (internal.egress !== undefined) { if (internal.egress) t.egress = internal.egress; else delete t.egress; }
    // 等电脑上确认的自动续跑（信任期外）：{ since, mode, reason, cardId }；null = 没有在等
    if (internal.pendingConfirm !== undefined) { if (internal.pendingConfirm) t.pendingConfirm = internal.pendingConfirm; else delete t.pendingConfirm; }
    if (internal.packet) { t.packets = [...(Array.isArray(t.packets) ? t.packets : []), internal.packet].slice(-50); }
    t.rev = old.rev + 1; t.updatedAt = now();
    d.tasks[i] = t; saveTasks(d);
    event(old.state === t.state ? 'update' : 'state', t, { from: old.state, by: by.keyId || '' });
    return t;
  }

  // ---- 租约锁（绑定密钥 id + 密钥指纹：密钥被轮换 / 吊销后原租约自动作废） ----
  function loadLeases() { const l = readJson('leases.json', {}); return l && typeof l === 'object' && !Array.isArray(l) ? l : {}; }
  function liveLease(l, validKey) { return !!l && l.expiresAt > now() && (!validKey || validKey(l.keyId, l.keyFp)); }
  function leases(validKey) { const l = loadLeases(); return Object.fromEntries(Object.entries(l).filter(([, v]) => liveLease(v, validKey))); }
  function acquire(name, holder, { ttlMs = LEASE_DEFAULT_MS, validKey } = {}) {
    if (!LEASE_NAME.test(String(name))) throw Error('锁名只能是 coordinator 或 worktree:<任务短名>');
    if (!KEY_ID.test(String(holder?.keyId || '')) || !holder.keyFp) throw Error('缺少统筹密钥');
    const ttl = Math.max(60000, Math.min(Number(ttlMs) || LEASE_DEFAULT_MS, LEASE_MAX_MS));
    const all = loadLeases(), cur = all[name];
    if (liveLease(cur, validKey) && !(cur.keyId === holder.keyId && cur.keyFp === holder.keyFp)) {
      throw Error(`「${name}」正由「${cur.keyName || cur.keyId}」持有，${Math.ceil((cur.expiresAt - now()) / 60000)} 分钟后到期`);
    }
    all[name] = { keyId: holder.keyId, keyFp: holder.keyFp, keyName: str(holder.keyName, 80), accountId: str(holder.accountId, 200), since: cur && cur.keyId === holder.keyId && liveLease(cur, validKey) ? cur.since : now(), expiresAt: now() + ttl };
    ensure(); atomicWrite(file('leases.json'), JSON.stringify(all, null, 2));
    return all[name];
  }
  function release(name, holder) {
    const all = loadLeases(), cur = all[name];
    if (!cur) return false;
    if (cur.expiresAt > now() && !(cur.keyId === holder?.keyId && cur.keyFp === holder?.keyFp)) throw Error(`「${name}」不是这把密钥持有的，不能释放`);
    delete all[name]; ensure(); atomicWrite(file('leases.json'), JSON.stringify(all, null, 2));
    return true;
  }
  function holds(name, holder, validKey) { const l = loadLeases()[name]; return liveLease(l, validKey) && l.keyId === holder?.keyId && l.keyFp === holder?.keyFp; }

  // ---- 审计（每把密钥一个文件） ----
  function audit(keyId, entry) {
    const id = KEY_ID.test(String(keyId || '')) ? keyId : '_unknown';
    ensure();
    const f = path.join(root, 'audit', id + '.jsonl');
    try { if (fs.statSync(f).size > 1024 * 1024) fs.renameSync(f, f + '.1'); } catch {}
    fs.appendFileSync(f, JSON.stringify({ at: now(), ...entry }) + '\n', { encoding: 'utf8', mode: 0o600 });
  }
  function readAudit(keyId, limit = 50) {
    if (!KEY_ID.test(String(keyId || ''))) return [];
    try { return fs.readFileSync(path.join(root, 'audit', keyId + '.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-limit).map(l => JSON.parse(l)); } catch { return []; }
  }

  // ---- 额度用量历史 ----
  function recordUsage(entry) { const e = quota.normalizeUsage(entry, now()); appendLine('usage.jsonl', e); return e; }
  function usage(limit = 500) { try { return fs.readFileSync(file('usage.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-limit).map(l => JSON.parse(l)); } catch { return []; } }

  // ---- 撞限额记录（每个执行者一条） ----
  function limits() { const l = readJson('limits.json', {}); return l && typeof l === 'object' && !Array.isArray(l) ? l : {}; }
  function setLimit(agent, { limitedUntil = 0, reason = '', source = '' } = {}) {
    if (!quota.AGENTS.includes(agent)) throw Error('执行者只能是 ' + quota.AGENTS.join(' / '));
    const all = limits();
    all[agent] = { limitedUntil: Number(limitedUntil) || 0, reason: str(reason, 300), source: str(source, 40), at: now() };
    ensure(); atomicWrite(file('limits.json'), JSON.stringify(all, null, 2));
    return all[agent];
  }

  // ---- 发出去的提示原文（派工单 / 续跑 / 交接摘要）。返回写进任务 packets 的条目 ----
  const PACKET_TYPES = ['dispatch', 'resume', 'handoff'];
  function savePacket(taskId, type, text) {
    if (!/^(?:HT|SP)-\d{8}-\d{2,4}$/.test(String(taskId)) || !PACKET_TYPES.includes(type)) throw Error('传递单参数不对');
    ensure();
    const dir = path.join(root, 'packets', taskId);
    fs.mkdirSync(dir, { recursive: true });
    const seq = (fs.readdirSync(dir).filter(n => /^\d+-/.test(n)).map(n => parseInt(n, 10)).reduce((a, b) => Math.max(a, b), 0) || 0) + 1;
    const name = `${String(seq).padStart(3, '0')}-${type}.md`;
    fs.writeFileSync(path.join(dir, name), String(text), { encoding: 'utf8', mode: 0o600 });
    return { seq, type, file: name, sha256: createHash('sha256').update(String(text)).digest('hex'), at: now(), chars: String(text).length };
  }
  function readPacket(taskId, name) {
    if (!/^(?:HT|SP)-\d{8}-\d{2,4}$/.test(String(taskId)) || !/^\d{3}-(dispatch|resume|handoff)\.md$/.test(String(name))) return '';
    try { return fs.readFileSync(path.join(root, 'packets', taskId, name), 'utf8'); } catch { return ''; }
  }

  // ---- Claude 运行的原始输出（宿主机副本，每个运行一个文件，最多 20MB） ----
  function runLog(taskId, runId, line) {
    if (!/^(?:HT|SP)-\d{8}-\d{2,4}$/.test(String(taskId)) || !/^[A-Za-z0-9-]{1,80}$/.test(String(runId))) return;
    ensure();
    const dir = path.join(root, 'runs', taskId);
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, runId + '.jsonl');
    try { if (fs.statSync(f).size > 20 * 1024 * 1024) return; } catch {}
    fs.appendFileSync(f, String(line).replace(/\n/g, ' ') + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  function tmpFile(prefix, content) { ensure(); const f = path.join(root, 'tmp', `${prefix}-${randomUUID()}.txt`); fs.writeFileSync(f, content, { encoding: 'utf8', mode: 0o600 }); return f; }

  // 只读看板：普通连接和 HarkTabs 界面都用这个（不含审计、不含配置里的路径以外的东西）
  function board(validKey) {
    const tasks = list();
    const counts = {};
    for (const t of tasks) counts[t.state] = (counts[t.state] || 0) + 1;
    const ls = leases(validKey);
    return { root, counts, leases: Object.fromEntries(Object.entries(ls).map(([k, v]) => [k, { holder: v.keyName || v.keyId, since: v.since, expiresAt: v.expiresAt }])),
      tasks: tasks.map(t => ({ id: t.id, title: t.title, state: t.state, stateText: STATE_TEXT[t.state] || t.state, executor: t.executor, branch: t.branch,
        worktree: t.worktree?.name || '', session: t.session?.id ? `${t.session.kind}:${t.session.id}` : '', headSha: t.headSha || '', updatedAt: t.updatedAt, rev: t.rev,
        run: t.run ? { runId: t.run.runId, status: t.run.status, outcome: t.run.outcome?.kind || '', reason: t.run.outcome?.reason || t.run.lastError || '' } : null,
        quota: t.state === 'QUOTA_INTERRUPTED' && t.quota ? { resetAt: t.quota.resetAt || 0, attempts: t.quota.resumeAttempts || 0 } : null,
        // 「待确认」：自动续跑 / 新回合在等电脑上的确认卡片（信任期外）
        confirm: t.pendingConfirm ? { status: 'pending', text: '待确认', since: t.pendingConfirm.since || 0, mode: t.pendingConfirm.mode || '', reason: t.pendingConfirm.reason || '' } : null,
        // 出口 IP 检查没通过：显示观测到的 IP 和原因
        egress: t.egress ? { status: t.egress.status, ip: t.egress.ip || '', country: t.egress.country || '', at: t.egress.at || 0, reason: t.egress.reason || '' } : null })),
      limits: Object.fromEntries(Object.entries(limits()).filter(([, v]) => v.limitedUntil > now()).map(([k, v]) => [k, { limitedUntil: v.limitedUntil, reason: v.reason }])) };
  }

  // 「确认并记住此 IP」：把 IP 加进 config.json 的 executors.claude.expectedEgressIps（只改这一个键，其它配置原样保留）
  function rememberEgressIp(ip) {
    const v = claudeExec.normIp(ip);
    if (!claudeExec.isIp(v)) throw Error('不是有效的 IP：' + String(ip).slice(0, 60));
    ensure();
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file('config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { if (e.code !== 'ENOENT') throw Error('config.json 读取失败：' + e.message); }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
    saved.executors = saved.executors && typeof saved.executors === 'object' ? saved.executors : {};
    saved.executors.claude = saved.executors.claude && typeof saved.executors.claude === 'object' ? saved.executors.claude : {};
    const list = Array.isArray(saved.executors.claude.expectedEgressIps) ? saved.executors.claude.expectedEgressIps : [];
    if (!list.map(claudeExec.normIp).includes(v)) list.push(v);
    saved.executors.claude.expectedEgressIps = list;
    atomicWrite(file('config.json'), JSON.stringify(mergeConfig(defaultConfig(userData), saved), null, 2));
    return list.slice();
  }

  return { root, config, list, get, create, update, acquire, release, holds, leases, audit, readAudit, recordUsage, usage, tmpFile, board, rememberEgressIp,
    limits, setLimit, savePacket, readPacket, runLog };
}

const fingerprint = hash => hash ? createHash('sha256').update(String(hash)).digest('hex').slice(0, 16) : '';

module.exports = { createHubStore, STATES, STATE_TEXT, TERMINAL, canMove, EXECUTORS, slugOf, branchFor, normalizeTask, assertOutsideRepos, defaultConfig, mergeConfig, fingerprint, LEASE_NAME };
