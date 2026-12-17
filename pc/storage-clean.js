'use strict';
// 存储与清理：纯逻辑（分类、白名单校验、孤儿分区识别、日志按天筛选、安装包识别、统计与删除）。
// 不 require electron，路径函数都接受 p（path.win32 / path.posix）方便在任何系统上做单测。
// 删除只走 removeTree：不跟随符号链接 / 目录联接，被占用的文件跳过并记下来，失败不中断。

const nodePath = require('path');

// Chromium / Electron 的缓存目录（相对 userData 或 Partitions/<分区>）。删了只会重新下载，不会登出
const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache',
  'GrShaderCache', 'ShaderCache', 'blob_storage', 'Service Worker/CacheStorage', 'Service Worker/ScriptCache'];
// 只在 userData 根目录、由 GPU 进程占用的缓存（运行中通常删不掉，会被跳过）
const GPU_DIRS = ['GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'GrShaderCache', 'ShaderCache'];
// 崩溃报告：Crashpad 下面这些子目录里是转储文件；Crashpad/settings.dat 等不动
const CRASH_DIRS = ['Crashpad/reports', 'Crashpad/completed', 'Crashpad/pending', 'Crashpad/new', 'Crashpad/attachments'];
// 日志：userData/logs 和 userData/HarkMCP/logs
const LOG_DIRS = ['logs', 'HarkMCP/logs'];
// 正在写的日志，永远保留
const LOG_KEEP = new Set(['harktabs.log', 'chatgpt-nav.json']);
const DAY = 86400000;

// 分区目录名 → 分区 id（Electron 会转义特殊字符；Windows 不分大小写）
function normId(name) {
  let s = String(name || '');
  try { s = decodeURIComponent(s); } catch {}
  return s.replace(/^persist:/i, '').toLowerCase();
}

const winLike = p => p === nodePath.win32 || p.sep === '\\';
const canon = (x, p) => { const r = p.resolve(String(x)); return winLike(p) ? r.toLowerCase() : r; };

// child 是否在 parent 里面（严格：等于 parent 不算）
function isInside(child, parent, p = nodePath) {
  if (!child || !parent) return false;
  const c = canon(child, p), d = canon(parent, p);
  const rel = p.relative(d, c);
  return !!rel && !rel.startsWith('..') && !p.isAbsolute(rel);
}
const same = (a, b, p = nodePath) => !!a && !!b && canon(a, p) === canon(b, p);

// 其它程序的目录：无论如何都不碰（也不能删它们的上级目录）
function denyDirs({ home = '', env = {}, p = nodePath } = {}) {
  const out = [];
  const add = (...parts) => { if (parts[0]) out.push(p.join(...parts)); };
  for (const d of ['.codex', '.gemini', '.antigravity', '.zcode', '.ssh', '.config', '.cursor', '.vscode']) add(home, d);
  for (const base of [env.APPDATA, env.LOCALAPPDATA, env.LOCALAPPDATA && p.join(env.LOCALAPPDATA, 'Programs')]) {
    for (const d of ['Antigravity', 'ZCode', 'Code', 'Cursor', 'Google', 'Microsoft']) add(base, d);
  }
  return out;
}

// 删除前的最后一道校验：必须在白名单根目录里面（不能是根本身），不能碰其它程序的目录，也不能是它们的上级
function checkTarget(target, { roots = [], deny = [], p = nodePath } = {}) {
  if (!target || typeof target !== 'string' || !p.isAbsolute(target)) return { ok: false, reason: '路径不是绝对路径' };
  if (/[*?]/.test(target)) return { ok: false, reason: '路径含通配符' };
  for (const d of deny) {
    if (same(target, d, p) || isInside(target, d, p) || isInside(d, target, p)) return { ok: false, reason: '属于其它程序的目录，不碰' };
  }
  if (!roots.some(r => isInside(target, r, p))) return { ok: false, reason: '不在 HarkTabs 的数据目录里' };
  return { ok: true };
}

// userData 自身是否像 HarkTabs 的数据目录（「彻底删除所有数据」前确认，防止 userData 被改到别处时误删）
function looksLikeAppData(dir, p = nodePath) {
  return /^(harktabs|hark-tabs)(-[a-z-]+)?$/i.test(p.basename(String(dir || '')));
}

// 已删除账号留下的分区目录：不在 keep 里、不在使用中、最近 graceMs 内没改过
function orphanPartitions(entries, { keep = [], inUse = [], now = Date.now(), graceMs = 10 * 60000 } = {}) {
  const k = new Set([...keep, ...inUse].map(normId));
  return entries.filter(e => e && e.name && e.isDir !== false && !k.has(normId(e.name)) && !(e.mtimeMs && now - e.mtimeMs < graceMs));
}

// 旧日志：超过 keepDays 天没改过的；正在写的 harktabs.log 等永远保留
function oldLogs(files, { now = Date.now(), keepDays = 7 } = {}) {
  const cut = now - Math.max(0, Number(keepDays) || 0) * DAY;
  return files.filter(f => f && f.name && !LOG_KEEP.has(String(f.name).toLowerCase()) && (f.mtimeMs || 0) < cut);
}

const verParts = v => String(v || '').split(/[.-]/).slice(0, 3).map(n => parseInt(n, 10) || 0);
function cmpVer(a, b) { const x = verParts(a), y = verParts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; }

// 下载文件夹里的旧版 HarkTabs 安装包：只认我们自己发布的文件名，且版本比当前旧
// HarkTabs-Setup-0.14.12.exe、HarkTabs-0.14.12-portable.zip，以及下载重名时的「 (1)」
function oldInstaller(name, currentVersion) {
  const m = /^HarkTabs-(?:Setup-(\d+\.\d+\.\d+)\.exe|(\d+\.\d+\.\d+)-portable\.(?:zip|exe))$/i.exec(String(name || '').replace(/ \(\d+\)(?=\.[a-z0-9]+$)/i, ''));
  if (!m) return false;
  return cmpVer(m[1] || m[2], currentVersion) < 0;
}

// userData 根目录里写到一半留下的临时文件（*.tmp / *.new），超过 1 小时才算残留
function strayTemp(files, { now = Date.now(), minAgeMs = 3600000 } = {}) {
  return files.filter(f => f && /\.(tmp|new)$/i.test(f.name) && now - (f.mtimeMs || 0) > minAgeMs);
}

function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

// 确认框里的文字：每类一行 + 合计
function planText(cats) {
  const rows = cats.filter(c => c.bytes > 0 || c.count > 0);
  const total = rows.reduce((n, c) => n + (c.bytes || 0), 0);
  return { total, lines: rows.map(c => `· ${c.name}：${fmtSize(c.bytes)}${c.count ? `（${c.count} 项）` : ''}`) };
}

// ---------- 文件系统（异步，不卡界面） ----------
const tick = () => new Promise(r => setImmediate(r));

// 目录 / 文件占用的字节数。用 lstat，不跟随符号链接和目录联接
async function dirSize(target, fsp = require('fs').promises) {
  let total = 0, n = 0;
  const walk = async p => {
    let st; try { st = await fsp.lstat(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) { total += st.size; if (++n % 500 === 0) await tick(); return; }
    let names; try { names = await fsp.readdir(p); } catch { return; }
    for (let i = 0; i < names.length; i += 32) await Promise.all(names.slice(i, i + 32).map(x => walk(nodePath.join(p, x))));
  };
  await walk(target);
  return total;
}

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE']);
// 删除目录树：被占用的文件跳过并记下，不中断；符号链接 / 目录联接本身也不碰（不跟进去）
async function removeTree(target, fsp = require('fs').promises) {
  const out = { freed: 0, files: 0, skipped: [] };
  const rm = async p => {
    let st; try { st = await fsp.lstat(p); } catch (e) { if (e.code !== 'ENOENT') out.skipped.push({ path: p, code: e.code }); return; }
    if (st.isSymbolicLink()) { out.skipped.push({ path: p, code: 'SYMLINK' }); return; }
    if (st.isDirectory()) {
      let names = []; try { names = await fsp.readdir(p); } catch (e) { out.skipped.push({ path: p, code: e.code }); return; }
      for (const x of names) await rm(nodePath.join(p, x));
      try { await fsp.rmdir(p); } catch (e) { if (!BUSY.has(e.code) && e.code !== 'ENOENT') out.skipped.push({ path: p, code: e.code }); }
      return;
    }
    try { await fsp.unlink(p); out.freed += st.size; if (++out.files % 200 === 0) await tick(); }
    catch (e) { if (e.code !== 'ENOENT') out.skipped.push({ path: p, code: e.code || 'ERR' }); }
  };
  await rm(target);
  return out;
}

// 列出一个目录下的条目（名字、是否目录、修改时间、大小），目录不存在返回 []
async function list(dir, fsp = require('fs').promises) {
  let names; try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    try { const st = await fsp.lstat(nodePath.join(dir, name)); if (!st.isSymbolicLink()) out.push({ name, path: nodePath.join(dir, name), isDir: st.isDirectory(), mtimeMs: st.mtimeMs, size: st.size }); } catch {}
  }
  return out;
}

module.exports = { CACHE_DIRS, GPU_DIRS, CRASH_DIRS, LOG_DIRS, LOG_KEEP, normId, isInside, same, denyDirs, checkTarget, looksLikeAppData,
  orphanPartitions, oldLogs, oldInstaller, cmpVer, strayTemp, fmtSize, planText, dirSize, removeTree, list };
