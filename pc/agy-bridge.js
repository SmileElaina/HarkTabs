'use strict';
// Antigravity 手机远控：电脑桥。
// HarkTabs 在后台拉起一个 `agy acp`（Antigravity CLI 的 ACP 模式：stdio，一行一条 JSON-RPC 2.0），当「翻译官」：
// 手机经手机同步服务（phone-sync.js 的 /harktabs/agy/*，签名 + 整包加密）发来 op，这里翻译成 ACP 方法；
// agy 推来的 session/update 整理成和 Codex 桥同样格式的事件（turn.* / item.* / approval.* / thread.updated），
// 放进环形缓存，手机长轮询取 —— 手机端的会话页可以直接复用 Codex 那一套。协议见 docs/codex-remote/antigravity.md。
// 只读原则：这里绝不写 ~/.gemini 或 Antigravity 的任何设置文件；权限档只在 HarkTabs 里实现（审批时替用户选，永远不选 allow_always）。
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { EventLog, BridgeError, lineSplitter, normPath, underRoot } = require('./codex-bridge');
const { SqliteFile } = require('./sqlite-read');

const IDLE_MS = 30 * 60000;          // 空闲 30 分钟且没有运行中的回合 / 待批准 → 关掉 agy
const APPROVAL_TTL_MS = 10 * 60000;  // 审批 10 分钟没人答 → reject_once（没有就 cancelled）
const DELTA_MS = 100;                // 同一条目 100ms 内的增量合并成一条事件
const RING_SIZE = 2000;
const REQUEST_TIMEOUT_MS = 60000;
const LOAD_TIMEOUT_MS = 120000;
const PROMPT_TIMEOUT_MS = 6 * 3600000; // 一轮最长 6 小时（防止永远挂着）
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000, 60000]; // 崩溃重启退避：1,2,4…最多 60 秒
const STABLE_MS = 60000;
const LIST_MAX_PAGES = 50;
const MAX_TEXT = 20000;
const MAX_IMAGES = 4;
const MAX_IMAGE_B64 = 6 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CLIP_OUTPUT = 4000, CLIP_DIFF = 4000;
const MAX_TURNS_KEPT = 40;           // 每个会话在内存里记住的回合数
const PROJECTS_TTL_MS = 60000;       // 桌面版项目列表缓存 1 分钟
const OUTSIDE_PROJECT = 'outside-of-project';
const HISTORY_ONLY_ON_PC = '这段对话的历史只能在电脑上看，可以直接接着聊';

const str = (v, n = 1000) => typeof v === 'string' ? v.slice(0, n) : '';
const clipHead = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const clipTail = (s, n) => { s = String(s ?? ''); return s.length > n ? '…' + s.slice(s.length - n + 1) : s; };
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const arr = v => Array.isArray(v) ? v : [];
const newEpoch = () => crypto.randomBytes(8).toString('hex');
const normMode = m => m === 'full' ? 'full' : 'approve';
const isAbs = p => path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
function needId(v, msg = '会话 ID 不对') {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(v)) throw new BridgeError('bad_args', msg);
  return v;
}
// ACP 的时间：ISO 字符串 / 秒 / 毫秒 → 秒
function toSec(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v > 1e11 ? v / 1000 : v);
  if (typeof v === 'string' && v) { const t = Date.parse(v); if (Number.isFinite(t)) return Math.floor(t / 1000); if (/^\d+$/.test(v)) return toSec(Number(v)); }
  return 0;
}

// ---------- 找 agy ----------
// 先找 %LOCALAPPDATA%\agy\bin\agy.exe，找不到再找 PATH 里的 agy（Windows 只认 agy.exe，不经 shell）
function findAgy({ env = process.env, platform = process.platform, fsm = fs } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const local = env.LOCALAPPDATA || env.LocalAppData;
  if (win && local) {
    const f = P.join(local, 'agy', 'bin', 'agy.exe');
    try { if (fsm.statSync(f).isFile()) return f; } catch {}
  }
  const name = win ? 'agy.exe' : 'agy';
  for (const raw of String(env.PATH || env.Path || '').split(win ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const f = P.join(dir, name);
    try { if (fsm.statSync(f).isFile()) return f; } catch {}
  }
  return '';
}

// ---------- JSON-RPC 2.0（ACP 带 jsonrpc 字段） ----------
class AcpPeer extends EventEmitter {
  constructor(child, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    super();
    this.child = child; this.timeoutMs = timeoutMs; this.nextId = 1; this.pending = new Map(); this.closed = false;
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', lineSplitter(l => this.onLine(l)));
    child.stdin.on?.('error', () => {});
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
    if (m.error) p.reject(Object.assign(new BridgeError('agy_error', str(m.error.message, 2000) || 'Antigravity 返回错误'), { rpcCode: m.error.code, data: m.error.data }));
    else p.resolve(m.result ?? null);
  }
  write(o) {
    if (this.closed) throw new BridgeError('not_running', 'Antigravity 没在运行');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  }
  request(method, params, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeoutMs > 0 ? setTimeout(() => { this.pending.delete(id); reject(new BridgeError('timeout', `Antigravity 没有回应（${method}）`)); }, timeoutMs) : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try { this.write(params === undefined ? { id, method } : { id, method, params }); }
      catch (e) { this.pending.delete(id); clearTimeout(timer); reject(e); }
    });
  }
  notify(method, params) { this.write(params === undefined ? { method } : { method, params }); }
  respond(id, result) { try { this.write({ id, result }); } catch {} }
  respondError(id, code, message) { try { this.write({ id, error: { code, message } }); } catch {} }
  close(reason = 'Antigravity 已退出') {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new BridgeError('not_running', reason)); }
    this.pending.clear();
  }
}

// ---------- ACP 内容 → 文字 ----------
function blockText(c) {
  // 多块：文字接在一起，图片等占位另起一行
  if (Array.isArray(c)) return c.map(x => obj(x).type === 'text' ? blockText(x) : (blockText(x) ? '\n' + blockText(x) : '')).join('').replace(/^\n/, '');
  const o = obj(c);
  if (o.type === 'text') return String(o.text ?? '');
  if (o.type === 'image') return '[图片]';
  if (o.type === 'audio') return '[语音]';
  if (o.type === 'resource_link') return '@' + str(o.name || o.uri, 300);
  if (o.type === 'resource') return '@' + str(obj(o.resource).uri, 300);
  return '';
}
// 简单 diff：去掉相同的开头 / 结尾行，中间旧的标 -、新的标 +
function makeDiff(oldText, newText) {
  const a = oldText == null ? [] : String(oldText).split('\n'), b = String(newText ?? '').split('\n');
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const del = a.slice(i, a.length - j), add = b.slice(i, b.length - j);
  const out = [`@@ -${i + 1},${del.length} +${i + 1},${add.length} @@`, ...del.map(l => '-' + l), ...add.map(l => '+' + l)];
  return clipHead(out.join('\n'), CLIP_DIFF);
}
const TOOL_STATUS = { pending: 'inProgress', in_progress: 'inProgress', completed: 'completed', failed: 'failed' };
const toolStatus = s => TOOL_STATUS[s] || (typeof s === 'string' && s ? s.slice(0, 30) : 'inProgress');
function commandOf(raw) {
  const ri = obj(raw.rawInput);
  const c = ri.command ?? ri.cmd ?? ri.commandLine;
  if (Array.isArray(c)) return c.map(String).join(' ');
  if (typeof c === 'string' && c) return c;
  return str(raw.title, 2000);
}
function toolOutput(raw) {
  const parts = [];
  for (const c of arr(raw.content)) { const o = obj(c); if (o.type === 'content') parts.push(blockText(o.content)); }
  const ro = raw.rawOutput;
  if (typeof ro === 'string') parts.push(ro);
  else if (ro && typeof ro === 'object') for (const k of ['output', 'stdout', 'stderr', 'result']) if (typeof ro[k] === 'string' && ro[k]) parts.push(ro[k]);
  return parts.filter(Boolean).join('\n');
}
function toolFiles(raw) {
  const files = [];
  for (const c of arr(raw.content)) {
    const o = obj(c);
    if (o.type !== 'diff' || typeof o.path !== 'string') continue;
    const kind = o.oldText == null ? 'add' : (raw.kind === 'delete' && !o.newText ? 'delete' : 'update');
    files.push({ path: str(o.path, 2000), kind, diff: makeDiff(o.oldText, o.newText) });
  }
  if (!files.length && ['edit', 'delete', 'move'].includes(raw.kind)) {
    for (const l of arr(raw.locations)) if (typeof l?.path === 'string') files.push({ path: str(l.path, 2000), kind: raw.kind === 'delete' ? 'delete' : 'update', diff: '' });
  }
  return files.slice(0, 200);
}
// 一次工具调用（tool_call + 之后的 tool_call_update 合并后）→ 和 Codex 桥一样的精简条目
function toolItem(id, raw) {
  const status = toolStatus(raw.status);
  if (raw.kind === 'execute') {
    const r = { id, kind: 'command', command: commandOf(raw), cwd: str(obj(raw.rawInput).cwd, 1000), status, output: clipTail(toolOutput(raw), CLIP_OUTPUT) };
    const ro = obj(raw.rawOutput), code = ro.exitCode ?? ro.exit_code;
    if (Number.isInteger(code)) r.exitCode = code;
    return r;
  }
  const files = toolFiles(raw);
  if (files.length) return { id, kind: 'fileChange', status, files };
  return { id, kind: 'tool', name: str(raw.title, 200) || str(raw.kind, 40) || '工具', status, summary: clipHead(toolOutput(raw), 300) };
}
function planItem(id, entries) {
  const mark = s => s === 'completed' ? '☑' : s === 'in_progress' ? '▶' : '☐';
  return { id, kind: 'other', type: 'plan', summary: clipHead(arr(entries).map(e => `${mark(e?.status)} ${str(e?.content, 300)}`).join('\n'), 2000) };
}
// ACP 的 session/request_permission → 审批描述（和 Codex 桥的 approval.request 同样的字段）
function describeAgyApproval(p, cwd = '') {
  const tc = obj(p.toolCall);
  const kind = tc.kind === 'execute' ? 'command' : ['edit', 'delete', 'move'].includes(tc.kind) ? 'fileChange' : 'permissions';
  const d = { kind, threadId: str(p.sessionId, 200) };
  if (kind === 'command') { d.command = commandOf(tc); d.cwd = str(obj(tc.rawInput).cwd, 1000) || cwd; }
  else if (kind === 'fileChange') d.files = toolFiles(tc);
  else if (cwd) d.cwd = cwd;
  const title = str(tc.title, 2000);
  if (title && title !== d.command) d.reason = title;
  return d;
}
// 选项过滤：永远不给 allow_always / reject_always
function safeOptions(options) {
  return arr(options).filter(o => o && typeof o.optionId === 'string' && (o.kind === 'allow_once' || o.kind === 'reject_once'))
    .map(o => ({ optionId: o.optionId.slice(0, 200), name: str(o.name, 100), kind: o.kind }));
}
// 手机 / 电脑的决定 → ACP 回应
function permissionOutcome(options, decision) {
  const pick = kind => arr(options).find(o => o?.kind === kind && typeof o.optionId === 'string');
  if (decision === 'accept') { const o = pick('allow_once'); if (o) return { outcome: { outcome: 'selected', optionId: o.optionId } }; }
  if (decision === 'decline') { const o = pick('reject_once'); if (o) return { outcome: { outcome: 'selected', optionId: o.optionId } }; }
  return { outcome: { outcome: 'cancelled' } };
}
const KIND_TEXT = { command: '运行命令', fileChange: '修改文件', permissions: '使用工具' };
function agyApprovalDialog(d, canAccept) {
  const lines = [];
  if (d.reason) lines.push(d.reason);
  if (d.command) lines.push('命令：' + d.command);
  if (d.cwd) lines.push('目录：' + d.cwd);
  if (d.files?.length) lines.push('文件：\n' + d.files.slice(0, 20).map(f => `  ${f.kind === 'add' ? '新建' : f.kind === 'delete' ? '删除' : '修改'} ${f.path}`).join('\n') + (d.files.length > 20 ? `\n  …等 ${d.files.length} 个` : ''));
  return { message: `Antigravity 请求批准：${KIND_TEXT[d.kind] || '操作'}`, detail: clipHead(lines.join('\n'), 7900),
    buttons: canAccept ? ['拒绝', '允许'] : ['拒绝'], cancelId: 0, defaultId: 0 };
}

// agy 的报错：原文保留，中文包一层；疑似被桌面版占用 → busy
const LOCKISH = /lock|busy|in use|already (running|active|loaded|open)|another (process|client|window)|conflict|concurren|占用/i;
function agyError(e, what = '') {
  if (e instanceof BridgeError && e.code !== 'agy_error') return e;
  const raw = String(e?.message || e);
  if (LOCKISH.test(raw)) return new BridgeError('busy', `Antigravity 正忙，可能这个对话正在 Antigravity 桌面版里打开。Antigravity 原话：${raw}`);
  if (e?.rpcCode === -32601 || /method not found/i.test(raw)) return new BridgeError('unsupported', `电脑上的 Antigravity 版本还不支持${what || '这个操作'}，请先更新。原话：${raw}`);
  return new BridgeError('agy_error', `Antigravity 报错：${raw}`);
}

function modesOf(m) {
  const o = obj(m);
  const available = arr(o.availableModes).filter(x => typeof x?.id === 'string').slice(0, 20).map(x => ({ id: x.id.slice(0, 60), name: str(x.name, 100) || x.id.slice(0, 60) }));
  return { currentModeId: str(o.currentModeId, 60), available };
}

// ACP configOptions（规范 session-config-options）：只要 select 类，分组的 options 拍平 → [{ id, name, category, currentValue, options:[{value,name}] }]
function configOptionsOf(list) {
  const out = [];
  for (const x of arr(list).slice(0, 20)) {
    const o = obj(x), id = str(o.id, 100);
    if (!id || (o.type && o.type !== 'select')) continue;
    const options = [];
    for (const g of arr(o.options).slice(0, 100)) {
      const flat = Array.isArray(g?.options) ? g.options : [g];
      for (const v of flat.slice(0, 100)) {
        const value = typeof v?.value === 'string' ? v.value.slice(0, 200) : '';
        if (value && !options.some(q => q.value === value)) options.push({ value, name: str(v.name, 100) || value });
      }
    }
    out.push({ id, name: str(o.name, 100) || id, category: str(o.category, 40), currentValue: typeof o.currentValue === 'string' ? o.currentValue.slice(0, 200) : '', options: options.slice(0, 100) });
  }
  return out;
}
// 「自动放行」类模式：批准授权档时要切回 default；plan、accept-edits 是用户自己选的，保留
const AUTO_MODE = /^(auto|auto[_-]?edit|yolo|bypass.*|full.*)$/i;
const optName = (s, cat) => { const c = s.configOptions.find(o => o.category === cat); if (!c) return ''; return c.options.find(v => v.value === c.currentValue)?.name || c.currentValue; };

// ---------- 桌面版项目（全部只读） ----------
// Antigravity 的 ACP 不给项目，但 `agy acp` 的 session/list 列的就是桌面版的对话，所以按桌面版自己的文件分组：
//   ~/.gemini/config/projects/<id>.json                项目定义 { id, name, projectResources.resources[].folderUri }；带 sidecar 键的是内部项目，不显示
//   ~/.gemini/antigravity/conversation_summaries.db    对话 → 项目（conversation_summaries.project_id；"outside-of-project" = 不属于项目）
//   ~/.gemini/antigravity-cli/conversation_summaries.db 同样的表（CLI 的），桌面版库里没有的对话再查这里
//   %APPDATA%/Antigravity/app_storage.json             projectsOrder（JSON 字符串编码的 id 数组）= 桌面版侧栏顺序；这个文件里还有账号邮箱，只取 projectsOrder，不记日志
// 库里没有的对话：cwd 落在项目文件夹里就归那个项目，否则「最近」。任何一处读不了 → 退回全部放「最近」，不报错给手机。
// file:///e%3A/x、/e%3A/x（agy 1.5.9 session/list 的 cwd 有时是这样）→ e:/x
function fsPathOf(v) {
  let s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (/^file:\/\//i.test(s)) s = s.replace(/^file:\/\/(localhost(?=\/))?/i, '');
  if (/%[0-9a-f]{2}/i.test(s)) { try { s = decodeURIComponent(s); } catch {} }
  if (/^\/[A-Za-z]:([\\/]|$)/.test(s)) s = s.slice(1);
  return s;
}
// 给人看 / 给 agy 当 cwd 的 Windows 路径：盘符大写、反斜杠
function displayPath(p) {
  const s = fsPathOf(p);
  return /^[A-Za-z]:([\\/]|$)/.test(s) ? s[0].toUpperCase() + s.slice(1).replace(/\//g, '\\') : s;
}
const decodeAtom = v => { if (typeof v === 'string') { try { return JSON.parse(v); } catch { return v; } } return v; };
function readJson(fsm, f) { return JSON.parse(String(fsm.readFileSync(f, 'utf8')).replace(/^\uFEFF/, '')); }
// conversation_summaries.db → { assign: Map(对话 id → project_id), dirs: Map(对话 id → 真实文件夹，没有就 '') }
// workspace_uris 是 JSON 字符串数组（file:///e%3A/x）；桌面版「不在项目里」的对话这一列是空的 —— 它们本来就没有文件夹
function readAgyAssign(file, fsm) {
  const m = new Map(), dirs = new Map();
  const db = new SqliteFile(file, { fsm });
  if (!db.hasTable('conversation_summaries')) return Object.assign(m, { dirs });
  for (const r of db.rows('conversation_summaries')) {
    const id = typeof r.conversation_id === 'string' ? r.conversation_id : '';
    if (!id) continue;
    const pid = typeof r.project_id === 'string' ? r.project_id : '';
    if (pid) m.set(id, pid.slice(0, 200));
    let uris = [];
    if (typeof r.workspace_uris === 'string' && r.workspace_uris.trim()) { try { uris = arr(JSON.parse(r.workspace_uris)); } catch { uris = []; } }
    const dir = uris.map(u => typeof u === 'string' ? displayPath(u) : '').find(d => d && isAbs(d)) || '';
    dirs.set(id, dir.slice(0, 2000));
  }
  return Object.assign(m, { dirs });
}
// 两个对话索引库（桌面版优先，CLI 补缺）→ { assign, dirs }；读不了的库跳过
function readAgyConversations({ home, fsm = fs, log = () => {} }) {
  const assign = new Map(), dirs = new Map();
  if (!home) return { assign, dirs };
  for (const sub of ['antigravity', 'antigravity-cli']) {
    try {
      const a = readAgyAssign(path.join(home, '.gemini', sub, 'conversation_summaries.db'), fsm);
      for (const [k, v] of a) if (!assign.has(k)) assign.set(k, v);
      for (const [k, v] of a.dirs) if (!dirs.get(k)) dirs.set(k, v);
    } catch (e) { if (e?.code !== 'ENOENT') log('INFO', `Antigravity 远控：${sub} 对话索引读不了`, e.message); }
  }
  return { assign, dirs };
}
function readAgyProjects({ home, appData, fsm = fs, log = () => {} }) {
  const conv = readAgyConversations({ home, fsm, log });
  const none = { source: 'none', projects: [], assign: conv.assign, dirs: conv.dirs };
  if (!home) return none;
  const dir = path.join(home, '.gemini', 'config', 'projects');
  let names = [];
  try { names = fsm.readdirSync(dir).filter(n => /\.json$/i.test(n)).slice(0, 1000); } catch { return none; }
  const list = [];
  for (const n of names) {
    try {
      const o = obj(readJson(fsm, path.join(dir, n)));
      if ('sidecar' in o) continue; // swarm/swarm_board 之类的内部项目
      const id = str(o.id, 200) || n.replace(/\.json$/i, '').slice(0, 200);
      const roots = arr(obj(o.projectResources).resources).map(r => displayPath(obj(r).folderUri)).filter(Boolean).slice(0, 20);
      if (!id || !roots.length) continue;
      let mtime = 0; try { mtime = fsm.statSync(path.join(dir, n)).mtimeMs || 0; } catch {}
      list.push({ id, name: str(o.name, 200) || roots[0].replace(/[\\/]+$/, '').split(/[\\/]/).pop(), roots, mtime });
    } catch (e) { log('INFO', 'Antigravity 远控：项目文件读不了', n, e.message); }
  }
  if (!list.length) return none;
  // 顺序：projectsOrder 里有的按它排（可能有已删除项目的旧 id，跳过）；其余按名字
  let order = [];
  if (appData) {
    try { const v = decodeAtom(obj(readJson(fsm, path.join(appData, 'Antigravity', 'app_storage.json'))).projectsOrder); if (Array.isArray(v)) order = v.filter(x => typeof x === 'string'); } catch {}
  }
  const rank = p => { const i = order.indexOf(p.id); return i < 0 ? 1e9 : i; };
  list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || b.mtime - a.mtime);
  return { source: 'desktop', projects: list.map(({ id, name, roots }) => ({ id, name, roots })), assign: conv.assign, dirs: conv.dirs };
}
// ---------- 桌面版对话的历史（只读 ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl） ----------
// agy acp 的 session/load 不回放桌面版对话（桌面版的回合存在 ~/.gemini/antigravity/conversations/<id>.db，是私有 protobuf，不解析），
// 但桌面版自己会写一份明文的 JSONL 记录：一行一步 { step_index, source, type, status, created_at, content, thinking, tool_calls, error, media }。
//   USER_INPUT（content 里 <USER_REQUEST>…</USER_REQUEST> 是用户原话）/ PLANNER_RESPONSE（content 回复、thinking 思考、tool_calls 工具调用）/
//   GENERIC（上一批工具调用的结果，按顺序对应）/ ERROR_MESSAGE / SYSTEM_MESSAGE（不显示）
// 只读这个文件；读不了、格式不对 → null（手机上提示「历史只能在电脑上看，可以直接接着聊」）。
const TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;
// "Wed 2026-11-11 1:30 PM (UTC+08:00)" → 秒
function agyTime(v) {
  const m = /(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*\(UTC([+-])(\d{2}):?(\d{2})\)/i.exec(String(v || ''));
  if (!m) return toSec(v);
  let h = Number(m[4]) % (m[7] ? 12 : 24);
  if (m[7] && m[7].toUpperCase() === 'PM') h += 12;
  const off = (m[8] === '-' ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10]));
  return Math.floor((Date.UTC(+m[1], +m[2] - 1, +m[3], h, +m[5], +(m[6] || 0)) - off * 60000) / 1000);
}
function userRequestText(c) {
  const s = String(c ?? '');
  const parts = [...s.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)].map(x => x[1].trim()).filter(Boolean);
  if (parts.length) return parts.join('\n');
  return s.replace(/<([A-Z_]+)>[\s\S]*?<\/\1>/g, '').trim();
}
const argVal = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
function transcriptTool(id, call, result) {
  const name = str(call?.name, 200) || '工具', a = {};
  for (const [k, v] of Object.entries(obj(call?.args))) a[k.toLowerCase()] = argVal(v);
  const status = !result ? 'completed' : result.failed ? 'failed' : 'completed';
  const out = result ? result.text : '';
  if (/command|terminal|shell/i.test(name) && (a.commandline || a.command)) {
    return { id, kind: 'command', command: str(String(a.commandline ?? a.command), 4000), cwd: str(a.cwd, 1000), status, output: clipTail(out, CLIP_OUTPUT) };
  }
  const file = a.targetfile || a.absolutepath || a.filepath || a.file;
  if (/write|replace|edit|create_file|delete_file/i.test(name) && typeof file === 'string' && file) {
    return { id, kind: 'fileChange', status, files: [{ path: str(file, 2000), kind: /write|create/i.test(name) && a.overwrite !== true ? 'add' : /delete/i.test(name) ? 'delete' : 'update', diff: '' }] };
  }
  const what = [a.path, a.query, a.url, a.searchpath, a.pattern, a.directorypath, file].find(x => typeof x === 'string' && x) || '';
  return { id, kind: 'tool', name, status, summary: clipHead(out || what, 300) };
}
// JSONL 文字 → 回合（和 ACP 回放出来的一样的结构）。prefix 让回合 / 条目 id 每次读都一样
function transcriptTurns(text, prefix) {
  const turns = [];
  let t = null, pending = [];
  const open = at => { t = { id: `${prefix}-t${turns.length + 1}`, status: 'completed', startedAt: at, completedAt: at, items: [], open: null, n: 0, live: false, fromTranscript: true }; turns.push(t); pending = []; };
  let steps = 0;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object') continue;
    steps++;
    const at = agyTime(o.created_at), type = String(o.type || ''), idx = Number.isInteger(o.step_index) ? o.step_index : steps;
    if (type === 'USER_INPUT') {
      open(at);
      const imgs = arr(o.media).filter(m => /^image\//.test(str(obj(m).mime_type, 60))).length;
      const txt = [userRequestText(o.content), ...Array(Math.min(imgs, 10)).fill('[图片]')].filter(Boolean).join('\n');
      t.items.push({ id: `${t.id}-u`, kind: 'user', text: clipHead(txt || '[消息]', 200000) });
      continue;
    }
    if (type === 'SYSTEM_MESSAGE') {
      // 手机经桌面版 agentapi send-message 发的消息，桌面版记成系统消息：「[Message] … content=原话」→ 当成用户的话显示
      const m = /\[Message\][^\n]*?\scontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(String(o.content ?? ''));
      if (m && m[1].trim()) { open(at); t.items.push({ id: `${t.id}-u`, kind: 'user', text: clipHead(m[1].trim(), 200000) }); }
      continue;
    }
    if (!t) open(at);
    if (at) t.completedAt = Math.max(t.completedAt, at);
    if (type === 'PLANNER_RESPONSE') {
      if (typeof o.thinking === 'string' && o.thinking.trim()) t.items.push({ id: `${t.id}-s${idx}-r`, kind: 'reasoning', text: clipHead(o.thinking, 200000) });
      if (typeof o.content === 'string' && o.content.trim()) t.items.push({ id: `${t.id}-s${idx}-a`, kind: 'agent', text: clipHead(o.content.replace(/^\n+/, ''), 200000) });
      arr(o.tool_calls).slice(0, 50).forEach((c, i) => {
        const it = transcriptTool(`${t.id}-s${idx}-c${i}`, c, null);
        t.items.push(it); pending.push({ it, call: c });
      });
      continue;
    }
    if (type === 'GENERIC') {
      const p = pending.shift();
      if (!p) continue;
      const body = String(o.content ?? '').replace(/^(Created At|Completed At):[^\n]*\n/gm, '');
      const failed = String(o.status || '').toUpperCase() === 'ERROR' || !!o.error;
      const res = { text: body || str(typeof o.error === 'string' ? o.error : obj(o.error).message, 2000), failed };
      const i = t.items.indexOf(p.it);
      if (i >= 0) t.items[i] = transcriptTool(p.it.id, p.call, res);
      continue;
    }
    if (type === 'ERROR_MESSAGE') {
      const msg = str(typeof o.error === 'string' ? o.error : obj(o.error).userErrorMessage || obj(o.error).message, 1500) || str(o.content, 1500);
      t.items.push({ id: `${t.id}-s${idx}-e`, kind: 'agent', text: '出错了：' + (msg || 'Antigravity 这一步出错了') });
    }
  }
  for (const x of turns) if (x.items.length && !x.completedAt) x.completedAt = x.startedAt;
  return turns;
}
function readTailText(fsm, f, maxBytes) {
  let st; try { st = fsm.statSync(f); } catch { return null; }
  if (!st.isFile()) return null;
  if (st.size <= maxBytes) return String(fsm.readFileSync(f, 'utf8'));
  // 太大：只读最后 16MB（丢掉开头半行）
  const fd = fsm.openSync(f, 'r');
  try { const b = Buffer.alloc(maxBytes); const n = fsm.readSync(fd, b, 0, b.length, st.size - b.length); const t = b.subarray(0, n).toString('utf8'); return t.slice(t.indexOf('\n') + 1); }
  finally { try { fsm.closeSync(fd); } catch {} }
}
// transcript.jsonl 会截断超过约 4000 字的 content（标 truncated_fields: ["content"]）；遇到用户或回复正文被截断时，从同目录 transcript_full.jsonl 补回原文
function restoreTruncatedSteps(text, fullFile, fsm) {
  if (!text.includes('"truncated_fields"')) return text;
  const lines = text.split('\n'), need = new Set();
  for (const l of lines) {
    if (!l.includes('"truncated_fields"')) continue;
    try {
      const o = JSON.parse(l);
      if (o && o.type !== 'GENERIC' && Number.isInteger(o.step_index) && Array.isArray(o.truncated_fields) && o.truncated_fields.includes('content')) need.add(o.step_index);
    } catch {}
  }
  if (!need.size) return text;
  const fullText = readTailText(fsm, fullFile, TRANSCRIPT_MAX_BYTES * 2);
  if (!fullText) return text;
  const fullByStep = new Map();
  for (const l of fullText.split('\n')) {
    if (!l.trim()) continue;
    try { const o = JSON.parse(l); if (o && need.has(o.step_index)) fullByStep.set(o.step_index, l); } catch {}
  }
  if (!fullByStep.size) return text;
  return lines.map(l => {
    if (!l.includes('"truncated_fields"')) return l;
    try { const o = JSON.parse(l); if (o && fullByStep.has(o.step_index)) return fullByStep.get(o.step_index); } catch {}
    return l;
  }).join('\n');
}
function readAgyTranscript({ home, id, fsm = fs, subs = ['antigravity', 'antigravity-cli'] }) {
  if (!home || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return null;
  for (const sub of subs) {
    const logsDir = path.join(home, '.gemini', sub, 'brain', id, '.system_generated', 'logs');
    const raw = readTailText(fsm, path.join(logsDir, 'transcript.jsonl'), TRANSCRIPT_MAX_BYTES);
    if (raw === null) continue;
    const text = restoreTruncatedSteps(raw, path.join(logsDir, 'transcript_full.jsonl'), fsm);
    const turns = transcriptTurns(text, `dt-${id.slice(-8)}`);
    if (turns.length) return { turns, source: sub, text };
  }
  return null;
}
// 一个对话归哪个项目：库里的 project_id（outside-of-project / 不认识的项目 → 最近）> cwd 在项目文件夹里（取最长的）
function matchAgyProject(s, info) {
  if (!info || !info.projects.length) return null;
  if (info.assign.has(s.id)) { const pid = info.assign.get(s.id); return pid !== OUTSIDE_PROJECT && info.projects.some(p => p.id === pid) ? pid : null; }
  const cwd = fsPathOf(s.cwd);
  let best = null, len = -1;
  for (const p of info.projects) for (const r of p.roots) { const n = normPath(r).length; if (n > len && underRoot(cwd, r)) { best = p.id; len = n; } }
  return best;
}

// ---------- 往桌面版对话里发消息：桌面版自带的 agentapi（~/.gemini/antigravity/bin/agentapi.bat = language_server.exe agentapi） ----------
// agy acp 打不开桌面版建的对话（trajectory not found，官方 issue #1672），改用桌面版自己的 send-message，消息进的是桌面版里同一段对话。
// 要桌面版开着：地址和本地令牌读 ~/.gemini/antigravity/daemon/hub_<端口>.json（pid 还活着的那个），只在发送时读，不记日志、不存。
// 桌面版把这样发进来的消息记成「系统消息」，回复照样写进 transcript.jsonl，这里轮询它。
function findDesktopLs({ home, fsm = fs, alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } } }) {
  const dir = path.join(home, '.gemini', 'antigravity', 'daemon');
  let names; try { names = fsm.readdirSync(dir); } catch { return null; }
  const list = [];
  for (const n of names) {
    if (!/^hub_\d+\.json$/.test(n)) continue;
    try {
      const f = path.join(dir, n), j = readJson(fsm, f);
      const pid = Number(j.pid), port = Number(j.httpPort), csrf = str(j.csrfToken, 200);
      if (!Number.isInteger(pid) || !Number.isInteger(port) || port <= 0 || port > 65535 || !csrf || !alive(pid)) continue;
      list.push({ pid, port, csrf, mtime: fsm.statSync(f).mtimeMs || 0 });
    } catch {}
  }
  list.sort((a, b) => b.mtime - a.mtime);
  return list[0] || null;
}
function findAgentApiExe({ home, fsm = fs }) {
  try {
    const bat = String(fsm.readFileSync(path.join(home, '.gemini', 'antigravity', 'bin', 'agentapi.bat'), 'utf8'));
    const m = /"([^"\r\n]*language_server(?:\.exe)?)"\s+agentapi/i.exec(bat);
    if (m && fsm.existsSync(m[1])) return m[1];
  } catch {}
  return '';
}
// 最后一步是不带工具调用、已完成的回复 → 这一轮结束；最后一步是报错 → 失败
function transcriptTail(text, afterStep) {
  let last = null, n = 0;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object' || !(Number(o.step_index) > afterStep)) continue;
    n++; last = o;
  }
  if (!last) return { steps: 0, done: false, failed: false };
  const st = String(last.status || '').toUpperCase(), ty = String(last.type || '');
  return { steps: n, done: n > 1 && ty === 'PLANNER_RESPONSE' && st === 'DONE' && !arr(last.tool_calls).length, failed: n > 1 && ty === 'ERROR_MESSAGE' };
}
function maxStep(text) {
  let m = -1;
  for (const line of String(text || '').split('\n')) { const x = /"step_index"\s*:\s*(\d+)/.exec(line); if (x) m = Math.max(m, +x[1]); }
  return m;
}

// ---------- 电脑桥 ----------
// spawn / findAgy / timers 都可注入（测试用假 agy、假时钟）。offerApproval({ kind, dialog, ttlMs }) 由 main.js 提供，同 Codex 桥。
class AgyBridge extends EventEmitter {
  constructor({ spawn = childProcess.spawn, findAgy: find = () => findAgy(), offerApproval = null, getMode = () => 'approve', log = () => {},
    now = Date.now, idleMs = IDLE_MS, approvalTtlMs = APPROVAL_TTL_MS, deltaMs = DELTA_MS, ringSize = RING_SIZE, backoffMs = BACKOFF_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS, loadTimeoutMs = LOAD_TIMEOUT_MS, promptTimeoutMs = PROMPT_TIMEOUT_MS, clientVersion = '0', env = process.env,
    idleCheckMs = 60000, timers = { setTimeout, clearTimeout }, home = '', appData = '', fsm = fs, launchCwd = '',
    execFile = childProcess.execFile, desktopLs = null, desktopPollMs = 2000 } = {}) {
    super();
    Object.assign(this, { spawnFn: spawn, find, offerApproval, getMode, log, now, idleMs, approvalTtlMs, deltaMs, backoffMs, requestTimeoutMs,
      loadTimeoutMs, promptTimeoutMs, clientVersion, env, timers, fsm, execFileFn: execFile, desktopPollMs });
    this.desktopLs = desktopLs || (() => findDesktopLs({ home: this.home, fsm: this.fsm }));
    // 桌面版项目只读这两个目录（测试指到临时目录）
    this.home = home || env.USERPROFILE || env.HOME || os.homedir();
    this.appData = appData || env.APPDATA || '';
    this.projectInfo = null; this.projectsAt = 0;
    // agy 的启动目录：明确用用户主目录（不继承 HarkTabs 自己的启动目录）。agy 把「没有文件夹」的对话的 cwd 报成它自己的启动目录，
    // 所以 session/list 里 cwd == 启动目录、索引库里又没有文件夹的对话 → 「目录未知」；打开 / 续聊这种对话时也用这个目录
    this.launchCwd = launchCwd || this.home;
    this.events = new EventLog({ size: ringSize, now });
    this.proc = null; this.starting = null; this.stopping = null; this.closed = false;
    this.info = { agyPath: '', agyVersion: '', loadSession: false, image: false };
    this.lastError = '';
    this.sessions = new Map();    // sessionId → 会话（缓存 + 本进程里的回合）
    this.restoring = new Set();   // 正在恢复设置的会话（这期间的模式 / 设置变化不算用户选择）
    this.approvals = new Map();   // requestId → 待答审批
    this.turnSeq = 0;
    this.deltas = new Map(); this.deltaTimer = null;
    this.crashes = 0; this.restartTimer = null;
    this.lastActive = now();
    this.idleTimer = setInterval(() => this.checkIdle(), idleCheckMs); this.idleTimer.unref?.();
  }
  get running() { return !!this.proc?.ready; }
  touch() { this.lastActive = this.now(); }
  activeCount() { let n = 0; for (const s of this.sessions.values()) if (s.active) n++; return n; }

  // ----- 进程 -----
  ensure() {
    if (this.closed) return Promise.reject(new BridgeError('closed', 'Antigravity 远控已关闭'));
    if (this.proc?.ready) return Promise.resolve(this.proc.rpc);
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }
  async start() {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const exe = this.find();
    if (!exe) throw new BridgeError('agy_missing', '没找到 Antigravity CLI：请先安装 Antigravity（或把 agy.exe 放进 PATH）');
    let child;
    // 启动目录：主目录存在就用它（明确、固定）；不存在（测试里的假主目录）就不指定
    let cwd = '';
    try { if (this.launchCwd && this.fsm.statSync(this.launchCwd).isDirectory()) cwd = this.launchCwd; } catch {}
    this.spawnCwd = cwd || process.cwd();
    try { child = this.spawnFn(exe, ['acp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, env: this.env, ...(cwd ? { cwd } : {}) }); }
    catch (e) { throw new BridgeError('agy_start', `启动 Antigravity 失败：${e.message}`); }
    const rpc = new AcpPeer(child, { timeoutMs: this.requestTimeoutMs });
    const proc = { child, rpc, ready: false, startedAt: this.now(), stderr: '' };
    this.proc = proc;
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', s => { proc.stderr = (proc.stderr + s).slice(-2000); });
    child.on('error', e => this.onExit(child, null, e));
    child.on('exit', (code, signal) => this.onExit(child, code, null, signal));
    rpc.on('notification', m => { try { this.onNotification(m); } catch (e) { this.log('WARN', 'Antigravity 远控：处理通知出错', e.message); } });
    rpc.on('request', m => { try { this.onAgentRequest(rpc, m); } catch (e) { rpc.respondError(m.id, -32603, 'HarkTabs 处理出错'); this.log('WARN', 'Antigravity 远控：处理请求出错', e.message); } });
    try {
      const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'harktabs', title: 'HarkTabs', version: String(this.clientVersion) } }, 20000);
      const caps = obj(init?.agentCapabilities);
      this.info = { agyPath: exe, agyVersion: str(obj(init?.agentInfo).version, 60), loadSession: caps.loadSession === true, image: obj(caps.promptCapabilities).image === true };
    } catch (e) {
      this.killProc(proc);
      if (this.proc === proc) this.proc = null;
      throw new BridgeError('agy_start', `启动 Antigravity 失败：${e.message}`);
    }
    if (this.proc !== proc || rpc.closed) throw new BridgeError('agy_start', '启动 Antigravity 失败：进程已退出');
    proc.ready = true; this.lastError = ''; this.touch();
    this.log('INFO', `Antigravity 远控：已启动 agy acp ${this.info.agyVersion}`);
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
    proc.rpc.close(err ? `Antigravity 启动失败：${err.message}` : 'Antigravity 已退出');
    this.dropApprovals();
    for (const s of this.sessions.values()) s.loaded = false; // 新进程里要重新 session/load
    const intended = this.stopping === child;
    if (intended) { this.stopping = null; this.emitEvent('bridge.status', {}, { running: false }); return; }
    if (!proc.ready) return;
    if (this.now() - proc.startedAt > STABLE_MS) this.crashes = 0;
    const delay = this.backoffMs[Math.min(this.crashes, this.backoffMs.length - 1)];
    this.crashes++;
    const why = err ? err.message : `退出码 ${code ?? signal}`;
    this.lastError = `Antigravity 意外退出（${why}），${Math.round(delay / 1000)} 秒后重启`;
    this.log('WARN', 'Antigravity 远控：' + this.lastError, proc.stderr ? clipTail(proc.stderr, 300) : '');
    this.flushDeltas();
    this.events.restart();
    this.emitEvent('bridge.status', {}, { running: false, error: this.lastError });
    if (this.closed) return;
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.ensure().catch(e => { this.lastError = e.message; this.log('WARN', 'Antigravity 远控：重启失败', e.message); }); }, delay);
    this.restartTimer.unref?.();
  }
  stop(reason = '') {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const proc = this.proc;
    if (!proc) return;
    if (reason) this.log('INFO', `Antigravity 远控：关闭 agy（${reason}）`);
    this.dropApprovals('decline');
    this.killProc(proc);
  }
  checkIdle() {
    if (!this.proc?.ready || this.activeCount() || this.approvals.size) return;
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
  addDelta(threadId, turnId, itemId, kind, text) {
    if (!text) return;
    const key = itemId + '\u0000' + kind, d = this.deltas.get(key);
    if (d) d.text += text; else this.deltas.set(key, { threadId, turnId, itemId, kind, text });
    if (!this.deltaTimer) { this.deltaTimer = setTimeout(() => this.flushDeltas(), this.deltaMs); this.deltaTimer.unref?.(); }
  }
  flushDeltas() {
    clearTimeout(this.deltaTimer); this.deltaTimer = null;
    if (!this.deltas.size) return;
    const list = [...this.deltas.values()]; this.deltas.clear();
    for (const d of list) this.events.push('item.delta', { threadId: d.threadId, turnId: d.turnId }, { itemId: d.itemId, kind: d.kind, text: d.text });
  }
  waitEvents({ after = 0, waitMs = 0, epoch = '', signal } = {}) { return this.events.wait(after, { waitMs, epoch, signal }); }

  // ----- 会话缓存 -----
  sess(id, patch = {}) {
    let s = this.sessions.get(id);
    if (!s) {
      s = { id, cwd: '', title: '', updatedAt: 0, loaded: false, modes: { currentModeId: '', available: [] }, turns: [], active: null, collect: null, tools: new Map(), permMode: '', replayed: -1,
        // configOptions：模型 / 思考强度等；want：手机（或 agent 自己）选过的值和模式，只存内存，session/load 被 agy 重置后用它恢复（agy #1460）
        configOptions: [], want: { config: {}, mode: '' } };
      this.sessions.set(id, s);
      if (this.sessions.size > 500) { for (const [k, v] of this.sessions) { if (!v.active && k !== id) { this.sessions.delete(k); break; } } }
    }
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && v !== '' && v !== 0) s[k] = v;
    return s;
  }
  summary(s) {
    const running = !!s.active;
    return { id: s.id, name: s.title, preview: '', cwd: s.cwd, ...(s.cwdUnknown ? { cwdUnknown: true } : {}), source: 'antigravity', updatedAt: s.updatedAt, createdAt: 0,
      status: running ? 'running' : (s.loaded ? 'idle' : 'notLoaded'), running, section: null, projectId: null, archived: false, branch: '',
      model: optName(s, 'model').slice(0, 100), effort: optName(s, 'thought_level').slice(0, 20), project: matchAgyProject(s, this.projectInfo) };
  }
  threadUpdated(s) { this.emitEvent('thread.updated', { threadId: s.id }, { thread: this.summary(s) }); }
  newTurn(s, { live }) {
    const t = { id: `${this.events.epoch.slice(0, 6)}-${++this.turnSeq}`, status: live ? 'inProgress' : 'completed', startedAt: Math.floor(this.now() / 1000), completedAt: 0,
      items: [], open: null, n: 0, live };
    s.turns.push(t);
    if (s.turns.length > MAX_TURNS_KEPT) s.turns.splice(0, s.turns.length - MAX_TURNS_KEPT);
    return t;
  }
  // 回合里当前正在接收的那条文字（用户 / AI / 思考）结束
  closeOpen(s, t) {
    const o = t.open;
    if (!o) return;
    t.open = null;
    const it = t.items.find(x => x.id === o);
    if (it) { delete it.status; if (t.live) this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } }); }
  }
  // 一段文字（chunk）：和上一条同类就接上，否则开一条新的
  chunk(s, t, kind, text) {
    if (!text) return;
    const cur = t.open ? t.items.find(x => x.id === t.open) : null;
    if (cur && cur.kind === kind) {
      cur.text += text;
      if (t.live) this.addDelta(s.id, t.id, cur.id, kind, text);
      return;
    }
    this.closeOpen(s, t);
    const it = { id: `${t.id}-${++t.n}`, kind, text: '', status: 'inProgress' };
    t.items.push(it); t.open = it.id;
    if (t.live) { this.emitEvent('item.started', { threadId: s.id, turnId: t.id }, { item: { ...it } }); }
    it.text = text;
    if (t.live) this.addDelta(s.id, t.id, it.id, kind, text);
  }
  upsertItem(s, t, item, done) {
    const i = t.items.findIndex(x => x.id === item.id);
    if (i >= 0) t.items[i] = item; else t.items.push(item);
    if (t.live) this.emitEvent(done ? 'item.completed' : 'item.started', { threadId: s.id, turnId: t.id }, { item: { ...item } });
  }
  // 现在这条 session/update 该记到哪个回合：正在发送的回合；正在 load 的回放；都不是就丢掉（只处理会话信息）
  targetTurn(s, update) {
    if (s.active) return s.active;
    if (!s.collect) return null;
    const isUser = update === 'user_message_chunk';
    let t = s.collect.turn;
    // 回放：遇到用户消息、而当前回合已经有非用户内容 → 新的一轮
    if (!t || (isUser && t.items.some(x => x.kind !== 'user'))) { if (t) this.closeOpen(s, t); t = s.collect.turn = this.newTurn(s, { live: false }); }
    s.collect.count++;
    return t;
  }

  onNotification({ method, params }) {
    if (method !== 'session/update') return;
    const p = obj(params), u = obj(p.update), sid = str(p.sessionId, 200);
    if (!sid) return;
    const s = this.sess(sid);
    const kind = u.sessionUpdate;
    if (kind === 'session_info_update') {
      if (typeof u.title === 'string') s.title = u.title.slice(0, 500);
      const up = toSec(u.updatedAt); if (up) s.updatedAt = up;
      return this.threadUpdated(s);
    }
    if (kind === 'current_mode_update') {
      if (typeof u.currentModeId === 'string') s.modes.currentModeId = u.currentModeId.slice(0, 60);
      // 回放 / load 期间的模式变化不算用户的选择（load 后可能被重置成默认）
      if (!s.collect && !this.restoring.has(sid) && s.modes.currentModeId) s.want.mode = s.modes.currentModeId;
      return this.emitEvent('mode.updated', { threadId: sid }, { modeId: s.modes.currentModeId });
    }
    if (kind === 'config_option_update') {
      // agent 主动改了（比如自动换模型）：整份 configOptions；记成想要的值
      s.configOptions = configOptionsOf(u.configOptions);
      if (!s.collect && !this.restoring.has(sid)) for (const c of s.configOptions) if (c.currentValue) s.want.config[c.id] = c.currentValue;
      this.emitEvent('config.updated', { threadId: sid }, { configOptions: s.configOptions });
      return this.threadUpdated(s);
    }
    if (!['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(kind)) return;
    // 发送中的回合：用户消息已经由桥自己放进去了，agy 再回显的就不要了
    if (s.active && kind === 'user_message_chunk') return;
    const t = this.targetTurn(s, kind);
    if (!t) return;
    if (kind === 'user_message_chunk') return this.chunk(s, t, 'user', blockText(u.content));
    if (kind === 'agent_message_chunk') return this.chunk(s, t, 'agent', blockText(u.content));
    if (kind === 'agent_thought_chunk') return this.chunk(s, t, 'reasoning', blockText(u.content));
    if (kind === 'plan') { this.closeOpen(s, t); return this.upsertItem(s, t, planItem(`${t.id}-plan`, u.entries), false); }
    const tcId = str(u.toolCallId, 200);
    if (!tcId) return;
    this.closeOpen(s, t);
    const prev = kind === 'tool_call' ? {} : (s.tools.get(tcId) || {});
    const raw = { ...prev };
    for (const k of ['title', 'kind', 'status', 'content', 'locations', 'rawInput', 'rawOutput']) if (u[k] !== undefined && u[k] !== null) raw[k] = u[k];
    s.tools.set(tcId, raw);
    if (s.tools.size > 1000) s.tools.delete(s.tools.keys().next().value);
    const item = toolItem('tc-' + tcId.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120), raw);
    this.upsertItem(s, t, item, item.status === 'completed' || item.status === 'failed');
  }

  // ----- agent → client 请求 -----
  onAgentRequest(rpc, m) {
    if (m.method !== 'session/request_permission') return rpc.respondError(m.id, -32601, `HarkTabs 不支持：${str(m.method, 100)}`);
    const p = obj(m.params), sid = str(p.sessionId, 200), s = this.sess(sid);
    const options = arr(p.options);
    const safe = safeOptions(options);
    const canAccept = safe.some(o => o.kind === 'allow_once');
    // 完全访问：桥自动选 allow_once（绝不选 allow_always，不改任何配置）
    if (normMode(s.permMode || this.getMode()) === 'full' && canAccept) return rpc.respond(m.id, permissionOutcome(options, 'accept'));
    const d = describeAgyApproval(p, s.cwd);
    const turnId = s.active?.id || '';
    const requestId = 'ap_' + crypto.randomBytes(9).toString('base64url');
    const a = { requestId, rpcId: m.id, rpc, options, sessionId: sid, turnId, timer: null, card: null };
    this.approvals.set(requestId, a);
    a.timer = this.timers.setTimeout(() => this.finishApproval(requestId, 'decline', 'timeout'), this.approvalTtlMs);
    a.timer?.unref?.();
    const ev = { requestId, kind: d.kind, allowSession: false, canAccept, options: safe };
    for (const k of ['command', 'cwd', 'reason', 'files']) if (d[k] !== undefined && d[k] !== '') ev[k] = d[k];
    this.emitEvent('approval.request', { threadId: sid, turnId }, ev);
    try {
      const card = this.offerApproval?.({ kind: 'agy', dialog: agyApprovalDialog(d, canAccept), ttlMs: this.approvalTtlMs + 5000 });
      if (card) {
        a.card = card;
        Promise.resolve(card.promise).then(r => {
          if (!r) return this.finishApproval(requestId, 'decline', 'pc');
          this.finishApproval(requestId, r.choice === 1 && canAccept ? 'accept' : 'decline', r.via === 'phone' ? 'phone' : 'pc');
        }, () => {});
      }
    } catch (e) { this.log('WARN', 'Antigravity 远控：放批准卡片失败', e.message); }
  }
  finishApproval(requestId, decision, by, { respond = true } = {}) {
    const a = this.approvals.get(requestId);
    if (!a) return false;
    this.approvals.delete(requestId);
    this.timers.clearTimeout(a.timer);
    try { a.card?.cancel?.(); } catch {}
    const outcome = permissionOutcome(a.options, decision);
    if (respond && !a.rpc.closed) a.rpc.respond(a.rpcId, outcome);
    const final = outcome.outcome.outcome === 'cancelled' ? 'cancel' : decision;
    this.emitEvent('approval.resolved', { threadId: a.sessionId, turnId: a.turnId }, { requestId, decision: final, by });
    return true;
  }
  // respond=false：进程已经没了 / 回合已经结束，不用再回 agy
  dropApprovals(decision = 'cancel', sessionId = '', respond = decision !== 'cancel') {
    for (const [id, a] of [...this.approvals]) if (!sessionId || a.sessionId === sessionId) this.finishApproval(id, decision, 'pc', { respond });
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
    try { await this.ensure(); } catch (e) { error = e.message; }
    const r = { running: this.running, agyVersion: this.info.agyVersion, agyPath: this.info.agyPath, mode: normMode(this.getMode()),
      image: this.info.image, loadSession: this.info.loadSession, lastSeq: this.events.seq, epoch: this.events.epoch };
    if (error || this.lastError) r.error = error || this.lastError;
    return r;
  }
  // 所有会话（按 cursor 翻完，最多 50 页），新 → 旧
  async listAll(rpc) {
    const seen = new Set(), out = [];
    let cursor = null;
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      let r;
      try { r = await rpc.request('session/list', params); } catch (e) { throw agyError(e, '列出对话'); }
      for (const x of arr(r?.sessions)) {
        const id = str(x?.sessionId, 200);
        if (!id || seen.has(id) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) continue;
        seen.add(id);
        const s = this.sess(id, { title: str(x.title, 500), updatedAt: toSec(x.updatedAt) });
        s.listCwd = str(x.cwd, 2000);
        this.resolveCwd(s);
        out.push(s);
      }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
      if (!cursor) break;
    }
    return out;
  }
  // 对话的真实文件夹：① 索引库 workspace_uris（桌面版 / CLI 自己记的）② session/list 的 cwd，但它等于 agy 启动目录时不可信
  // （agy 对「没有文件夹」的对话报的就是启动目录）③ 都没有 → 目录未知（cwd 留空，cwdUnknown，打开 / 续聊时用启动目录）
  resolveCwd(s) {
    const info = this.projectInfo || this.loadProjects();
    const fromDb = info?.dirs?.get(s.id) || '';
    const list = s.listCwd || '';
    const same = (a, b) => !!a && !!b && normPath(fsPathOf(a)) === normPath(fsPathOf(b));
    const launch = this.spawnCwd || this.launchCwd;
    if (s.knownCwd) { s.cwd = s.knownCwd; s.cwdUnknown = false; }
    else if (fromDb) { s.cwd = fromDb; s.cwdUnknown = false; }
    else if (list && !same(list, launch) && !(this.launchCwd && same(list, this.launchCwd))) { s.cwd = displayPath(list); s.cwdUnknown = false; }
    else if (list || info?.dirs?.has(s.id)) { s.cwd = ''; s.cwdUnknown = true; }
    return s;
  }
  // 桌面版项目（只读，缓存 1 分钟）；出任何错都退回 none（全部放「最近」）
  loadProjects(force = false) {
    if (!force && this.projectInfo && this.now() - this.projectsAt < PROJECTS_TTL_MS) return this.projectInfo;
    let info;
    try { info = readAgyProjects({ home: this.home, appData: this.appData, fsm: this.fsm, log: this.log }); }
    catch (e) { this.log('INFO', 'Antigravity 远控：读桌面版项目出错', e.message); info = null; }
    this.projectInfo = info || { source: 'none', projects: [], assign: new Map() };
    this.projectsAt = this.now();
    return this.projectInfo;
  }
  projectsOut() {
    const i = this.projectInfo;
    return { source: i?.source || 'none', projects: (i?.projects || []).map(p => ({ id: p.id, name: p.name, roots: p.roots.slice() })) };
  }
  async opSessionsList(a) {
    const rpc = await this.ensure();
    this.loadProjects(a?.refresh === true);
    const list = await this.listAll(rpc);
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    const po = this.projectsOut();
    return { threads: list.map(s => this.summary(s)), nextCursor: null, projects: po.projects, projectsSource: po.source };
  }
  async opProjectsList(a) { this.loadProjects(a?.refresh === true); return this.projectsOut(); }
  // 会话的工作目录：缓存里没有就重新列一次
  async cwdOf(rpc, sessionId, hint) {
    let s = this.sessions.get(sessionId);
    if (!s || (!s.cwd && !s.cwdUnknown)) { await this.listAll(rpc); s = this.sessions.get(sessionId); }
    if (s?.cwd || s?.cwdUnknown) return s;
    // 列表里没有：手机给的完整路径（新建后还没进列表的对话）
    const cwd = typeof hint === 'string' ? hint.trim() : '';
    if (!cwd || !isAbs(cwd)) throw new BridgeError('not_found', '电脑上找不到这个对话');
    return this.sess(sessionId, { cwd });
  }
  // 交给 agy 的文件夹：来源可靠的真实文件夹；目录未知 → agy 的启动目录（用户主目录）
  workCwd(s) { return s.cwd || this.spawnCwd || this.launchCwd; }
  // 本进程里还没 load 过 → session/load，回放的 session/update 收进回合
  async loadSession(rpc, s) {
    if (s.loaded) return;
    s.collect = { turn: null, count: 0 };
    const keep = s.turns; s.turns = [];
    let r;
    try { r = await rpc.request('session/load', { sessionId: s.id, cwd: this.workCwd(s), mcpServers: [] }, this.loadTimeoutMs); }
    catch (e) { s.collect = null; s.turns = keep; throw agyError(e, '打开对话'); }
    this.flushDeltas();
    if (s.collect.turn) this.closeOpen(s, s.collect.turn);
    s.replayed = s.collect.count; s.collect = null;
    if (!s.turns.length) s.turns = keep; // 什么都没回放：保留本进程之前见过的
    s.loaded = true;
    if (r?.modes) s.modes = modesOf(r.modes);
    if (Array.isArray(r?.configOptions)) s.configOptions = configOptionsOf(r.configOptions);
    await this.restoreWanted(rpc, s);
  }
  // agy 1.5.x：session/load / resume 后模型、思考强度、模式被重置成默认（antigravity-cli #1460）。对照记住的值，不一样就重设
  async restoreWanted(rpc, s) {
    this.restoring.add(s.id);
    const failed = [];
    try {
      for (const [configId, value] of Object.entries(s.want.config)) {
        const c = s.configOptions.find(o => o.id === configId);
        if (!c || c.currentValue === value) continue;
        if (!c.options.some(v => v.value === value)) { failed.push(c.name); continue; }
        try {
          const r = await rpc.request('session/set_config_option', { sessionId: s.id, configId, value });
          if (Array.isArray(r?.configOptions)) s.configOptions = configOptionsOf(r.configOptions); else c.currentValue = value;
          this.emitEvent('config.updated', { threadId: s.id }, { configOptions: s.configOptions, restored: true });
        } catch (e) { failed.push(c.name); this.log('INFO', 'Antigravity 远控：恢复设置失败', configId, e.message); }
      }
      const m = s.want.mode;
      if (m && s.modes.currentModeId !== m) {
        if (s.modes.available.some(x => x.id === m)) {
          try { await rpc.request('session/set_mode', { sessionId: s.id, modeId: m }); s.modes.currentModeId = m; this.emitEvent('mode.updated', { threadId: s.id }, { modeId: m, restored: true }); }
          catch (e) { failed.push('模式'); this.log('INFO', 'Antigravity 远控：恢复模式失败', m, e.message); }
        } else failed.push('模式');
      }
    } finally { this.restoring.delete(s.id); }
    if (failed.length) this.emitEvent('config.reset', { threadId: s.id }, { text: `${failed.join('、')}被 Antigravity 重置为默认，没能恢复`, configOptions: s.configOptions });
    this.threadUpdated(s);
  }
  turnsOut(s) {
    const TEXT = new Set(['user', 'agent', 'reasoning']);
    return s.turns.slice().reverse().map(t => {
      const items = t.items.map(x => { const y = { ...x }; if (TEXT.has(y.kind) && t.status !== 'inProgress') delete y.status; return y; });
      const r = { id: t.id, status: t.status, items };
      if (t.startedAt) r.startedAt = t.startedAt;
      if (t.completedAt) r.completedAt = t.completedAt;
      if (t.error) r.error = t.error;
      return r;
    });
  }
  async opSessionOpen(a) {
    const sessionId = needId(a.sessionId);
    const rpc = await this.ensure();
    const s = await this.cwdOf(rpc, sessionId, a.cwd);
    await this.loadSession(rpc, s);
    // agy 没回放（桌面版的对话）：读桌面版自己写的明文记录；本进程里手机发的回合接在后面
    let source = s.replayed > 0 ? 'acp' : '';
    if (s.replayed === 0 && !s.active) {
      let h = null;
      try { h = readAgyTranscript({ home: this.home, id: s.id, fsm: this.fsm }); } catch (e) { this.log('INFO', 'Antigravity 远控：读桌面版对话记录失败', e.message); }
      if (h) {
        const mine = s.turns.filter(t => !t.fromTranscript);
        const seen = new Set(h.turns.map(t => t.items.find(x => x.kind === 'user')?.text?.trim()).filter(Boolean));
        const extra = mine.filter(t => { const u = t.items.find(x => x.kind === 'user')?.text?.trim(); return !u || !seen.has(u); });
        s.turns = [...h.turns, ...extra].slice(-MAX_TURNS_KEPT);
        source = 'desktop-transcript';
        s.desktop = h.source === 'antigravity'; // 桌面版建的对话：续聊走桌面版的 agentapi
      } else s.turns = s.turns.filter(t => !t.fromTranscript);
    }
    const missing = s.replayed === 0 && !s.turns.length;
    const r = { thread: this.summary(s), turns: this.turnsOut(s), replayed: Math.max(0, s.replayed), historyMissing: missing,
      modes: s.modes, configOptions: s.configOptions, updatedAt: s.updatedAt };
    if (source) r.historySource = source;
    if (source === 'desktop-transcript') r.historyNote = s.desktop
      ? '这是电脑上 Antigravity 桌面版的对话。接着聊会发进桌面版的同一段对话（要桌面版开着，只能发文字；桌面版里会显示成系统消息）'
      : '这是电脑上 Antigravity 的对话记录（只读）。可以直接接着聊';
    else if (missing) r.historyNote = HISTORY_ONLY_ON_PC;
    if (s.cwdUnknown) r.cwdNote = `这个对话没有固定的文件夹，接着聊时 Antigravity 会在 ${this.workCwd(s)} 里干活`;
    return r;
  }
  // 新对话的文件夹：选了桌面版项目 → 项目的第一个文件夹；否则用手机给的 cwd
  projectCwd(a) {
    if (typeof a.projectId !== 'string' || !a.projectId) return a.cwd;
    const p = this.loadProjects().projects.find(x => x.id === a.projectId);
    if (!p) throw new BridgeError('bad_args', '电脑上的 Antigravity 里没有这个项目了，请刷新列表');
    return p.roots[0];
  }
  async newSession(rpc, cwdArg) {
    const cwd = typeof cwdArg === 'string' ? cwdArg.trim() : '';
    if (!cwd || !isAbs(cwd)) throw new BridgeError('bad_args', '新对话要选一个文件夹（完整路径）');
    let r;
    try { r = await rpc.request('session/new', { cwd, mcpServers: [] }); } catch (e) { throw agyError(e, '新建对话'); }
    const id = str(r?.sessionId, 200);
    if (!id || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) throw new BridgeError('agy_error', 'Antigravity 没有返回新对话');
    const s = this.sess(id, { cwd, updatedAt: Math.floor(this.now() / 1000) });
    s.knownCwd = cwd; s.cwdUnknown = false; // 这个文件夹是手机明确选的，以后列表里报成启动目录也照样用它
    s.loaded = true; s.replayed = -1;
    if (r?.modes) s.modes = modesOf(r.modes);
    if (Array.isArray(r?.configOptions)) s.configOptions = configOptionsOf(r.configOptions);
    this.threadUpdated(s);
    return s;
  }
  async opSessionNew(a) {
    const rpc = await this.ensure();
    const s = await this.newSession(rpc, this.projectCwd(a));
    return { threadId: s.id, sessionId: s.id, thread: this.summary(s), modes: s.modes, configOptions: s.configOptions };
  }
  images(list) {
    const out = [];
    for (const im of arr(list).slice(0, MAX_IMAGES + 1)) {
      if (out.length >= MAX_IMAGES) throw new BridgeError('bad_args', `一次最多 ${MAX_IMAGES} 张图片`);
      const mimeType = str(im?.mimeType, 40).toLowerCase(), data = typeof im?.data === 'string' ? im.data : '';
      if (!IMAGE_TYPES.has(mimeType)) throw new BridgeError('bad_args', '图片格式不支持（只支持 png / jpeg / webp / gif）');
      if (!data || data.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new BridgeError('bad_args', '图片太大或格式不对');
      out.push({ type: 'image', mimeType, data });
    }
    return out;
  }
  async opSessionPrompt(a) {
    const text = typeof a.text === 'string' ? a.text : '';
    const images = this.images(a.images);
    if (!text.trim() && !images.length) throw new BridgeError('bad_args', '消息不能为空');
    if (text.length > MAX_TEXT) throw new BridgeError('bad_args', `消息太长（最多 ${MAX_TEXT} 字）`);
    const mode = a.mode === 'full' || a.mode === 'approve' ? a.mode : normMode(this.getMode());
    const rpc = await this.ensure();
    let s;
    if (a.sessionId === undefined || a.sessionId === null || a.sessionId === '') s = await this.newSession(rpc, this.projectCwd(a));
    else {
      s = await this.cwdOf(rpc, needId(a.sessionId), a.cwd);
      if (s.active) throw new BridgeError('busy', '上一条还在运行，等它结束或先停止');
      if (s.desktop) return this.desktopPrompt(s, text, images);
      await this.loadSession(rpc, s);
      // 没先打开就续聊（比如 HarkTabs 重启过）：agy 没回放、桌面版有这段对话的记录 → 也走桌面版
      if (s.replayed === 0 && !s.active && readAgyTranscript({ home: this.home, id: s.id, fsm: this.fsm, subs: ['antigravity'] })) {
        s.desktop = true;
        return this.desktopPrompt(s, text, images);
      }
    }
    if (s.active) throw new BridgeError('busy', '上一条还在运行，等它结束或先停止');
    s.permMode = mode;
    // 批准授权：会话在「自动放行」类模式（auto / yolo / bypass…）时切回 default（每次都问）；
    // plan、accept-edits 是用户手动选的，保留（accept-edits 会自动放行编辑，这是用户自己的选择）
    if (mode === 'approve' && AUTO_MODE.test(s.modes.currentModeId) && s.modes.available.some(m => m.id === 'default')) {
      try { await rpc.request('session/set_mode', { sessionId: s.id, modeId: 'default' }); s.modes.currentModeId = 'default'; this.emitEvent('mode.updated', { threadId: s.id }, { modeId: 'default' }); }
      catch (e) { throw agyError(e, '切换模式'); }
    }
    const t = this.newTurn(s, { live: true });
    s.active = t;
    s.updatedAt = Math.floor(this.now() / 1000);
    this.emitEvent('turn.started', { threadId: s.id, turnId: t.id }, { status: 'inProgress' });
    const userItem = { id: `${t.id}-u`, kind: 'user', text: [text, ...images.map(() => '[图片]')].filter(Boolean).join('\n') };
    t.items.push(userItem);
    this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...userItem } });
    this.threadUpdated(s);
    const prompt = [...(text ? [{ type: 'text', text }] : []), ...images];
    const done = r => this.endTurn(s, t, r?.stopReason === 'cancelled' ? 'interrupted' : r?.stopReason === 'refusal' ? 'failed' : 'completed',
      r?.stopReason === 'refusal' ? 'Antigravity 拒绝了这次请求' : '');
    // 「trajectory not found」：agy 里这段对话的记录没加载上（常见于桌面版里的对话 / agy 重启后），不自动重发，只换成中文提示
    rpc.request('session/prompt', { sessionId: s.id, prompt }, this.promptTimeoutMs)
      .then(done, e => this.endTurn(s, t, 'failed', /trajectory not found/i.test(String(e?.message || e))
        ? 'Antigravity 里找不到这段对话的记录（可能只存在桌面版里，或 Antigravity 重启过），这条没发出去。可以开一个新对话接着聊。'
        : agyError(e, '发送').message));
    return { threadId: s.id, sessionId: s.id, turnId: t.id };
  }
  // 桌面版对话：用桌面版的 agentapi send-message 发，再轮询桌面版的 transcript.jsonl 把回复推给手机
  async desktopPrompt(s, text, images) {
    if (images.length) throw new BridgeError('bad_args', '桌面版的对话暂时只能发文字，图片发不了');
    if (!text.trim()) throw new BridgeError('bad_args', '消息不能为空');
    const exe = findAgentApiExe({ home: this.home, fsm: this.fsm });
    if (!exe) throw new BridgeError('unavailable', '没找到 Antigravity 桌面版自带的 agentapi，没法往桌面版的对话里发消息');
    const ls = this.desktopLs();
    if (!ls) throw new BridgeError('unavailable', '电脑上的 Antigravity 桌面版没开：先在电脑上打开它，才能往桌面版的对话里发消息');
    const before = readAgyTranscript({ home: this.home, id: s.id, fsm: this.fsm, subs: ['antigravity'] });
    const baseStep = maxStep(before?.text), baseTurns = before ? before.turns.length : 0;
    const env = { ...this.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${ls.port}`, ANTIGRAVITY_CSRF_TOKEN: ls.csrf, ANTIGRAVITY_APP_DATA_DIR: path.join(this.home, '.gemini', 'antigravity') };
    for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_TRAJECTORY_ID', 'ANTIGRAVITY_SOURCE_METADATA', 'ANTIGRAVITY_PROJECT_ID']) delete env[k];
    const out = await new Promise(resolve => {
      this.execFileFn(exe, ['agentapi', 'send-message', s.id, text], { env, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 },
        (e, stdout, stderr) => resolve({ e, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    });
    let j = null; try { j = JSON.parse(out.stdout); } catch {}
    if (!j?.response?.sendMessage) {
      const why = str(typeof j?.error === 'string' ? j.error : obj(j?.error).message, 500) || clipHead((out.stderr || out.stdout || out.e?.message || '').trim(), 500);
      throw new BridgeError('agy_error', `往桌面版的对话发消息失败${why ? '：' + why : ''}`);
    }
    const t = this.newTurn(s, { live: true });
    t.desktop = true;
    s.active = t;
    s.updatedAt = Math.floor(this.now() / 1000);
    this.emitEvent('turn.started', { threadId: s.id, turnId: t.id }, { status: 'inProgress' });
    const userItem = { id: `${t.id}-u`, kind: 'user', text };
    t.items.push(userItem);
    this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...userItem } });
    this.threadUpdated(s);
    const sent = new Map(), deadline = this.now() + this.promptTimeoutMs;
    const poll = () => {
      if (s.active !== t) return;
      let h = null; try { h = readAgyTranscript({ home: this.home, id: s.id, fsm: this.fsm, subs: ['antigravity'] }); } catch {}
      if (h) {
        for (const nt of h.turns.slice(baseTurns)) for (const it of nt.items) {
          if (it.kind === 'user') continue;
          const key = JSON.stringify(it);
          if (sent.get(it.id) === key) continue;
          sent.set(it.id, key);
          const i = t.items.findIndex(x => x.id === it.id);
          if (i >= 0) t.items[i] = { ...it }; else t.items.push({ ...it });
          this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
        }
        const tail = transcriptTail(h.text, baseStep);
        if (tail.done) return this.endTurn(s, t, 'completed');
        if (tail.failed) return this.endTurn(s, t, 'failed', 'Antigravity 桌面版这一步出错了');
      }
      if (this.now() > deadline) return this.endTurn(s, t, 'failed', '等桌面版回复超时了');
      const tm = this.timers.setTimeout(poll, this.desktopPollMs); tm?.unref?.();
    };
    const tm = this.timers.setTimeout(poll, this.desktopPollMs); tm?.unref?.();
    return { threadId: s.id, sessionId: s.id, turnId: t.id };
  }
  endTurn(s, t, status, error = '') {
    if (s.active !== t) return;
    this.flushDeltas();
    this.closeOpen(s, t);
    for (const it of t.items) if (it.status === 'inProgress') { it.status = status === 'completed' ? 'completed' : status; this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } }); }
    if (error) {
      // 出错原文转成中文提示，放成一条回复，手机上直接看得到
      const it = { id: `${t.id}-err`, kind: 'agent', text: '出错了：' + clipHead(error, 1500) };
      t.items.push(it);
      this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
      t.error = clipHead(error, 1000);
    }
    t.status = status; t.completedAt = Math.floor(this.now() / 1000); t.live = false;
    s.active = null; s.updatedAt = Math.max(s.updatedAt, t.completedAt);
    this.dropApprovals('cancel', s.id, false);
    const data = { status };
    if (error) data.error = clipHead(error, 1000);
    this.emitEvent('turn.completed', { threadId: s.id, turnId: t.id }, data);
    this.threadUpdated(s);
    this.touch();
  }
  async opSessionCancel(a) {
    const sessionId = needId(a.sessionId);
    const s = this.sessions.get(sessionId);
    if (s?.active?.desktop) throw new BridgeError('bad_args', '桌面版对话只能在电脑上的 Antigravity 里停止');
    if (!s?.active || !this.proc?.ready) return {};
    try { this.proc.rpc.notify('session/cancel', { sessionId }); } catch (e) { throw agyError(e, '停止'); }
    // 规范：发了 cancel 之后，挂着的权限请求回 cancelled
    this.dropApprovals('cancel', sessionId, true);
    return {};
  }
  async opApprovalAnswer(a) {
    const requestId = typeof a.requestId === 'string' ? a.requestId.slice(0, 100) : '';
    if (!['accept', 'decline', 'cancel'].includes(a.decision)) throw new BridgeError('bad_args', '不认识的决定（Antigravity 只有允许一次 / 拒绝）');
    const ap = this.approvals.get(requestId);
    if (!ap) throw new BridgeError('gone', '这条审批已经处理过或已过期');
    if (a.decision === 'accept' && !arr(ap.options).some(o => o?.kind === 'allow_once')) throw new BridgeError('bad_args', '这条审批没有「允许一次」可选');
    this.finishApproval(requestId, a.decision, 'phone');
    return {};
  }
  async opModeGet(a) {
    const r = { mode: normMode(this.getMode()) };
    if (typeof a.sessionId === 'string' && a.sessionId) {
      const s = this.sessions.get(needId(a.sessionId));
      if (s) { r.sessionMode = s.modes.currentModeId; r.available = s.modes.available; if (s.permMode) r.sessionPerm = s.permMode; }
    }
    return r;
  }
  async opModeSet(a) {
    const sessionId = needId(a.sessionId);
    const modeId = typeof a.modeId === 'string' ? a.modeId : '';
    const rpc = await this.ensure();
    const s = await this.cwdOf(rpc, sessionId, a.cwd);
    await this.loadSession(rpc, s);
    if (!s.modes.available.some(m => m.id === modeId)) throw new BridgeError('bad_args', '这个对话没有这个模式');
    try { await rpc.request('session/set_mode', { sessionId, modeId }); } catch (e) { throw agyError(e, '切换模式'); }
    s.modes.currentModeId = modeId; s.want.mode = modeId;
    this.emitEvent('mode.updated', { threadId: sessionId }, { modeId });
    return { sessionMode: modeId };
  }
  // 模型 / 思考强度等（ACP session/set_config_option）：只接受这个对话 configOptions 里有的值；记住，重开后恢复
  async opConfigSet(a) {
    const sessionId = needId(a.sessionId);
    const configId = typeof a.configId === 'string' ? a.configId.slice(0, 100) : '';
    const value = typeof a.value === 'string' ? a.value.slice(0, 200) : '';
    const rpc = await this.ensure();
    const s = await this.cwdOf(rpc, sessionId, a.cwd);
    await this.loadSession(rpc, s);
    const c = s.configOptions.find(o => o.id === configId);
    if (!c) throw new BridgeError('bad_args', '这个对话没有这个设置');
    if (!c.options.some(v => v.value === value)) throw new BridgeError('bad_args', '这个设置没有这个选项');
    let r;
    try { r = await rpc.request('session/set_config_option', { sessionId, configId, value }); } catch (e) { throw agyError(e, '切换模型'); }
    if (Array.isArray(r?.configOptions)) s.configOptions = configOptionsOf(r.configOptions); else c.currentValue = value;
    s.want.config[configId] = value;
    this.emitEvent('config.updated', { threadId: sessionId }, { configOptions: s.configOptions });
    this.threadUpdated(s);
    return { configOptions: s.configOptions };
  }
}
// ---------- 额度：agy acp 进程里内嵌的 language server（只监听 127.0.0.1），问 GetUserStatus ----------
// 只读：不改任何设置。端口是动态的，按 agy 子进程的 pid 从 netstat 里找它在监听的端口，逐个试（一个 https、一个 http）
function listenPortsOf(pid, { execFile = childProcess.execFile } = {}) {
  return new Promise(resolve => {
    if (!Number.isInteger(pid) || pid <= 0 || process.platform !== 'win32') return resolve([]);
    execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (e, out) => {
      if (e || !out) return resolve([]);
      resolve(parseListenPorts(String(out), pid));
    });
  });
}
function parseListenPorts(text, pid) {
  const ports = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().split(/\s+/);
    if (m.length < 5 || m[0] !== 'TCP' || m[3] !== 'LISTENING' || +m[4] !== pid) continue;
    const a = m[1].match(/^127\.0\.0\.1:(\d+)$/); if (a && !ports.includes(+a[1])) ports.push(+a[1]);
  }
  return ports;
}
function postLocalJson(port, pathName, body, { timeoutMs = 6000 } = {}) {
  return new Promise(resolve => {
    const data = JSON.stringify(body || {});
    let req;
    try {
      req = require('node:http').request({ host: '127.0.0.1', port, path: pathName, method: 'POST', timeout: timeoutMs,
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'Content-Length': Buffer.byteLength(data) } }, res => {
        let s = ''; res.setEncoding('utf8');
        res.on('data', c => { s += c; if (s.length > 4 * 1024 * 1024) req.destroy(); });
        res.on('end', () => { if (res.statusCode !== 200) return resolve(null); try { resolve(JSON.parse(s)); } catch { resolve(null); } });
      });
    } catch { return resolve(null); }
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(data);
  });
}
// 「Claude Opus 5.5 (High)」→「Claude Opus 5.5」：同一个模型的几档思考共用一份额度，合成一行（取最少的那个）
function agyQuotaOf(r) {
  const u = obj(r?.userStatus), plan = obj(obj(u.planStatus).planInfo);
  const groups = new Map();
  for (const c of arr(obj(u.cascadeModelConfigData).clientModelConfigs)) {
    const q = obj(c?.quotaInfo), f = Number(q.remainingFraction);
    if (!Number.isFinite(f)) continue;
    const label = str(c.label, 120).replace(/\s*\((?:Low|Medium|High|XHigh|Max|Minimal|Thinking)\)\s*$/i, '').trim() || '模型';
    const resetsAt = Date.parse(q.resetTime) ? Math.round(Date.parse(q.resetTime) / 1000) : null;
    const left = Math.max(0, Math.min(100, Math.round(f * 100)));
    const g = groups.get(label);
    if (!g) groups.set(label, { label, left, resetsAt });
    else { if (left < g.left) g.left = left; if (resetsAt && (!g.resetsAt || resetsAt < g.resetsAt)) g.resetsAt = resetsAt; }
  }
  return { plan: str(plan.planName, 40), items: [...groups.values()].sort((a, b) => a.left - b.left || a.label.localeCompare(b.label)), updatedAt: Math.floor(Date.now() / 1000) };
}
AgyBridge.prototype.opQuota = async function () {
  await this.ensure();
  const proc = this.proc, pid = proc?.child?.pid;
  if (!pid) throw new BridgeError('unavailable', 'Antigravity 还没启动');
  const P = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
  const tryPort = async port => { const r = await postLocalJson(port, P, {}); return r && r.userStatus ? r : null; };
  let r = proc.lsPort ? await tryPort(proc.lsPort) : null;
  if (!r) {
    proc.lsPort = 0;
    for (const port of await listenPortsOf(pid)) { r = await tryPort(port); if (r) { proc.lsPort = port; break; } }
  }
  if (!r) throw new BridgeError('unavailable', '暂时读不到 Antigravity 额度');
  return agyQuotaOf(r);
};
const OPS = Object.freeze({
  status: AgyBridge.prototype.opStatus,
  'quota.read': AgyBridge.prototype.opQuota,
  'sessions.list': AgyBridge.prototype.opSessionsList,
  'projects.list': AgyBridge.prototype.opProjectsList,
  'session.open': AgyBridge.prototype.opSessionOpen,
  'session.new': AgyBridge.prototype.opSessionNew,
  'session.prompt': AgyBridge.prototype.opSessionPrompt,
  'session.cancel': AgyBridge.prototype.opSessionCancel,
  'approval.answer': AgyBridge.prototype.opApprovalAnswer,
  'mode.get': AgyBridge.prototype.opModeGet,
  'mode.set': AgyBridge.prototype.opModeSet,
  'config.set': AgyBridge.prototype.opConfigSet,
});

module.exports = { findDesktopLs, findAgentApiExe, transcriptTail, readAgyProjects, readAgyConversations, readAgyTranscript, transcriptTurns, agyTime, userRequestText, HISTORY_ONLY_ON_PC, matchAgyProject, fsPathOf, displayPath, OUTSIDE_PROJECT, configOptionsOf, AUTO_MODE, AgyBridge, AcpPeer, findAgy, toolItem, makeDiff, describeAgyApproval, safeOptions,
  permissionOutcome, agyApprovalDialog, agyError, toSec, OPS, parseListenPorts, agyQuotaOf, IDLE_MS, APPROVAL_TTL_MS, BACKOFF_MS };
