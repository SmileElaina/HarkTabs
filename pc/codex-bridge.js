'use strict';
// Codex 手机远控：电脑桥（P1 + P1.1 分组 / 重命名 / 归档 / 分叉）。
// HarkTabs 在后台拉起一个官方 `codex app-server`（stdio，一行一条 JSON-RPC，省略 jsonrpc 字段），当「翻译官」：
// 手机经手机同步服务（phone-sync.js 的 /harktabs/codex/*，签名 + 整包加密）发来 op，这里翻译成 app-server 的方法；
// app-server 推来的通知整理成带编号的事件，放进环形缓存，手机长轮询取。协议见 codex-wire-spec（P1）。
// 只读原则：这里绝不写 config.toml 或 ~/.codex 下任何文件；权限档只通过 turn/start 的覆盖参数传。
// 方法名、字段名以 codex-cli 0.167.0-alpha.4.1 生成的 app-server JSON Schema 为准。
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const IDLE_MS = 30 * 60000;          // 空闲 30 分钟且没有运行中的回合 → 关掉 app-server
const APPROVAL_TTL_MS = 10 * 60000;  // 审批 10 分钟没人答 → decline
const DELTA_MS = 100;                // 同一条目 100ms 内的增量合并成一条事件
const RING_SIZE = 2000;              // 事件环形缓存
const REQUEST_TIMEOUT_MS = 60000;
const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000]; // 崩溃重启退避
const STABLE_MS = 60000;             // 运行超过 1 分钟再崩溃，退避从头算
const MAX_TEXT = 20000;              // 手机发来的一条消息最长
const CLIP_OUTPUT = 4000, CLIP_DIFF = 4000, CLIP_PREVIEW = 200;

// 两档权限 → turn/start 的覆盖参数（覆盖会沿用到后续回合，所以每次发送都显式带上）
const MODES = Object.freeze({
  approve: Object.freeze({ approvalPolicy: 'untrusted', sandboxPolicy: Object.freeze({ type: 'workspaceWrite' }) }),
  full: Object.freeze({ approvalPolicy: 'never', sandboxPolicy: Object.freeze({ type: 'dangerFullAccess' }) }),
});
const normMode = m => m === 'full' ? 'full' : 'approve';
function modeParams(mode) {
  const m = MODES[normMode(mode)];
  return { approvalPolicy: m.approvalPolicy, sandboxPolicy: { ...m.sandboxPolicy } };
}

const LIST_SOURCES = Object.freeze(['cli', 'vscode', 'exec', 'appServer']);
const DECISIONS = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);
// 需要转给人的服务端请求 → 事件里的 kind
const APPROVAL_METHODS = Object.freeze({
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'fileChange',
  'item/permissions/requestApproval': 'permissions',
  execCommandApproval: 'command',   // 旧版
  applyPatchApproval: 'fileChange', // 旧版
});

class BridgeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const str = (v, n = 1000) => typeof v === 'string' ? v.slice(0, n) : '';
const clipHead = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const clipTail = (s, n) => { s = String(s ?? ''); return s.length > n ? '…' + s.slice(s.length - n + 1) : s; };
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const intIn = (v, lo, hi, dflt) => Number.isInteger(v) && v >= lo && v <= hi ? v : dflt;
const newEpoch = () => crypto.randomBytes(8).toString('hex');

// ---------- 找 codex.exe ----------
// 先找 %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe（Codex 桌面版自带，hash 目录随更新变，取修改时间最新的），
// 找不到再找 PATH 里的 codex（Windows 只认 codex.exe：npm 版是 .ps1/.cmd，要经 shell 才能跑，不用）。
function findCodex({ env = process.env, platform = process.platform, fsm = fs } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const local = env.LOCALAPPDATA || env.LocalAppData;
  if (win && local) {
    const bin = P.join(local, 'OpenAI', 'Codex', 'bin');
    let best = '', bestT = -Infinity, dirs = [];
    try { dirs = fsm.readdirSync(bin); } catch {}
    for (const d of dirs) {
      const f = P.join(bin, String(d), 'codex.exe');
      try { const st = fsm.statSync(f); if (st.isFile() && st.mtimeMs > bestT) { best = f; bestT = st.mtimeMs; } } catch {}
    }
    if (best) return best;
  }
  const name = win ? 'codex.exe' : 'codex';
  for (const raw of String(env.PATH || env.Path || '').split(win ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const f = P.join(dir, name);
    try { if (fsm.statSync(f).isFile()) return f; } catch {}
  }
  return '';
}

// ---------- stdio JSONL ----------
// 按 \n 切行；半行留到下一块；兼容 \r\n。stdout 先 setEncoding('utf8')，多字节字符跨块也不会切坏。
function lineSplitter(onLine, maxBuffer = 256 * 1024 * 1024) {
  let buf = '';
  return chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
    if (buf.length > maxBuffer) buf = ''; // 兜底：一行大到离谱就丢掉
  };
}

// JSON-RPC 一端（app-server 省略 jsonrpc 字段）：请求 / 通知 / 服务端请求 / 回应
class RpcPeer extends EventEmitter {
  constructor(child, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    super();
    this.child = child; this.timeoutMs = timeoutMs; this.nextId = 1; this.pending = new Map(); this.closed = false;
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', lineSplitter(l => this.onLine(l)));
    child.stdin.on?.('error', () => {}); // 进程退出时写入报 EPIPE，交给 exit 处理
  }
  onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const hasId = m.id !== undefined && m.id !== null;
    if (typeof m.method === 'string') return this.emit(hasId ? 'request' : 'notification', m);
    if (!hasId) return;
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id); clearTimeout(p.timer);
    if (m.error) p.reject(Object.assign(new BridgeError('codex_error', str(m.error.message, 2000) || 'Codex 返回错误'), { rpcCode: m.error.code, data: m.error.data }));
    else p.resolve(m.result ?? null);
  }
  write(o) {
    if (this.closed) throw new BridgeError('not_running', 'Codex 没在运行');
    this.child.stdin.write(JSON.stringify(o) + '\n');
  }
  request(method, params, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new BridgeError('timeout', `Codex 没有回应（${method}）`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write(params === undefined ? { id, method } : { id, method, params }); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  notify(method, params) { this.write(params === undefined ? { method } : { method, params }); }
  respond(id, result) { try { this.write({ id, result }); } catch {} }
  respondError(id, code, message) { try { this.write({ id, error: { code, message } }); } catch {} }
  close(reason = 'Codex 已退出') {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new BridgeError('not_running', reason)); }
    this.pending.clear();
  }
}

// ---------- 事件：编号 + 环形缓存 + epoch ----------
// 编号进程内递增（从 1 开始）。app-server 崩溃重启 → 换 epoch、清缓存，记下当时的编号（floor）：
// 手机的 after 早于缓存最旧一条、早于 floor、比最新还大，或带来的 epoch 不对 → reset:true（手机重新拉列表和当前会话）。
class EventLog extends EventEmitter {
  constructor({ size = RING_SIZE, now = Date.now } = {}) {
    super(); this.setMaxListeners(50);
    this.size = size; this.now = now; this.list = []; this.seq = 0; this.floor = 0; this.epoch = newEpoch();
  }
  push(type, { threadId, turnId } = {}, data = {}) {
    const e = { seq: ++this.seq, ts: this.now(), type };
    if (threadId) e.threadId = threadId;
    if (turnId) e.turnId = turnId;
    e.data = data;
    this.list.push(e);
    if (this.list.length > this.size) this.list.splice(0, this.list.length - this.size);
    this.emit('event', e);
    return e;
  }
  restart() { this.epoch = newEpoch(); this.floor = this.seq; this.list = []; }
  since(after, epoch) {
    const a = Number.isSafeInteger(after) && after >= 0 ? after : 0;
    const oldest = this.list.length ? this.list[0].seq : this.seq + 1;
    const reset = (!!epoch && epoch !== this.epoch) || a > this.seq || a < this.floor || a < oldest - 1;
    return { epoch: this.epoch, seq: this.seq, reset, events: reset ? [] : this.list.filter(e => e.seq > a) };
  }
  // 长轮询：有新事件 / 需要 reset 立即返回，否则最多等 waitMs
  wait(after, { waitMs = 0, epoch = '', signal } = {}) {
    const first = this.since(after, epoch);
    if (first.reset || first.events.length || waitMs <= 0 || signal?.aborted) return Promise.resolve(first);
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.off('event', done); signal?.removeEventListener?.('abort', done); resolve(this.since(after, epoch)); };
      const timer = setTimeout(done, waitMs);
      this.on('event', done);
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }
}

// ---------- ThreadItem → 手机用的精简条目 ----------
function userText(content) {
  const parts = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type === 'text') parts.push(String(c.text ?? ''));
    else if (c?.type === 'image' || c?.type === 'localImage') parts.push('[图片]');
    else if (c?.type === 'audio' || c?.type === 'localAudio') parts.push('[语音]');
    else if (c?.type === 'skill' || c?.type === 'mention') parts.push('@' + str(c.name, 200));
  }
  return parts.join('\n');
}
const patchKind = k => { const t = typeof k === 'string' ? k : k?.type; return t === 'add' || t === 'delete' ? t : 'update'; };
const fileList = changes => (Array.isArray(changes) ? changes : []).slice(0, 200).map(c => ({ path: str(c?.path, 2000), kind: patchKind(c?.kind), diff: clipHead(c?.diff, CLIP_DIFF) }));
function outputText(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map(x => typeof x?.text === 'string' ? x.text : '').filter(Boolean).join('\n');
  return '';
}
function mcpSummary(it) {
  if (it.error?.message) return clipHead(it.error.message, 300);
  const content = it.result?.content;
  if (Array.isArray(content)) return clipHead(content.map(c => typeof c?.text === 'string' ? c.text : '').filter(Boolean).join('\n'), 300);
  return '';
}
function simplifyItem(it) {
  const o = obj(it), id = str(o.id, 200);
  switch (o.type) {
    case 'userMessage': return { id, kind: 'user', text: userText(o.content) };
    case 'agentMessage': return { id, kind: 'agent', text: String(o.text ?? '') };
    case 'reasoning': return { id, kind: 'reasoning', text: (Array.isArray(o.summary) ? o.summary : []).map(String).join('\n') };
    case 'commandExecution': {
      const r = { id, kind: 'command', command: String(o.command ?? ''), cwd: String(o.cwd ?? ''), status: str(o.status, 40), output: clipTail(o.aggregatedOutput ?? '', CLIP_OUTPUT) };
      if (Number.isInteger(o.exitCode)) r.exitCode = o.exitCode;
      return r;
    }
    case 'fileChange': return { id, kind: 'fileChange', status: str(o.status, 40), files: fileList(o.changes) };
    case 'mcpToolCall': return { id, kind: 'tool', name: `${str(o.server, 100)}.${str(o.tool, 100)}`, status: str(o.status, 40), summary: mcpSummary(o) };
    case 'dynamicToolCall': return { id, kind: 'tool', name: str(o.tool, 200), status: str(o.status, 40), summary: clipHead(outputText(o.contentItems), 300) };
    case 'functionCallOutput': return { id, kind: 'tool', name: str(o.name, 200), status: 'completed', summary: clipHead(outputText(o.output), 300) };
    case 'webSearch': return { id, kind: 'tool', name: 'webSearch', status: 'completed', summary: clipHead(o.query, 300) };
    case 'plan': return { id, kind: 'other', type: 'plan', summary: clipHead(o.text, 2000) };
    case 'enteredReviewMode': case 'exitedReviewMode': return { id, kind: 'other', type: o.type, summary: clipHead(o.review, 300) };
    case 'imageView': return { id, kind: 'other', type: 'imageView', summary: clipHead(o.path, 300) };
    default: return { id, kind: 'other', type: str(o.type, 60) || 'unknown', summary: '' };
  }
}
function simplifyTurn(t) {
  const o = obj(t), r = { id: str(o.id, 200), status: str(o.status, 40), items: (Array.isArray(o.items) ? o.items : []).map(simplifyItem) };
  if (Number.isInteger(o.startedAt)) r.startedAt = o.startedAt;
  if (Number.isInteger(o.completedAt)) r.completedAt = o.completedAt;
  if (o.error?.message) r.error = clipHead(o.error.message, 1000);
  const info = errorInfoOf(o.error);
  if (info) r.errorInfo = info;
  return r;
}
// TurnError.codexErrorInfo 只留错误类别名（字符串，或对象的第一个键），不带别的内容
function errorInfoOf(e) {
  const c = e && typeof e === 'object' ? e.codexErrorInfo : null;
  if (typeof c === 'string') return c.slice(0, 60);
  if (c && typeof c === 'object') { const k = Object.keys(c)[0]; return k ? k.slice(0, 60) : ''; }
  return '';
}
function sourceName(s) {
  if (typeof s === 'string') return s;
  if (s && typeof s === 'object') { if (typeof s.custom === 'string') return s.custom; if (s.subAgent) return 'subAgent'; }
  return 'unknown';
}
function threadStatus(st) { const t = typeof st === 'string' ? st : st?.type; return t === 'active' ? 'running' : (str(t, 40) || 'notLoaded'); }
// ThreadSection（app-server）→ 手机用的 { id, name, color?, icon? }
function sectionOf(s) {
  const o = obj(s), id = str(o.id, 200);
  if (!id) return null;
  const r = { id, name: str(o.name, 200) }, ap = obj(o.appearance);
  if (typeof ap.color === 'string' && ap.color) r.color = ap.color.slice(0, 40);
  if (typeof ap.icon === 'string' && ap.icon) r.icon = ap.icon.slice(0, 60);
  return r;
}
const effortOf = e => typeof e === 'string' ? e.slice(0, 20) : '';
const rolloutPathOf = p => typeof p === 'string' && /\.jsonl$/i.test(p) ? p.slice(0, 2000) : '';
function threadSummary(t, running = false, { archived = false } = {}) {
  const o = obj(t), status = threadStatus(o.status);
  return { id: str(o.id, 200), name: str(o.name, 500), preview: clipHead(o.preview ?? '', CLIP_PREVIEW), cwd: String(o.cwd ?? ''), source: sourceName(o.source),
    updatedAt: Number.isInteger(o.updatedAt) ? o.updatedAt : Number.isInteger(o.createdAt) ? o.createdAt : 0,
    createdAt: Number.isInteger(o.createdAt) ? o.createdAt : 0, status, running: status === 'running' || !!running,
    section: sectionOf(o.section), projectId: typeof o.projectId === 'string' && o.projectId ? o.projectId.slice(0, 200) : null,
    archived: !!archived, branch: str(obj(o.gitInfo).branch, 200), model: str(o.model, 100), effort: effortOf(o.reasoningEffort) };
}

// ---------- 桌面版项目列表（P1.2） ----------
// 来源（按优先级，全部只读）：① app-server 官方实验接口 project/list；② 桌面版自己的 ~/.codex/.codex-global-state.json
// （local-projects / project-order / thread-project-assignments / projectless-thread-ids，老版 electron-saved-workspace-roots）。
// 都拿不到 → source:"none"，手机把所有会话放「最近」，不再按 cwd 造项目。证据见 docs/codex-remote/handoff-remote-ux.md。
const PINNED_SECTION_ID = '01984de2-8f74-7c91-a3b2-5c5e937cf318'; // codex-rs/state/src/lib.rs 内置「Pinned」分组
const PROJECTS_TTL_MS = 60000;
const MODELS_TTL_MS = 10 * 60000;
// 推理强度（app-server ReasoningEffort）；model/list 会给每个模型支持哪些
// 推理强度（app-server ReasoningEffort）；model/list 会给每个模型支持哪些。
// 协议里它是「模型自己声明的任意非空字符串」：自定义模型（如 DeepSeek）会有 ultra 这类不在常见五档里的值，不能按固定名单过滤，
// 否则显示的档位和 Codex 里实际选的对不上
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']); // 常见几档（只作参考）
const isEffort = e => typeof e === 'string' && /^[A-Za-z0-9_.-]{1,20}$/.test(e);
// model/list 的一项 → 手机用的精简结构
function modelOf(m) {
  const o = obj(m), id = str(o.id, 100);
  if (!id) return null;
  const efforts = (Array.isArray(o.supportedReasoningEfforts) ? o.supportedReasoningEfforts : [])
    .map(e => typeof e === 'string' ? e : str(obj(e).reasoningEffort, 20)).filter(isEffort);
  return { id, model: str(o.model, 100) || id, displayName: str(o.displayName, 100) || str(o.model, 100) || id, description: clipHead(o.description ?? '', 300),
    isDefault: !!o.isDefault, defaultEffort: isEffort(o.defaultReasoningEffort) ? o.defaultReasoningEffort : '', efforts: [...new Set(efforts)] };
}
// thread.send 的 model / effort 参数：不传 = 不改；传了就校验
function modelArg(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !/^[A-Za-z0-9_.:/@-]{1,100}$/.test(v)) throw new BridgeError('bad_args', '模型名不对');
  return v;
}
function effortArg(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (!isEffort(v)) throw new BridgeError('bad_args', '不认识的推理强度');
  return v;
}
// 路径归一：去掉 Windows 长路径前缀 \\?\，Windows 路径统一反斜杠 + 小写，去掉末尾分隔符
function normPath(p) {
  let s = typeof p === 'string' ? p.trim() : '';
  if (!s) return '';
  s = s.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '');
  const win = /^[A-Za-z]:/.test(s) || s.startsWith('\\\\') || s.includes('\\');
  if (win) { s = s.replace(/\//g, '\\').toLowerCase(); s = s.length > 3 ? s.replace(/\\+$/, '') : s; }
  else s = s.length > 1 ? s.replace(/\/+$/, '') : s;
  return s;
}
function underRoot(cwd, root) {
  const c = normPath(cwd), r = normPath(root);
  if (!c || !r) return false;
  if (c === r) return true;
  const sep = r.includes('\\') ? '\\' : '/';
  return c.startsWith(r.endsWith(sep) ? r : r + sep);
}
const baseName = p => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '');
// 去重：根目录集合一样的只留第一个（app-server 里可能有同一文件夹的旧记录）
function dedupeProjects(list) {
  const seen = new Set(), out = [];
  for (const x of list) {
    if (!x.id || !x.roots.length) continue;
    const key = x.roots.map(normPath).sort().join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key); out.push(x);
  }
  return out;
}
// project/list 的一项 → { id, name, roots }
function projectOf(p) {
  const o = obj(p), id = str(o.id, 200);
  const roots = (Array.isArray(o.roots) ? o.roots : []).map(r => typeof r === 'string' ? r : str(obj(r).path, 2000)).filter(Boolean).slice(0, 20);
  return { id, name: str(o.name, 200) || baseName(roots[0]), roots };
}
// 桌面版状态文件里的值有时是再编码过一次的 JSON 字符串
function decodeAtom(v) { if (typeof v === 'string') { try { return JSON.parse(v); } catch { return v; } } return v; }
// .codex-global-state.json → { projects, assign:Map(threadId→projectId), projectless:Set }
function projectsFromGlobalState(state) {
  const g = obj(state), get = k => decodeAtom(g[k]);
  const order = (Array.isArray(get('project-order')) ? get('project-order') : []).filter(x => typeof x === 'string');
  let list = [];
  const local = obj(get('local-projects'));
  if (Object.keys(local).length) {
    for (const [k, v] of Object.entries(local)) {
      const o = obj(v), roots = (Array.isArray(o.rootPaths) ? o.rootPaths : Array.isArray(o.roots) ? o.roots : []).map(r => typeof r === 'string' ? r : str(obj(r).path, 2000)).filter(Boolean);
      list.push({ id: str(k, 200), name: str(o.name, 200) || baseName(roots[0]), roots });
    }
  } else {
    const roots = (Array.isArray(get('electron-saved-workspace-roots')) ? get('electron-saved-workspace-roots') : []).filter(x => typeof x === 'string');
    const labels = obj(get('electron-workspace-root-labels'));
    list = roots.map(r => ({ id: 'root:' + normPath(r), name: str(labels[r], 200) || baseName(r), roots: [r] }));
  }
  // 排序：project-order 里的（id 或根目录）在前，按它的顺序；其余保持原顺序
  const rank = x => { let i = order.indexOf(x.id); if (i < 0) i = order.findIndex(o => x.roots.some(r => normPath(r) === normPath(o))); return i < 0 ? 1e9 : i; };
  list = list.map((x, i) => ({ x, i, r: rank(x) })).sort((a, b) => a.r - b.r || a.i - b.i).map(y => y.x);
  const assign = new Map();
  for (const [tid, v] of Object.entries(obj(get('thread-project-assignments')))) {
    const pid = typeof v === 'string' ? v : str(obj(v).projectId, 200);
    if (pid && obj(v).projectKind !== 'remote') assign.set(tid, pid);
  }
  const pl = get('projectless-thread-ids');
  const projectless = new Set(Array.isArray(pl) ? pl.filter(x => typeof x === 'string') : Object.keys(obj(pl)));
  return { projects: dedupeProjects(list.slice(0, 500)), assign, projectless };
}
// 一个会话归哪个项目：明确归属（app-server 的 projectId / 桌面版的 assignment）> 明确无项目 > cwd 在根目录下（取最长的根）
function matchProject(t, info) {
  if (!info || !info.projects.length) return null;
  const ids = new Set(info.projects.map(p => p.id));
  if (t.projectId && ids.has(t.projectId)) return t.projectId;
  const a = info.assign?.get(t.id);
  if (a && ids.has(a)) return a;
  if (info.projectless?.has(t.id)) return null;
  let best = null, len = -1;
  for (const p of info.projects) for (const r of p.roots) { const n = normPath(r).length; if (n > len && underRoot(t.cwd, r)) { best = p.id; len = n; } }
  return best;
}
// 无项目聊天的工作目录：和桌面版一样 <根>/<YYYY-MM-DD>/<slug>；根 = config.toml [desktop] projectlessWorkspaceRoot（只读），默认 ~/Documents/Codex
function readProjectlessRoot(codexHome, fsm = fs) {
  try {
    const t = fsm.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const m = /\[desktop\][^[]*?projectlessWorkspaceRoot\s*=\s*(['"])(.*?)\1/s.exec(t);
    if (m && m[2]) return m[1] === '"' ? m[2].replace(/\\\\/g, '\\') : m[2];
  } catch {}
  return '';
}
function slugOf(text) {
  const s = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return s || 'new-chat';
}
function localDay(ms) { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

// ---------- 额度 ----------
const pct = v => Number.isFinite(+v) ? +v : null;
function windowOf(w) { return w && typeof w === 'object' ? { usedPercent: pct(w.usedPercent), windowMins: Number.isFinite(w.windowDurationMins) ? w.windowDurationMins : null, resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null } : null; }
function limitsFromSnapshot(s, { resetCredits = 0, planType = null, now = Date.now } = {}) {
  if (!s || typeof s !== 'object' || (!s.primary && !s.secondary)) return null;
  return { planType: s.planType ?? planType ?? null, primary: windowOf(s.primary), secondary: windowOf(s.secondary), resetCredits: Number.isFinite(resetCredits) ? resetCredits : 0, updatedAt: Math.floor(now() / 1000) };
}
// 兜底：读最新 rollout 文件最后一条 event_msg/token_count 的 rate_limits（只读打开，只读文件尾部）
function latestRollout(codexHome, fsm = fs, maxDays = 14) {
  const root = path.join(codexHome, 'sessions');
  const subdirs = d => { try { return fsm.readdirSync(d).filter(n => /^\d+$/.test(n)).sort((a, b) => +b - +a); } catch { return []; } };
  const days = [];
  for (const y of subdirs(root)) { for (const m of subdirs(path.join(root, y))) { for (const d of subdirs(path.join(root, y, m))) { days.push(path.join(root, y, m, d)); if (days.length >= maxDays) break; } if (days.length >= maxDays) break; } if (days.length >= maxDays) break; }
  let best = '', bestT = -Infinity;
  for (const dir of days) {
    let names = []; try { names = fsm.readdirSync(dir); } catch {}
    for (const n of names) {
      if (!/^rollout-.*\.jsonl$/.test(n)) continue;
      try { const st = fsm.statSync(path.join(dir, n)); if (st.mtimeMs > bestT) { best = path.join(dir, n); bestT = st.mtimeMs; } } catch {}
    }
  }
  return best;
}
// 会话 rollout 文件尾部最后一条 turn_context：Codex 桌面版每个回合实际用的模型和推理强度（只读打开，只读文件尾部）。
// thread/list 给的 reasoningEffort 常常是空的，这时界面会退回模型默认档，和 Codex 里显示的不一样
function readRolloutTurnContext(file, { fsm = fs, maxBytes = 256 * 1024 } = {}) {
  if (!file) return null;
  let text = '', fd;
  try {
    fd = fsm.openSync(file, 'r');
    const size = fsm.fstatSync(fd).size, start = Math.max(0, size - maxBytes), buf = Buffer.alloc(size - start);
    fsm.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  } catch { return null; } finally { if (fd !== undefined) try { fsm.closeSync(fd); } catch {} }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('turn_context')) continue;
    let j; try { j = JSON.parse(lines[i]); } catch { continue; }
    if (j?.type !== 'turn_context') continue;
    const p = obj(j.payload);
    return { model: str(p.model, 100), effort: isEffort(p.effort) ? p.effort : (isEffort(p.reasoning_effort) ? p.reasoning_effort : '') };
  }
  return null;
}
function rolloutWindow(w, tsMs) {
  if (!w || typeof w !== 'object') return null;
  let resetsAt = Number.isFinite(w.resets_at) ? w.resets_at : null;
  if (resetsAt === null && Number.isFinite(w.resets_in_seconds) && tsMs) resetsAt = Math.round(tsMs / 1000 + w.resets_in_seconds);
  return { usedPercent: pct(w.used_percent), windowMins: Number.isFinite(w.window_minutes) ? w.window_minutes : null, resetsAt };
}
function readRolloutLimits(codexHome, { fsm = fs, maxBytes = 512 * 1024 } = {}) {
  const file = codexHome ? latestRollout(codexHome, fsm) : '';
  if (!file) return null;
  let text = '';
  let fd;
  try {
    fd = fsm.openSync(file, 'r');
    const size = fsm.fstatSync(fd).size, start = Math.max(0, size - maxBytes), buf = Buffer.alloc(size - start);
    fsm.readSync(fd, buf, 0, buf.length, start);
    text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // 第一行可能是半行
  } catch { return null; } finally { if (fd !== undefined) try { fsm.closeSync(fd); } catch {} }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('rate_limits')) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    const p = j?.payload, rl = p?.rate_limits;
    if (j?.type !== 'event_msg' || p?.type !== 'token_count' || !rl || typeof rl !== 'object') continue;
    const ts = Date.parse(j.timestamp) || 0;
    return { planType: rl.plan_type ?? null, primary: rolloutWindow(rl.primary, ts), secondary: rolloutWindow(rl.secondary, ts), resetCredits: 0,
      updatedAt: ts ? Math.floor(ts / 1000) : 0, source: 'rollout' };
  }
  return null;
}

// ---------- 审批 ----------
function shellJoin(argv) { return (Array.isArray(argv) ? argv : []).map(a => { a = String(a); return /[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a; }).join(' '); }
function legacyFiles(fileChanges) {
  return Object.entries(obj(fileChanges)).slice(0, 200).map(([p, c]) => ({ path: str(p, 2000), kind: patchKind(c?.type), diff: clipHead(c?.unified_diff ?? c?.content ?? '', CLIP_DIFF) }));
}
function permissionsText(p) {
  const out = [];
  const fsP = obj(p?.fileSystem), net = obj(p?.network);
  if (Object.keys(fsP).length) out.push('文件：' + clipHead(JSON.stringify(fsP), 600));
  if (Object.keys(net).length) out.push('网络：' + clipHead(JSON.stringify(net), 400));
  return out.join('\n');
}
// 服务端请求 → 事件里的审批描述
function describeApproval(method, p, itemFiles = () => null) {
  const kind = APPROVAL_METHODS[method];
  const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
  const d = { kind, threadId: str(legacy ? p.conversationId : p.threadId, 200), turnId: legacy ? '' : str(p.turnId, 200), human: method === 'item/commandExecution/requestApproval' && p.kind === 'humanCommand' };
  if (method === 'item/commandExecution/requestApproval') { d.command = String(p.command ?? ''); d.cwd = String(p.cwd ?? ''); }
  else if (method === 'execCommandApproval') { d.command = shellJoin(p.command); d.cwd = String(p.cwd ?? ''); }
  else if (method === 'item/fileChange/requestApproval') { d.files = itemFiles(p.itemId) || []; }
  else if (method === 'applyPatchApproval') { d.files = legacyFiles(p.fileChanges); }
  else if (method === 'item/permissions/requestApproval') { d.cwd = String(p.cwd ?? ''); d.permissions = permissionsText(p.permissions); }
  const reason = [str(p.reason, 2000), p.grantRoot ? `申请对 ${str(p.grantRoot, 1000)} 的写入权限` : ''].filter(Boolean).join('\n');
  if (reason) d.reason = reason;
  return d;
}
// 手机 / 电脑的决定 → 回给 app-server 的结果（按各方法的 Response schema）
function approvalResponse(method, decision, params = {}) {
  const human = method === 'item/commandExecution/requestApproval' && params.kind === 'humanCommand';
  if (method === 'item/commandExecution/requestApproval') return { decision: human && decision === 'acceptForSession' ? 'accept' : decision };
  if (method === 'item/fileChange/requestApproval') return { decision };
  if (method === 'item/permissions/requestApproval') {
    if (decision !== 'accept' && decision !== 'acceptForSession') return { permissions: {} };
    const req = obj(params.permissions), grant = {};
    if (req.fileSystem) grant.fileSystem = req.fileSystem;
    if (req.network) grant.network = req.network;
    return { permissions: grant, scope: decision === 'acceptForSession' ? 'session' : 'turn' };
  }
  // 旧版 execCommandApproval / applyPatchApproval：ReviewDecision
  const legacy = { accept: 'approved', acceptForSession: 'approved_for_session', cancel: 'abort' }[decision];
  return { decision: legacy || { denied: { rejection: '用户拒绝了这次操作' } } };
}
const KIND_TEXT = { command: '运行命令', fileChange: '修改文件', permissions: '申请额外权限' };
function approvalDialog(d) {
  const lines = [];
  if (d.command) lines.push('命令：' + d.command);
  if (d.cwd) lines.push('目录：' + d.cwd);
  if (d.files?.length) lines.push('文件：\n' + d.files.slice(0, 20).map(f => `  ${f.kind === 'add' ? '新建' : f.kind === 'delete' ? '删除' : '修改'} ${f.path}`).join('\n') + (d.files.length > 20 ? `\n  …等 ${d.files.length} 个` : ''));
  if (d.permissions) lines.push(d.permissions);
  if (d.reason) lines.push('原因：' + d.reason);
  return { message: `Codex 请求批准：${KIND_TEXT[d.kind] || '操作'}`, detail: clipHead(lines.join('\n'), 7900),
    buttons: d.human ? ['拒绝', '允许'] : ['拒绝', '允许', '本会话都允许'], cancelId: 0, defaultId: 0 };
}
const CHOICE_DECISION = ['decline', 'accept', 'acceptForSession'];

// 和 Codex 桌面版同时开同一个会话等情况：Codex 的报错原样保留，中文包一层
const LOCKISH = /lock|busy|in use|already (running|active|loaded)|another (process|client)|conflict|写锁|占用/i;
function sendError(e) {
  if (e instanceof BridgeError && e.code !== 'codex_error') return e;
  const raw = String(e?.message || e);
  return LOCKISH.test(raw)
    ? new BridgeError('busy', `Codex 正忙，可能这个会话正在 Codex 桌面版里使用。Codex 原话：${raw}`)
    : new BridgeError('codex_error', `Codex 报错：${raw}`);
}

// 用户这版 codex 没有这个方法（method not found / unknown variant）→ code:"unsupported"，手机隐藏对应菜单
const UNSUPPORTED = /method not found|unknown method|unknown variant|no such method|not supported|unsupported/i;
function isUnsupported(e) { return e?.rpcCode === -32601 || (e?.code === 'codex_error' && UNSUPPORTED.test(String(e.message))); }
function manageError(e) {
  if (isUnsupported(e)) return new BridgeError('unsupported', '电脑上的 Codex 版本还不支持这个操作，请先更新 Codex');
  return sendError(e);
}
// 分组名：去掉首尾空白，1–40 字
function needName(v, what = '名字') {
  const n = typeof v === 'string' ? v.trim() : '';
  if (!n) throw new BridgeError('bad_args', `${what}不能为空`);
  if (n.length > 80) throw new BridgeError('bad_args', `${what}太长了`);
  return n;
}
// 颜色：#rgb / #rrggbb 或英文颜色名（Codex 桌面版存的是什么就原样传什么）
function colorArg(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|[a-zA-Z][a-zA-Z0-9_-]{0,30})$/.test(v)) throw new BridgeError('bad_args', '颜色不对');
  return v;
}

// ---------- 电脑桥 ----------
// spawn / findCodex / fsm 都可注入（测试用假 app-server）。offerApproval({ kind, dialog, ttlMs }) 由 main.js 提供：
// 在电脑上放一张 HarkTabs 批准卡片（ApprovalHub），返回 { promise, cancel }，promise 解析为 { choice, via } 或 null。
class CodexBridge extends EventEmitter {
  constructor({ spawn = childProcess.spawn, findCodex: find = () => findCodex(), offerApproval = null, getMode = () => 'approve', log = () => {},
    now = Date.now, idleMs = IDLE_MS, approvalTtlMs = APPROVAL_TTL_MS, deltaMs = DELTA_MS, ringSize = RING_SIZE, backoffMs = BACKOFF_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS, codexHome = '', clientVersion = '0', env = process.env, fsm = fs, idleCheckMs = 60000, homeDir = '' } = {}) {
    super();
    Object.assign(this, { spawnFn: spawn, find, offerApproval, getMode, log, now, idleMs, approvalTtlMs, deltaMs, backoffMs, requestTimeoutMs, clientVersion, env, fsm });
    this.codexHomeOpt = codexHome; this.homeDirOpt = homeDir;
    this.projectInfo = null; this.projectsAt = 0; // 桌面版项目列表缓存 { source, projects, assign, projectless }
    this.models = null; this.modelsAt = 0;        // model/list 缓存（P1.3）
    this.events = new EventLog({ size: ringSize, now });
    this.proc = null;          // { child, rpc, ready, startedAt }
    this.starting = null;
    this.stopping = null;      // 正在主动关掉的 child
    this.closed = false;
    this.info = { codexPath: '', codexVersion: '', codexHome: '', userAgent: '' };
    this.lastError = '';
    this.account = null; this.limits = null; this.resetCredits = 0;
    this.activeTurns = new Map(); // threadId → turnId（运行中）
    this.loaded = new Set();      // 本进程里 resume / start 过的会话
    this.threads = new Map();     // threadId → ThreadSummary（缓存，给 thread.updated 用）
    this.rollouts = new Map();    // threadId → rollout 文件路径（只在电脑这边用，不发给手机；读回合实际的思考强度）
    this.sections = new Map();    // sectionId → { id, name, color? }（缓存，移动分组通知只带 id）
    this.items = new Map();       // itemId → 精简条目（审批时补文件列表）
    this.approvals = new Map();   // requestId → 待答审批
    this.deltas = new Map(); this.deltaTimer = null;
    this.crashes = 0; this.restartTimer = null;
    this.lastActive = now();
    this.idleTimer = setInterval(() => this.checkIdle(), idleCheckMs); this.idleTimer.unref?.();
  }
  get running() { return !!this.proc?.ready; }
  get codexHome() { return this.info.codexHome || this.codexHomeOpt || this.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }
  touch() { this.lastActive = this.now(); }

  // ----- 进程 -----
  ensure() {
    if (this.closed) return Promise.reject(new BridgeError('closed', 'Codex 远控已关闭'));
    if (this.proc?.ready) return Promise.resolve(this.proc.rpc);
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }
  async start() {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const exe = this.find();
    if (!exe) throw new BridgeError('codex_missing', '没找到 Codex：请先安装 Codex 桌面版（或把 codex.exe 放进 PATH）');
    let child;
    try { child = this.spawnFn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, env: this.env }); }
    catch (e) { throw new BridgeError('codex_start', `启动 Codex 失败：${e.message}`); }
    const rpc = new RpcPeer(child, { timeoutMs: this.requestTimeoutMs });
    const proc = { child, rpc, ready: false, startedAt: this.now(), stderr: '' };
    this.proc = proc;
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', s => { proc.stderr = (proc.stderr + s).slice(-2000); });
    child.on('error', e => this.onExit(child, null, e));
    child.on('exit', (code, signal) => this.onExit(child, code, null, signal));
    rpc.on('notification', m => { try { this.onNotification(m); } catch (e) { this.log('WARN', 'Codex 远控：处理通知出错', e.message); } });
    rpc.on('request', m => { try { this.onServerRequest(rpc, m); } catch (e) { rpc.respondError(m.id, -32603, 'HarkTabs 处理出错'); this.log('WARN', 'Codex 远控：处理请求出错', e.message); } });
    try {
      const init = await rpc.request('initialize', { clientInfo: { name: 'harktabs', title: 'HarkTabs', version: String(this.clientVersion) }, capabilities: { experimentalApi: true } }, 20000);
      rpc.notify('initialized');
      const ua = str(init?.userAgent, 300);
      this.info = { codexPath: exe, codexVersion: (/\/(\d+\.\d+\.\d+[^\s;()]*)/.exec(ua) || [])[1] || '', codexHome: str(init?.codexHome, 2000), userAgent: ua };
    } catch (e) {
      this.killProc(proc);
      if (this.proc === proc) this.proc = null;
      throw new BridgeError('codex_start', `启动 Codex 失败：${e.message}`);
    }
    if (this.proc !== proc || rpc.closed) throw new BridgeError('codex_start', '启动 Codex 失败：进程已退出');
    proc.ready = true; this.lastError = ''; this.touch();
    this.log('INFO', `Codex 远控：已启动 app-server ${this.info.codexVersion}`);
    this.emitEvent('bridge.status', {}, { running: true });
    return rpc;
  }
  killProc(proc) {
    if (!proc) return;
    this.stopping = proc.child;
    try { proc.child.stdin.end(); } catch {}
    try { proc.child.kill(); } catch {}
  }
  onExit(child, code, err, signal) {
    const proc = this.proc;
    if (!proc || proc.child !== child) return;
    this.proc = null;
    proc.rpc.close(err ? `Codex 启动失败：${err.message}` : 'Codex 已退出');
    this.activeTurns.clear(); this.loaded.clear();
    this.dropApprovals();
    const intended = this.stopping === child;
    if (intended) { this.stopping = null; this.emitEvent('bridge.status', {}, { running: false }); return; }
    if (!proc.ready) return; // 启动阶段失败：由 start() 报给调用方，不自动重启
    // 崩溃：换 epoch，退避后重启
    if (this.now() - proc.startedAt > STABLE_MS) this.crashes = 0;
    const delay = this.backoffMs[Math.min(this.crashes, this.backoffMs.length - 1)];
    this.crashes++;
    const why = err ? err.message : `退出码 ${code ?? signal}`;
    this.lastError = `Codex 意外退出（${why}），${Math.round(delay / 1000)} 秒后重启`;
    this.log('WARN', 'Codex 远控：' + this.lastError, proc.stderr ? clipTail(proc.stderr, 300) : '');
    this.flushDeltas();
    this.events.restart();
    this.emitEvent('bridge.status', {}, { running: false, error: this.lastError });
    if (this.closed) return;
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.ensure().catch(e => { this.lastError = e.message; this.log('WARN', 'Codex 远控：重启失败', e.message); }); }, delay);
    this.restartTimer.unref?.();
  }
  stop(reason = '') {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const proc = this.proc;
    if (!proc) return;
    if (reason) this.log('INFO', `Codex 远控：关闭 app-server（${reason}）`);
    this.dropApprovals('decline');
    this.killProc(proc);
  }
  checkIdle() {
    if (!this.proc?.ready || this.activeTurns.size || this.approvals.size) return;
    if (this.now() - this.lastActive >= this.idleMs) this.stop('空闲 30 分钟');
  }
  shutdown() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.idleTimer);
    this.stop('关闭远控');
    clearTimeout(this.deltaTimer); this.deltaTimer = null;
  }

  // ----- 事件 -----
  emitEvent(type, ids, data) {
    if (type !== 'item.delta') this.flushDeltas();
    return this.events.push(type, ids, data);
  }
  addDelta(kind, p) {
    const itemId = str(p?.itemId, 200), text = typeof p?.delta === 'string' ? p.delta : '';
    if (!itemId || !text) return;
    const key = itemId + '\u0000' + kind, d = this.deltas.get(key);
    if (d) d.text += text;
    else this.deltas.set(key, { threadId: str(p.threadId, 200), turnId: str(p.turnId, 200), itemId, kind, text });
    if (!this.deltaTimer) { this.deltaTimer = setTimeout(() => this.flushDeltas(), this.deltaMs); this.deltaTimer.unref?.(); }
  }
  flushDeltas() {
    clearTimeout(this.deltaTimer); this.deltaTimer = null;
    if (!this.deltas.size) return;
    const list = [...this.deltas.values()]; this.deltas.clear();
    for (const d of list) this.events.push('item.delta', { threadId: d.threadId, turnId: d.turnId }, { itemId: d.itemId, kind: d.kind, text: d.text });
  }
  waitEvents({ after = 0, waitMs = 0, epoch = '', signal } = {}) { return this.events.wait(after, { waitMs, epoch, signal }); }
  rememberItem(item) {
    if (!item?.id) return;
    this.items.delete(item.id); this.items.set(item.id, item);
    if (this.items.size > 500) this.items.delete(this.items.keys().next().value);
  }
  cacheThread(t) {
    if (!t?.id) return t;
    t.project = matchProject(t, this.projectInfo);
    this.threads.delete(t.id); this.threads.set(t.id, t);
    if (this.threads.size > 2000) this.threads.delete(this.threads.keys().next().value);
    return t;
  }
  threadUpdated(threadId, patch) {
    const base = this.threads.get(threadId) || { id: threadId, name: '', preview: '', cwd: '', source: 'unknown', updatedAt: 0, createdAt: 0, status: 'notLoaded', running: false,
      section: null, projectId: null, archived: false, branch: '', model: '', effort: '' };
    const t = this.cacheThread({ ...base, ...patch });
    t.running = t.status === 'running' || this.activeTurns.has(threadId);
    this.emitEvent('thread.updated', { threadId }, { thread: { ...t } });
  }
  onNotification({ method, params }) {
    const p = obj(params);
    switch (method) {
      case 'turn/started': {
        const turn = obj(p.turn);
        if (p.threadId && turn.id) this.activeTurns.set(p.threadId, turn.id);
        return this.emitEvent('turn.started', { threadId: p.threadId, turnId: turn.id }, { status: str(turn.status, 40) || 'inProgress' });
      }
      case 'turn/completed': {
        const turn = obj(p.turn);
        if (this.activeTurns.get(p.threadId) === turn.id) this.activeTurns.delete(p.threadId);
        const data = { status: str(turn.status, 40) || 'completed' };
        if (turn.error?.message) data.error = clipHead(turn.error.message, 1000);
        // TurnError.codexErrorInfo（app-server v2）：例如 "usageLimitExceeded"（撞订阅限额）、{ httpConnectionFailed: {…} }；统筹中心据此识别限额中断
        const info = errorInfoOf(turn.error);
        if (info) data.errorInfo = info;
        return this.emitEvent('turn.completed', { threadId: p.threadId, turnId: turn.id }, data);
      }
      case 'item/started': case 'item/completed': {
        const item = simplifyItem(p.item);
        this.rememberItem(item);
        return this.emitEvent(method === 'item/started' ? 'item.started' : 'item.completed', { threadId: p.threadId, turnId: p.turnId }, { item });
      }
      case 'item/agentMessage/delta': return this.addDelta('agent', p);
      case 'item/reasoning/summaryTextDelta': return this.addDelta('reasoning', p);
      case 'item/commandExecution/outputDelta': return this.addDelta('command', p);
      case 'serverRequest/resolved': {
        // app-server 自己收回了这条请求（例如回合被停止）：卡片撤掉，不再回应
        for (const a of this.approvals.values()) if (a.rpcId === p.requestId) { this.finishApproval(a.requestId, 'cancel', 'pc', { respond: false }); break; }
        return;
      }
      case 'thread/started': {
        const t = threadSummary(p.thread);
        if (t.id) { this.cacheThread(t); this.emitEvent('thread.updated', { threadId: t.id }, { thread: { ...t } }); }
        return;
      }
      case 'thread/status/changed': return p.threadId && this.threadUpdated(p.threadId, { status: threadStatus(p.status) });
      case 'thread/name/updated': return p.threadId && this.threadUpdated(p.threadId, { name: str(p.threadName, 500) });
      case 'thread/archived': return p.threadId && this.threadUpdated(p.threadId, { archived: true });
      case 'thread/unarchived': return p.threadId && this.threadUpdated(p.threadId, { archived: false });
      case 'thread/section/changed': case 'threadSection/changed': {
        // ThreadSectionChangedNotification：只带 id；名字和颜色从缓存补，手机收到 section.changed 会重拉 sections.list
        if (!p.threadId) return;
        const sectionId = typeof p.sectionId === 'string' && p.sectionId ? p.sectionId.slice(0, 200) : null;
        this.emitEvent('section.changed', { threadId: p.threadId }, { threadId: p.threadId, sectionId });
        return this.threadUpdated(p.threadId, { section: sectionId ? (this.sections.get(sectionId) || { id: sectionId, name: '' }) : null });
      }
      case 'project/changed': this.projectsAt = 0; return this.emitEvent('projects.changed', {}, { projectId: str(p.projectId, 200), changeType: str(p.changeType, 20) });
      case 'thread/project/updated': return p.threadId && this.threadUpdated(p.threadId, { projectId: typeof p.projectId === 'string' && p.projectId ? p.projectId.slice(0, 200) : null });
      case 'thread/closed': this.loaded.delete(p.threadId); return;
      case 'account/rateLimits/updated': {
        const limits = limitsFromSnapshot(p.rateLimits, { resetCredits: this.resetCredits, planType: this.account?.planType, now: this.now });
        if (limits) { this.limits = limits; this.emitEvent('limits.updated', {}, { limits }); }
        return;
      }
      default: return;
    }
  }

  // ----- 审批 -----
  onServerRequest(rpc, m) {
    const kind = APPROVAL_METHODS[m.method];
    if (!kind) return rpc.respondError(m.id, -32601, `HarkTabs 远控暂不支持这个请求：${str(m.method, 100)}`);
    const p = obj(m.params);
    const d = describeApproval(m.method, p, id => this.items.get(id)?.files || null);
    const requestId = 'ap_' + crypto.randomBytes(9).toString('base64url');
    const a = { requestId, rpcId: m.id, rpc, method: m.method, params: p, d, timer: null, card: null };
    this.approvals.set(requestId, a);
    a.timer = setTimeout(() => this.finishApproval(requestId, 'decline', 'timeout'), this.approvalTtlMs);
    a.timer.unref?.();
    const ev = { requestId, kind };
    for (const k of ['command', 'cwd', 'reason', 'files', 'permissions']) if (d[k] !== undefined && d[k] !== '') ev[k] = d[k];
    this.emitEvent('approval.request', { threadId: d.threadId, turnId: d.turnId }, ev);
    // 电脑上的批准卡片：谁先答算谁
    try {
      const card = this.offerApproval?.({ kind: 'codex', dialog: approvalDialog(d), ttlMs: this.approvalTtlMs + 5000 });
      if (card) {
        a.card = card;
        Promise.resolve(card.promise).then(r => {
          if (!r) return this.finishApproval(requestId, 'decline', 'pc');
          this.finishApproval(requestId, CHOICE_DECISION[r.choice] || 'decline', r.via === 'phone' ? 'phone' : 'pc');
        }, () => {});
      }
    } catch (e) { this.log('WARN', 'Codex 远控：放批准卡片失败', e.message); }
  }
  finishApproval(requestId, decision, by, { respond = true } = {}) {
    const a = this.approvals.get(requestId);
    if (!a) return false;
    this.approvals.delete(requestId);
    clearTimeout(a.timer);
    try { a.card?.cancel?.(); } catch {}
    if (respond && !a.rpc.closed) a.rpc.respond(a.rpcId, approvalResponse(a.method, decision, a.params));
    this.emitEvent('approval.resolved', { threadId: a.d.threadId, turnId: a.d.turnId }, { requestId, decision, by });
    return true;
  }
  // 进程没了：卡片撤掉（进程已不在，不用回应）
  dropApprovals(decision = 'cancel') {
    for (const id of [...this.approvals.keys()]) this.finishApproval(id, decision, 'pc', { respond: decision !== 'cancel' });
  }

  // ----- 额度 -----
  async readLimits() {
    try {
      const rpc = await this.ensure();
      const r = await rpc.request('account/rateLimits/read');
      if (Number.isFinite(r?.rateLimitResetCredits?.availableCount)) this.resetCredits = r.rateLimitResetCredits.availableCount;
      const limits = limitsFromSnapshot(r?.rateLimits, { resetCredits: this.resetCredits, planType: this.account?.planType, now: this.now });
      if (limits) return (this.limits = limits);
    } catch (e) { this.log('INFO', 'Codex 远控：读额度失败，改读 rollout', e.message); }
    const fallback = readRolloutLimits(this.codexHome, { fsm: this.fsm });
    if (fallback) { fallback.resetCredits = this.resetCredits; return (this.limits = fallback); }
    return this.limits;
  }
  async readAccount(rpc) {
    try {
      const r = await rpc.request('account/read', {});
      const a = obj(r?.account);
      this.account = a.type ? { type: str(a.type, 40), planType: a.planType ?? null } : null;
    } catch { /* 读不到就算了 */ }
    return this.account;
  }

  // ----- op -----
  async call(op, args) {
    try {
      this.touch();
      const fn = OPS[op];
      if (!fn) throw new BridgeError('unknown_op', '不认识的操作');
      return { ok: true, result: await fn.call(this, obj(args)) };
    } catch (e) {
      const be = e instanceof BridgeError ? e : new BridgeError('error', e?.message || '出错了');
      return { ok: false, error: be.message, code: be.code };
    }
  }
  async opStatus() {
    let error = '';
    try { const rpc = await this.ensure(); if (!this.account) await this.readAccount(rpc); }
    catch (e) { error = e.message; }
    const limits = await this.readLimits().catch(() => this.limits);
    const r = { running: this.running, codexVersion: this.info.codexVersion, codexPath: this.info.codexPath, account: this.account,
      limits: limits || null, mode: normMode(this.getMode()), lastSeq: this.events.seq, epoch: this.events.epoch };
    if (error || this.lastError) r.error = error || this.lastError;
    return r;
  }
  // ----- 桌面版项目列表（只读） -----
  get homeDir() { return this.homeDirOpt || this.env.USERPROFILE || this.env.HOME || os.homedir(); }
  async loadProjects(rpc, force = false) {
    if (!force && this.projectInfo && this.now() - this.projectsAt < PROJECTS_TTL_MS) return this.projectInfo;
    let info = null;
    try {
      const list = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const params = { limit: 100 };
        if (cursor) params.cursor = cursor;
        const r = await rpc.request('project/list', params);
        for (const x of Array.isArray(r?.data) ? r.data : []) list.push(projectOf(x));
        cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
        if (!cursor) break;
      }
      const projects = dedupeProjects(list);
      if (projects.length) info = { source: 'app-server', projects, assign: new Map(), projectless: new Set() };
    } catch (e) { this.log('INFO', 'Codex 远控：project/list 不可用，改读桌面版状态文件', e.message); }
    // 官方接口拿不到时，或者为了「明确无项目 / 明确归属」：只读桌面版状态文件
    let gs = null;
    try { gs = projectsFromGlobalState(JSON.parse(this.fsm.readFileSync(path.join(this.codexHome, '.codex-global-state.json'), 'utf8'))); } catch {}
    if (!info && gs?.projects.length) info = { source: 'desktop-state', ...gs };
    else if (info && gs) { info.projectless = gs.projectless; if (gs.projects.every(p => info.projects.some(q => q.id === p.id))) info.assign = gs.assign; }
    this.projectInfo = info || { source: 'none', projects: [], assign: new Map(), projectless: new Set() };
    this.projectsAt = this.now();
    for (const t of this.threads.values()) t.project = matchProject(t, this.projectInfo);
    return this.projectInfo;
  }
  projectsOut() {
    const i = this.projectInfo;
    return { source: i?.source || 'none', projects: (i?.projects || []).map(p => ({ id: p.id, name: p.name, roots: p.roots.slice() })) };
  }
  async opProjectsList(a) {
    const rpc = await this.ensure();
    await this.loadProjects(rpc, a.refresh === true);
    return this.projectsOut();
  }
  // ----- 模型列表（P1.3）：model/list，翻页、不要隐藏的；缓存 10 分钟 -----
  async opModelsList(a) {
    if (a.refresh !== true && this.models && this.now() - this.modelsAt < MODELS_TTL_MS) return { models: this.models.map(m => ({ ...m, efforts: m.efforts.slice() })) };
    const rpc = await this.ensure();
    const list = [];
    let cursor;
    for (let page = 0; page < 10; page++) {
      const params = { limit: 100, includeHidden: false };
      if (cursor) params.cursor = cursor;
      let r;
      try { r = await rpc.request('model/list', params); } catch (e) { throw manageError(e); }
      for (const x of Array.isArray(r?.data) ? r.data : []) { const m = modelOf(x); if (m && !obj(x).hidden && !list.some(y => y.id === m.id)) list.push(m); }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
      if (!cursor) break;
    }
    this.models = list.slice(0, 100); this.modelsAt = this.now();
    return { models: this.models.map(m => ({ ...m, efforts: m.efforts.slice() })) };
  }
  // thread/start、thread/resume、turn/start 之后：把会话当前的模型 / 推理强度记进缓存，发 thread.updated
  noteModel(threadId, model, effort) {
    const patch = {};
    if (typeof model === 'string' && model) patch.model = model.slice(0, 100);
    if (isEffort(effort)) patch.effort = effort;
    if (!Object.keys(patch).length) return;
    const old = this.threads.get(threadId);
    if (old && Object.entries(patch).every(([k, v]) => old[k] === v)) return;
    this.threadUpdated(threadId, patch);
  }
  async opThreadsList(a) {
    const rpc = await this.ensure();
    await this.loadProjects(rpc).catch(() => null);
    // 默认只列 cli、vscode 来源；手机新开的会话来源是 appServer，也要列出来（子代理的不列）
    const params = { limit: intIn(a.limit, 1, 100, 50), sortKey: 'updated_at', sourceKinds: LIST_SOURCES };
    if (typeof a.cursor === 'string' && a.cursor) params.cursor = a.cursor.slice(0, 4000);
    if (typeof a.search === 'string' && a.search.trim()) params.searchTerm = a.search.trim().slice(0, 200);
    const archived = a.archived === true;
    if (archived) params.archived = true;
    // sectionId：不传 = 所有分组；null = 只要没分组的；字符串 = 只要这个分组的
    if (a.sectionId === null) params.sectionId = null;
    else if (a.sectionId !== undefined) params.sectionId = needId(a.sectionId, '分组 ID 不对');
    const r = await rpc.request('thread/list', params);
    for (const t of Array.isArray(r?.data) ? r.data : []) { const f = rolloutPathOf(t?.path); if (f && t?.id) { this.rollouts.delete(t.id); this.rollouts.set(t.id, f); if (this.rollouts.size > 2000) this.rollouts.delete(this.rollouts.keys().next().value); } }
    const threads = (Array.isArray(r?.data) ? r.data : []).map(t => this.cacheThread(threadSummary(t, this.activeTurns.has(t?.id), { archived }))).map(t => ({ ...t }));
    for (const t of threads) if (t.section) this.sections.set(t.section.id, t.section);
    const out = { threads, nextCursor: r?.nextCursor ?? null };
    if (!params.cursor) { const po = this.projectsOut(); out.projects = po.projects; out.projectsSource = po.source; }
    return out;
  }
  async opThreadTurns(a) {
    const threadId = needId(a.threadId);
    const rpc = await this.ensure();
    const params = { threadId, limit: intIn(a.limit, 1, 50, 20), itemsView: 'full', sortDirection: 'desc' };
    if (typeof a.cursor === 'string' && a.cursor) params.cursor = a.cursor.slice(0, 4000);
    const r = await rpc.request('thread/turns/list', params);
    // 打开会话时按 rollout 里最后一个回合校正思考强度（桌面版里改过档位，thread/list 不一定带）
    if (!params.cursor) { const c = readRolloutTurnContext(this.rollouts.get(threadId) || ''); if (c && c.effort) this.noteModel(threadId, '', c.effort); }
    const turns = Array.isArray(r?.data) ? r.data : [];
    // 万一服务端没给全条目（itemsView 不是 full），按回合补拉 thread/items/list
    for (const t of turns) if (t && t.id && t.itemsView && t.itemsView !== 'full') t.items = await this.loadItems(rpc, threadId, t.id);
    return { turns: turns.map(simplifyTurn), nextCursor: r?.nextCursor ?? null };
  }
  async loadItems(rpc, threadId, turnId) {
    const items = [];
    let cursor;
    for (let page = 0; page < 5; page++) {
      const params = { threadId, turnId, limit: 200, sortDirection: 'asc' };
      if (cursor) params.cursor = cursor;
      const r = await rpc.request('thread/items/list', params);
      for (const e of Array.isArray(r?.data) ? r.data : []) if (e?.item) items.push(e.item);
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return items;
  }
  async opThreadSend(a) {
    const text = typeof a.text === 'string' ? a.text : '';
    if (!text.trim()) throw new BridgeError('bad_args', '消息不能为空');
    if (text.length > MAX_TEXT) throw new BridgeError('bad_args', `消息太长（最多 ${MAX_TEXT} 字）`);
    const mode = a.mode === 'full' || a.mode === 'approve' ? a.mode : normMode(this.getMode());
    // 模型 / 推理强度（P1.3）：turn/start 的 model / effort 对「本回合及之后的回合」生效；不传 = 用会话当前的
    const model = modelArg(a.model), effort = effortArg(a.effort);
    const input = [{ type: 'text', text, text_elements: [] }];
    const rpc = await this.ensure();
    let threadId = a.threadId === undefined || a.threadId === null || a.threadId === '' ? '' : needId(a.threadId);
    if (threadId) {
      // 正在运行：改用 turn/steer 中途补一句（Codex 桌面版的 followUpQueueMode 也是 steer）
      const active = this.activeTurns.get(threadId);
      if (active) {
        try {
          const r = await rpc.request('turn/steer', { threadId, input, expectedTurnId: active });
          return { threadId, turnId: str(r?.turnId, 200) || active, steered: true };
        } catch (e) {
          if (this.activeTurns.get(threadId) === active) throw sendError(e); // 还在跑却补不进去 → 报错；已结束 → 下面正常开新回合
        }
      }
      if (!this.loaded.has(threadId)) {
        let rr;
        try { rr = await rpc.request('thread/resume', { threadId, excludeTurns: true }); } catch (e) { throw sendError(e); }
        this.loaded.add(threadId);
        this.noteModel(threadId, rr?.model, rr?.reasoningEffort);
      }
    } else {
      const cwd = await this.newThreadCwd(rpc, a, text);
      let r;
      const sp = { cwd, approvalPolicy: MODES[mode].approvalPolicy };
      if (model) sp.model = model;
      try { r = await rpc.request('thread/start', sp); } catch (e) { throw sendError(e); }
      threadId = str(r?.thread?.id, 200);
      if (!threadId) throw new BridgeError('codex_error', 'Codex 没有返回新会话');
      this.loaded.add(threadId);
      const t = threadSummary(r.thread);
      if (typeof r?.model === 'string' && r.model) t.model = r.model.slice(0, 100);
      if (isEffort(r?.reasoningEffort)) t.effort = r.reasoningEffort;
      this.cacheThread(t);
    }
    let r;
    const tp = { threadId, input, ...modeParams(mode) };
    if (model) tp.model = model;
    if (effort) tp.effort = effort;
    try { r = await rpc.request('turn/start', tp); } catch (e) { throw sendError(e); }
    if (model || effort) this.noteModel(threadId, model, effort);
    const turn = obj(r?.turn);
    if (turn.id && (!turn.status || turn.status === 'inProgress')) this.activeTurns.set(threadId, turn.id);
    return { threadId, turnId: str(turn.id, 200) };
  }
  // 新会话的工作目录：选了项目 → 项目的第一个根目录；给了 cwd → 用它；都没有 → 和桌面版一样的无项目文件夹
  async newThreadCwd(rpc, a, text) {
    const isAbs = p => path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
    if (typeof a.projectId === 'string' && a.projectId) {
      const info = await this.loadProjects(rpc);
      const p = info.projects.find(x => x.id === a.projectId);
      if (!p) throw new BridgeError('bad_args', '电脑上的 Codex 里没有这个项目了，请刷新列表');
      return p.roots[0];
    }
    const cwd = typeof a.cwd === 'string' ? a.cwd.trim() : '';
    if (cwd) { if (!isAbs(cwd)) throw new BridgeError('bad_args', '工作目录要写完整路径'); return cwd; }
    const P = this.homeDir.includes('\\') || /^[A-Za-z]:/.test(this.homeDir) ? path.win32 : path.posix;
    const root = readProjectlessRoot(this.codexHome, this.fsm) || P.join(this.homeDir, 'Documents', 'Codex');
    const day = P.join(root, localDay(this.now())), slug = slugOf(text);
    let dir = P.join(day, slug);
    for (let i = 2; i < 100 && this.exists(dir); i++) dir = P.join(day, `${slug}-${i}`);
    try { this.fsm.mkdirSync(dir, { recursive: true }); } catch (e) { throw new BridgeError('error', `建不了无项目会话的文件夹：${e.message}`); }
    return dir;
  }
  exists(p) { try { this.fsm.statSync(p); return true; } catch { return false; } }
  async opThreadInterrupt(a) {
    const threadId = needId(a.threadId);
    const rpc = await this.ensure();
    let turnId = this.activeTurns.get(threadId);
    if (!turnId) {
      const r = await rpc.request('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' }).catch(() => null);
      const t = Array.isArray(r?.data) ? r.data[0] : null;
      if (t?.status === 'inProgress') turnId = t.id;
    }
    if (!turnId) return {};
    try { await rpc.request('turn/interrupt', { threadId, turnId }); } catch (e) { throw sendError(e); }
    return {};
  }
  async opApprovalAnswer(a) {
    const requestId = typeof a.requestId === 'string' ? a.requestId.slice(0, 100) : '';
    if (!DECISIONS.has(a.decision)) throw new BridgeError('bad_args', '不认识的决定');
    if (!this.finishApproval(requestId, a.decision, 'phone')) throw new BridgeError('gone', '这条审批已经处理过或已过期');
    return {};
  }
  // ----- 分组 / 重命名 / 归档 / 分叉（P1.1）：全部走 app-server 官方接口，HarkTabs 不碰 ~/.codex -----
  async manage(method, params) {
    const rpc = await this.ensure();
    try { return await rpc.request(method, params); } catch (e) { throw manageError(e); }
  }
  async opSectionsList() {
    const sections = [];
    let cursor;
    for (let page = 0; page < 20; page++) {
      const params = { limit: 100 };
      if (cursor) params.cursor = cursor;
      const r = await this.manage('threadSection/list', params);
      for (const x of Array.isArray(r?.data) ? r.data : []) { const sec = sectionOf(x); if (sec) sections.push(sec); }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
      if (!cursor) break;
    }
    this.sections = new Map(sections.map(x => [x.id, x]));
    return { sections };
  }
  sectionDone(r, why) {
    const section = sectionOf(r?.section);
    if (!section) throw new BridgeError('codex_error', 'Codex 没有返回分组');
    this.sections.set(section.id, section);
    // 改名改色后，缓存里这个分组的会话也跟着变
    for (const t of this.threads.values()) if (t.section?.id === section.id) t.section = section;
    this.emitEvent('section.changed', {}, { sectionId: section.id, reason: why });
    return { section };
  }
  async opSectionCreate(a) {
    const params = { name: needName(a.name, '分组名') };
    const color = colorArg(a.color);
    if (color) params.appearance = { color };
    return this.sectionDone(await this.manage('threadSection/create', params), 'create');
  }
  async opSectionUpdate(a) {
    const params = { sectionId: needId(a.sectionId, '分组 ID 不对'), name: needName(a.name, '分组名') };
    // color 不传 = 保留原样；传 null / '' = 清掉颜色；传颜色 = 换成它（保留原来的图标）
    const color = colorArg(a.color);
    if (color !== undefined) {
      const icon = this.sections.get(params.sectionId)?.icon;
      params.appearance = color === null && !icon ? null : { color, ...(icon ? { icon } : {}) };
    }
    return this.sectionDone(await this.manage('threadSection/update', params), 'update');
  }
  async opSectionDelete(a) {
    const sectionId = needId(a.sectionId, '分组 ID 不对');
    await this.manage('threadSection/delete', { sectionId });
    this.sections.delete(sectionId);
    // 会话不删，只是移出分组
    for (const t of this.threads.values()) if (t.section?.id === sectionId) t.section = null;
    this.emitEvent('section.changed', {}, { sectionId, reason: 'delete' });
    return {};
  }
  async opThreadMove(a) {
    const threadId = needId(a.threadId);
    if (a.sectionId !== null && typeof a.sectionId !== 'string') throw new BridgeError('bad_args', '要选一个分组（或不分组）');
    const sectionId = a.sectionId === null || a.sectionId === '' ? null : needId(a.sectionId, '分组 ID 不对');
    const params = { threadId, sectionId };
    if (typeof a.beforeThreadId === 'string' && a.beforeThreadId) params.beforeThreadId = needId(a.beforeThreadId);
    await this.manage('thread/section/move', params);
    this.threadUpdated(threadId, { section: sectionId ? (this.sections.get(sectionId) || { id: sectionId, name: '' }) : null });
    return {};
  }
  async opThreadRename(a) {
    const threadId = needId(a.threadId), name = needName(a.name, '会话名');
    await this.manage('thread/name/set', { threadId, name });
    this.threadUpdated(threadId, { name: name.slice(0, 500) });
    return {};
  }
  async opThreadArchive(a) {
    const threadId = needId(a.threadId);
    if (this.activeTurns.has(threadId)) throw new BridgeError('busy', '这个会话还在运行，先停止再归档');
    await this.manage('thread/archive', { threadId });
    this.threadUpdated(threadId, { archived: true });
    return {};
  }
  async opThreadUnarchive(a) {
    const threadId = needId(a.threadId);
    const r = await this.manage('thread/unarchive', { threadId });
    if (r?.thread?.id === threadId) this.cacheThread(threadSummary(r.thread, this.activeTurns.has(threadId)));
    this.threadUpdated(threadId, { archived: false });
    return {};
  }
  async opThreadFork(a) {
    const threadId = needId(a.threadId);
    const r = await this.manage('thread/fork', { threadId, excludeTurns: true });
    const t = threadSummary(r?.thread);
    if (!t.id) throw new BridgeError('codex_error', 'Codex 没有返回新会话');
    this.cacheThread(t); this.loaded.add(t.id);
    this.emitEvent('thread.updated', { threadId: t.id }, { thread: { ...t } });
    return { threadId: t.id };
  }
  async opLimits() {
    const limits = await this.readLimits();
    if (!limits) throw new BridgeError('unavailable', '暂时读不到 Codex 额度');
    return limits;
  }
}
function needId(v, msg = '会话 ID 不对') {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(v)) throw new BridgeError('bad_args', msg);
  return v;
}
const OPS = Object.freeze({
  status: CodexBridge.prototype.opStatus,
  'threads.list': CodexBridge.prototype.opThreadsList,
  'projects.list': CodexBridge.prototype.opProjectsList, // P1.2
  'models.list': CodexBridge.prototype.opModelsList,     // P1.3
  'thread.turns': CodexBridge.prototype.opThreadTurns,
  'thread.send': CodexBridge.prototype.opThreadSend,
  'thread.interrupt': CodexBridge.prototype.opThreadInterrupt,
  'approval.answer': CodexBridge.prototype.opApprovalAnswer,
  limits: CodexBridge.prototype.opLimits,
  // P1.1
  'sections.list': CodexBridge.prototype.opSectionsList,
  'section.create': CodexBridge.prototype.opSectionCreate,
  'section.update': CodexBridge.prototype.opSectionUpdate,
  'section.delete': CodexBridge.prototype.opSectionDelete,
  'thread.move': CodexBridge.prototype.opThreadMove,
  'thread.rename': CodexBridge.prototype.opThreadRename,
  'thread.archive': CodexBridge.prototype.opThreadArchive,
  'thread.unarchive': CodexBridge.prototype.opThreadUnarchive,
  'thread.fork': CodexBridge.prototype.opThreadFork,
});

module.exports = { errorInfoOf, CodexBridge, BridgeError, EventLog, RpcPeer, findCodex, lineSplitter, modeParams, MODES, simplifyItem, simplifyTurn, threadSummary, sectionOf,
  limitsFromSnapshot, readRolloutLimits, readRolloutTurnContext, isEffort, normPath, underRoot, matchProject, projectsFromGlobalState, dedupeProjects, slugOf, readProjectlessRoot, PINNED_SECTION_ID, modelOf, EFFORTS, describeApproval, approvalResponse, approvalDialog, APPROVAL_METHODS, OPS, IDLE_MS, APPROVAL_TTL_MS };
