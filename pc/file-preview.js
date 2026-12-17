'use strict';
// 本地文件与图片的只读即时预览（电脑本地 Agent 页、Hark 页面点击文件名、手机远控查看回复里的图片/文件共用）。
// 安全边界：
// 1. 绝不访问 \\server\share、//server/share 等 UNC / 网络路径，防止自动或点击触发外部 SMB 连接泄露凭据；
// 2. 真实路径（realpath）必须落在允许的工作目录集合内（已配置的工作区 + 本地 Agent 会话的项目文件夹），不允许读整盘任意位置；
// 3. 永久拒绝凭据、密钥、浏览器数据、HarkTabs / HarkMCP 自身数据等敏感目录与敏感文件名（即使在工作区内也拒绝）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IMG_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp'
});
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 120000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'target', '__pycache__', '.venv', 'venv', '.next', '.gradle', '.idea']);

// 敏感目录段与敏感文件名（任何层级命中即拒绝）
const DENY_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.cloudflared', '.gcloud',
  'harkmcp', 'credentials', 'protect', 'vault', 'tokenbroker'
]);
const DENY_NAMES = new Set([
  '.env', '.git-credentials', '.npmrc', '.pypirc', '.netrc',
  'cookies', 'login data', 'web data', 'local state', 'logins.json', 'key4.db',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'known_hosts_harktabs_vm', 'harktabs_vm'
]);
const DENY_EXTS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx']);

// 常见可预览文件后缀（用于从消息中的 `xxx.png`、`build_r5.py` 识别候选文件）
const FILE_TOKEN_EXT = /\.(png|jpe?g|gif|webp|bmp|py|js|mjs|cjs|ts|tsx|jsx|kt|kts|java|go|rs|c|cc|cpp|h|hpp|cs|json|ya?ml|toml|ini|cfg|conf|md|txt|log|sql|sh|ps1|bat|cmd|html?|css|scss|vue|svelte|xml|gradle|diff|patch)$/i;

const normKey = (p, win = process.platform === 'win32') => {
  const s = String(p || '');
  return win ? s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : s.replace(/\/+$/, '');
};

function isWithin(child, parent, win = process.platform === 'win32') {
  const c = normKey(child, win), p = normKey(parent, win);
  if (!c || !p) return false;
  if (c === p) return true;
  const sep = win ? '\\' : '/';
  return /^[a-z]:$/i.test(p) ? c.startsWith(p + '\\') : c.startsWith(p + sep);
}

// 拆解 file://、行号锚点（#L12、:42:10），并拒绝 UNC / 设备路径 / 备用数据流
function cleanInputPath(raw, { platform = process.platform } = {}) {
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 2000 || /[\u0000-\u001f]/.test(s)) return null;
  if (/^(https?|mailto|data|blob|javascript):/i.test(s)) return null;
  const win = platform === 'win32';
  if (/^file:\/\//i.test(s)) {
    if (/^file:\/\/(?![/\\]|localhost[/\\])[A-Za-z0-9._-]+[/\\]/i.test(s) && !/^file:\/\/[A-Za-z]:/i.test(s)) return null;
    try { s = decodeURIComponent(s.replace(/^file:\/\/(?:localhost)?\/?/i, win ? '' : '/')); } catch { return null; }
  }
  let line = 0;
  const hashLine = /#L(\d+)(?:[-:]L?\d+)?$/i.exec(s);
  if (hashLine) { line = Number(hashLine[1]) || 0; s = s.slice(0, hashLine.index); }
  s = s.replace(/[?#].*$/, '');
  const colonLine = /:(\d+)(?::\d+)?$/.exec(s);
  if (colonLine && colonLine.index > (win && /^[A-Za-z]:/.test(s) ? 2 : 0)) {
    line = line || Number(colonLine[1]) || 0;
    s = s.slice(0, colonLine.index);
  }
  s = s.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!s || /^[/\\]{2}/.test(s)) return null; // 拒绝 \\server\share 和 \\?\ 设备路径
  if (win) {
    const rest = /^[A-Za-z]:[\\/]/.test(s) ? s.slice(2) : s;
    if (rest.includes(':')) return null; // 拒绝 NTFS 备用数据流 file.txt:stream
    const base = path.win32.basename(s).replace(/\..*$/, '').toUpperCase();
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) return null;
  }
  return { path: s, line };
}

function isDeniedPath(targetPath, { protectedDirs = [], home = os.homedir(), platform = process.platform } = {}) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  for (const dir of protectedDirs) if (dir && isWithin(targetPath, dir, win)) return true;
  if (home) {
    for (const rel of ['.claude/settings.json', 'AppData/Local/Google/Chrome/User Data', 'AppData/Local/Microsoft/Edge/User Data', 'AppData/Roaming/Mozilla/Firefox/Profiles']) {
      if (isWithin(targetPath, P.join(home, rel), win)) return true;
    }
  }
  const parts = String(targetPath).split(/[\\/]+/).filter(Boolean);
  for (const seg of parts) if (DENY_SEGMENTS.has(seg.toLowerCase())) return true;
  const name = (parts[parts.length - 1] || '').toLowerCase();
  if (!name) return true;
  if (DENY_NAMES.has(name) || /^\.env(\..+)?$/.test(name)) return true;
  const ext = P.extname(name).toLowerCase();
  if (DENY_EXTS.has(ext)) return true;
  return false;
}

// 在一个根目录里浅层按文件名查找（最多 3 层、最多看 1500 个条目，跳过大依赖目录），挑最近修改的
function findByBasename(root, wantName, { fsm = fs, platform = process.platform, maxDepth = 3, budget = { left: 1500 } } = {}) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const want = win ? wantName.toLowerCase() : wantName;
  let best = null, bestMtime = -1;
  function walk(dir, depth) {
    if (budget.left <= 0 || depth > maxDepth) return;
    let entries;
    try { entries = fsm.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (--budget.left <= 0) return;
      const name = String(e.name || '');
      if (!name) continue;
      const full = P.join(dir, name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(name.toLowerCase()) || DENY_SEGMENTS.has(name.toLowerCase())) continue;
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (e.isFile() && (win ? name.toLowerCase() : name) === want) {
        let mtime = 0;
        try { mtime = fsm.statSync(full).mtimeMs || 0; } catch { continue; }
        if (mtime >= bestMtime) { best = full; bestMtime = mtime; }
      }
    }
  }
  walk(root, 0);
  return best;
}

function uniqueRoots(cwd, roots = [], platform = process.platform) {
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const seen = new Set(), out = [];
  for (const r of [cwd, ...(Array.isArray(roots) ? roots : [])]) {
    const s = typeof r === 'string' ? r.trim() : '';
    if (!s || /^[/\\]{2}/.test(s) || !P.isAbsolute(s)) continue;
    const k = normKey(s, win);
    if (!seen.has(k)) { seen.add(k); out.push(s); }
  }
  return out;
}

function resolveLocalFile(raw, { cwd = '', roots = [], protectedDirs = [], home = os.homedir(), fsm = fs, platform = process.platform } = {}) {
  const cleaned = cleanInputPath(raw, { platform });
  if (!cleaned) return { ok: false, error: '文件路径不支持预览', code: 'bad_path' };
  const win = platform === 'win32', P = win ? path.win32 : path.posix;
  const allowedRoots = uniqueRoots(cwd, roots, platform).map(r => {
    try { return (fsm.realpathSync.native || fsm.realpathSync)(r); } catch { return r; }
  });
  if (!allowedRoots.length) return { ok: false, error: '还没有配置可预览的工作目录', code: 'no_roots' };

  const candidates = [];
  if (P.isAbsolute(cleaned.path)) candidates.push(cleaned.path);
  else {
    for (const r of allowedRoots) candidates.push(P.resolve(r, cleaned.path));
    if (!/[\\/]/.test(cleaned.path) && FILE_TOKEN_EXT.test(cleaned.path)) {
      const budget = { left: 1500 };
      for (const r of allowedRoots) {
        const hit = findByBasename(r, cleaned.path, { fsm, platform, budget });
        if (hit) candidates.push(hit);
      }
    }
  }

  for (const cand of candidates) {
    if (/^[/\\]{2}/.test(cand) || isDeniedPath(cand, { protectedDirs, home, platform })) continue;
    let real;
    try {
      const st = fsm.statSync(cand);
      if (!st.isFile()) continue;
      real = (fsm.realpathSync.native || fsm.realpathSync)(cand);
    } catch { continue; }
    if (/^[/\\]{2}/.test(real)) continue;
    if (isDeniedPath(real, { protectedDirs, home, platform })) return { ok: false, error: '该文件属于受保护内容，不允许预览', code: 'denied' };
    if (!allowedRoots.some(r => isWithin(real, r, win))) continue;
    return { ok: true, path: real, line: cleaned.line };
  }
  return { ok: false, error: '在当前项目或工作区里找不到这个文件：' + P.basename(cleaned.path), code: 'not_found' };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function previewFile(raw, opts = {}) {
  const fsm = opts.fsm || fs;
  const P = (opts.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  const resolved = resolveLocalFile(raw, opts);
  if (!resolved.ok) return resolved;
  const file = resolved.path, name = P.basename(file), ext = P.extname(name).toLowerCase();
  let st;
  try { st = fsm.statSync(file); } catch { return { ok: false, error: '读取文件失败', code: 'not_found' }; }
  if (!st.isFile()) return { ok: false, error: '不是普通文件', code: 'not_file' };
  const mime = IMG_MIME[ext];
  if (mime) {
    if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: '图片超过 10 MB，暂不支持内联预览', code: 'too_large' };
    let buf;
    try { buf = fsm.readFileSync(file); } catch { return { ok: false, error: '读取图片失败', code: 'read_error' }; }
    return { ok: true, result: { kind: 'image', path: file, name, mime, size: st.size, dataUrl: `data:${mime};base64,` + buf.toString('base64') } };
  }
  const readLen = Math.min(st.size, MAX_TEXT_BYTES);
  let buf;
  try {
    if (st.size <= MAX_TEXT_BYTES) buf = fsm.readFileSync(file);
    else {
      const fd = fsm.openSync(file, 'r');
      try { buf = Buffer.alloc(readLen); const n = fsm.readSync(fd, buf, 0, readLen, 0); buf = buf.subarray(0, n); }
      finally { try { fsm.closeSync(fd); } catch {} }
    }
  } catch { return { ok: false, error: '读取文件失败', code: 'read_error' }; }
  if (looksBinary(buf)) return { ok: false, error: `「${name}」是二进制文件（${st.size} B），暂不支持直接打开文字预览`, code: 'binary' };
  let text = buf.toString('utf8');
  let truncated = st.size > MAX_TEXT_BYTES;
  if (text.length > MAX_TEXT_CHARS) { text = text.slice(0, MAX_TEXT_CHARS); truncated = true; }
  return { ok: true, result: { kind: 'text', path: file, name, size: st.size, truncated, line: resolved.line || 0, text } };
}

// 从一段 Agent 回复文字里提取引用的本地图片与文件候选（按出现顺序去重）
function extractFileRefs(text) {
  const s = String(text ?? '');
  const seen = new Set(), out = [];
  const add = raw => {
    const c = cleanInputPath(raw);
    if (!c) return;
    if (!FILE_TOKEN_EXT.test(c.path)) return;
    const k = c.path.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(c.path); }
  };
  for (const m of s.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) add(m[1]);
  for (const m of s.matchAll(/`([^`\r\n]{1,300})`/g)) add(m[1]);
  return out;
}

const isImagePath = p => Boolean(IMG_MIME[path.extname(String(p || '')).toLowerCase()]);

module.exports = { IMG_MIME, FILE_TOKEN_EXT, cleanInputPath, isDeniedPath, resolveLocalFile, previewFile, extractFileRefs, isImagePath };
