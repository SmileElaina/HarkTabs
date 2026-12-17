'use strict';
// 本地连接（v0.10.2）：一键启动 / 停止电脑 MCP 和隧道；按账号「本地连接」生成 / 撤销 HarkMCP 密钥。
// 密钥只经过：hark_mcp.py newkey 的输出 → 剪贴板（60 秒后若未变则清空）。不写日志、不写配置、不发进对话。
const path = require('node:path');
const { createHash } = require('node:crypto');

// v0.10.3：HarkMCP 随 HarkTabs 一起发布（安装目录\resources\HarkMCP）。dir 为空 = 用自带的那份（setBundledDir 设置）。
// 密钥和日志不在这里，而在 %APPDATA%\HarkTabs\HarkMCP（HARKMCP_HOME），更新不会清空。
const DEFAULTS = Object.freeze({ enabled: false, restoreOnStart: true, serviceId: '', tunnelId: '',
  dir: '', python: 'py', url: '' });
const CLIP_MS = 60000;
// 旧默认目录列表（留空；若原目录缺 hark_mcp.py，startupMigrate 仍会自动切换回自带的 HarkMCP）
const OLD_DIRS = [];
let bundled = '';
function setBundledDir(dir) { bundled = String(dir || ''); }
const bundledDir = () => bundled;
const PY_URL = 'https://www.python.org/downloads/';
const normDir = p => String(p || '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
// 判断 p 是否在 base 目录（含）之内（Windows 路径，不区分大小写）
function isInside(p, base) { const a = normDir(p), b = normDir(base); return !!a && !!b && (a === b || a.startsWith(b + '\\')); }
const joinWin = (dir, f) => String(dir || '').replace(/[\\/]+$/, '') + (/^[A-Za-z]:|\\/.test(String(dir)) ? '\\' : '/') + f;
// 启动时：HarkMCP 文件夹是旧默认目录或里面没有 hark_mcp.py → 改用自带的；电脑 MCP 条目（命令里有 hark_mcp.py）同样改指向自带脚本。
// 记下原来的文件夹（prevDir），子进程拿到 HARKMCP_OLD_CONFIG=<prevDir>\config.json 以便首次迁移密钥。其他条目不动。
function startupMigrate(cfg, { bundledDir: to = bundled, exists } = {}) {
  const raw = cfg.pcLink && typeof cfg.pcLink === 'object' && !Array.isArray(cfg.pcLink) ? cfg.pcLink : {};
  const before = typeof raw.dir === 'string' ? raw.dir.trim() : '';
  const c = normalizeConfig(raw);
  const has = d => !exists || !!exists(joinWin(d, 'hark_mcp.py'));
  const stale = d => !!d && normDir(d) !== normDir(to) && (OLD_DIRS.some(o => normDir(o) === normDir(d)) || !has(d));
  let changed = false;
  if (to && (stale(before) || !c.dir)) {
    if (before && normDir(before) !== normDir(to)) c.prevDir = before;
    c.dir = to; changed = true;
  }
  const repointed = [];
  for (const m of Array.isArray(cfg.mcp) ? cfg.mcp : []) {
    if (!to || !isServiceEntry(m)) continue;
    const tok = /"([^"]*?)hark_mcp\.py"|(\S*?)hark_mcp\.py/i.exec(m.cmd);
    const scriptDir = String((tok && (tok[1] ?? tok[2])) || '').replace(/[\\/]+$/, '') || String(m.cwd || '');
    if (scriptDir && !stale(scriptDir)) continue;
    if (scriptDir && normDir(scriptDir) !== normDir(to) && !c.prevDir) c.prevDir = scriptDir;
    m.cmd = m.cmd.replace(/"[^"]*?hark_mcp\.py"|\S*?hark_mcp\.py/i, 'hark_mcp.py'); m.cwd = to;
    repointed.push(m.id); changed = true;
  }
  cfg.pcLink = normalizeConfig(c);
  return { changed, prevDir: cfg.pcLink.prevDir, dir: cfg.pcLink.dir, repointed };
}
// 把 MCP 服务条目里旧 HarkMCP 路径改到新目录；返回是否改动
function migrateEntries(list, from, to) {
  let changed = false;
  for (const m of Array.isArray(list) ? list : []) for (const k of ['cmd', 'cwd']) {
    if (typeof m?.[k] !== 'string') continue;
    const re = new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\/g, '[\\\\/]'), 'ig');
    const v = m[k].replace(re, to); if (v !== m[k]) { m[k] = v; changed = true; }
  }
  return changed;
}
const KEY_RE = /hmcp_[A-Za-z0-9_-]{16,}/;
const redact = s => String(s ?? '').replace(/hmcp_[A-Za-z0-9_-]+/g, 'hmcp_***');
const sha = s => createHash('sha256').update(String(s)).digest('hex');
const CLIP_TOAST = '密钥已复制，在该账号弹出的安全表单里粘贴一次即可（60 秒后清空剪贴板）';

// ---------- 子进程输出：UTF-8 不合法时按 GBK（cp936）解码，避免「不是内部或外部命令」变乱码 ----------
let gbk = null;
function decodeOutput(buf) {
  if (typeof buf === 'string') return buf;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch {}
  try { gbk ||= new TextDecoder('gbk'); return gbk.decode(b); } catch { return b.toString('utf8'); }
}
// 按行解码（多字节字符可能被拆在两个数据块里）
function lineDecoder(onText) {
  let rest = Buffer.alloc(0);
  return {
    push(chunk) {
      rest = Buffer.concat([rest, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
      const cut = rest.lastIndexOf(0x0a);
      if (cut < 0) { if (rest.length > 8192) this.flush(); return; }
      const done = rest.subarray(0, cut + 1); rest = rest.subarray(cut + 1);
      onText(decodeOutput(done));
    },
    flush() { if (rest.length) { const r = rest; rest = Buffer.alloc(0); onText(decodeOutput(r)); } }
  };
}

// ---------- PATH：HarkTabs 先于 winget 安装 cloudflared 启动时，进程里的 PATH 是旧的。启动子进程前从注册表重读 ----------
const REG_KEYS = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment'];
function parseRegPath(text) {
  const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(String(text || ''));
  return m ? m[1] : '';
}
function expandVars(s, env) {
  const lower = Object.fromEntries(Object.entries(env || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return String(s).replace(/%([^%;]+)%/g, (all, name) => lower[name.toLowerCase()] ?? all);
}
function pathKey(env) { return Object.keys(env).find(k => k.toLowerCase() === 'path') || 'Path'; }
function refreshPath({ platform = process.platform, env = process.env, readReg } = {}) {
  const out = { ...env };
  if (platform !== 'win32' || typeof readReg !== 'function') return out;
  const key = pathKey(out), current = String(out[key] || '');
  const parts = [];
  for (const k of REG_KEYS) { try { const v = parseRegPath(decodeOutput(readReg(k))); if (v) parts.push(...expandVars(v, out).split(';')); } catch {} }
  if (!parts.length) return out;
  const seen = new Set(), merged = [];
  for (const p of [...parts, ...current.split(';')]) {
    const t = p.trim(), k = t.replace(/[\\/]+$/, '').toLowerCase();
    if (t && !seen.has(k)) { seen.add(k); merged.push(t); }
  }
  for (const k of Object.keys(out)) if (k.toLowerCase() === 'path') delete out[k];
  out[key] = merged.join(';');
  return out;
}

// "py" / "py -3" / "\"C:\\Program Files\\Python\\python.exe\" -X utf8"
function splitCommand(s) {
  const out = []; const re = /"([^"]*)"|(\S+)/g; let m;
  while ((m = re.exec(String(s || '')))) out.push(m[1] ?? m[2]);
  return out;
}
// 密钥名：账号显示名的 ASCII 部分 + 账号 id 尾巴，唯一
function slug(name, id, taken = []) {
  const base0 = String(name || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20).replace(/-+$/, '') || 'hark';
  const base = /[a-z]/.test(base0) ? base0 : 'hark' + (base0 ? '-' + base0 : '');
  const tail = String(id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(-6) || 'x';
  const used = new Set([...taken].map(x => String(x).toLowerCase()));
  let n = `${base}-${tail}`, i = 2;
  while (used.has(n)) n = `${base}-${tail}-${i++}`;
  return n;
}
const parseKey = text => (KEY_RE.exec(String(text || '')) || [''])[0];
function hostOf(url) { try { return new URL(url).hostname; } catch { return ''; } }

function connectionPrompt({ url, collaboration = false, hub = false, relay = false }) {
  const host = hostOf(url);
  return [
    `请把 HarkTabs 的${collaboration ? '多代理协作' : '电脑工具'} MCP 连接保存到当前 Hark 账号。服务地址：${url}。`,
    `请用 request_secret 打开密钥输入表单（api_key，host 为 ${host}），我会把剪贴板中的密钥粘贴到表单。不要索要对话中的密钥。`,
    `保存后，用 mcp_servers add 添加连接：transport 为 streamable_http，URL 为 ${url}，用保存的密钥做 bearer 认证，host_suffixes 为 ${host}；请求头加 User-Agent: Mozilla/5.0。`,
    collaboration
      ? '连接后调用 list_agents 查看可用账号即可，不要自动派发任务。以后我交给你目标时，由你规划、派任务并收回结果。'
      : relay
        ? RELAY_RULES
        : hub
        ? '连接后列出这条连接能用的工具（应有 hub_ 开头的几个），告诉我有哪些即可，不要自动修改文件或运行命令。以后我会在这个对话里告诉你具体要做什么。'
        : '连接后调用 list_projects 查看可访问的文件夹即可，不要自动修改文件或运行命令。以后按我交给你的任务使用电脑。',
    '这个密钥由本机 HarkTabs 生成，不是 GitHub token。'
  ].join('\n');
}

// Agent 传话连接的规则：用户的话默认原样转给本地 Agent；Q: / Q： 开头才是和 Hark 本人说话
const RELAY_RULES = [
  '这条连接用于「Agent 传话」。连接后先调用 agent_list_sessions 列出本地 Agent 的对话，然后问我要转给哪个 Agent（Codex / Antigravity / ZCode）的哪个对话；不要自动发消息、修改文件或运行命令。',
  '请新建一个名为「Agent 传话」的项目，把下面的规则写进项目说明（project skill），以后在这个项目里按规则工作：',
  '1. 区分两种消息：以「Q:」或「Q：」开头的，是我和你本人说话，不转发；其余所有消息都是给 Agent 的任务指令。',
  '2. 任务指令：用 agent_send 把我的原话原样发给选定的对话（去掉的只有前后空白，不改写、不加说明），再用 agent_wait_reply 等它做完。',
  '3. 回复：默认回复的是 Agent 的结果，整理成好读的格式（保留代码、关键数字，文件名和路径用反引号如 `build.py` 标出以便点击打开）；agent_wait_reply 会自动附上回复里提到的本地图片，若我点名要看某张图或某个文件，直接用 read_image 或 read_file 打开展示；只有需要看程序界面本身时才传 screenshot=true。',
  '4. 你自己要补充说明、提问或报错时，单独一段并以「Q:」开头，和 Agent 的回复分开。',
  '5. 还没做完（还在做）就继续调用 agent_wait_reply 等；等了约 25 分钟仍没做完，就建一个定时任务稍后再查看并汇报。',
  '6. 要换 Agent 或对话，我会用 Q: 告诉你；没说就一直沿用上一次的。'
].join('\n');

function onboardingPrompt({ keyName, url }) {
  const u = url || DEFAULTS.url, wt = keyName || 'hark';
  return [
    connectionPrompt({ url: u }),
    `这条连接在 HarkTabs 中的名称是 ${wt}。以后在这台电脑上做并行任务：第一次任务先建自己的 git worktree：git worktree add ..\\wt-${wt} -b hark/${wt}，之后在里面工作；推送和开 PR 用电脑上的 gh CLI。`
  ].join('\n');
}

// 只在账号的 Hark 页面里执行：找唯一的输入框，填入 / 查状态 / 找发送按钮。返回值不含输入框内容。
function composerPage(op, data) {
  const visible = el => !!el && !el.hidden && getComputedStyle(el).visibility !== 'hidden' && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const all = s => [...document.querySelectorAll(s)].filter(visible);
  const label = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  let editors = all('textarea[data-testid="chat-input"]');
  if (!editors.length) editors = all('[contenteditable="true"][role="textbox"],textarea[placeholder]');
  editors = editors.filter(el => !el.closest('[role="dialog"]') && !/search|搜索/i.test(el.getAttribute('placeholder') || ''));
  const el = editors.length === 1 ? editors[0] : null;
  const draft = el ? (el.tagName === 'TEXTAREA' ? el.value : (el.innerText || el.textContent || '')) : '';
  if (op === 'state') return { found: !!el, empty: !norm(draft), matching: !!el && norm(draft) === norm(data.message) };
  if (op === 'fill') {
    if (!el) return false;
    if (norm(draft) === norm(data.message)) return true;
    if (norm(draft)) return 'busy';
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, data.message);
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      document.execCommand('insertText', false, data.message);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: data.message }));
    }
    return true;
  }
  let send = all('[data-testid="send-button"],[data-testid="composer-send"]').find(e => /^(?:send|send message|send prompt|发送|发送消息)$/i.test(label(e)))
    || all('button,[role="button"]').find(e => /^(?:send|send message|send prompt|发送|发送消息)$/i.test(label(e)));
  if (send && /dictat|听写|录音/i.test(label(send))) send = null;
  const usable = send && !send.disabled && send.getAttribute('aria-disabled') !== 'true' && !send.closest('[inert]');
  if (op === 'send-target') { if (!usable) return null; const r = send.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }
  if (op === 'click-send') { if (!usable) return false; send.click(); return true; }
  return false;
}

function normalizeConfig(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const str = (v, d, max = 400) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : d;
  let url = str(o.url, DEFAULTS.url);
  if (url) { try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) url = DEFAULTS.url; } catch { url = DEFAULTS.url; } }
  return { enabled: o.enabled === true, restoreOnStart: o.restoreOnStart !== false,
    serviceId: typeof o.serviceId === 'string' ? o.serviceId : '', tunnelId: typeof o.tunnelId === 'string' ? o.tunnelId : '',
    dir: OLD_DIRS.some(d => normDir(d) === normDir(o.dir)) ? bundled : str(o.dir, bundled), python: str(o.python, DEFAULTS.python, 200), url,
    prevDir: str(o.prevDir, ''), accessVersion: Number(o.accessVersion) || 0 };
}
const isServiceEntry = m => /(?:^|[\\/\s"])hark_mcp\.py(?:\s|"|$)/i.test(m?.cmd || '');
const isTunnelEntry = m => /(?:^|[\\/\s"])(?:cloudflared|frpc)(?:\.exe)?(?:\s|"|$)/i.test(m?.cmd || '');
function parseTunnelReadyUrl(text) {
  const m = /Starting metrics server on (127\.0\.0\.1:\d+)\/metrics\b/i.exec(String(text || ''));
  return m ? `http://${m[1]}/ready` : '';
}
function isTunnelReadyPayload(body, statusCode = 200) {
  if (statusCode !== 200) return false;
  try {
    const j = typeof body === 'string' ? JSON.parse(body) : body;
    if (j && typeof j.readyConnections === 'number') return j.readyConnections > 0;
  } catch {}
  return true;
}
// 用户没选过时：按命令（hark_mcp.py / cloudflared / frpc）或名字（电脑 MCP / 隧道）猜
function pickEntries(list, conf) {
  const mcp = Array.isArray(list) ? list : [];
  const has = id => id && mcp.some(m => m.id === id);
  const serviceId = has(conf.serviceId) ? conf.serviceId
    : (mcp.find(isServiceEntry) || mcp.find(m => /电脑\s*MCP|hark\s*mcp/i.test(m.name || '') && !isTunnelEntry(m)))?.id || '';
  const tunnelId = has(conf.tunnelId) ? conf.tunnelId
    : (mcp.find(m => m.id !== serviceId && isTunnelEntry(m)) || mcp.find(m => m.id !== serviceId && /隧道|tunnel/i.test(m.name || '')))?.id || '';
  return { serviceId, tunnelId };
}

// 剪贴板守卫：只记哈希，60 秒后剪贴板还是这条密钥就清空
function clipboardGuard({ clipboard, ms = CLIP_MS, timers = { setTimeout, clearTimeout } }) {
  let pending = null;
  const check = () => { const p = pending; pending = null; if (!p) return; timers.clearTimeout(p.timer);
    try { if (sha(clipboard.readText()) === p.hash) clipboard.writeText(''); } catch {} };
  return {
    copy(secret) { if (pending) timers.clearTimeout(pending.timer); clipboard.writeText(secret); pending = { hash: sha(secret), timer: timers.setTimeout(check, ms) }; },
    flush: check,
    get pending() { return !!pending; }
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
function createPcLink(d) {
  const busy = new Set();
  // 原地规范化：对象身份不变，前面拿到的引用改了也会存下来
  const conf = () => {
    const c = d.cfg(), n = normalizeConfig(c.pcLink);
    if (!c.pcLink || typeof c.pcLink !== 'object' || Array.isArray(c.pcLink)) c.pcLink = {};
    for (const k of Object.keys(c.pcLink)) if (!(k in n)) delete c.pcLink[k];
    return Object.assign(c.pcLink, n);
  };
  const picks = () => pickEntries(d.cfg().mcp, conf());
  const entry = id => d.cfg().mcp.find(m => m.id === id);
  const guard = clipboardGuard({ clipboard: d.clipboard, ms: d.clipMs || CLIP_MS, timers: d.timers || { setTimeout, clearTimeout } });
  const short = s => redact(String(s || '').replace(/\s+/g, ' ').trim()).slice(0, 80);
  function status() {
    const c = conf(), { serviceId, tunnelId } = picks();
    const st = id => (id ? d.services.status(id) : { status: 'stopped', log: [] });
    const s = st(serviceId), t = st(tunnelId);
    const lastLine = x => short([...(x.log || [])].reverse().find(l => !/^进程已退出|^> /.test(l)) || '');
    const failed = [[serviceId, s], [tunnelId, t]].find(([, x]) => x.status === 'error');
    if (failed) { const m = entry(failed[0]); return { status: 'error', reason: `${m?.name || '服务'}出错${lastLine(failed[1]) ? '：' + lastLine(failed[1]) : (failed[1].code != null ? '（退出码 ' + failed[1].code + '）' : '')}` }; }
    if (!c.enabled) return { status: 'off', reason: s.status === 'running' || t.status === 'running' ? '有服务在单独运行' : '' };
    if (!serviceId || !tunnelId) return { status: 'error', reason: !serviceId ? '未选择电脑 MCP 服务' : '未选择隧道' };
    if (s.status === 'running' && t.status === 'running') return { status: 'running', reason: '' };
    if ((s.status === 'running' || s.status === 'waiting') && (t.status === 'running' || t.status === 'waiting')) {
      const reason = t.status === 'waiting'
        ? `${entry(tunnelId)?.name || 'Cloudflare 隧道'}未连上边缘节点（0 连接，正在重连；若开启了 TUN 代理请将 cloudflared.exe 与 argotunnel.com 设为直连）`
        : `${entry(serviceId)?.name || '电脑 MCP'}启动中`;
      return { status: 'waiting', reason };
    }
    return { status: 'error', reason: s.status !== 'running' ? `${entry(serviceId)?.name || '电脑 MCP'}未运行` : `${entry(tunnelId)?.name || '隧道'}未运行` };
  }
  function view() {
    const c = conf(), p = picks();
    return { ...c, ...p, ...status(), busy: [...busy], toast: CLIP_TOAST, bundledDir: bundled, deps: { state: deps.state, log: deps.log.slice(-40), cmd: deps.cmd } };
  }
  function setConfig(p = {}) {
    const c = conf(), next = { ...c };
    for (const k of ['dir', 'python', 'url']) if (typeof p[k] === 'string') next[k] = p[k];
    const inst = d.installDir && d.installDir();
    if (inst && typeof p.dir === 'string' && p.dir.trim() && isInside(p.dir, inst) && !(bundled && isInside(p.dir, bundled)))
      return { ok: false, msg: `不能放在 HarkTabs 安装目录（${inst}）里，更新时会被清空。留空即用 HarkTabs 自带的 HarkMCP（密钥存在 %APPDATA%\\HarkTabs\\HarkMCP）`, view: view() };
    for (const k of ['serviceId', 'tunnelId']) if (typeof p[k] === 'string' && (!p[k] || entry(p[k]))) next[k] = p[k];
    if (typeof p.restoreOnStart === 'boolean') next.restoreOnStart = p.restoreOnStart;
    d.cfg().pcLink = normalizeConfig(next); d.save(); d.push();
    return { ok: true, view: view() };
  }
  function startServices() {
    const c = conf(), { serviceId, tunnelId } = picks();
    if (!serviceId && !d.cfg().mcp.some(isServiceEntry)) { const a = addService(); if (a.ok) return startServices(); }
    if (!serviceId || !tunnelId) return { ok: false, msg: !serviceId ? '请先在连接设置中选择本机 MCP 服务' : '请先在连接设置中选择隧道' };
    c.serviceId = serviceId; c.tunnelId = tunnelId; d.save();
    d.services.start(serviceId); d.services.start(tunnelId);
    d.push(); return { ok: true, view: view() };
  }
  function setMaster(on) {
    const c = conf(), { serviceId, tunnelId } = picks();
    if (on) {
      const started = startServices(); if (!started.ok) return started;
      d.setLocalAccess?.(true); c.enabled = true; d.save();
      d.log('INFO', '本地连接：开启（启动电脑 MCP 和隧道）');
    } else {
      d.setLocalAccess?.(false); c.enabled = false; d.save();
      const keep = !!d.keepServices?.();
      d.log('INFO', keep ? '本地连接：已暂停本机访问，保留协作服务和隧道' : '本地连接：关闭（停止电脑 MCP 和隧道）');
      if (!keep) { if (serviceId) d.services.stop(serviceId); if (tunnelId) d.services.stop(tunnelId); }
    }
    d.push(); return { ok: true, view: view() };
  }
  // 没有电脑 MCP 条目时：一键添加（指向自带的 HarkMCP），用户已有的条目不动
  function addService() {
    const c = conf(), list = d.cfg().mcp;
    const exist = list.find(isServiceEntry);
    if (exist) { c.serviceId = exist.id; d.save(); d.push(); return { ok: true, id: exist.id, existed: true, view: view() }; }
    const dir = bundled || c.dir;
    if (!dir) return { ok: false, msg: '没有找到自带的 HarkMCP 文件夹', view: view() };
    let id; do id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); while (list.some(m => m.id === id));
    list.push({ id, name: '电脑 MCP', cmd: `${c.python} hark_mcp.py`, cwd: dir, port: 8765, note: '', auto: false });
    c.serviceId = id; d.save(); d.push();
    d.log('INFO', `本地连接：已添加「电脑 MCP」服务条目（${dir}）`);
    return { ok: true, id, view: view() };
  }
  // ---------- Python 依赖：启动电脑 MCP / 生成密钥前检查 `py -c "import mcp"`，本次运行成功一次后不再检查 ----------
  let depsOk = false, depsRun = null;
  const deps = { state: '', log: [], cmd: '' };
  const depsLog = line => { for (const l of String(line).split(/\r?\n/)) if (l.trim()) deps.log.push(redact(l).slice(0, 300)); if (deps.log.length > 200) deps.log.splice(0, deps.log.length - 200); d.push(); };
  const PY_MISSING_RE = /ENOENT|not recognized|不是内部或外部命令|No (?:suitable )?(?:Python|installed Python)|Python was not found|系统找不到/i;
  function ensureDeps() {
    if (depsOk) return Promise.resolve({ ok: true });
    if (depsRun) return depsRun;
    depsRun = checkDeps().finally(() => { depsRun = null; d.push(); });
    return depsRun;
  }
  async function checkDeps() {
    const c = conf(), [file, ...pre] = splitCommand(c.python);
    if (!file) return { ok: false, msg: '请在本地连接设置里填写 Python 启动器（默认 py）' };
    const req = joinWin(c.dir, 'requirements.txt');
    const manual = `${c.python} -m pip install --user -r "${req}"`;
    deps.cmd = manual;
    const probe = async () => { try { const r = await d.run(file, [...pre, '-c', 'import mcp'], { cwd: c.dir || undefined, env: d.env() }); return { code: r.code, text: decodeOutput(r.stderr) + decodeOutput(r.stdout) }; }
      catch (e) { return { code: -1, text: String(e.message || e) }; } };
    deps.state = 'checking'; d.push();
    let r = await probe();
    if (r.code === 0) { depsOk = true; deps.state = 'ok'; return { ok: true }; }
    if (r.code === -1 || PY_MISSING_RE.test(r.text)) {
      deps.state = 'nopython';
      const msg = `没有找到 Python（启动器「${c.python}」）。请到 ${PY_URL} 下载安装 Python 3.10 以上版本，安装第一页务必勾选「Add python.exe to PATH」，装好后再试一次（不用重启 HarkTabs）。`;
      const b = await d.confirm({ type: 'warning', buttons: ['关闭', '打开 Python 下载页'], defaultId: 1, cancelId: 0, message: '没有找到 Python', detail: msg });
      if (b === 1 && d.openUrl) d.openUrl(PY_URL);
      return { ok: false, msg };
    }
    const b = await d.confirm({ type: 'question', buttons: ['取消', '自动安装'], defaultId: 1, cancelId: 0,
      message: '缺少 Python 依赖 mcp，现在自动安装吗？', detail: `电脑 MCP 需要 Python 包 mcp。将运行：\n${manual}\n安装过程显示在「MCP 服务」页的本地连接卡片里。` });
    if (b !== 1) { deps.state = 'missing'; return { ok: false, msg: `缺少 Python 依赖 mcp。可以在命令行手动运行：${manual}` }; }
    deps.state = 'installing'; deps.log = []; depsLog('> ' + manual);
    d.log('INFO', '本地连接：自动安装 Python 依赖 ' + manual);
    let inst;
    try { inst = await (d.install || d.run)(file, [...pre, '-m', 'pip', 'install', '--user', '-r', req], { cwd: c.dir || undefined, env: d.env(), onLine: depsLog }); }
    catch (e) { inst = { code: -1, stderr: String(e.message || e) }; }
    if (!d.install) { depsLog(decodeOutput(inst.stdout || '')); depsLog(decodeOutput(inst.stderr || '')); }
    r = inst.code === 0 ? await probe() : { code: inst.code };
    if (r.code === 0) { depsOk = true; deps.state = 'ok'; depsLog('依赖安装完成 ✓'); d.log('INFO', '本地连接：Python 依赖安装完成'); return { ok: true }; }
    deps.state = 'failed'; depsLog('安装失败。请在命令行手动运行：' + manual);
    d.log('WARN', `本地连接：Python 依赖安装失败（退出码 ${inst.code}）`);
    return { ok: false, msg: `自动安装失败（退出码 ${inst.code}）。请在命令行手动运行：${manual}` };
  }
  function restore() {
    const c = conf();
    if (c.enabled && c.restoreOnStart || d.keepServices?.()) { d.setLocalAccess?.(c.enabled); return startServices(); }
    return { ok: true, skipped: true };
  }
  async function py(args) {
    const c = conf(), [file, ...pre] = splitCommand(c.python);
    if (!file) throw Error('请在本地连接设置里填写 Python 启动器（默认 py）');
    if (d.exists && !d.exists(path.join(c.dir, 'hark_mcp.py'))) throw Error(`在 ${c.dir} 没找到 hark_mcp.py，请在本地连接设置里改 HarkMCP 文件夹`);
    const r = await d.run(file, [...pre, 'hark_mcp.py', ...args], { cwd: c.dir, env: d.env() });
    return { code: r.code, out: decodeOutput(r.stdout), err: decodeOutput(r.stderr) };
  }
  async function restartService() {
    const { serviceId } = picks();
    if (!serviceId) return '';
    try {
      if (d.services.status(serviceId).status === 'running') await d.services.restart(serviceId);
      else if (conf().enabled) d.services.start(serviceId);
      return '';
    } catch (e) { d.log('WARN', '本地连接：重启电脑 MCP 失败 ' + short(e.message)); return '电脑 MCP 没能自动重启，请在 MCP 服务页手动重启一次。'; }
  }
  async function enable(acc) {
    const dep = await ensureDeps();
    if (!dep.ok) return { ok: false, msg: dep.msg };
    if (!conf().enabled) {
      const r = await d.confirm({ type: 'question', buttons: ['取消', '开启本地连接并继续', '只生成密钥'], defaultId: 1, cancelId: 0,
        message: '本地连接还没有开启', detail: '开启后会启动电脑 MCP 和隧道，这个账号才能连上这台电脑。' });
      if (r === 0) return { ok: false, canceled: true, msg: '' };
      if (r === 1) { const m = setMaster(true); if (!m.ok) return m; }
    }
    let taken = d.cfg().accounts.map(a => a.pcKey).filter(Boolean);
    try { const k = await py(['keys']); if (k.code === 0) taken = taken.concat(k.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)); } catch {}
    const name = slug(acc.name, acc.id, taken);
    let r;
    try { r = await py(['newkey', name, '--account-id', acc.id]); } catch (e) { return { ok: false, msg: '生成密钥失败：' + short(e.message) }; }
    let key = parseKey(r.out);
    if (r.code !== 0 || !key) { key = ''; return { ok: false, msg: '生成密钥失败：' + (short(r.err || r.out) || `退出码 ${r.code}`) }; }
    if (!d.cfg().accounts.includes(acc)) { await py(['revoke', name]).catch(() => {}); return { ok: false, msg: '账号已被删除' }; }
    d.rememberKey?.(name, key);
    acc.pcKey = name; d.save(); d.push();
    d.log('INFO', `本地连接：允许账号 ${acc.id} 连电脑，密钥名 ${name}`);
    const warn = await restartService();
    guard.copy(key); key = '';
    const sent = await d.sendPrompt(acc.id, onboardingPrompt({ keyName: name, url: conf().url })).catch(e => ({ ok: false, msg: short(e.message) }));
    if (!sent.ok) d.log('WARN', `本地连接：连接指引未自动发送（${acc.id}）${short(sent.msg)}`);
    d.notify({ type: sent.ok ? 'info' : 'warning', message: CLIP_TOAST,
      detail: (sent.ok ? '已在该账号发送连接指引，按 Hark 的提示操作即可。' : `连接指引已留在该账号的输入框里，但没能自动发送（${sent.msg || '未知原因'}），请手动点发送。`) + (warn ? '\n' + warn : '') });
    return { ok: true, keyName: name, sent: !!sent.ok, msg: sent.ok ? '已本地连接' : '已本地连接；指引需手动发送' };
  }
  async function disable(acc) {
    const r = await d.confirm({ type: 'warning', buttons: ['取消', '关闭并撤销密钥'], defaultId: 0, cancelId: 0,
      message: `不再允许「${acc.name}」连电脑？`, detail: `会撤销密钥 ${acc.pcKey}，并重启电脑 MCP。该账号里保存的密钥随即失效。` });
    if (r !== 1) return { ok: false, canceled: true, msg: '' };
    const name = acc.pcKey;
    let res;
    try { res = await py(['revoke', name]); } catch (e) { return { ok: false, msg: '撤销失败：' + short(e.message) }; }
    if (res.code !== 0) return { ok: false, msg: '撤销失败：' + (short(res.err || res.out) || `退出码 ${res.code}`) };
    delete acc.pcKey; d.save(); d.push();
    d.log('INFO', `本地连接：撤销账号 ${acc.id} 的密钥 ${name}`);
    const warn = await restartService();
    return { ok: true, msg: warn || '已撤销该账号的本地连接' };
  }
  async function setAccount(id, on) {
    const acc = d.cfg().accounts.find(a => a.id === id);
    if (!acc) return { ok: false, msg: '账号不存在' };
    if (!!acc.pcKey === !!on) return { ok: true, msg: '' };
    if (busy.has(id)) return { ok: false, msg: '正在处理，请稍候' };
    busy.add(id); d.push();
    try { return on ? await enable(acc) : await disable(acc); }
    catch (e) { return { ok: false, msg: short(e.message) }; }
    finally { busy.delete(id); d.push(); }
  }
  // 重新发密钥：撤销旧的（不存在也算成功），再按「本地连接」流程生成新的并发送指引
  async function reissue(id) {
    const acc = d.cfg().accounts.find(a => a.id === id);
    if (!acc) return { ok: false, msg: '账号不存在' };
    if (busy.has(id)) return { ok: false, msg: '正在处理，请稍候' };
    busy.add(id); d.push();
    try {
      if (acc.pcKey) { await py(['revoke', acc.pcKey]).catch(() => {}); d.log('INFO', `本地连接：重新发密钥，撤销旧密钥 ${acc.pcKey}（${acc.id}）`); delete acc.pcKey; d.save(); }
      return await enable(acc);
    } catch (e) { return { ok: false, msg: short(e.message) }; }
    finally { busy.delete(id); d.push(); }
  }
  // 删除账号时：后台撤销它的密钥（不弹窗）
  async function forget(name) {
    if (!name) return;
    try { const r = await py(['revoke', name]); if (r.code === 0) { d.log('INFO', `本地连接：已删除账号的密钥 ${name} 已撤销`); await restartService(); } }
    catch (e) { d.log('WARN', '本地连接：撤销已删除账号的密钥失败 ' + short(e.message)); }
  }
  return { view, status, setConfig, setMaster, startServices, restore, setAccount, reissue, forget, addService, ensureDeps, depsReady: () => depsOk, flushClipboard: () => guard.flush(), get clipPending() { return guard.pending; } };
}

module.exports = { DEFAULTS, OLD_DIRS, PY_URL, setBundledDir, bundledDir, startupMigrate, isInside, migrateEntries, CLIP_MS, CLIP_TOAST, decodeOutput, lineDecoder, parseRegPath, expandVars, refreshPath, splitCommand, slug, parseKey, redact,
  onboardingPrompt, connectionPrompt, composerPage, normalizeConfig, pickEntries, isServiceEntry, isTunnelEntry, parseTunnelReadyUrl, isTunnelReadyPayload, clipboardGuard, createPcLink, sleep };
