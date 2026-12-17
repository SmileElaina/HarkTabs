'use strict';
// 手机同步：HarkTabs 内置的一个小 HTTP 服务，手机扫码配对后从这里拉取账号列表（名称、头像、分组），可选带上设置。
// 只读接口，都必须带 Authorization: Bearer <配对密钥>：
//   GET /harktabs/sync         账号列表（名称、头像、分组、身份哈希）。永远不含 Cookie、令牌、MCP 密钥、邮箱密码、注册模板——这里再兜底过滤一次。
//   GET /harktabs/sync/logins  登录状态（Hark 的 Cookie），只有电脑上开了「同步登录状态」才返回，并且整包用配对密钥派生的 AES-256-GCM 加密。
// 批准卡片（电脑 MCP 请求批准，手机上也能批准）另有两个接口，不用 Bearer（局域网是明文 http，Bearer 会把配对密钥本身发出去），
// 改用 X-HarkTabs-Auth 签名头（HMAC，带时间戳和一次性随机数），请求和返回都整包加密，见下面「批准卡片」一节：
//   GET  /harktabs/approvals          长轮询待批准的卡片
//   POST /harktabs/approvals/answer   回答一张卡片（{id, choice}，可带 trustMs = 15/60/240 分钟：同时限时信任这张卡片的账号）
// Codex 手机远控（codex-bridge.js）同样用签名头 + 整包加密，但派生标签独立，见下面「Codex 远控」一节；电脑上没开「允许手机远控 Codex」时一律 403：
//   POST /harktabs/codex/rpc          操作（会话列表、回合、发消息、停止、审批、额度；P1.1：分组、移动、重命名、归档、分叉）
//   GET  /harktabs/codex/events       长轮询事件（?after=<编号>&wait=<秒，≤10>，可带 &epoch=）
// Antigravity 手机远控（agy-bridge.js）做法和 Codex 完全一样，派生标签再独立一套；没开「允许手机远控 Antigravity」时一律 403：
//   POST /harktabs/agy/rpc            操作（对话列表、打开、新建、发送、停止、审批、模式）
//   GET  /harktabs/agy/events         长轮询事件（同 Codex）
// ZCode 手机远控（zcode-bridge.js）同样一套，标签再独立；没开「允许手机远控 ZCode」时一律 403：
//   POST /harktabs/zcode/rpc          操作（会话列表、打开、新建、发送、停止、审批、模式、模型）
//   GET  /harktabs/zcode/events       长轮询事件（同 Codex）
const http = require('node:http');
const os = require('node:os');
const crypto = require('node:crypto');
const { validTrustMs } = require('./approvals');

const DEFAULTS = Object.freeze({ auto: true, port: 47831, remoteUrl: '', includeSettings: false, lanIp: '', syncLogins: false, approvals: true,
  codex: false, codexMode: 'approve', antigravity: false, agyMode: 'approve', zcode: false, zcodeMode: 'approve', zcodeDir: '' });
const PATH = '/harktabs/sync';
const LOGINS_PATH = '/harktabs/sync/logins';
const KEY_BYTES = 32;
// 失败限流：同一来源 10 分钟内认证失败 5 次 → 锁 10 分钟（锁定期间连正确密钥也拒绝）
const FAIL_WINDOW_MS = 10 * 60 * 1000, FAIL_MAX = 5, LOCK_MS = 10 * 60 * 1000;
// 兜底：这些键无论在哪一层出现都不会被发出去
const FORBIDDEN_KEYS = new Set(['cookie', 'cookies', 'token', 'tokens', 'ghToken', 'password', 'passwords', 'pass', 'secret', 'secrets',
  'apiKey', 'key', 'keys', 'pcKey', 'pcLink', 'mcp', 'mail', 'mailAccounts', 'registration', 'templates', 'agent', 'auth', 'headers', 'session',
  'collaborationGroups', 'brain', 'quota']);

const newSecret = () => crypto.randomBytes(KEY_BYTES).toString('base64url');
const validSecret = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43,}$/.test(s);

function normalizeConfig(c) {
  const o = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  const port = Number.isInteger(+o.port) && +o.port >= 1024 && +o.port <= 65535 ? +o.port : DEFAULTS.port;
  let remoteUrl = '';
  try { remoteUrl = o.remoteUrl ? cleanRemote(o.remoteUrl) : ''; } catch {}
  // 随程序启动：默认开。配置里没有这一项（新装 / 旧版本没存过）= 默认开；存过的布尔值照旧（以前存的 false 分不清是不是手动关的，保留）
  const auto = o.auto === undefined ? DEFAULTS.auto : o.auto === true;
  return { auto, port, remoteUrl, includeSettings: o.includeSettings === true, syncLogins: o.syncLogins === true,
    approvals: o.approvals !== false, codex: o.codex === true, codexMode: o.codexMode === 'full' ? 'full' : 'approve',
    antigravity: o.antigravity === true, agyMode: o.agyMode === 'full' ? 'full' : 'approve',
    zcode: o.zcode === true, zcodeMode: o.zcodeMode === 'full' ? 'full' : 'approve', zcodeDir: cleanDir(o.zcodeDir),
    lanIp: typeof o.lanIp === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(o.lanIp) ? o.lanIp : '' };
}

// ZCode 安装目录（可选，默认 %LOCALAPPDATA%\Programs\ZCode）：只接受完整路径，去掉引号
function cleanDir(v) {
  const s = typeof v === 'string' ? v.trim().replace(/^"(.*)"$/, '$1') : '';
  return s.length <= 500 && (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/')) && !/[\0\r\n]/.test(s) ? s : '';
}

// 远程地址：只接受 https 的域名（Cloudflare 隧道的公共主机名），不带凭据、参数、路径
function cleanRemote(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) throw Error('远程地址须为 https:// 开头的域名，不带路径或参数');
  return u.origin;
}

// 局域网 IPv4（私有地址），常见的家用网段排前面
function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) for (const i of list || []) {
    if (!i || i.internal || (i.family !== 'IPv4' && i.family !== 4)) continue;
    if (!isPrivateIPv4(i.address)) continue;
    out.push({ ip: i.address, name });
  }
  const rank = ip => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2;
  const virt = n => /vmware|virtual|vbox|hyper-v|vethernet|wsl|docker|loopback|tailscale|zerotier/i.test(n) ? 1 : 0;
  return out.sort((a, b) => virt(a.name) - virt(b.name) || rank(a.ip) - rank(b.ip));
}
function isPrivateIPv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip)); if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// 配对密钥从 phone-sync.json 读出来（纯逻辑，方便测试）。返回 { key, write, warn }：
//   write = 要写回文件的内容（null = 不动文件）；warn = 要记日志的原因（不含密钥）。
// 关键：文件里有加密的密钥、但这次系统加密暂时不可用时，绝不覆盖文件（否则下次启动密钥就变了，手机要重新扫码），
// 只临时用一个内存里的密钥；能解密时照常用原来的密钥。
function loadSecret(stored, { available, decrypt, encrypt, fresh = newSecret }) {
  const o = stored && typeof stored === 'object' ? stored : {};
  if (o.enc) {
    if (!available) return { key: fresh(), write: null, temp: true, warn: '系统加密暂时不可用，读不出已保存的配对密钥；这次先用临时密钥，不改动已保存的密钥（重启后恢复）' };
    let key = '';
    try { key = decrypt(o.enc); } catch { key = ''; }
    if (validSecret(key)) return { key, write: null, warn: '' };
    const k = fresh();
    return { key: k, write: { enc: encrypt(k) }, warn: '已保存的配对密钥解不开（可能换了 Windows 账号或重装了系统），已重新生成，手机需要重新扫码' };
  }
  if (validSecret(o.plain)) return { key: o.plain, write: available ? { enc: encrypt(o.plain) } : null, warn: '' }; // 能加密了就顺手改成加密保存，密钥不变
  const k = fresh();
  return { key: k, write: available ? { enc: encrypt(k) } : { plain: k }, warn: '' };
}

// 电脑现在的局域网地址（发给已配对的手机：电脑换了 IP、或者有多块网卡时，手机下次能自己找到）
function lanUrls(port, ips = lanAddresses()) {
  return [...new Set((ips || []).map(x => x && x.ip).filter(isPrivateIPv4))].slice(0, 4).map(ip => `http://${ip}:${port}`);
}

function pairLink({ lanIp, port, remoteUrl, secret }) {
  const q = [];
  if (lanIp) q.push('lan=' + encodeURIComponent(`http://${lanIp}:${port}`));
  if (remoteUrl) q.push('remote=' + encodeURIComponent(remoteUrl));
  q.push('key=' + encodeURIComponent(secret));
  return 'harktabs://pair?' + q.join('&');
}

// 二维码 → SVG data URL（qrcode-generator，MIT）
function qrDataUrl(text) {
  const qrcode = require('qrcode-generator');
  const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), m = 4, size = n + m * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

// ---------- 端到端加密 + 账号身份（手机端 Sync.kt / SyncCrypto.kt 用同样的算法）----------
// 密钥都从配对密钥派生（HKDF-SHA256，盐 "HarkTabs-sync-v1"），不同用途用不同 info，互不相同：
//   登录状态加密：AES-256-GCM，info = "harktabs/logins/aes-256-gcm/v1"，附加数据 = "HarkTabs logins v1"
//   账号身份：HMAC-SHA256，info = "harktabs/identity/hmac/v1"，只发哈希，不发邮箱 / 用户 ID 原文
// 这样无论走局域网 http 还是隧道，线上都没有明文 Cookie。
const HKDF_SALT = 'HarkTabs-sync-v1';
const LOGINS_INFO = 'harktabs/logins/aes-256-gcm/v1';
const IDENTITY_INFO = 'harktabs/identity/hmac/v1';
const LOGINS_AAD = 'HarkTabs logins v1';
function deriveKey(secret, info) {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.from(HKDF_SALT, 'utf8'), Buffer.from(info, 'utf8'), 32));
}
function encryptLogins(secret, obj, iv = crypto.randomBytes(12)) {
  const c = crypto.createCipheriv('aes-256-gcm', deriveKey(secret, LOGINS_INFO), iv);
  c.setAAD(Buffer.from(LOGINS_AAD, 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final(), c.getAuthTag()]);
  return { app: 'HarkTabs', kind: 'logins', v: 1, alg: 'A256GCM', iv: iv.toString('base64'), ct: ct.toString('base64') };
}
function decryptLogins(secret, env) {
  if (!env || env.alg !== 'A256GCM' || env.v !== 1) throw Error('格式不对');
  const iv = Buffer.from(env.iv, 'base64'), all = Buffer.from(env.ct, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, LOGINS_INFO), iv);
  d.setAAD(Buffer.from(LOGINS_AAD, 'utf8')); d.setAuthTag(all.subarray(all.length - 16));
  return JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8'));
}
// ---------- 批准卡片（手机端 PhoneApprovals.kt / SyncCrypto.kt 用同样的算法）----------
// 认证：X-HarkTabs-Auth: <unix 秒>.<随机数>.<hex HMAC>
//   HMAC-SHA256(key = deriveKey(配对密钥, "harktabs/approvals/auth/v1"),
//               METHOD + "\n" + 路径（含查询参数）+ "\n" + 秒 + "\n" + 随机数 + "\n" + sha256hex(请求体))
//   时间差不超过 300 秒；随机数 16–64 个 [A-Za-z0-9_-]，10 分钟内用过的拒绝（防重放）。线上从不出现配对密钥本身。
// 加密：AES-256-GCM，key = deriveKey(配对密钥, "harktabs/approvals/aes-256-gcm/v1")，
//   电脑 → 手机附加数据 "HarkTabs approvals v1 pc"，手机 → 电脑 "HarkTabs approvals v1 phone"（两个方向的包不能互换）。
//   返回的明文里带上请求的随机数，手机核对，防止旧的返回被重放。
const APPROVALS_PATH = '/harktabs/approvals';
const APPROVALS_ANSWER_PATH = '/harktabs/approvals/answer';
const APPROVALS_AUTH_INFO = 'harktabs/approvals/auth/v1';
const APPROVALS_INFO = 'harktabs/approvals/aes-256-gcm/v1';
const APPROVALS_AAD = Object.freeze({ pc: 'HarkTabs approvals v1 pc', phone: 'HarkTabs approvals v1 phone' });
const AUTH_HEADER = 'x-harktabs-auth';
const AUTH_SKEW_S = 300, NONCE_TTL_MS = 10 * 60 * 1000;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const sha256hex = b => crypto.createHash('sha256').update(b == null ? Buffer.alloc(0) : Buffer.isBuffer(b) ? b : Buffer.from(String(b), 'utf8')).digest('hex');
// 签名和加密的做法批准卡片、Codex 远控共用，只是派生标签（info / AAD / kind）不同
function signedMac(authInfo, secret, method, path, ts, nonce, body) {
  const msg = `${String(method).toUpperCase()}\n${path}\n${ts}\n${nonce}\n${sha256hex(body)}`;
  return crypto.createHmac('sha256', deriveKey(secret, authInfo)).update(msg, 'utf8').digest('hex');
}
function signedHeader(authInfo, secret, method, path, body, { ts = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(18).toString('base64url') } = {}) {
  return `${ts}.${nonce}.${signedMac(authInfo, secret, method, path, ts, nonce, body)}`;
}
const approvalsMac = (secret, method, path, ts, nonce, body) => signedMac(APPROVALS_AUTH_INFO, secret, method, path, ts, nonce, body);
const approvalsAuthHeader = (secret, method, path, body, opts) => signedHeader(APPROVALS_AUTH_INFO, secret, method, path, body, opts);
// 记住 10 分钟内用过的随机数
class NonceCache {
  constructor({ ttlMs = NONCE_TTL_MS, max = 5000 } = {}) { this.ttl = ttlMs; this.max = max; this.map = new Map(); }
  use(nonce, now = Date.now()) {
    for (const [k, t] of this.map) { if (now - t < this.ttl) break; this.map.delete(k); } // 按插入顺序，最旧的在前
    if (this.map.has(nonce)) return false;
    this.map.set(nonce, now);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return true;
  }
}
// 返回 { ok, nonce } 或 { ok: false, reason }
function checkSignedAuth(authInfo, secret, { method, path, header, body }, { now = Date.now(), nonces } = {}) {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{16,64})\.([0-9a-f]{64})$/.exec(String(header || '').trim());
  if (!m) return { ok: false, reason: 'format' };
  const ts = Number(m[1]), nonce = m[2];
  if (!NONCE_RE.test(nonce)) return { ok: false, reason: 'format' };
  if (Math.abs(Math.floor(now / 1000) - ts) > AUTH_SKEW_S) return { ok: false, reason: 'stale' };
  const want = Buffer.from(signedMac(authInfo, secret, method, path, m[1], nonce, body), 'hex');
  if (!crypto.timingSafeEqual(want, Buffer.from(m[3], 'hex'))) return { ok: false, reason: 'mac' };
  if (nonces && !nonces.use(nonce, now)) return { ok: false, reason: 'replay' };
  return { ok: true, nonce };
}
const checkApprovalsAuth = (secret, req, opts) => checkSignedAuth(APPROVALS_AUTH_INFO, secret, req, opts);
// ch = { kind, info, aad: { pc, phone } }
function sealEnvelope(ch, secret, obj, from, iv = crypto.randomBytes(12)) {
  const aad = ch.aad[from]; if (!aad) throw Error('方向不对');
  const c = crypto.createCipheriv('aes-256-gcm', deriveKey(secret, ch.info), iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final(), c.getAuthTag()]);
  return { app: 'HarkTabs', kind: ch.kind, v: 1, alg: 'A256GCM', iv: iv.toString('base64'), ct: ct.toString('base64') };
}
function openEnvelope(ch, secret, env, from) {
  const aad = ch.aad[from]; if (!aad) throw Error('方向不对');
  if (!env || env.app !== 'HarkTabs' || env.kind !== ch.kind || env.alg !== 'A256GCM' || env.v !== 1 || typeof env.iv !== 'string' || typeof env.ct !== 'string') throw Error('格式不对');
  const iv = Buffer.from(env.iv, 'base64'), all = Buffer.from(env.ct, 'base64');
  if (iv.length !== 12 || all.length < 17) throw Error('格式不对');
  const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, ch.info), iv);
  d.setAAD(Buffer.from(aad, 'utf8')); d.setAuthTag(all.subarray(all.length - 16));
  return JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString('utf8'));
}
const APPROVALS_CH = Object.freeze({ kind: 'approvals', info: APPROVALS_INFO, aad: APPROVALS_AAD });
const encryptApprovals = (secret, obj, from = 'pc', iv) => sealEnvelope(APPROVALS_CH, secret, obj, from, iv);
const decryptApprovals = (secret, env, from = 'pc') => openEnvelope(APPROVALS_CH, secret, env, from);

// ---------- Codex 远控（手机端用同样的算法，标签独立，不和批准卡片混用）----------
// 认证：X-HarkTabs-Auth，同上，HMAC key = deriveKey(配对密钥, "harktabs/codex/auth/v1")
// 加密：AES-256-GCM，key = deriveKey(配对密钥, "harktabs/codex/aes-256-gcm/v1")，
//   电脑 → 手机附加数据 "HarkTabs codex v1 pc"，手机 → 电脑 "HarkTabs codex v1 phone"；信封 kind = "codex"。
//   返回明文里带上请求的随机数（nonce），手机核对，防止旧的返回被重放。
const CODEX_RPC_PATH = '/harktabs/codex/rpc';
const CODEX_EVENTS_PATH = '/harktabs/codex/events';
const CODEX_AUTH_INFO = 'harktabs/codex/auth/v1';
const CODEX_INFO = 'harktabs/codex/aes-256-gcm/v1';
const CODEX_AAD = Object.freeze({ pc: 'HarkTabs codex v1 pc', phone: 'HarkTabs codex v1 phone' });
const CODEX_CH = Object.freeze({ kind: 'codex', info: CODEX_INFO, aad: CODEX_AAD });
const CODEX_BODY_MAX = 256 * 1024;
const codexMac = (secret, method, path, ts, nonce, body) => signedMac(CODEX_AUTH_INFO, secret, method, path, ts, nonce, body);
const codexAuthHeader = (secret, method, path, body, opts) => signedHeader(CODEX_AUTH_INFO, secret, method, path, body, opts);
const checkCodexAuth = (secret, req, opts) => checkSignedAuth(CODEX_AUTH_INFO, secret, req, opts);
const encryptCodex = (secret, obj, from = 'pc', iv) => sealEnvelope(CODEX_CH, secret, obj, from, iv);
const decryptCodex = (secret, env, from = 'pc') => openEnvelope(CODEX_CH, secret, env, from);

// ---------- Antigravity 远控（同上，标签再独立一套）----------
// 认证 info "harktabs/agy/auth/v1"；加密 info "harktabs/agy/aes-256-gcm/v1"，AAD "HarkTabs agy v1 pc" / "HarkTabs agy v1 phone"；信封 kind = "agy"。
// 请求体最多 16MB（发送时可以带几张图片）。
const AGY_RPC_PATH = '/harktabs/agy/rpc';
const AGY_EVENTS_PATH = '/harktabs/agy/events';
const AGY_AUTH_INFO = 'harktabs/agy/auth/v1';
const AGY_INFO = 'harktabs/agy/aes-256-gcm/v1';
const AGY_AAD = Object.freeze({ pc: 'HarkTabs agy v1 pc', phone: 'HarkTabs agy v1 phone' });
const AGY_CH = Object.freeze({ kind: 'agy', info: AGY_INFO, aad: AGY_AAD });
const AGY_BODY_MAX = 16 * 1024 * 1024;
const agyMac = (secret, method, path, ts, nonce, body) => signedMac(AGY_AUTH_INFO, secret, method, path, ts, nonce, body);
const agyAuthHeader = (secret, method, path, body, opts) => signedHeader(AGY_AUTH_INFO, secret, method, path, body, opts);
const checkAgyAuth = (secret, req, opts) => checkSignedAuth(AGY_AUTH_INFO, secret, req, opts);
const encryptAgy = (secret, obj, from = 'pc', iv) => sealEnvelope(AGY_CH, secret, obj, from, iv);
const decryptAgy = (secret, env, from = 'pc') => openEnvelope(AGY_CH, secret, env, from);

// ---------- ZCode 远控（同上，标签再独立一套）----------
// 认证 info "harktabs/zcode/auth/v1"；加密 info "harktabs/zcode/aes-256-gcm/v1"，AAD "HarkTabs zcode v1 pc" / "HarkTabs zcode v1 phone"；信封 kind = "zcode"。
const ZCODE_RPC_PATH = '/harktabs/zcode/rpc';
const ZCODE_EVENTS_PATH = '/harktabs/zcode/events';
const ZCODE_AUTH_INFO = 'harktabs/zcode/auth/v1';
const ZCODE_INFO = 'harktabs/zcode/aes-256-gcm/v1';
const ZCODE_AAD = Object.freeze({ pc: 'HarkTabs zcode v1 pc', phone: 'HarkTabs zcode v1 phone' });
const ZCODE_CH = Object.freeze({ kind: 'zcode', info: ZCODE_INFO, aad: ZCODE_AAD });
const ZCODE_BODY_MAX = 256 * 1024;
const zcodeMac = (secret, method, path, ts, nonce, body) => signedMac(ZCODE_AUTH_INFO, secret, method, path, ts, nonce, body);
const zcodeAuthHeader = (secret, method, path, body, opts) => signedHeader(ZCODE_AUTH_INFO, secret, method, path, body, opts);
const checkZcodeAuth = (secret, req, opts) => checkSignedAuth(ZCODE_AUTH_INFO, secret, req, opts);
const encryptZcode = (secret, obj, from = 'pc', iv) => sealEnvelope(ZCODE_CH, secret, obj, from, iv);
const decryptZcode = (secret, env, from = 'pc') => openEnvelope(ZCODE_CH, secret, env, from);

// ---------- 手机端即时预览电脑工作区内的图片与代码文件（只读，标签再独立一套）----------
const PREVIEW_RPC_PATH = '/harktabs/preview/rpc';
const PREVIEW_EVENTS_PATH = '/harktabs/preview/events';
const PREVIEW_AUTH_INFO = 'harktabs/preview/auth/v1';
const PREVIEW_INFO = 'harktabs/preview/aes-256-gcm/v1';
const PREVIEW_AAD = Object.freeze({ pc: 'HarkTabs preview v1 pc', phone: 'HarkTabs preview v1 phone' });
const PREVIEW_CH = Object.freeze({ kind: 'preview', info: PREVIEW_INFO, aad: PREVIEW_AAD });
const PREVIEW_BODY_MAX = 64 * 1024;
const previewMac = (secret, method, path, ts, nonce, body) => signedMac(PREVIEW_AUTH_INFO, secret, method, path, ts, nonce, body);
const previewAuthHeader = (secret, method, path, body, opts) => signedHeader(PREVIEW_AUTH_INFO, secret, method, path, body, opts);
const checkPreviewAuth = (secret, req, opts) => checkSignedAuth(PREVIEW_AUTH_INFO, secret, req, opts);
const encryptPreview = (secret, obj, from = 'pc', iv) => sealEnvelope(PREVIEW_CH, secret, obj, from, iv);
const decryptPreview = (secret, env, from = 'pc') => openEnvelope(PREVIEW_CH, secret, env, from);

// get-session（better-auth）返回里找用户 ID 和邮箱；只在内存里用来算哈希，不存、不写日志
function harkIdentity(j) {
  const cands = [j?.user, j?.data?.user, j?.session?.user, j?.data?.session?.user].filter(x => x && typeof x === 'object');
  for (const u of cands) {
    const id = typeof u.id === 'string' || typeof u.id === 'number' ? String(u.id).trim() : '';
    const email = typeof u.email === 'string' ? u.email.trim().toLowerCase() : '';
    if (id || email) return { id, email };
  }
  return null;
}
function identityHashes(secret, ident) {
  if (!ident) return [];
  const k = deriveKey(secret, IDENTITY_INFO), out = [];
  const h = s => crypto.createHmac('sha256', k).update(s, 'utf8').digest('hex').slice(0, 32);
  if (ident.id) out.push(h('uid:' + ident.id));
  if (ident.email) out.push(h('email:' + ident.email));
  return out;
}
// Hark 的登录 Cookie：只要 hark.com（或设置里的起始网址的域名）及其子域
const underDomain = (h, d) => { h = String(h || '').toLowerCase().replace(/^\./, '').replace(/\.$/, ''); d = String(d || '').toLowerCase(); return !!d && (h === d || h.endsWith('.' + d)); };
const SAME_SITE = { no_restriction: 'None', lax: 'Lax', strict: 'Strict' };
// Electron 的 cookie 对象 → 发给手机的样子（含 HttpOnly）。过期的、域名不对的丢掉
function exportCookies(list, domains, now = Date.now()) {
  const out = [];
  for (const c of list || []) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || !domains.some(d => underDomain(c.domain, d))) continue;
    const exp = c.session || !c.expirationDate ? 0 : Math.floor(c.expirationDate);
    if (exp && exp * 1000 <= now) continue;
    out.push({ name: c.name, value: c.value, domain: String(c.domain).toLowerCase(), hostOnly: !!c.hostOnly, path: c.path || '/',
      secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: SAME_SITE[c.sameSite] || '', expires: exp });
  }
  return out;
}

// 常量时间比较（先各自做 SHA-256，长度不同也不泄露）
function safeEqual(a, b) {
  const h = s => crypto.createHash('sha256').update(String(s ?? '')).digest();
  return crypto.timingSafeEqual(h(a), h(b)) && typeof a === 'string' && typeof b === 'string' && a.length > 0;
}
function bearer(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers?.authorization || '');
  return m ? m[1] : '';
}

// 递归去掉敏感键（兜底，正常情况下 buildPayload 本来就不会放这些）
function scrub(v, depth = 0) {
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(x => scrub(x, depth + 1));
  const o = {};
  for (const [k, x] of Object.entries(v)) {
    if (FORBIDDEN_KEYS.has(k) && !(depth === 0 && (k === 'settings'))) continue;
    o[k] = scrub(x, depth + 1);
  }
  return o;
}

class FailLimiter {
  constructor({ now = Date.now } = {}) { this.now = now; this.map = new Map(); }
  locked(src) {
    const e = this.map.get(src); if (!e) return false;
    if (e.until && e.until > this.now()) return true;
    if (e.until) this.map.delete(src);
    return false;
  }
  fail(src) {
    const t = this.now();
    const e = this.map.get(src) || { times: [], until: 0 };
    e.times = e.times.filter(x => t - x < FAIL_WINDOW_MS); e.times.push(t);
    if (e.times.length >= FAIL_MAX) { e.until = t + LOCK_MS; e.times = []; }
    this.map.set(src, e);
    if (this.map.size > 1000) this.map.delete(this.map.keys().next().value);
  }
  ok(src) { this.map.delete(src); }
}

// 来源：隧道（cloudflared 从本机连进来）时用 CF-Connecting-IP 区分；局域网直接用对端地址
function sourceOf(req) {
  const ra = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const loop = ra === '127.0.0.1' || ra === '::1';
  const cf = loop ? String(req.headers['cf-connecting-ip'] || '').slice(0, 64) : '';
  return { src: cf ? 'cf:' + cf : ra, via: loop ? (cf ? 'remote' : 'local') : 'lan', ip: cf || ra };
}

// 创建服务（不自动 listen）。getSecret() 返回当前密钥；buildPayload() 返回要发给手机的 JSON 对象
// buildLogins(secret) 返回加密后的登录包；没开「同步登录状态」时返回 null（→ 403）
// approvals：批准卡片的 ApprovalHub（approvals.js），或返回它的函数（关掉「发到手机」时返回 null → 403）。不传则没有批准接口。
// approvalsPollMs：长轮询最长等多久（requestTimeout 是 15 秒，这里 10 秒）
// codex：Codex 远控电脑桥（codex-bridge.js 的 CodexBridge），或返回它的函数（没开「允许手机远控 Codex」时返回 null → 403）。不传则没有这两个接口。
//   桥只需要 call(op, args) → { ok, result } | { ok:false, error, code } 和 waitEvents({ after, waitMs, epoch, signal }) → { epoch, seq, reset, events }。
// codexPollMs：Codex 事件长轮询最长等多久（手机的 wait 参数不超过 10 秒，也不超过这个值）
// agy / agyPollMs：Antigravity 远控电脑桥（agy-bridge.js 的 AgyBridge）和它的长轮询上限，用法同 codex（关着时返回 null → 403 agy_disabled）。
// zcode / zcodePollMs：ZCode 远控电脑桥（zcode-bridge.js 的 ZcodeBridge），同上（关着时 403 zcode_disabled）。
// 读请求体：超过 max 字节回 413，返回 null
function readBody(req, max, send) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { reject(Object.assign(Error('too_large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  }).catch(e => { if (e.code === 413) { try { send(413, { ok: false, error: 'too_large' }); } catch {} } return null; });
}
function createSyncServer({ getSecret, buildPayload, buildLogins, onSync, onLogins, log = () => {}, limiter = new FailLimiter(),
  approvals = null, approvalsPollMs = 10000, nonces = new NonceCache(), now = Date.now, codex = null, codexPollMs = 10000, agy = null, agyPollMs = 10000,
  zcode = null, zcodePollMs = 10000, preview = null }) {
  let polls = 0;
  const hubOf = () => typeof approvals === 'function' ? approvals() : approvals;
  // 远控与只读预览通道：同一套处理，标签、路径、开关各自独立
  const remotes = [
    { name: 'Codex', provided: codex, bridgeOf: () => typeof codex === 'function' ? codex() : codex, rpcPath: CODEX_RPC_PATH, eventsPath: CODEX_EVENTS_PATH,
      disabled: 'codex_disabled', check: checkCodexAuth, encrypt: encryptCodex, decrypt: decryptCodex, bodyMax: CODEX_BODY_MAX, pollMs: codexPollMs, polls: 0 },
    { name: 'Antigravity', provided: agy, bridgeOf: () => typeof agy === 'function' ? agy() : agy, rpcPath: AGY_RPC_PATH, eventsPath: AGY_EVENTS_PATH,
      disabled: 'agy_disabled', check: checkAgyAuth, encrypt: encryptAgy, decrypt: decryptAgy, bodyMax: AGY_BODY_MAX, pollMs: agyPollMs, polls: 0 },
    { name: 'ZCode', provided: zcode, bridgeOf: () => typeof zcode === 'function' ? zcode() : zcode, rpcPath: ZCODE_RPC_PATH, eventsPath: ZCODE_EVENTS_PATH,
      disabled: 'zcode_disabled', check: checkZcodeAuth, encrypt: encryptZcode, decrypt: decryptZcode, bodyMax: ZCODE_BODY_MAX, pollMs: zcodePollMs, polls: 0 },
    { name: 'Preview', provided: preview, bridgeOf: () => typeof preview === 'function' ? preview() : preview, rpcPath: PREVIEW_RPC_PATH, eventsPath: PREVIEW_EVENTS_PATH,
      disabled: 'preview_disabled', check: checkPreviewAuth, encrypt: encryptPreview, decrypt: decryptPreview, bodyMax: PREVIEW_BODY_MAX, pollMs: 1000, polls: 0 },
  ];
  // 批准卡片接口：签名头认证 → 解密 → 处理 → 加密返回
  async function handleApprovals(req, res, url, send, { src, via }) {
    if (!approvals) return send(404, { ok: false, error: 'not_found' });
    const method = req.method;
    if ((url === APPROVALS_PATH && method !== 'GET') || (url === APPROVALS_ANSWER_PATH && method !== 'POST')) return send(405, { ok: false, error: 'method' });
    if (limiter.locked(src)) return send(429, { ok: false, error: 'too_many_failures' });
    const body = await readBody(req, 16384, send);
    if (!body) return;
    const secret = getSecret();
    const auth = validSecret(secret) ? checkApprovalsAuth(secret, { method, path: String(req.url || ''), header: req.headers[AUTH_HEADER], body }, { now: now(), nonces }) : { ok: false, reason: 'secret' };
    if (!auth.ok) {
      limiter.fail(src); log('WARN', `手机批准：认证失败（${auth.reason}） 来源=${via}`);
      return send(401, { ok: false, error: 'unauthorized' });
    }
    limiter.ok(src);
    const hub = hubOf();
    if (!hub) return send(403, { ok: false, error: 'approvals_disabled' });
    if (url === APPROVALS_ANSWER_PATH) {
      let msg;
      try { msg = decryptApprovals(secret, JSON.parse(body.toString('utf8')), 'phone'); } catch { return send(400, { ok: false, error: 'bad_body' }); }
      const id = typeof msg?.id === 'string' ? msg.id.slice(0, 100) : '';
      // trustMs（可选）：信任这个账号 15 / 60 / 240 分钟；别的值一律 400，整个回答不算
      const trustMs = msg?.trustMs === undefined || msg?.trustMs === null ? undefined : msg.trustMs;
      if (trustMs !== undefined && !validTrustMs(trustMs)) return send(400, { ok: false, error: 'bad_trust' });
      if (!hub.answer(id, msg?.choice, 'phone', trustMs)) return send(409, { ok: false, error: 'gone' });
      return send(200, encryptApprovals(secret, { ok: true, id, nonce: auth.nonce }, 'pc'));
    }
    // 长轮询：带 ?v=<上次的版本号> 时等到版本变化（有新卡片或卡片被回答 / 过期）；不带时等到有卡片。最多等 approvalsPollMs
    if (polls >= 8) return send(429, { ok: false, error: 'too_many_polls' });
    const q = new URL(String(req.url || ''), 'http://x').searchParams;
    const since = q.has('v') && /^\d{1,15}$/.test(q.get('v')) ? Number(q.get('v')) : null;
    const ready = () => since === null ? hub.list().length > 0 : hub.version !== since;
    polls++;
    try {
      await new Promise(resolve => {
        if (ready()) return resolve();
        let timer = null;
        const done = () => { clearTimeout(timer); hub.off('change', onChange); res.off('close', done); resolve(); };
        const onChange = () => { if (ready()) done(); };
        hub.on('change', onChange); res.on('close', done);
        timer = setTimeout(done, approvalsPollMs);
      });
    } finally { polls--; }
    if (res.writableEnded || res.destroyed) return;
    const live = hubOf();
    send(200, encryptApprovals(secret, { nonce: auth.nonce, version: live ? live.version : hub.version, now: now(), items: live ? live.list() : [] }, 'pc'));
  }
  // 远控（Codex / Antigravity / ZCode）：开关关着一律 403 → 签名头认证 → 解密 → 交给电脑桥 → 加密返回
  async function handleRemote(ch, req, res, url, send, { src, via }) {
    if (!ch.provided) return send(404, { ok: false, error: 'not_found' });
    const method = req.method;
    if ((url === ch.rpcPath && method !== 'POST') || (url === ch.eventsPath && method !== 'GET')) return send(405, { ok: false, error: 'method' });
    if (!ch.bridgeOf()) return send(403, { ok: false, error: ch.disabled });
    if (limiter.locked(src)) return send(429, { ok: false, error: 'too_many_failures' });
    const body = await readBody(req, ch.bodyMax, send);
    if (!body) return;
    const secret = getSecret();
    const auth = validSecret(secret) ? ch.check(secret, { method, path: String(req.url || ''), header: req.headers[AUTH_HEADER], body }, { now: now(), nonces }) : { ok: false, reason: 'secret' };
    if (!auth.ok) {
      limiter.fail(src); log('WARN', `手机远控 ${ch.name}：认证失败（${auth.reason}） 来源=${via}`);
      return send(401, { ok: false, error: 'unauthorized' });
    }
    limiter.ok(src);
    const bridge = ch.bridgeOf();
    if (!bridge) return send(403, { ok: false, error: ch.disabled });
    if (url === ch.rpcPath) {
      let msg;
      try { msg = ch.decrypt(secret, JSON.parse(body.toString('utf8')), 'phone'); } catch { return send(400, { ok: false, error: 'bad_body' }); }
      if (!msg || typeof msg.op !== 'string') return send(400, { ok: false, error: 'bad_body' });
      const r = await bridge.call(msg.op.slice(0, 40), msg.args && typeof msg.args === 'object' ? msg.args : {});
      if (res.writableEnded || res.destroyed) return;
      return send(200, ch.encrypt(secret, { ...r, nonce: auth.nonce }, 'pc'));
    }
    if (ch.polls >= 8) return send(429, { ok: false, error: 'too_many_polls' });
    const q = new URL(String(req.url || ''), 'http://x').searchParams;
    const after = /^\d{1,15}$/.test(q.get('after') || '') ? Number(q.get('after')) : 0;
    const waitS = /^\d{1,3}$/.test(q.get('wait') || '') ? Number(q.get('wait')) : 0;
    const epoch = /^[0-9a-f]{1,64}$/.test(q.get('epoch') || '') ? q.get('epoch') : '';
    const ac = new AbortController();
    const onClose = () => ac.abort();
    res.on('close', onClose);
    ch.polls++;
    let r;
    try { r = await bridge.waitEvents({ after, waitMs: Math.min(waitS * 1000, 10000, ch.pollMs), epoch, signal: ac.signal }); }
    finally { ch.polls--; res.off('close', onClose); }
    if (res.writableEnded || res.destroyed) return;
    send(200, ch.encrypt(secret, { ...r, nonce: auth.nonce }, 'pc'));
  }
  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = Buffer.from(JSON.stringify(obj));
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', Connection: 'close' });
      res.end(body);
    };
    try {
      const { src, via, ip } = sourceOf(req);
      const url = String(req.url || '').split('?')[0];
      if (url === APPROVALS_PATH || url === APPROVALS_ANSWER_PATH) return await handleApprovals(req, res, url, send, { src, via });
      const remote = remotes.find(ch => url === ch.rpcPath || url === ch.eventsPath);
      if (remote) return await handleRemote(remote, req, res, url, send, { src, via });
      if (url !== PATH && url !== LOGINS_PATH) return send(404, { ok: false, error: 'not_found' });
      if (req.method !== 'GET') return send(405, { ok: false, error: 'method' });
      if (limiter.locked(src)) return send(429, { ok: false, error: 'too_many_failures' });
      const secret = getSecret();
      if (!validSecret(secret) || !safeEqual(bearer(req), secret)) {
        limiter.fail(src); log('WARN', `手机同步：认证失败 来源=${via}`);
        return send(401, { ok: false, error: 'unauthorized' });
      }
      limiter.ok(src);
      if (url === LOGINS_PATH) {
        const env = buildLogins ? await buildLogins(secret) : null;
        if (!env) return send(403, { ok: false, error: 'logins_disabled' });
        send(200, env);
        onLogins?.({ via, ip, at: Date.now(), accounts: env.count || 0 });
        return;
      }
      const payload = scrub(await buildPayload());
      send(200, payload);
      onSync?.({ via, ip, at: Date.now(), accounts: Array.isArray(payload.accounts) ? payload.accounts.length : 0 });
    } catch (e) {
      log('WARN', '手机同步：处理请求出错', e.message);
      try { send(500, { ok: false, error: 'server' }); } catch {}
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 1000;
  server.maxHeadersCount = 50;
  return server;
}

module.exports = { DEFAULTS, PATH, LOGINS_PATH, deriveKey, encryptLogins, decryptLogins, harkIdentity, identityHashes, exportCookies, underDomain,
  HKDF_SALT, LOGINS_INFO, IDENTITY_INFO, LOGINS_AAD, newSecret, validSecret, loadSecret, lanUrls, normalizeConfig, cleanRemote, lanAddresses, isPrivateIPv4, pairLink, qrDataUrl,
  safeEqual, bearer, scrub, FailLimiter, sourceOf, createSyncServer, FORBIDDEN_KEYS,
  APPROVALS_PATH, APPROVALS_ANSWER_PATH, APPROVALS_AUTH_INFO, APPROVALS_INFO, APPROVALS_AAD, AUTH_HEADER, AUTH_SKEW_S, NonceCache, sha256hex,
  approvalsMac, approvalsAuthHeader, checkApprovalsAuth, encryptApprovals, decryptApprovals,
  signedMac, signedHeader, checkSignedAuth, sealEnvelope, openEnvelope,
  CODEX_RPC_PATH, CODEX_EVENTS_PATH, CODEX_AUTH_INFO, CODEX_INFO, CODEX_AAD, codexMac, codexAuthHeader, checkCodexAuth, encryptCodex, decryptCodex,
  AGY_RPC_PATH, AGY_EVENTS_PATH, AGY_AUTH_INFO, AGY_INFO, AGY_AAD, agyMac, agyAuthHeader, checkAgyAuth, encryptAgy, decryptAgy,
  ZCODE_RPC_PATH, ZCODE_EVENTS_PATH, ZCODE_AUTH_INFO, ZCODE_INFO, ZCODE_AAD, zcodeMac, zcodeAuthHeader, checkZcodeAuth, encryptZcode, decryptZcode,
  PREVIEW_RPC_PATH, PREVIEW_AUTH_INFO, PREVIEW_INFO, PREVIEW_AAD, previewMac, previewAuthHeader, checkPreviewAuth, encryptPreview, decryptPreview };
