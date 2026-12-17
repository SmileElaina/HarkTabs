'use strict';
// GitHub 控制台的纯逻辑：标签栏、导航决策、摘要解析、摘要缓存。不依赖 Electron，main.js 和单测共用。
// 摘要只从该账号分区请求 github.com 的页面读少量数字；不保存、不导出任何 Cookie 或令牌，结果只在内存里缓存。

const CONSOLE_ID = 'gh-console';
const isGhAccount = id => id === 'github' || /^github-\d+$/.test(String(id));
const inGhArea = id => id === CONSOLE_ID || isGhAccount(id);

// 控制台卡片上的快捷入口：固定网址，在对应账号的页面里打开
const GH_LINKS = {
  pulls: { label: '我的 PR', url: 'https://github.com/pulls' },
  review: { label: '待我审查', url: 'https://github.com/pulls/review-requested' },
  issues: { label: 'Issues', url: 'https://github.com/issues' },
  notifications: { label: '通知', url: 'https://github.com/notifications' },
  orgs: { label: '组织', url: 'https://github.com/settings/organizations' },
  token: { label: '新建令牌', url: 'https://github.com/settings/personal-access-tokens/new' },
  login: { label: '登录', url: 'https://github.com/login' }
};
const linkUrl = key => (Object.prototype.hasOwnProperty.call(GH_LINKS, key) ? GH_LINKS[key].url : null);

// 读摘要用的网址（搜索页里有 result_count 和 user-login；通知用 indicator 判断有没有未读，有再数未读页第一页）
const SEARCH = q => 'https://github.com/search?type=pullrequests&q=' + encodeURIComponent(q);
const SUMMARY_URLS = {
  review: SEARCH('is:open is:pr review-requested:@me archived:false'),
  mine: SEARCH('is:open is:pr author:@me archived:false'),
  indicator: 'https://github.com/notifications/indicator',
  unread: 'https://github.com/notifications?query=is%3Aunread',
  avatar: login => `https://github.com/${encodeURIComponent(login)}.png?size=80`
};
const UNREAD_PAGE = 25; // 通知页一页最多 25 条：数到 25 就显示「25+」

// ---------- 标签栏 ----------
// 第一个是「控制台」，后面每个 GitHub 账号一个；当前高亮，休眠的显灰；前 9 个账号有 Ctrl+数字
function ghTabs({ current, accounts = [] }) {
  return [
    { id: CONSOLE_ID, label: '控制台', kind: 'console', active: current === CONSOLE_ID, asleep: false, key: '' },
    ...accounts.map((a, i) => ({ id: a.id, label: String(a.name || 'GitHub'), kind: 'account', active: current === a.id,
      asleep: !a.alive, key: i < 9 ? 'Ctrl+' + (i + 1) : '' }))
  ];
}

// ---------- 导航决策 ----------
// action：
//   'entry'  侧栏点 GitHub → 总是进控制台（从某账号回控制台也靠它）
//   'cycle'  Ctrl+G：不在 GitHub 区域 → 控制台；在控制台 → 上次用的账号；在某账号 → 下一个账号；最后一个账号 → 回控制台
//   'back'   Ctrl+Shift+G：反方向（控制台 → 最后一个账号）
//   'index'  Ctrl+数字（只在 GitHub 区域里）：第 n 个账号（1 起），没有就 null（交还给原来的快捷键）
//   'tab'    点标签：目标合法就去，不合法回控制台
function ghNav(action, { current, ids = [], last, n, target } = {}) {
  const lastOk = ids.includes(last) ? last : ids[0];
  if (action === 'entry') return CONSOLE_ID;
  if (action === 'tab') return target === CONSOLE_ID || ids.includes(target) ? target : CONSOLE_ID;
  if (action === 'index') { if (!inGhArea(current)) return null; const i = Number(n) - 1; return Number.isInteger(i) && i >= 0 && i < ids.length ? ids[i] : null; }
  if (!ids.length) return CONSOLE_ID;
  if (action === 'cycle') {
    if (!inGhArea(current)) return CONSOLE_ID;
    if (current === CONSOLE_ID) return lastOk;
    const i = ids.indexOf(current);
    return i < 0 || i === ids.length - 1 ? CONSOLE_ID : ids[i + 1];
  }
  if (action === 'back') {
    if (!inGhArea(current)) return CONSOLE_ID;
    if (current === CONSOLE_ID) return ids[ids.length - 1];
    const i = ids.indexOf(current);
    return i <= 0 ? CONSOLE_ID : ids[i - 1];
  }
  return null;
}

// ---------- 摘要解析（读不到一律 null，界面显示「—」，不猜） ----------
// <meta name="user-login" content="octocat">：已登录是用户名，没登录是空串；页面里没有这个 meta → null（未知）
function parseLogin(html) {
  const s = String(html || '');
  const m = s.match(/<meta\s+name="user-login"\s+content="([^"]*)"/i) || s.match(/<meta\s+content="([^"]*)"\s+name="user-login"/i);
  if (!m) return null;
  const v = m[1].trim();
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(v) ? v : v === '' ? '' : null;
}
// 搜索页（React）嵌入的数据里有 "result_count":N
function parseResultCount(html) {
  const m = String(html || '').match(/"result_count"\s*:\s*(\d{1,7})\b/);
  return m ? Number(m[1]) : null;
}
// /notifications/indicator（Accept: application/json）：{ mode: 'global' } 表示有未读，其余视为没有
function parseIndicator(text) {
  try { const j = typeof text === 'string' ? JSON.parse(text) : text; if (!j || typeof j !== 'object' || typeof j.mode !== 'string') return null; return j.mode === 'global'; }
  catch { return null; }
}
// 未读通知页第一页：数 class 里带 notification-unread 的条目
function countUnread(html) {
  const s = String(html || '');
  if (!/notifications-list|notification-list|js-notifications/i.test(s) && !/notification-unread/.test(s)) return null; // 不像通知页
  const m = s.match(/<li\b[^>]*class="[^"]*\bnotification-unread\b[^"]*"/g);
  return m ? m.length : 0;
}
// 显示：null → 「—」；数到一页上限 → 「25+」
const fmtCount = (v, cap) => (v == null || !Number.isFinite(v) ? '—' : cap && v >= cap ? cap + '+' : String(v));

// 把几次请求的结果合成一份摘要
// pages: { review: {status, html}, mine: {...}, indicator: {status, text}, unread: {...} }，缺的视为失败
function buildSummary(pages = {}) {
  const ok = p => p && p.status >= 200 && p.status < 300;
  const login = ok(pages.review) ? parseLogin(pages.review.html) : null;
  if (login === '') return { signedIn: false, login: '', review: null, mine: null, unread: null };
  if (login == null) return { signedIn: null, login: '', review: null, mine: null, unread: null }; // 未知（网络失败或页面改版）
  const review = parseResultCount(pages.review.html);
  const mine = ok(pages.mine) && parseLogin(pages.mine.html) === login ? parseResultCount(pages.mine.html) : null;
  let unread = null;
  const has = ok(pages.indicator) ? parseIndicator(pages.indicator.text) : null;
  if (has === false) unread = 0;
  else if (has === true && ok(pages.unread)) { const c = countUnread(pages.unread.html); unread = c == null ? null : Math.max(1, c); }
  return { signedIn: true, login, review, mine, unread };
}

// ---------- 摘要缓存：每个账号一份，ttl 内直接用；同一账号同时只发一次请求；失败也缓存短一点，避免狂刷 ----------
class SummaryCache {
  constructor({ ttl = 5 * 60000, failTtl = 60000, now = () => Date.now() } = {}) {
    this.ttl = ttl; this.failTtl = failTtl; this.now = now; this.map = new Map(); this.inflight = new Map();
  }
  peek(id) { return this.map.get(id) || null; }
  fresh(id) { const e = this.map.get(id); return !!e && this.now() - e.at < (e.error ? this.failTtl : this.ttl); }
  set(id, value, error) { const e = { value: value || null, error: error || '', at: this.now() }; this.map.set(id, e); return e; }
  drop(id) { this.map.delete(id); this.inflight.delete(id); }
  keep(ids) { for (const k of [...this.map.keys()]) if (!ids.includes(k)) this.drop(k); }
  // fetcher(id) → Promise<value>；抛错 → 记下错误（只记简短原因，不记网址里的内容）
  load(id, fetcher, { force = false } = {}) {
    if (!force && this.fresh(id)) return Promise.resolve(this.map.get(id));
    if (this.inflight.has(id)) return this.inflight.get(id);
    const p = Promise.resolve().then(() => fetcher(id)).then(v => this.set(id, v), err => {
      const prev = this.map.get(id);
      const e = this.set(id, prev && prev.value, shortError(err)); // 失败时保留上次的值，标上错误
      return e;
    }).finally(() => { if (this.inflight.get(id) === p) this.inflight.delete(id); });
    this.inflight.set(id, p);
    return p;
  }
  loading(id) { return this.inflight.has(id); }
}
function shortError(err) {
  const m = String((err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? '超时' : err && err.message) || err || '失败');
  return m.replace(/https?:\/\/\S+/g, '').trim().slice(0, 60) || '失败';
}
// 给任意 Promise 加超时：超时 reject（TimeoutError），不吞掉
function timeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => { const e = new Error('超时'); e.name = 'TimeoutError'; rej(e); }, ms); })]).finally(() => clearTimeout(t));
}

// 控制台卡片要的视图数据（主进程 → github.html）
function cardView(acc, entry, { loading = false, current, last } = {}) {
  const v = entry && entry.value, err = entry && entry.error;
  let status = 'unknown', label = '未知';
  if (v && v.signedIn === true) { status = 'in'; label = '已登录 @' + v.login; }
  else if (v && v.signedIn === false) { status = 'out'; label = '未登录'; }
  else if (loading && !entry) { status = 'loading'; label = '读取中…'; }
  else if (err) { status = 'unknown'; label = '未知（读取失败）'; }
  return {
    id: acc.id, name: acc.name, alive: !!acc.alive, current: acc.id === current, last: acc.id === last,
    status, label, login: v && v.signedIn ? v.login : '', avatar: v && v.signedIn && v.avatar ? v.avatar : '',
    unread: fmtCount(v && v.unread, UNREAD_PAGE), review: fmtCount(v && v.review), mine: fmtCount(v && v.mine),
    error: err || '', at: entry ? entry.at : 0, loading
  };
}


// ---------- 账号排序与折叠 ----------
// 顺序只有一份：cfg.ghAccounts 的顺序。控制台卡片、顶部标签栏、侧栏右键菜单、Ctrl+1–9 都按它。
// 所有账号都是同样的卡片、两列网格排列。最上面 FULL_CARDS 个账号默认展开（完整卡片），其余默认折叠：
// 只显示卡片头部，点一下头部在原位展开（记在 cfg.ghExpanded），再点收起。
const FULL_CARDS = 2;
const uniqIds = (ids, known) => [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(id => !known || known.includes(id));
// 把 id 挪到插入位置 at（at 按「挪之前」的列表算：0 = 最前，ids.length = 最后；放回原位等于没动）
function moveTo(ids, id, at) {
  const list = Array.isArray(ids) ? ids.slice() : [];
  const i = list.indexOf(id);
  if (i < 0) return list;
  let j = Math.max(0, Math.min(list.length, Math.trunc(Number(at)) || 0));
  list.splice(i, 1);
  if (j > i) j--;
  list.splice(j, 0, id);
  return list;
}
// 上移 / 下移 delta 位（到头就停在头）
function moveBy(ids, id, delta) {
  const list = Array.isArray(ids) ? ids.slice() : [];
  const i = list.indexOf(id);
  if (i < 0) return list;
  const j = Math.max(0, Math.min(list.length - 1, i + (Math.trunc(Number(delta)) || 0)));
  list.splice(i, 1); list.splice(j, 0, id);
  return list;
}
// 按 ids 的顺序重排账号对象：不认识的 id 忽略，ids 里漏掉的账号按原顺序接在后面（绝不丢账号）
function applyOrder(accounts, ids) {
  const list = Array.isArray(accounts) ? accounts.filter(Boolean) : [];
  const order = uniqIds(ids, list.map(a => a.id));
  return [...order.map(id => list.find(a => a.id === id)), ...list.filter(a => !order.includes(a.id))];
}
const sameOrder = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
// 第 i 个账号的卡片怎么显示：'full' 完整卡片（前两位，总是展开）/ 'open' 手动展开的完整卡片 / 'fold' 折叠（只有卡片头部）
const cardMode = (i, id, expanded = []) => (i < FULL_CARDS ? 'full' : Array.isArray(expanded) && expanded.includes(id) ? 'open' : 'fold');
// 展开记录只留还存在、且不在前两位的账号（拖到前两位自动变完整卡片；再拖下去回到折叠）
function pruneExpanded(expanded, ids) {
  const list = Array.isArray(ids) ? ids : [];
  return uniqIds(expanded, list).filter(id => list.indexOf(id) >= FULL_CARDS);
}
function toggleExpanded(expanded, id, open) {
  const set = uniqIds(expanded);
  const on = open == null ? !set.includes(id) : !!open;
  return on ? (set.includes(id) ? set : [...set, id]) : set.filter(x => x !== id);
}
// 拖动时放在目标的前面还是后面：axis 'x' 看左右一半（并排的卡片 / 标签），'y' 看上下一半
function dropSide(rect, x, y, axis = 'y') {
  if (!rect) return 'after';
  return axis === 'x' ? (x < rect.left + rect.width / 2 ? 'before' : 'after') : (y < rect.top + rect.height / 2 ? 'before' : 'after');
}
// 拖 dragId 放到 overId 的前/后 → 新顺序；放回原位返回原顺序
function dropOrder(ids, dragId, overId, side) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.includes(dragId) || !list.includes(overId)) return list.slice();
  return moveTo(list, dragId, list.indexOf(overId) + (side === 'before' ? 0 : 1));
}

// 标签栏滚轮：竖滚轮（或触控板横滑）都换成横向滚动的距离（像素）。deltaMode 1=按行、2=按页；按住 Ctrl 是缩放，不接管
function wheelToX(dx, dy, mode = 0, page = 400, ctrl = false) {
  if (ctrl) return 0;
  const x = Number(dx) || 0, y = Number(dy) || 0;
  const d = Math.abs(x) > Math.abs(y) ? x : y;
  if (!d) return 0;
  return mode === 1 ? d * 40 : mode === 2 ? d * (Number(page) || 400) : d;
}

// 主进程 / 单测用 require；控制台页和标签栏页用 <script src="gh-console.js"> 载入（拿 window.ghc，只用排序和折叠那几个纯函数）
const GHC_API = { FULL_CARDS, moveTo, moveBy, applyOrder, sameOrder, cardMode, pruneExpanded, toggleExpanded, dropSide, dropOrder, wheelToX,
   CONSOLE_ID, isGhAccount, inGhArea, GH_LINKS, linkUrl, SUMMARY_URLS, UNREAD_PAGE, ghTabs, ghNav,
  parseLogin, parseResultCount, parseIndicator, countUnread, fmtCount, buildSummary, SummaryCache, shortError, timeout, cardView };
if (typeof module !== 'undefined' && module.exports) module.exports = GHC_API;
else if (typeof window !== 'undefined') window.ghc = GHC_API;
