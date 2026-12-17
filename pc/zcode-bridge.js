'use strict';
// ZCode 手机远控：电脑桥。
// HarkTabs 在后台用 ZCode 自带的 Electron 以 Node 模式拉起 ZCode 自己的 app-server
// （`<ZCode.exe> <安装目录>\resources\glm\zcode.cjs app-server --stdio`，一行一条 JSON，没有 jsonrpc 字段，和 Codex app-server 一样），当「翻译官」：
// 手机经手机同步服务（phone-sync.js 的 /harktabs/zcode/*，签名 + 整包加密）发来 op，这里翻译成 ZCode 的 session/* 方法；
// ZCode 推来的 session/event 整理成和 Codex / Antigravity 桥同样格式的事件（turn.* / item.* / approval.* / thread.updated），
// 放进环形缓存，手机长轮询取 —— 手机端的会话页直接复用。op 和 Antigravity 桥一样（status / sessions.list / session.open / session.new /
// session.prompt / session.cancel / approval.answer / mode.get / mode.set / config.set / projects.list）。协议见 docs/codex-remote/zcode.md。
// 只读原则：绝不写 ~/.zcode 或 ZCode 的任何设置；会话分组只读 ~/.zcode/v2/tasks-index.sqlite（纯 JS 读取器，不建 -shm / -wal）。
// 审批只给「允许一次」「拒绝」，永远不选 allow_project / allow_always（那会往 ZCode 里写规则）；完全访问 = 桥替你选「允许一次」，绝不切 yolo。
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventLog, BridgeError, RpcPeer, normPath, underRoot } = require('./codex-bridge');
const { makeDiff, toSec } = require('./agy-bridge');
const { SqliteFile } = require('./sqlite-read');

const IDLE_MS = 30 * 60000;          // 空闲 30 分钟且没有运行中的回合 / 待批准 → 关掉 app-server
const APPROVAL_TTL_MS = 10 * 60000;  // 审批 10 分钟没人答 → 拒绝
const DELTA_MS = 100;
const RING_SIZE = 2000;
const REQUEST_TIMEOUT_MS = 60000;
const CREATE_TIMEOUT_MS = 180000;    // session/create 第一次要 ~48 秒
const PROBE_TIMEOUT_MS = 60000;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000, 60000];
const STABLE_MS = 60000;
const LIST_MAX_PAGES = 20;
const LIST_LIMIT = 1000;             // session/list 的 limit（3.16.3 不给 limit 默认只回 50 个，没有 cursor）
const LIST_LIMIT_MAX = 8000;
const LIST_DEFAULT = 50;
const IDS_BATCH = 64;                // session/list { sessionIds } 一次最多 64 个
const MAX_TEXT = 20000;
const CLIP_OUTPUT = 4000;
const MAX_TURNS_KEPT = 40;
const PROJECTS_TTL_MS = 60000;
const IDLE_END_MS = 400;             // state.updated 说 idle 之后等一下 turn.completed，还没来就自己结束回合
const PINNED = Object.freeze({ id: 'zcode:pinned', name: '置顶' });
const DEFAULT_VERSION = '3.16.3';    // 实测过的版本；读不到安装目录里的版本号时用
// ZCode 的模式：build = 改动前先问；yolo = 全部自动（批准授权档会切回 build）
const MODE_NAMES = { build: '构建（改动前先问）', edit: '编辑', plan: '计划', yolo: 'YOLO（全部自动）' };
const AUTO_MODE = /^(yolo|auto|bypass.*|full.*)$/i;
// 运行时偏好：ZCode 每个会话都会问，不答就一直等；全部关掉（不开联网增强、不开记忆、不自动替用户回答问题）
const RUNTIME_PREFS = Object.freeze({ nativeSearchEnhancementsEnabled: false, memoryEnabled: false, askUserQuestionAutoResolutionEnabled: false });

const str = (v, n = 1000) => typeof v === 'string' ? v.slice(0, n) : '';
const clipHead = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const clipTail = (s, n) => { s = String(s ?? ''); return s.length > n ? '…' + s.slice(s.length - n + 1) : s; };
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const arr = v => Array.isArray(v) ? v : [];
const normMode = m => m === 'full' ? 'full' : 'approve';
const isAbs = p => path.win32.isAbsolute(p) || path.posix.isAbsolute(p);
const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
function needId(v, msg = '会话 ID 不对') {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new BridgeError('bad_args', msg);
  return v;
}

// ---------- 找 ZCode ----------
// 顺序：ZCODE_BIN（ZCode.exe 的完整路径）> ZCODE_HOME / 设置里填的安装目录 > %LOCALAPPDATA%\Programs\ZCode（默认安装位置）
// > 自动探测（只读）：注册表卸载项（HKCU / HKLM / HKLM\WOW6432Node 的 ...\CurrentVersion\Uninstall\*，DisplayName 含 ZCode 的
//   InstallLocation、UninstallString 所在目录、DisplayIcon 所在目录）> %ProgramFiles%\ZCode、%ProgramFiles(x86)%\ZCode。
// 安装目录里要有 ZCode.exe 和 resources\glm\zcode.cjs，探测到的也一样要校验。
const UNINSTALL_KEYS = Object.freeze([
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]);
// reg.exe 的输出（中文系统是 GBK）→ 文字
function decodeReg(b) {
  if (typeof b === 'string') return b;
  const u = Buffer.from(b || []).toString('utf8');
  if (!u.includes('\uFFFD')) return u;
  try { return new TextDecoder('gbk').decode(b); } catch { return u; }
}
// `reg query <键> /s` 的输出 → [{ key, values: { 名字: 数据 } }]
function parseRegQuery(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (/^HKEY_/i.test(raw)) { cur = { key: raw.trim(), values: {} }; out.push(cur); continue; }
    const m = /^\s+(.*?)\s{4}(REG_[A-Z_]+)(?:\s{4}(.*))?$/.exec(raw);
    if (m && cur) cur.values[m[1].trim()] = (m[3] || '').trim();
  }
  return out;
}
// 卸载项里的一个值 → 目录："E:\x\Uninstall ZCode.exe" /currentuser → E:\x；E:\x\a.ico,0 → E:\x；目录本身原样
function regDir(v, isDir = false) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (s.startsWith('"')) { const i = s.indexOf('"', 1); s = i > 0 ? s.slice(1, i) : s.slice(1); }
  else if (!isDir) { const m = /^(.*?\.(exe|ico|dll))\b/i.exec(s); if (m) s = m[1]; }
  s = s.replace(/,-?\d+$/, '').trim();
  if (!path.win32.isAbsolute(s)) return '';
  return isDir ? s.replace(/[\\/]+$/, '') : path.win32.dirname(s);
}
// 注册表里 ZCode 的安装目录（候选，按出现顺序去重；还没校验）。query(key) 返回 reg query 的输出，可注入（测试用假输出）
function zcodeRegistryDirs({ query = regQuery } = {}) {
  const dirs = [];
  for (const k of UNINSTALL_KEYS) {
    let text = '';
    try { text = query(k) || ''; } catch { continue; }
    for (const e of parseRegQuery(text)) {
      const v = e.values;
      if (!/zcode/i.test(v.DisplayName || '')) continue;
      for (const d of [regDir(v.InstallLocation, true), regDir(v.UninstallString), regDir(v.DisplayIcon)]) if (d && !dirs.includes(d)) dirs.push(d);
    }
  }
  return dirs;
}
// 只读查询：reg.exe query（不经 shell、5 秒超时、隐藏窗口）。/f ZCode /d 只返回数据里有 ZCode 的值（DisplayName / UninstallString），快很多
function regQuery(key) {
  const b = childProcess.execFileSync('reg', ['query', key, '/s', '/f', 'ZCode', '/d'], { windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024 });
  return decodeReg(b);
}
function findZcode({ env = process.env, platform = process.platform, fsm = fs, dir = '', probe = null } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const exeName = win ? 'ZCode.exe' : 'zcode';
  const isFile = f => { try { return fsm.statSync(f).isFile(); } catch { return false; } };
  const tryRoot = (root, exe) => {
    if (!root) return null;
    const e = exe || P.join(root, exeName), cjs = P.join(root, 'resources', 'glm', 'zcode.cjs');
    return isFile(e) && isFile(cjs) ? { exe: e, root, cjs } : null;
  };
  const bin = String(env.ZCODE_BIN || '').trim().replace(/^"(.*)"$/, '$1');
  const local = env.LOCALAPPDATA || env.LocalAppData;
  const fixed = (bin && tryRoot(P.dirname(bin), bin))
    || tryRoot(String(env.ZCODE_HOME || '').trim().replace(/^"(.*)"$/, '$1'))
    || tryRoot(String(dir || '').trim())
    || (local ? tryRoot(P.join(local, 'Programs', 'ZCode')) : null);
  if (fixed) return fixed;
  // 自动探测（只在 Windows；probe 可注入）
  const auto = probe || (win && process.platform === 'win32' ? () => zcodeRegistryDirs() : () => []);
  let cands = [];
  try { cands = arr(auto()); } catch { cands = []; }
  for (const pf of [env.ProgramFiles || env.PROGRAMFILES, env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)']]) if (win && pf) cands.push(P.join(pf, 'ZCode'));
  for (const d of cands) { const z = tryRoot(String(d || '').trim()); if (z) return { ...z, detected: true }; }
  return null;
}
// 版本号（ZCODE_APP_VERSION 要用）：resources\app.asar 里的 package.json → resources\app\package.json → 默认
function readAsarFile(file, inner, fsm = fs) {
  const fd = fsm.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    fsm.readSync(fd, head, 0, 16, 0);
    const headerSize = head.readUInt32LE(4), jsonLen = head.readUInt32LE(12);
    if (headerSize > 64 * 1024 * 1024 || jsonLen > headerSize) return null;
    const hb = Buffer.alloc(jsonLen);
    fsm.readSync(fd, hb, 0, jsonLen, 16);
    let node = JSON.parse(hb.toString('utf8'));
    for (const part of inner.split('/')) { node = node?.files?.[part]; if (!node) return null; }
    const size = Number(node.size), off = Number(node.offset);
    if (!Number.isFinite(size) || !Number.isFinite(off) || size > 1024 * 1024) return null;
    const b = Buffer.alloc(size);
    fsm.readSync(fd, b, 0, size, 8 + headerSize + off);
    return b.toString('utf8');
  } finally { try { fsm.closeSync(fd); } catch {} }
}
function zcodeVersion(root, { env = process.env, fsm = fs } = {}) {
  if (typeof env.ZCODE_APP_VERSION === 'string' && /^\d+(\.\d+){1,3}/.test(env.ZCODE_APP_VERSION)) return env.ZCODE_APP_VERSION.trim().slice(0, 40);
  const P = root.includes('\\') ? path.win32 : path.posix;
  const ok = t => { try { const v = JSON.parse(t).version; return typeof v === 'string' && /^\d+(\.\d+){1,3}/.test(v) ? v.slice(0, 40) : ''; } catch { return ''; } };
  try { const v = ok(readAsarFile(P.join(root, 'resources', 'app.asar'), 'package.json', fsm)); if (v) return v; } catch {}
  try { const v = ok(fsm.readFileSync(P.join(root, 'resources', 'app', 'package.json'), 'utf8')); if (v) return v; } catch {}
  return DEFAULT_VERSION;
}

// ---------- 桌面版分组（只读 ~/.zcode/v2/tasks-index.sqlite） ----------
// projects（未删除，按置顶、position 排）+ project_roots（主目录在前）；tasks（task_id = sessionId）：project_id / pinned / archived / deleted / cli_deleted。
// 表结构没有文档：任何一步出错 → none（全部放「最近」）。
const truthy = v => v === 1 || v === true || v === '1' || (typeof v === 'bigint' && v !== 0n);
const num = v => typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : Number(v) || 0;
function readZcodeIndex({ home, fsm = fs }) {
  const db = new SqliteFile(path.join(home, '.zcode', 'v2', 'tasks-index.sqlite'), { fsm });
  const roots = new Map();
  if (db.hasTable('project_roots')) {
    const rr = db.rows('project_roots').filter(r => typeof r.project_id === 'string' && typeof r.root_path === 'string' && r.root_path)
      .sort((a, b) => num(b.is_primary) - num(a.is_primary) || num(a.position) - num(b.position));
    for (const r of rr) { const l = roots.get(r.project_id) || []; if (l.length < 20) l.push(r.root_path.slice(0, 2000)); roots.set(r.project_id, l); }
  }
  const projects = db.rows('projects').filter(p => typeof p.project_id === 'string' && p.project_id && !truthy(p.deleted))
    .sort((a, b) => num(truthy(b.pinned)) - num(truthy(a.pinned)) || num(a.position) - num(b.position) || String(a.name || '').localeCompare(String(b.name || '')))
    .slice(0, 500)
    .map(p => {
      const r = roots.get(p.project_id) || [];
      return { id: p.project_id.slice(0, 200), name: str(p.name, 200) || (r[0] ? r[0].replace(/[\\/]+$/, '').split(/[\\/]/).pop() : ''), roots: r };
    });
  const ids = new Set(projects.map(p => p.id));
  const tasks = new Map();
  if (db.hasTable('tasks')) {
    for (const t of db.rows('tasks')) {
      if (typeof t.task_id !== 'string' || !t.task_id) continue;
      tasks.set(t.task_id, { project: typeof t.project_id === 'string' && ids.has(t.project_id) ? t.project_id : null,
        pinned: truthy(t.pinned), archived: truthy(t.archived), deleted: truthy(t.deleted) || truthy(t.cli_deleted),
        // 列表里没有这个会话时（app-server 只给一页）用这些补一行
        status: str(t.task_status, 40) || str(t.cli_last_outcome, 40), title: str(t.cli_title, 500) || str(t.title, 500), cwd: str(t.workspace_path, 2000) || str(t.root_path, 2000), workspaceKey: str(t.workspace_key, 2000),
        updatedAt: toSec(num(t.cli_updated_at) || num(t.updated_at)), createdAt: toSec(num(t.cli_created_at) || num(t.created_at)) });
    }
  }
  return { source: 'desktop', projects, tasks };
}

// ---------- 工具调用 → 条目 ----------
const FILE_TOOLS = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'str_replace_editor', 'apply_patch']);
function contentText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(contentText).filter(Boolean).join('\n');
  const o = obj(c);
  if (typeof o.text === 'string') return o.text;
  if (o.content !== undefined) return contentText(o.content);
  if (typeof o.output === 'string') return o.output;
  return '';
}
function toolFiles(name, input) {
  const i = obj(input), n = String(name || '').toLowerCase();
  const file = str(i.file_path || i.filePath || i.path || i.notebook_path, 2000);
  if (!file) return [];
  if (n === 'write') return [{ path: file, kind: 'add', diff: makeDiff(null, str(i.content, 200000)) }];
  if (n === 'edit') return [{ path: file, kind: 'update', diff: makeDiff(str(i.old_string, 200000), str(i.new_string, 200000)) }];
  if (n === 'multiedit') return [{ path: file, kind: 'update', diff: arr(i.edits).slice(0, 20).map(e => makeDiff(str(e?.old_string, 50000), str(e?.new_string, 50000))).join('\n') }];
  return [{ path: file, kind: 'update', diff: '' }];
}
// 一个工具调用（tool_call + tool.updated 合并后）→ 和 Codex 桥一样的精简条目
function toolItem(id, t) {
  const status = t.status || 'inProgress', name = String(t.name || ''), input = obj(t.input);
  if (/^(bash|shell|command|run_command|powershell)$/i.test(name)) {
    const r = { id, kind: 'command', command: str(input.command ?? input.cmd, 4000) || name, cwd: str(input.cwd, 1000), status, output: clipTail(t.output || '', CLIP_OUTPUT) };
    if (Number.isInteger(t.exitCode)) r.exitCode = t.exitCode;
    return r;
  }
  if (FILE_TOOLS.has(name.toLowerCase())) { const files = toolFiles(name, input); if (files.length) return { id, kind: 'fileChange', status, files }; }
  const what = str(input.description || input.pattern || input.file_path || input.path || input.url || input.query, 300);
  return { id, kind: 'tool', name: str(name, 200) || '工具', status, summary: clipHead(t.output || what, 300) };
}

// ---------- 审批 ----------
// interaction/requestPermission → 审批描述（和 Codex 桥 approval.request 同样的字段）
function describeZcodeApproval(p, cwd = '') {
  const name = String(p.toolName || ''), input = obj(p.input);
  const isCmd = /^(bash|shell|command|run_command|powershell)$/i.test(name);
  const files = isCmd ? [] : toolFiles(name, input);
  const kind = isCmd ? 'command' : files.length ? 'fileChange' : 'permissions';
  const d = { kind, threadId: str(p.sessionId, 200) };
  if (isCmd) { d.command = str(input.command ?? input.cmd, 4000); d.cwd = str(input.cwd, 1000) || cwd; }
  else if (files.length) d.files = files;
  else if (cwd) d.cwd = cwd;
  const reason = [str(p.reason, 1000), isCmd ? str(input.description, 500) : '', kind === 'permissions' ? `工具：${str(name, 100)}` : ''].filter(Boolean).join('\n');
  if (reason) d.reason = reason;
  if (p.riskLevel === 'high') d.risk = 'high';
  return d;
}
// 选项过滤：只要 allow_once 和 deny；allow_project / allow_always 永远不给（会写 ZCode 的规则）
function safeZOptions(options) {
  return arr(options).filter(o => o && typeof o.optionId === 'string' && (o.kind === 'allow_once' || o.kind === 'deny') && o.response && typeof o.response === 'object')
    .map(o => ({ optionId: o.optionId.slice(0, 200), name: str(o.name, 100), kind: o.kind === 'deny' ? 'reject_once' : 'allow_once' }));
}
// 决定 → 回给 ZCode 的结果：原样用选项里的 response；没有 deny 选项时自己拼一个拒绝
function zPermissionResult(options, decision) {
  const pick = kind => arr(options).find(o => o?.kind === kind && o.response && typeof o.response === 'object');
  if (decision === 'accept') { const o = pick('allow_once'); if (o) return o.response; }
  const d = pick('deny');
  return d ? d.response : { decision: 'deny', reason: '已在 HarkTabs 拒绝' };
}
const KIND_TEXT = { command: '运行命令', fileChange: '修改文件', permissions: '使用工具' };
function zcodeApprovalDialog(d, canAccept) {
  const lines = [];
  if (d.risk === 'high') lines.push('⚠ ZCode 标记为高风险');
  if (d.reason) lines.push(d.reason);
  if (d.command) lines.push('命令：' + d.command);
  if (d.cwd) lines.push('目录：' + d.cwd);
  if (d.files?.length) lines.push('文件：\n' + d.files.slice(0, 20).map(f => `  ${f.kind === 'add' ? '新建' : f.kind === 'delete' ? '删除' : '修改'} ${f.path}`).join('\n'));
  return { message: `ZCode 请求批准：${KIND_TEXT[d.kind] || '操作'}`, detail: clipHead(lines.join('\n'), 7900),
    buttons: canAccept ? ['拒绝', '允许一次'] : ['拒绝'], cancelId: 0, defaultId: 0 };
}

// ZCode 的报错：原文保留，中文包一层
function zcodeError(e, what = '') {
  const raw = String(e?.message || e);
  if (e instanceof BridgeError && !['codex_error', 'timeout', 'not_running'].includes(e.code)) return e;
  if (e?.code === 'timeout') return new BridgeError('timeout', `ZCode 没有回应（${what || '请求'}），可以稍后再试`);
  if (e?.code === 'not_running') return new BridgeError('not_running', 'ZCode 已退出，正在重启，请稍后再试');
  if (e?.rpcCode === -32010 || /already running/i.test(raw)) return new BridgeError('busy', `ZCode 里这个会话正在运行（可能是在电脑上发的），等它结束或先停止。ZCode 原话：${raw}`);
  if (e?.rpcCode === -32601 || /method not found|unknown method|not supported/i.test(raw)) return new BridgeError('unsupported', `电脑上的 ZCode 不支持${what || '这个操作'}（可能版本不同）。原话：${raw}`);
  return new BridgeError('zcode_error', `ZCode 报错：${raw}`);
}

// ---------- 会话状态（session/create / resume / setMode… 返回的整份） → 模型 / 思考强度 / 模式 ----------
function modelRef(m) {
  const o = obj(m);
  const r = o.ref;
  if (typeof r === 'string' && r) { const i = r.search(/[/:]/); return i > 0 ? { providerId: r.slice(0, i), modelId: r.slice(i + 1), value: r } : { providerId: '', modelId: r, value: r }; }
  const ro = obj(r);
  const providerId = str(ro.providerId || o.providerId, 200), modelId = str(ro.modelId || o.modelId || o.id, 200);
  return modelId ? { providerId, modelId, value: providerId ? `${providerId}/${modelId}` : modelId } : null;
}
function settingsOf(state) {
  const st = obj(obj(state).settings);
  const m = obj(st.model), tl = obj(st.thoughtLevel), md = obj(st.mode);
  const models = [];
  for (const x of arr(m.available).slice(0, 200)) {
    const r = modelRef(x);
    if (!r || models.some(y => y.value === r.value)) continue;
    const label = str(x.label, 100) || r.modelId, prov = str(x.providerLabel, 60);
    models.push({ ...r, name: prov ? `${label}（${prov}）` : label });
  }
  const cur = modelRef({ ref: { providerId: obj(m.current).providerId, modelId: obj(m.current).modelId } });
  const curOptions = obj(obj(m.current).options);
  const thoughts = tl.enabled === false ? [] : arr(tl.available).filter(x => typeof x?.value === 'string' || typeof x?.value === 'number')
    .slice(0, 20).map(x => ({ value: String(x.value).slice(0, 60), name: str(x.label, 60) || String(x.value) }));
  const thought = tl.current !== undefined && tl.current !== null ? String(typeof tl.current === 'object' ? obj(tl.current).value ?? '' : tl.current).slice(0, 60) : '';
  const mode = str(typeof st.mode === 'string' ? st.mode : md.current, 40) || str(obj(obj(state).projection).mode, 40);
  const avail = arr(md.available).map(x => typeof x === 'string' ? x : str(obj(x).id || obj(x).value, 40)).filter(Boolean);
  return { models, model: cur?.value || '', modelOptions: curOptions, thoughts, thought, mode, modesAvailable: avail.length ? avail.slice(0, 10) : Object.keys(MODE_NAMES),
    permissionMode: str(obj(st.permission).mode, 40) };
}
// → 和 Antigravity 一样的 configOptions（手机复用同一个选择框）。模式里不给 yolo（全部自动放行；要用请在电脑上 ZCode 里切）
function configOptionsOf(set) {
  const out = [];
  if (set.models.length) out.push({ id: 'model', name: '模型', category: 'model', currentValue: set.model, options: set.models.map(m => ({ value: m.value, name: m.name })) });
  if (set.thoughts.length) out.push({ id: 'thought_level', name: '思考强度', category: 'thought_level', currentValue: set.thought, options: set.thoughts });
  const modes = set.modesAvailable.filter(m => !AUTO_MODE.test(m));
  if (modes.length) out.push({ id: 'mode', name: '模式', category: 'mode', currentValue: set.mode, options: modes.map(m => ({ value: m, name: MODE_NAMES[m] || m })) });
  return out;
}
const optName = (cfg, cat) => { const c = cfg.find(o => o.category === cat); if (!c) return ''; return c.options.find(v => v.value === c.currentValue)?.name || c.currentValue; };

// ---------- 历史（session/messages）→ 回合 ----------
// 消息：{ info:{ role, time }, parts:[{ type:'text'|'reasoning'|'tool'…, text, … }] }；用户消息开新的一轮
function partsText(parts, types) { return arr(parts).filter(p => types.includes(obj(p).type)).map(p => String(obj(p).text ?? '')).join(''); }
function historyTurns(messages, prefix) {
  const turns = [];
  let t = null, n = 0;
  const open = () => { t = { id: `${prefix}-h${turns.length + 1}`, status: 'completed', startedAt: 0, completedAt: 0, items: [], open: null, n: 0, live: false }; turns.push(t); };
  for (const m of arr(messages).slice(-400)) {
    const info = obj(obj(m).info), role = info.role, parts = arr(obj(m).parts);
    const at = toSec(obj(info.time).created ?? info.time);
    if (role === 'user') {
      open();
      t.startedAt = at;
      const text = partsText(parts, ['text']);
      t.items.push({ id: `${t.id}-u`, kind: 'user', text: text || '[消息]' });
      continue;
    }
    if (role !== 'assistant') continue;
    if (!t) open();
    for (const p of parts) {
      const o = obj(p), id = `${t.id}-${++n}`;
      if (o.type === 'text' && o.text) t.items.push({ id, kind: 'agent', text: String(o.text) });
      else if ((o.type === 'reasoning' || o.type === 'thinking') && o.text) t.items.push({ id, kind: 'reasoning', text: String(o.text) });
      else if (o.type === 'tool' || o.type === 'tool-call' || o.type === 'tool_call') {
        const s = obj(o.state);
        const status = s.status === 'error' || s.status === 'failed' ? 'failed' : 'completed';
        t.items.push(toolItem(id, { name: o.tool || o.toolName || o.name, input: s.input || o.input, status, output: contentText(s.output ?? s.error ?? o.output ?? o.result) }));
      }
    }
    const done = toSec(obj(info.time).completed);
    if (done) t.completedAt = done;
  }
  return turns;
}

// ---------- 电脑桥 ----------
// spawn / findZcode / timers 都可注入（测试用假 app-server、假时钟）。offerApproval({ kind, dialog, ttlMs }) 由 main.js 提供，同 Codex 桥。
class ZcodeBridge extends EventEmitter {
  constructor({ spawn = childProcess.spawn, findZcode: find = null, getDir = () => '', offerApproval = null, getMode = () => 'approve', log = () => {},
    now = Date.now, idleMs = IDLE_MS, approvalTtlMs = APPROVAL_TTL_MS, deltaMs = DELTA_MS, ringSize = RING_SIZE, backoffMs = BACKOFF_MS,
    requestTimeoutMs = REQUEST_TIMEOUT_MS, createTimeoutMs = CREATE_TIMEOUT_MS, env = process.env, idleCheckMs = 60000, idleEndMs = IDLE_END_MS,
    timers = { setTimeout, clearTimeout }, home = '', fsm = fs } = {}) {
    super();
    Object.assign(this, { spawnFn: spawn, offerApproval, getMode, log, now, idleMs, approvalTtlMs, deltaMs, backoffMs, requestTimeoutMs,
      createTimeoutMs, env, timers, fsm, idleEndMs });
    this.find = find || (() => findZcode({ env: this.env, dir: getDir() }));
    this.home = home || env.USERPROFILE || env.HOME || os.homedir();
    this.events = new EventLog({ size: ringSize, now });
    this.proc = null; this.starting = null; this.stopping = null; this.closed = false;
    this.info = { zcodePath: '', zcodeVersion: '' };
    this.lastError = '';
    this.sessions = new Map();
    this.approvals = new Map();
    this.turnSeq = 0;
    this.deltas = new Map(); this.deltaTimer = null;
    this.crashes = 0; this.restartTimer = null;
    this.index = null; this.indexAt = 0;
    this.lastActive = now();
    this.idleTimer = setInterval(() => this.checkIdle(), idleCheckMs); this.idleTimer.unref?.();
  }
  get running() { return !!this.proc?.ready; }
  touch() { this.lastActive = this.now(); }
  activeCount() { let n = 0; for (const s of this.sessions.values()) if (s.active) n++; return n; }

  // ----- 进程 -----
  ensure() {
    if (this.closed) return Promise.reject(new BridgeError('closed', 'ZCode 远控已关闭'));
    if (this.proc?.ready) return Promise.resolve(this.proc.rpc);
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }
  async start() {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const z = this.find();
    if (!z) throw new BridgeError('zcode_missing', '没找到 ZCode：请先安装 ZCode 桌面版（或在 HarkTabs 设置 / 环境变量 ZCODE_HOME 里填它的安装目录）');
    const P = z.root.includes('\\') ? path.win32 : path.posix;
    const version = zcodeVersion(z.root, { env: this.env, fsm: this.fsm });
    // 只通过环境变量把配置文件的路径告诉 ZCode；HarkTabs 自己不读也不写这些文件
    const env = { ...this.env, ELECTRON_RUN_AS_NODE: '1', ZCODE_APP_VERSION: version,
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: P.join(z.root, 'resources', 'config', 'provider', 'zcode-builtin.json'),
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: (/^[A-Za-z]:|\\/.test(this.home) ? path.win32 : path.posix).join(this.home, '.zcode', 'v2', 'provider_config.json') };
    let child;
    try { child = this.spawnFn(z.exe, [z.cjs, 'app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, env, cwd: z.root }); }
    catch (e) { throw new BridgeError('zcode_start', `启动 ZCode 失败：${e.message}`); }
    const rpc = new RpcPeer(child, { timeoutMs: this.requestTimeoutMs });
    const proc = { child, rpc, ready: false, startedAt: this.now(), stderr: '' };
    this.proc = proc;
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', s => { proc.stderr = (proc.stderr + s).slice(-2000); });
    child.on('error', e => this.onExit(child, null, e));
    child.on('exit', (code, signal) => this.onExit(child, code, null, signal));
    rpc.on('notification', m => { try { this.onNotification(m); } catch (e) { this.log('WARN', 'ZCode 远控：处理通知出错', e.message); } });
    rpc.on('request', m => { try { this.onServerRequest(rpc, m); } catch (e) { rpc.respondError(m.id, -32603, 'HarkTabs 处理出错'); this.log('WARN', 'ZCode 远控：处理请求出错', e.message); } });
    // ZCode app-server 没有 initialize：用一次 session/list 当握手（顺便缓存列表）
    try { proc.firstList = await rpc.request('session/list', {}, PROBE_TIMEOUT_MS); }
    catch (e) {
      this.killProc(proc);
      if (this.proc === proc) this.proc = null;
      throw new BridgeError('zcode_start', `启动 ZCode 失败：${e.message}${proc.stderr ? '（' + clipTail(proc.stderr, 200) + '）' : ''}`);
    }
    if (this.proc !== proc || rpc.closed) throw new BridgeError('zcode_start', '启动 ZCode 失败：进程已退出');
    proc.ready = true; this.lastError = ''; this.touch();
    this.info = { zcodePath: z.exe, zcodeVersion: version };
    this.log('INFO', `ZCode 远控：已启动 app-server ${version}`);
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
    proc.rpc.close(err ? `ZCode 启动失败：${err.message}` : 'ZCode 已退出');
    this.dropApprovals('cancel', '', false);
    for (const s of this.sessions.values()) {
      s.loaded = false; // 新进程里要重新 resume + subscribe
      if (s.active) this.endTurn(s, s.active, 'failed', 'ZCode 意外退出，这一轮没有完成');
    }
    const intended = this.stopping === child;
    if (intended) { this.stopping = null; this.emitEvent('bridge.status', {}, { running: false }); return; }
    if (!proc.ready) return;
    if (this.now() - proc.startedAt > STABLE_MS) this.crashes = 0;
    const delay = this.backoffMs[Math.min(this.crashes, this.backoffMs.length - 1)];
    this.crashes++;
    this.lastError = `ZCode 意外退出（${err ? err.message : `退出码 ${code ?? signal}`}），${Math.round(delay / 1000)} 秒后重启`;
    this.log('WARN', 'ZCode 远控：' + this.lastError, proc.stderr ? clipTail(proc.stderr, 300) : '');
    this.flushDeltas();
    this.events.restart();
    this.emitEvent('bridge.status', {}, { running: false, error: this.lastError });
    if (this.closed) return;
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.ensure().catch(e => { this.lastError = e.message; this.log('WARN', 'ZCode 远控：重启失败', e.message); }); }, delay);
    this.restartTimer.unref?.();
  }
  stop(reason = '') {
    clearTimeout(this.restartTimer); this.restartTimer = null;
    const proc = this.proc;
    if (!proc) return;
    if (reason) this.log('INFO', `ZCode 远控：关闭 app-server（${reason}）`);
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
    for (const s of this.sessions.values()) clearTimeout(s.idleEnd);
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
      s = { id, cwd: '', workspaceKey: '', title: '', updatedAt: 0, createdAt: 0, loaded: false, turns: [], active: null, zTurn: '', tools: new Map(),
        set: null, configOptions: [], permMode: '', projectHint: null, idleEnd: null };
      this.sessions.set(id, s);
      if (this.sessions.size > 500) { for (const [k, v] of this.sessions) { if (!v.active && k !== id) { this.sessions.delete(k); break; } } }
    }
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && v !== '' && v !== 0) s[k] = v;
    return s;
  }
  applyState(s, state) {
    const st = obj(state);
    if (!Object.keys(st).length) return;
    s.set = settingsOf(st);
    s.configOptions = configOptionsOf(s.set);
    const ses = obj(st.session);
    const ws = obj(ses.workspace);
    if (typeof ws.workspacePath === 'string' && ws.workspacePath) s.cwd = ws.workspacePath.slice(0, 2000);
    if (typeof ws.workspaceKey === 'string' && ws.workspaceKey) s.workspaceKey = ws.workspaceKey.slice(0, 2000);
    if (typeof ses.title === 'string' && ses.title) s.title = ses.title.slice(0, 500);
  }
  taskOf(s) { return this.index?.tasks?.get(s.id) || null; }
  projectOf(s) {
    const t = this.taskOf(s);
    if (t) return t.project;
    if (s.projectHint && this.index?.projects?.some(p => p.id === s.projectHint)) return s.projectHint; // 手机在项目里新建的（桌面版索引里还没有）
    return null;
  }
  summary(s) {
    const running = !!s.active, t = this.taskOf(s);
    return { id: s.id, name: s.title, preview: '', cwd: s.cwd, source: 'zcode', updatedAt: s.updatedAt, createdAt: s.createdAt,
      status: running ? 'running' : (s.loaded ? 'idle' : 'notLoaded'), running, section: t?.pinned ? { ...PINNED } : null, projectId: null,
      archived: !!t?.archived, branch: '', model: optName(s.configOptions, 'model').slice(0, 100), effort: optName(s.configOptions, 'thought_level').slice(0, 20),
      project: this.projectOf(s) };
  }
  threadUpdated(s) { this.emitEvent('thread.updated', { threadId: s.id }, { thread: this.summary(s) }); }
  newTurn(s, { live }) {
    const t = { id: `${this.events.epoch.slice(0, 6)}-${++this.turnSeq}`, status: live ? 'inProgress' : 'completed', startedAt: Math.floor(this.now() / 1000), completedAt: 0,
      items: [], n: 0, live };
    s.turns.push(t);
    if (s.turns.length > MAX_TURNS_KEPT) s.turns.splice(0, s.turns.length - MAX_TURNS_KEPT);
    return t;
  }
  // 正在进行的回合：手机发的已经建好了；电脑上 ZCode 自己发的（turn.started）这里补建
  liveTurn(s, zTurn = '') {
    if (s.active) { if (zTurn && !s.zTurn) s.zTurn = zTurn; return s.active; }
    const t = this.newTurn(s, { live: true });
    s.active = t; s.zTurn = zTurn; s.tools = new Map();
    s.updatedAt = Math.floor(this.now() / 1000);
    this.emitEvent('turn.started', { threadId: s.id, turnId: t.id }, { status: 'inProgress' });
    this.threadUpdated(s);
    return t;
  }
  // 一段流式文字：同一条助手消息里的「思考」「回复」各一条
  appendText(s, t, key, kind, text) {
    if (!text) return;
    const id = `${t.id}-${kind === 'reasoning' ? 'r' : 'a'}-${String(key || '0').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 80)}`;
    let it = t.items.find(x => x.id === id);
    if (!it) {
      it = { id, kind, text: '', status: 'inProgress' };
      t.items.push(it);
      this.emitEvent('item.started', { threadId: s.id, turnId: t.id }, { item: { ...it } });
    }
    it.text += text;
    this.addDelta(s.id, t.id, id, kind, text);
  }
  upsertTool(s, t, tcId, patch) {
    if (!tcId) return;
    const raw = { ...(s.tools.get(tcId) || {}), ...patch };
    s.tools.set(tcId, raw);
    const item = toolItem('tc-' + tcId.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120), raw);
    const i = t.items.findIndex(x => x.id === item.id);
    if (i >= 0) t.items[i] = item; else t.items.push(item);
    const done = item.status === 'completed' || item.status === 'failed';
    this.emitEvent(done ? 'item.completed' : 'item.started', { threadId: s.id, turnId: t.id }, { item: { ...item } });
  }
  note(s, t, text, type = 'notice') {
    const it = { id: `${t.id}-n${++t.n}`, kind: 'other', type, summary: clipHead(text, 1000) };
    t.items.push(it);
    this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
  }

  onNotification({ method, params }) {
    const p = obj(params);
    if (method === 'state.updated') {
      const sid = str(p.sessionId, 200), patch = obj(p.patch);
      const s = sid ? this.sessions.get(sid) : null;
      if (!s?.active || patch.status !== 'idle') return;
      // idle：一般 turn.completed 已经先到了；等一下还没到就自己结束
      clearTimeout(s.idleEnd);
      const t = s.active;
      s.idleEnd = setTimeout(() => { if (s.active === t) this.endTurn(s, t, 'completed'); }, this.idleEndMs);
      s.idleEnd.unref?.();
      return;
    }
    if (method !== 'session/event') return; // computer-use/operation-event、v4/telemetry/event、process/* 等忽略
    const sid = str(p.sessionId, 200);
    if (!sid || !ID_RE.test(sid)) return;
    const s = this.sess(sid), type = p.type, pl = obj(p.payload);
    switch (type) {
      case 'turn.started': this.liveTurn(s, str(p.turnId || pl.turnId, 200)); return;
      case 'session.titleUpdated': if (typeof (pl.title ?? p.title) === 'string') { s.title = String(pl.title ?? p.title).slice(0, 500); this.threadUpdated(s); } return;
      case 'turn.completed': {
        if (!s.active) return;
        const rt = String(pl.resultType || pl.status || '').toLowerCase();
        const status = /cancel|interrupt|abort|stop/.test(rt) ? 'interrupted' : /error|fail/.test(rt) ? 'failed' : 'completed';
        const t = s.active;
        if (typeof pl.response === 'string' && pl.response && !t.items.some(x => x.kind === 'agent')) {
          const it = { id: `${t.id}-resp`, kind: 'agent', text: pl.response.slice(0, 200000) };
          t.items.push(it);
          this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
        }
        const err = status === 'failed' ? str(obj(pl.error).message || pl.error || pl.message, 1000) || 'ZCode 这一轮出错了' : '';
        return this.endTurn(s, t, status, err);
      }
      case 'session.updated': {
        if (typeof pl.title === 'string' && pl.title) { s.title = pl.title.slice(0, 500); this.threadUpdated(s); }
        // 重试 / 网络错误（比如模型代理连不上）：放一条提示
        const msg = str(obj(pl.error).message || pl.error || pl.message || pl.reason, 500);
        if (s.active && (msg || pl.baseURL || pl.maxAttempts)) {
          const parts = [msg || 'ZCode 连接模型出错，正在重试'];
          if (pl.attempt && pl.maxAttempts) parts.push(`第 ${pl.attempt}/${pl.maxAttempts} 次`);
          if (typeof pl.baseURL === 'string') parts.push(pl.baseURL.slice(0, 200));
          this.note(s, s.active, parts.join(' · '), 'retry');
        }
        return;
      }
      case 'model.streaming': {
        const t = this.liveTurn(s, str(p.turnId, 200));
        const key = str(pl.assistantMessageId || pl.messageId, 200);
        const delta = typeof pl.delta === 'string' ? pl.delta : typeof pl.text === 'string' ? pl.text : typeof pl.content === 'string' ? pl.content : '';
        if (pl.kind === 'text_delta') return this.appendText(s, t, key, 'agent', delta);
        if (pl.kind === 'reasoning_delta') return this.appendText(s, t, key, 'reasoning', delta);
        if (pl.kind === 'tool_call') return this.upsertTool(s, t, str(pl.toolCallId, 200), { name: str(pl.toolName, 200), input: obj(pl.input), status: 'inProgress' });
        return; // tool_input_start / delta / end：等完整的 tool_call
      }
      case 'tool.updated': {
        if (!s.active) return;
        const one = u => {
          const o = obj(u), tcId = str(o.toolCallId || pl.toolCallId, 200);
          if (!tcId) return;
          const patch = {};
          if (o.toolName) patch.name = str(o.toolName, 200);
          if (o.input && typeof o.input === 'object') patch.input = o.input;
          if (o.kind === 'scheduled' || o.kind === 'started') patch.status = 'inProgress';
          if (o.kind === 'result') {
            const r = obj(o.result);
            patch.output = contentText(r.content ?? r.output ?? o.result);
            patch.status = r.isError || r.is_error || r.error ? 'failed' : 'completed';
            if (Number.isInteger(r.exitCode)) patch.exitCode = r.exitCode;
          }
          this.upsertTool(s, s.active, tcId, patch);
        };
        if (pl.kind === 'batch') { for (const u of arr(pl.updates || pl.items || pl.events).slice(0, 200)) one(u); return; }
        return one(pl);
      }
      case 'permission.resolved': {
        // 电脑上 ZCode 自己的界面先答了：这边的卡片撤掉（不再回 ZCode）
        const rid = str(pl.requestId, 200);
        for (const [id, a] of [...this.approvals]) if (a.zRequestId && a.zRequestId === rid) this.finishApproval(id, 'cancel', 'zcode', { respond: false });
        return;
      }
      default: return; // permission.requested（审批走 interaction/requestPermission）、streamRecovery.updated 等
    }
  }

  // ----- ZCode → 客户端的请求 -----
  onServerRequest(rpc, m) {
    if (m.method === 'session/requestRuntimePreferences') return rpc.respond(m.id, { ...RUNTIME_PREFS });
    if (m.method === 'interaction/requestPermission') return this.onPermission(rpc, m);
    if (m.method === 'interaction/requestUserInput') {
      // 提问 / 计划确认：手机上暂不支持回答，直接婉拒，并在对话里留一句说明
      const p = obj(m.params), sid = str(p.sessionId, 200);
      rpc.respond(m.id, { action: 'decline' });
      const s = sid && this.sessions.get(sid);
      if (s?.active) this.note(s, s.active, 'ZCode 想问你一个问题（或确认计划），手机上暂时不能回答，已替你跳过。需要的话请在电脑上的 ZCode 里继续。', 'userInput');
      return;
    }
    rpc.respondError(m.id, -32601, `HarkTabs 不支持：${str(m.method, 100)}`);
  }
  onPermission(rpc, m) {
    const p = obj(m.params), sid = str(p.sessionId, 200), s = this.sess(sid);
    const options = arr(p.options);
    const safe = safeZOptions(options);
    const canAccept = safe.some(o => o.kind === 'allow_once');
    // 完全访问：桥自动选 allow_once（绝不选 allow_project / allow_always，不改任何设置）
    if (normMode(s.permMode || this.getMode()) === 'full' && canAccept) return rpc.respond(m.id, zPermissionResult(options, 'accept'));
    const d = describeZcodeApproval(p, s.cwd);
    const turnId = s.active?.id || '';
    const requestId = 'ap_' + crypto.randomBytes(9).toString('base64url');
    const a = { requestId, rpcId: m.id, rpc, options, sessionId: sid, turnId, timer: null, card: null, zRequestId: str(p.requestId, 200) };
    this.approvals.set(requestId, a);
    a.timer = this.timers.setTimeout(() => this.finishApproval(requestId, 'decline', 'timeout'), this.approvalTtlMs);
    a.timer?.unref?.();
    const ev = { requestId, kind: d.kind, allowSession: false, canAccept, options: safe };
    for (const k of ['command', 'cwd', 'reason', 'files']) if (d[k] !== undefined && d[k] !== '') ev[k] = d[k];
    this.emitEvent('approval.request', { threadId: sid, turnId }, ev);
    try {
      const card = this.offerApproval?.({ kind: 'zcode', dialog: zcodeApprovalDialog(d, canAccept), ttlMs: this.approvalTtlMs + 5000 });
      if (card) {
        a.card = card;
        Promise.resolve(card.promise).then(r => {
          if (!r) return this.finishApproval(requestId, 'decline', 'pc');
          this.finishApproval(requestId, r.choice === 1 && canAccept ? 'accept' : 'decline', r.via === 'phone' ? 'phone' : 'pc');
        }, () => {});
      }
    } catch (e) { this.log('WARN', 'ZCode 远控：放批准卡片失败', e.message); }
  }
  finishApproval(requestId, decision, by, { respond = true } = {}) {
    const a = this.approvals.get(requestId);
    if (!a) return false;
    this.approvals.delete(requestId);
    this.timers.clearTimeout(a.timer);
    try { a.card?.cancel?.(); } catch {}
    const result = zPermissionResult(a.options, decision);
    if (respond && !a.rpc.closed) a.rpc.respond(a.rpcId, result);
    const final = decision === 'cancel' ? 'cancel' : result.decision === 'allow' ? 'accept' : 'decline';
    this.emitEvent('approval.resolved', { threadId: a.sessionId, turnId: a.turnId }, { requestId, decision: final, by });
    return true;
  }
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
    const r = { running: this.running, zcodeVersion: this.info.zcodeVersion, zcodePath: this.info.zcodePath, mode: normMode(this.getMode()),
      image: false, loadSession: true, lastSeq: this.events.seq, epoch: this.events.epoch };
    if (error || this.lastError) r.error = error || this.lastError;
    return r;
  }
  // 桌面版分组（只读，缓存 1 分钟）；出错 → none
  loadIndex(force = false) {
    if (!force && this.index && this.now() - this.indexAt < PROJECTS_TTL_MS) return this.index;
    let info = null;
    try { info = readZcodeIndex({ home: this.home, fsm: this.fsm }); }
    catch (e) { if (e?.code !== 'ENOENT') this.log('INFO', 'ZCode 远控：读桌面版分组出错，全部放「最近」', e.message); }
    this.index = info || { source: 'none', projects: [], tasks: new Map() };
    this.indexAt = this.now();
    return this.index;
  }
  projectsOut() { const i = this.index; return { source: i?.source || 'none', projects: (i?.projects || []).map(p => ({ id: p.id, name: p.name, roots: p.roots.slice() })) }; }
  noteSession(x) {
    const o = obj(x), id = str(o.sessionId || o.id, 200);
    if (!id || !ID_RE.test(id)) return null;
    const ws = obj(o.workspace);
    return this.sess(id, { cwd: str(ws.workspacePath, 2000), workspaceKey: str(ws.workspaceKey, 2000), title: str(o.title, 500),
      updatedAt: toSec(o.updatedAt), createdAt: toSec(o.createdAt) });
  }
  // 全部会话：session/list 带 limit（3.16.3 的参数只有 workspace / sessionIds / limit，没有 cursor，不给 limit 只回 50 个）；
  // 回满了就加大 limit 再要一次；老版本不认 limit → 不带参数（只有一页）。之后用桌面版索引里的 id 补齐：
  // 先 session/list { sessionIds }（一次 64 个）取元数据；app-server 不支持按 id 取时，直接用索引里的标题 / 时间 / 目录。
  async listAll(rpc, first = null) {
    const seen = new Set(), out = [];
    const take = r => { for (const x of arr(r?.sessions)) { const s = this.noteSession(x); if (!s || seen.has(s.id)) continue; seen.add(s.id); out.push(s); } };
    const req = async params => { try { return await rpc.request('session/list', params); } catch (e) { throw zcodeError(e, '列出会话'); } };
    const badParams = e => e?.rpcCode === -32602 || /unrecognized key|invalid param|unknown key/i.test(String(e?.message || ''));
    // 握手时那一页没回满（不到 50 个）就已经是全部
    if (first && arr(first.sessions).length < LIST_DEFAULT && !first.nextCursor) take(first);
    else {
      let limit = LIST_LIMIT, r = null;
      for (;;) {
        if (this.noLimit) { r = await req({}); break; }
        try { r = await rpc.request('session/list', { limit }); }
        catch (e) { if (badParams(e)) { this.noLimit = true; continue; } throw zcodeError(e, '列出会话'); }
        if (arr(r?.sessions).length < limit || limit >= LIST_LIMIT_MAX || r?.nextCursor) break;
        limit = Math.min(limit * 2, LIST_LIMIT_MAX);
      }
      take(r);
      // 以后的版本要是给了 cursor，照样翻完
      let cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
      for (let page = 1; cursor && page < LIST_MAX_PAGES; page++) {
        const n = await req(this.noLimit ? { cursor } : { cursor, limit: LIST_LIMIT });
        take(n);
        cursor = typeof n?.nextCursor === 'string' && n.nextCursor ? n.nextCursor : null;
      }
    }
    await this.fillFromIndex(rpc, seen, out);
    return out;
  }
  async fillFromIndex(rpc, seen, out) {
    const idx = this.loadIndex();
    const missing = [...(idx.tasks || new Map())].filter(([id, t]) => !t.deleted && !seen.has(id) && ID_RE.test(id)).map(([id]) => id).slice(0, 5000);
    if (!missing.length) return;
    let byIds = !this.noIds;
    for (let i = 0; byIds && i < missing.length; i += IDS_BATCH) {
      let r;
      try { r = await rpc.request('session/list', { sessionIds: missing.slice(i, i + IDS_BATCH) }); }
      catch (e) { if (e?.code === 'timeout' || e?.code === 'not_running') throw zcodeError(e, '列出会话'); this.noIds = true; byIds = false; break; }
      for (const x of arr(r?.sessions)) { const s = this.noteSession(x); if (!s || seen.has(s.id)) continue; seen.add(s.id); s.fromIndex = false; out.push(s); }
    }
    // 按 sessionIds 问过了还没有 = app-server 的存储里没有（实测是从没发过消息的空草稿，打不开），不显示；
    // 不支持按 sessionIds 取时才用索引补，但跳过没标题、没状态的空草稿
    if (byIds) return;
    for (const id of missing) {
      if (seen.has(id)) continue;
      const t = idx.tasks.get(id);
      if (!t.title && !t.status) continue;
      const s = this.sess(id, { cwd: t.cwd, workspaceKey: t.workspaceKey, title: t.title, updatedAt: t.updatedAt, createdAt: t.createdAt });
      s.fromIndex = true;
      seen.add(id); out.push(s);
    }
  }
  async opSessionsList(a) {
    const rpc = await this.ensure();
    const first = this.proc?.firstList || null;
    if (this.proc) this.proc.firstList = null;
    this.loadIndex(a?.refresh === true);
    const list = await this.listAll(rpc, first);
    const visible = list.filter(s => !this.taskOf(s)?.deleted).sort((x, y) => y.updatedAt - x.updatedAt);
    const po = this.projectsOut();
    return { threads: visible.map(s => this.summary(s)), nextCursor: null, projects: po.projects, projectsSource: po.source };
  }
  async opProjectsList(a) { this.loadIndex(a?.refresh === true); return this.projectsOut(); }
  async known(rpc, sessionId) {
    let s = this.sessions.get(sessionId);
    if (!s?.cwd) { await this.listAll(rpc); s = this.sessions.get(sessionId); }
    if (!s) throw new BridgeError('not_found', '电脑上找不到这个会话');
    return s;
  }
  workspaceOf(s) { const w = { workspacePath: s.cwd }; if (s.workspaceKey) w.workspaceKey = s.workspaceKey; return w; }
  async subscribe(rpc, s) {
    try { await rpc.request('session/subscribe', { sessionId: s.id, deliveryKind: 'desktop-continuous', includeSnapshot: false }); }
    catch (e) { throw zcodeError(e, '订阅会话'); }
  }
  // 本进程里还没打开过 → session/resume + session/subscribe
  async resume(rpc, s) {
    if (s.loaded) return;
    let r;
    try { r = await rpc.request('session/resume', { sessionId: s.id, workspace: this.workspaceOf(s) }, this.createTimeoutMs); }
    catch (e) { throw zcodeError(e, '打开会话'); }
    this.applyState(s, r);
    await this.subscribe(rpc, s);
    s.loaded = true;
    this.threadUpdated(s);
  }
  async history(rpc, s) {
    let r;
    try { r = await rpc.request('session/messages', { sessionId: s.id }); }
    catch (e) { this.log('INFO', 'ZCode 远控：取历史失败', e.message); return null; }
    return historyTurns(r?.messages, `${this.events.epoch.slice(0, 6)}-${s.id.slice(-6)}`);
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
  openResult(s, historyMissing = false) {
    return { thread: this.summary(s), turns: this.turnsOut(s), replayed: s.turns.length, historyMissing, modes: this.modesOut(s), configOptions: s.configOptions, updatedAt: s.updatedAt };
  }
  modesOut(s) { const set = s.set; return { currentModeId: set?.mode || '', available: (set?.modesAvailable || []).map(id => ({ id, name: MODE_NAMES[id] || id })) }; }
  async opSessionOpen(a) {
    const sessionId = needId(a.sessionId);
    const rpc = await this.ensure();
    const s = await this.known(rpc, sessionId);
    await this.resume(rpc, s);
    let missing = false;
    if (!s.active) {
      const h = await this.history(rpc, s);
      if (h) s.turns = h.slice(-MAX_TURNS_KEPT); else missing = !s.turns.length;
    }
    return this.openResult(s, missing);
  }
  // 新会话的工作目录：选了桌面版项目 → 项目的主目录；否则用手机给的完整路径
  newCwd(a) {
    if (typeof a.projectId === 'string' && a.projectId) {
      const p = this.loadIndex().projects.find(x => x.id === a.projectId);
      if (!p || !p.roots.length) throw new BridgeError('bad_args', '电脑上的 ZCode 里没有这个项目了，请刷新列表');
      return { cwd: p.roots[0], project: p.id };
    }
    const cwd = typeof a.cwd === 'string' ? a.cwd.trim() : '';
    if (!cwd || !isAbs(cwd)) throw new BridgeError('bad_args', '新会话要选一个项目或文件夹（完整路径）');
    const p = this.loadIndex().projects.find(x => x.roots.some(r => normPath(r) === normPath(cwd)));
    return { cwd, project: p?.id || null };
  }
  async newSession(rpc, a) {
    const { cwd, project } = this.newCwd(a);
    // workspaceKey：用已有会话里同一文件夹的；没有就只给路径（ZCode 自己算）
    let key = '';
    for (const x of this.sessions.values()) if (x.workspaceKey && normPath(x.cwd) === normPath(cwd)) { key = x.workspaceKey; break; }
    const workspace = key ? { workspacePath: cwd, workspaceKey: key } : { workspacePath: cwd };
    let r;
    try { r = await rpc.request('session/create', { workspace }, this.createTimeoutMs); }
    catch (e) { throw zcodeError(e, '新建会话'); }
    const ses = obj(r?.session);
    const id = str(ses.sessionId || ses.id || r?.sessionId, 200);
    if (!id || !ID_RE.test(id)) throw new BridgeError('zcode_error', 'ZCode 没有返回新会话');
    const s = this.sess(id, { cwd, updatedAt: Math.floor(this.now() / 1000), createdAt: Math.floor(this.now() / 1000) });
    this.applyState(s, r);
    s.projectHint = project;
    await this.subscribe(rpc, s);
    s.loaded = true;
    this.threadUpdated(s);
    return s;
  }
  async opSessionNew(a) {
    const rpc = await this.ensure();
    const s = await this.newSession(rpc, a);
    return { threadId: s.id, sessionId: s.id, thread: this.summary(s), modes: this.modesOut(s), configOptions: s.configOptions };
  }
  async setMode(rpc, s, mode) {
    let r;
    try { r = await rpc.request('session/setMode', { sessionId: s.id, mode }); } catch (e) { throw zcodeError(e, '切换模式'); }
    if (r && typeof r === 'object' && obj(r).settings) this.applyState(s, r);
    else if (s.set) { s.set.mode = mode; s.configOptions = configOptionsOf(s.set); }
    this.emitEvent('mode.updated', { threadId: s.id }, { modeId: mode });
    this.emitEvent('config.updated', { threadId: s.id }, { configOptions: s.configOptions });
  }
  async opSessionPrompt(a) {
    const text = typeof a.text === 'string' ? a.text : '';
    if (Array.isArray(a.images) && a.images.length) throw new BridgeError('bad_args', 'ZCode 远控暂时不能发图片');
    if (!text.trim()) throw new BridgeError('bad_args', '消息不能为空');
    if (text.length > MAX_TEXT) throw new BridgeError('bad_args', `消息太长（最多 ${MAX_TEXT} 字）`);
    const mode = a.mode === 'full' || a.mode === 'approve' ? a.mode : normMode(this.getMode());
    const rpc = await this.ensure();
    let s;
    if (a.sessionId === undefined || a.sessionId === null || a.sessionId === '') s = await this.newSession(rpc, a);
    else {
      s = await this.known(rpc, needId(a.sessionId));
      if (s.active) throw new BridgeError('busy', '上一条还在运行，等它结束或先停止');
      await this.resume(rpc, s);
    }
    if (s.active) throw new BridgeError('busy', '上一条还在运行，等它结束或先停止');
    s.permMode = mode;
    // 批准授权：会话在全部自动放行的 yolo 模式时切回 build（改动前先问）；plan / edit 是用户自己选的，保留。完全访问不切 yolo
    if (mode === 'approve' && AUTO_MODE.test(s.set?.mode || '')) await this.setMode(rpc, s, 'build');
    const lastBefore = s.turns[s.turns.length - 1];
    let r;
    try { r = await rpc.request('session/send', { sessionId: s.id, content: text }); }
    catch (e) { throw zcodeError(e, '发送'); }
    if (r && r.accepted === false) throw new BridgeError('zcode_error', 'ZCode 没有接受这条消息');
    // 一般 turn.started 已经到了（或马上到）；极快的回合可能在 send 返回前就结束了，那就把用户消息补进那一轮
    const last = s.turns[s.turns.length - 1];
    const t = s.active || (last && last !== lastBefore && last.status !== 'inProgress' ? last : this.liveTurn(s, ''));
    const userItem = { id: `${t.id}-u`, kind: 'user', text };
    t.items.unshift(userItem);
    this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...userItem } });
    this.threadUpdated(s);
    return { threadId: s.id, sessionId: s.id, turnId: t.id };
  }
  endTurn(s, t, status, error = '') {
    if (s.active !== t) return;
    clearTimeout(s.idleEnd); s.idleEnd = null;
    this.flushDeltas();
    for (const it of t.items) if (it.status === 'inProgress') {
      if (['user', 'agent', 'reasoning'].includes(it.kind)) delete it.status; else it.status = status === 'completed' ? 'completed' : status;
      this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
    }
    if (error) {
      const it = { id: `${t.id}-err`, kind: 'agent', text: '出错了：' + clipHead(error, 1500) };
      t.items.push(it);
      this.emitEvent('item.completed', { threadId: s.id, turnId: t.id }, { item: { ...it } });
      t.error = clipHead(error, 1000);
    }
    t.status = status; t.completedAt = Math.floor(this.now() / 1000); t.live = false;
    s.active = null; s.zTurn = ''; s.updatedAt = Math.max(s.updatedAt, t.completedAt);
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
    if (!s?.active || !this.proc?.ready) return {};
    // 先把挂着的审批答成拒绝，再停
    this.dropApprovals('decline', sessionId, true);
    try { await this.proc.rpc.request('session/stop', { sessionId }); } catch (e) { throw zcodeError(e, '停止'); }
    return {};
  }
  async opApprovalAnswer(a) {
    const requestId = typeof a.requestId === 'string' ? a.requestId.slice(0, 100) : '';
    if (!['accept', 'decline', 'cancel'].includes(a.decision)) throw new BridgeError('bad_args', '不认识的决定（ZCode 只有允许一次 / 拒绝）');
    const ap = this.approvals.get(requestId);
    if (!ap) throw new BridgeError('gone', '这条审批已经处理过或已过期');
    if (a.decision === 'accept' && !arr(ap.options).some(o => o?.kind === 'allow_once')) throw new BridgeError('bad_args', '这条审批没有「允许一次」可选');
    // cancel 在 ZCode 里也是拒绝（没有「取消」这个回答）
    this.finishApproval(requestId, a.decision === 'cancel' ? 'decline' : a.decision, 'phone');
    return {};
  }
  async opModeGet(a) {
    const r = { mode: normMode(this.getMode()) };
    if (typeof a.sessionId === 'string' && a.sessionId) {
      const s = this.sessions.get(needId(a.sessionId));
      if (s) { const m = this.modesOut(s); r.sessionMode = m.currentModeId; r.available = m.available; if (s.permMode) r.sessionPerm = s.permMode; }
    }
    return r;
  }
  async opModeSet(a) {
    const sessionId = needId(a.sessionId);
    const modeId = typeof a.modeId === 'string' ? a.modeId : '';
    const rpc = await this.ensure();
    const s = await this.known(rpc, sessionId);
    await this.resume(rpc, s);
    if (!(s.set?.modesAvailable || []).includes(modeId) || AUTO_MODE.test(modeId)) throw new BridgeError('bad_args', '这个会话没有这个模式（yolo 请在电脑上的 ZCode 里切）');
    await this.setMode(rpc, s, modeId);
    return { sessionMode: modeId };
  }
  // 模型 / 思考强度 / 模式：只接受 configOptions 里有的值。session/setModel、setThoughtLevel 没在真机上验证过，报错转成「不支持」
  async opConfigSet(a) {
    const sessionId = needId(a.sessionId);
    const configId = typeof a.configId === 'string' ? a.configId.slice(0, 100) : '';
    const value = typeof a.value === 'string' ? a.value.slice(0, 400) : '';
    const rpc = await this.ensure();
    const s = await this.known(rpc, sessionId);
    await this.resume(rpc, s);
    const c = s.configOptions.find(o => o.id === configId);
    if (!c) throw new BridgeError('bad_args', '这个会话没有这个设置');
    if (!c.options.some(v => v.value === value)) throw new BridgeError('bad_args', '这个设置没有这个选项');
    if (configId === 'mode') { await this.setMode(rpc, s, value); return { configOptions: s.configOptions }; }
    let r;
    if (configId === 'model') {
      const m = s.set.models.find(x => x.value === value);
      const model = { providerId: m.providerId, modelId: m.modelId };
      try { r = await rpc.request('session/setModel', { sessionId, model }); } catch (e) { throw zcodeError(e, '切换模型'); }
      if (!(r && obj(r).settings)) s.set.model = value;
    } else {
      try { r = await rpc.request('session/setThoughtLevel', { sessionId, thoughtLevel: value }); } catch (e) { throw zcodeError(e, '切换思考强度'); }
      if (!(r && obj(r).settings)) s.set.thought = value;
    }
    if (r && obj(r).settings) this.applyState(s, r); else s.configOptions = configOptionsOf(s.set);
    this.emitEvent('config.updated', { threadId: sessionId }, { configOptions: s.configOptions });
    this.threadUpdated(s);
    return { configOptions: s.configOptions };
  }
}
const OPS = Object.freeze({
  status: ZcodeBridge.prototype.opStatus,
  'sessions.list': ZcodeBridge.prototype.opSessionsList,
  'projects.list': ZcodeBridge.prototype.opProjectsList,
  'session.open': ZcodeBridge.prototype.opSessionOpen,
  'session.new': ZcodeBridge.prototype.opSessionNew,
  'session.prompt': ZcodeBridge.prototype.opSessionPrompt,
  'session.cancel': ZcodeBridge.prototype.opSessionCancel,
  'approval.answer': ZcodeBridge.prototype.opApprovalAnswer,
  'mode.get': ZcodeBridge.prototype.opModeGet,
  'mode.set': ZcodeBridge.prototype.opModeSet,
  'config.set': ZcodeBridge.prototype.opConfigSet,
});

module.exports = { ZcodeBridge, findZcode, zcodeRegistryDirs, parseRegQuery, regDir, decodeReg, UNINSTALL_KEYS, zcodeVersion, readAsarFile, readZcodeIndex, toolItem, describeZcodeApproval, safeZOptions, zPermissionResult,
  zcodeApprovalDialog, zcodeError, settingsOf, configOptionsOf, historyTurns, RUNTIME_PREFS, PINNED, OPS, IDLE_MS, APPROVAL_TTL_MS, BACKOFF_MS };
