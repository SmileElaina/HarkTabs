'use strict';
// 本地连接「GitHub 账号」工具：连上本机的 Hark 通过电脑 MCP（hark_mcp.py）使用 HarkTabs 里已登录的 GitHub 账号。
// 通道：hark_mcp.py → 本机确认通道（pc-confirm.js，127.0.0.1 随机端口 + 每次启动随机令牌）的 POST /github → 这里的 runner。
// 规矩：
// - 只碰 https://github.com（及其子路径）；只在各 GitHub 账号自己的分区（persist:github、persist:github-N）里打开页面。
// - 页面里只运行本文件写死的脚本（读取文字、找邀请链接和表单的 action / 按钮文字、提交邀请表单），从不读取或返回
//   Cookie、令牌、表单里的隐藏字段；返回的文字会把看起来像 GitHub 令牌的内容替换掉。
// - 接受 / 拒绝邀请：每次都弹 HarkTabs 确认框（显示账号、仓库 / 组织、操作），用户点「允许」才提交；没有「全部放行」。
// - 不提供任何点击 HarkTabs 界面或确认框的能力（应用控制的 APP_NEVER 禁令不变）。
// 纯逻辑（网址校验、权限判断、邀请解析）不依赖 Electron，单测在 test/github-tools.test.js。

// 工具名 → 需要的连接权限（与 hark_mcp.py 的 GITHUB_TOOL_LEVELS 保持一致）
const TOOL_LEVELS = Object.freeze({
  github_list_accounts: 'read',
  github_open_url: 'read',
  github_read_page: 'read',
  github_list_invitations: 'read',
  github_respond_invitation: 'full'
});
// 通道里的 action → 工具名
const ACTIONS = Object.freeze({
  accounts: 'github_list_accounts',
  open: 'github_open_url',
  read: 'github_read_page',
  invitations: 'github_list_invitations',
  respond: 'github_respond_invitation'
});
const RANK = { none: -1, read: 0, write: 1, full: 2 };
const LEVEL_TEXT = { read: '查看文件', write: '查看和修改文件', full: '查看、修改文件和运行命令' };
const MAX_URL = 2000;
const MAX_TEXT = 60000;
const DEFAULT_TEXT = 20000;
const MAX_CHECK = 10;

// 权限判断：连接的权限（none / read / write / full）够不够、这个工具在「本地连接 → 工具」里是否开着。工具默认全关。
function allowed(action, { permission = 'none', enabled = true, tools = {} } = {}) {
  const tool = ACTIONS[action];
  if (!tool) return { ok: false, reason: '未知操作' };
  if (!enabled) return { ok: false, reason: '这条连接已停用或已删除' };
  if (tools?.[tool] !== true) return { ok: false, reason: `「${tool}」在 HarkTabs 本地连接 → 工具 → GitHub 账号 里是关闭的` };
  const need = TOOL_LEVELS[tool];
  if ((RANK[permission] ?? -1) < RANK[need]) return { ok: false, reason: `这条连接的权限不够：需要「${LEVEL_TEXT[need]}」` };
  return { ok: true, tool, level: need };
}

// 读页面文字时不打开的位置：令牌、密钥、安全设置、登录 / 会话页，以及会触发下载的地址
const READ_DENY = [
  /^\/settings\/(tokens|personal-access-tokens|keys|ssh|gpg|security|security-log|sessions|auth|applications|apps|installations|connections|developers|codespaces|copilot|billing|emails|admin)(\/|$)/i,
  /^\/(organizations|orgs)\/[^/]+\/settings(\/|$)/i,
  /^\/[^/]+\/[^/]+\/settings\/(secrets|variables|keys|hooks|environments|installations|actions)(\/|$)/i,
  /^\/(login|logout|session|sessions|password_reset|signup|join)(\/|$)/i,
  /^\/[^/]+\/[^/]+\/(archive|zipball|tarball|releases\/download|raw)(\/|$)/i,
  /^\/[^/]+\/[^/]+\/suites\/[^/]+\/logs(\/|$)/i
];
// 只允许 https://github.com 及其子路径：不带账号密码、不带端口，主机名必须正好是 github.com
function checkGithubUrl(raw, { purpose = 'open' } = {}) {
  if (typeof raw !== 'string') throw Error('网址必须是文字');
  const s = raw.trim();
  if (!s || s.length > MAX_URL) throw Error('网址为空或太长');
  if (/[\u0000-\u0020\u007f\\]/.test(s)) throw Error('网址里不能有空格、控制字符或反斜杠');
  let url;
  try { url = new URL(s); } catch { throw Error('网址无效'); }
  if (url.protocol !== 'https:') throw Error('只允许 https://github.com 的网址');
  if (url.hostname !== 'github.com') throw Error('只允许 https://github.com 的网址（不含子域名）');
  if (url.username || url.password || url.port) throw Error('网址里不能带账号、密码或端口');
  if (!/^https:\/\/github\.com(\/|$)/i.test(s)) throw Error('只允许 https://github.com 的网址');
  if (purpose === 'read' && READ_DENY.some(r => r.test(url.pathname))) throw Error('为保护令牌和登录信息，这个页面的文字不能读取（可以用 github_open_url 打开给用户看）');
  url.hash = '';
  return url.href;
}

// 看起来像 GitHub 令牌的内容一律替换（页面偶尔会显示刚生成的令牌）
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const redact = text => String(text ?? '').replace(TOKEN_RE, '[已隐藏的令牌]');
function clipText(text, max) {
  const limit = Math.max(500, Math.min(Number(max) || DEFAULT_TEXT, MAX_TEXT));
  const s = redact(text);
  return s.length > limit ? s.slice(0, limit) + `\n…（已截断，只返回前 ${limit} 个字符）` : s;
}

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
// 页面 <meta name="user-login"> 的内容：合法用户名才算已登录
function parseUserLogin(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return LOGIN_RE.test(s) ? s : '';
}
const repoName = s => REPO_RE.test(s) && s !== '.' && s !== '..' && !/\.git$/i.test(s);
// 邀请对象：'owner/repo'、'org:名字'、或邀请页网址（https://github.com/owner/repo/invitations、https://github.com/orgs/名字/invitation）
function parseInviteTarget(input) {
  if (typeof input !== 'string') throw Error('请指定仓库（owner/repo）或组织（org:名字）');
  let s = input.trim();
  if (/^https:\/\//i.test(s)) {
    const href = checkGithubUrl(s);
    s = new URL(href).pathname.replace(/^\/+|\/+$/g, '');
    let m = /^orgs\/([^/]+)\/invitation$/i.exec(s);
    if (m) s = 'org:' + m[1];
    else if ((m = /^([^/]+)\/([^/]+)\/invitations$/i.exec(s))) s = m[1] + '/' + m[2];
    else throw Error('这个网址不是邀请页');
  }
  let m = /^(?:org:|orgs\/)([^/\s]+)$/i.exec(s);
  if (m) {
    if (!LOGIN_RE.test(m[1])) throw Error('组织名无效');
    return { type: 'org', org: m[1], name: m[1], base: `/orgs/${m[1]}/invitation`, url: `https://github.com/orgs/${m[1]}/invitation` };
  }
  m = /^([^/\s]+)\/([^/\s]+)$/.exec(s);
  if (m && LOGIN_RE.test(m[1]) && repoName(m[2]) && m[1].toLowerCase() !== 'orgs') {
    return { type: 'repo', owner: m[1], repo: m[2], name: `${m[1]}/${m[2]}`, base: `/${m[1]}/${m[2]}/invitations`, url: `https://github.com/${m[1]}/${m[2]}/invitations` };
  }
  throw Error('请指定仓库（owner/repo）或组织（org:名字）');
}
// 从页面链接里找邀请：/owner/repo/invitations（仓库）和 /orgs/名字/invitation（组织）；去重，最多 50 个
function invitationsFromLinks(links) {
  const out = [], seen = new Set();
  for (const raw of Array.isArray(links) ? links : []) {
    if (typeof raw !== 'string' || raw.length > MAX_URL) continue;
    let url;
    try { url = new URL(raw, 'https://github.com/'); } catch { continue; }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) continue;
    const p = url.pathname.replace(/\/+$/, '');
    const org = /^\/orgs\/([^/]+)\/invitation$/i.exec(p), repo = /^\/([^/]+)\/([^/]+)\/invitations$/i.exec(p);
    let target = null;
    try { target = org ? parseInviteTarget('org:' + decodeURIComponent(org[1])) : repo ? parseInviteTarget(decodeURIComponent(repo[1]) + '/' + decodeURIComponent(repo[2])) : null; } catch { target = null; }
    if (!target) continue;
    const k = target.type + ':' + target.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); out.push(target);
    if (out.length >= 50) break;
  }
  return out;
}
// 在邀请页的表单里找「接受 / 拒绝」：表单 action 必须是这个邀请自己的路径（/owner/repo/invitations… 或 /orgs/名字/invitation…），
// 方法是 post；action 里有 accept / decline，或者提交按钮写着接受 / 加入 / 拒绝。只看 action、方法和按钮文字，不看任何隐藏字段。
// 这个函数也会原样注入到页面里执行（pickScript），所以只能用纯 JS、不能引用外部变量。
function pickInviteForm(forms, base, op) {
  const want = op === 'decline' ? /(^|[/_-])(decline|reject)([/_-]|$)/i : /(^|[/_-])accept([/_-]|$)/i;
  const other = op === 'decline' ? /(^|[/_-])accept([/_-]|$)/i : /(^|[/_-])(decline|reject)([/_-]|$)/i;
  const words = op === 'decline' ? /decline|reject|拒绝/i : /accept|join|接受|加入/i;
  const prefix = String(base || '').toLowerCase();
  const own = f => {
    let p = '';
    try { p = new URL(String(f && f.action || ''), 'https://github.com/').pathname.toLowerCase(); } catch (e) { return false; }
    let host = '';
    try { host = new URL(String(f && f.action || ''), 'https://github.com/').hostname; } catch (e) { return false; }
    return host === 'github.com' && String(f && f.method || '').toLowerCase() === 'post' && (p === prefix || p.indexOf(prefix + '/') === 0);
  };
  const path = f => { try { return new URL(String(f.action), 'https://github.com/').pathname; } catch (e) { return ''; } };
  const list = Array.isArray(forms) ? forms : [];
  for (let i = 0; i < list.length; i++) if (own(list[i]) && want.test(path(list[i]))) return i;
  for (let i = 0; i < list.length; i++) if (own(list[i]) && !other.test(path(list[i])) && words.test(String(list[i].text || ''))) return i;
  return -1;
}
// 邀请页状态：有接受或拒绝的表单 = 待处理
function inviteState(page, target) {
  const forms = Array.isArray(page?.forms) ? page.forms : [];
  const accept = pickInviteForm(forms, target.base, 'accept'), decline = pickInviteForm(forms, target.base, 'decline');
  return { pending: accept >= 0 || decline >= 0, accept: accept >= 0, decline: decline >= 0 };
}
const visible = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n);
// 确认框：每次都问，只有「拒绝」「允许」两个按钮，默认拒绝
function inviteDialog({ key = '', account = '', login = '', target, op }) {
  const what = target.type === 'org' ? `组织：${visible(target.name)}` : `仓库：${visible(target.name)}`;
  const verb = op === 'decline' ? '拒绝' : '接受';
  const lines = [`连接：${visible(key || '未命名连接', 120)}`, `GitHub 账号：${visible(account, 80)}${login ? `（${visible(login, 40)}）` : ''}`, what, `操作：${verb}邀请`, '',
    op === 'decline' ? '拒绝后需要对方重新邀请才能加入。' : (target.type === 'org' ? '接受后这个账号会成为该组织成员，组织能看到你的成员身份。' : '接受后这个账号会成为该仓库的协作者。'),
    '不是你让 Hark 做的，请点「拒绝」。'];
  return { type: 'warning', title: 'HarkTabs', buttons: ['拒绝', op === 'decline' ? '允许拒绝邀请' : '允许接受邀请'], defaultId: 0, cancelId: 0, noLink: true,
    message: `Hark 请求${verb} GitHub 邀请`, detail: lines.join('\n') };
}

// ---------- 页面内脚本（在隔离环境里运行，只返回需要的东西） ----------
// 提取：当前网址、登录名、标题、和 /invitation 有关的链接、表单的 action / 方法 / 按钮文字（不含任何输入框的值）
const EXTRACT_JS = `(()=>{const m=document.querySelector('meta[name="user-login"]');
const links=[...document.querySelectorAll('a[href]')].map(a=>a.href).filter(h=>/\\/invitations?(?:[?#/]|$)/i.test(h)).slice(0,300);
const forms=[...document.forms].slice(0,100).map(f=>({action:f.action||'',method:(f.getAttribute('method')||'get'),text:[...f.querySelectorAll('button,input[type=submit]')].map(b=>(b.innerText||b.value||'').trim()).join(' ').slice(0,200)}));
return {url:location.href,login:m?m.content:'',title:document.title.slice(0,300),links,forms};})()`;
const TEXT_JS = max => `(()=>{const t=(document.body&&document.body.innerText)||'';return {url:location.href,title:document.title.slice(0,300),text:t.slice(0,${Math.floor(max) + 100})};})()`;
// 提交：用 pickInviteForm 找到表单后 requestSubmit（由页面自己带上它的 CSRF 字段，我们不读取）
function pickScript(base, op) {
  return `(()=>{const pick=${pickInviteForm.toString()};const forms=[...document.forms];
const list=forms.map(f=>({action:f.action||'',method:(f.getAttribute('method')||'get'),text:[...f.querySelectorAll('button,input[type=submit]')].map(b=>(b.innerText||b.value||'').trim()).join(' ')}));
const i=pick(list,${JSON.stringify(base)},${JSON.stringify(op)});if(i<0)return {submitted:false};const f=forms[i];
const want=${JSON.stringify(op === 'decline' ? 'decline|reject|拒绝' : 'accept|join|接受|加入')};
const btn=[...f.querySelectorAll('button[type=submit],button:not([type]),input[type=submit]')].find(b=>new RegExp(want,'i').test(b.innerText||b.value||''))||undefined;
try{f.requestSubmit(btn);}catch(e){f.submit();}return {submitted:true};})()`;
}

// ---------- runner：主进程用，Electron 相关的部分都通过 deps 注入（测试里用假的） ----------
// deps：accounts() → [{id,name}]；loadHidden(id, url, {timeoutMs}) → { run(js), waitNavigation(ms), close() }（该账号分区的隐藏窗口）；
//       currentPage(id) → { run(js), url } | null（该账号正在显示的页面，没打开 = null）；showUrl(id, url)（切到该账号并打开）；
//       grant(request) → { permission, enabled, tools }；log(level, msg)
function createGithubRunner(deps) {
  const accountOf = id => {
    const list = deps.accounts();
    const a = list.find(x => x.id === id) || (!id && list.length === 1 ? list[0] : null);
    if (!a) throw Error(id ? `找不到 GitHub 账号「${visible(id, 60)}」，先用 github_list_accounts 查看` : '请指定 GitHub 账号（account_id），先用 github_list_accounts 查看');
    return a;
  };
  async function withPage(id, url, fn, timeoutMs = 25000) {
    const page = await deps.loadHidden(id, url, { timeoutMs });
    try { return await fn(page); } finally { try { page.close(); } catch {} }
  }
  const extract = page => page.run(EXTRACT_JS);
  async function accounts() {
    const list = deps.accounts();
    const rows = await Promise.all(list.map(async a => {
      try {
        const info = await withPage(a.id, 'https://github.com/', extract, 20000);
        const login = parseUserLogin(info?.login);
        return { id: a.id, name: a.name, signedIn: !!login, login };
      } catch (error) { return { id: a.id, name: a.name, signedIn: null, login: '', error: '读取失败：' + visible(error?.message || error, 120) }; }
    }));
    const lines = rows.map(r => `${r.id}　${r.name}　${r.signedIn === true ? `已登录：${r.login}` : r.signedIn === false ? '未登录' : r.error}`);
    return { accounts: rows, text: `HarkTabs 里的 GitHub 账号（${rows.length} 个）：\n` + lines.join('\n') };
  }
  async function open(request) {
    const a = accountOf(request.account), href = checkGithubUrl(request.url);
    await deps.showUrl(a.id, href);
    deps.log('INFO', `GitHub 工具：在 ${a.name} 打开 ${new URL(href).pathname}`);
    return { text: `已在「${a.name}」打开 ${href}，并切到这个账号的页面给用户看。` };
  }
  async function read(request) {
    const a = accountOf(request.account), max = Math.max(500, Math.min(Number(request.maxChars) || DEFAULT_TEXT, MAX_TEXT));
    let info;
    if (request.url) {
      const href = checkGithubUrl(request.url, { purpose: 'read' });
      info = await withPage(a.id, href, p => p.run(TEXT_JS(max)));
    } else {
      const page = deps.currentPage(a.id);
      if (!page) throw Error(`「${a.name}」的页面没有打开（已休眠）。请传 url，或先用 github_open_url 打开`);
      checkGithubUrl(page.url, { purpose: 'read' });
      info = await page.run(TEXT_JS(max));
    }
    // 跳转后的地址也要是允许读的 github.com 页面；被带到登录页 = 这个账号没登录
    if (/^https:\/\/github\.com\/(login|session)(\/|\?|$)/i.test(String(info?.url || ''))) throw Error(`「${a.name}」没有登录 GitHub，请先在 HarkTabs 里登录`);
    checkGithubUrl(String(info?.url || ''), { purpose: 'read' });
    return { text: `账号：${a.name}\n网址：${info.url}\n标题：${visible(info.title, 300)}\n\n` + clipText(info.text || '（页面没有文字）', max) };
  }
  async function checkTarget(id, target) {
    return withPage(id, target.url, async p => {
      const info = await extract(p);
      return { ...inviteState(info, target), login: parseUserLogin(info?.login) };
    });
  }
  async function invitations(request) {
    const a = accountOf(request.account);
    const extra = (Array.isArray(request.check) ? request.check : []).slice(0, MAX_CHECK).map(s => parseInviteTarget(s));
    const found = [];
    let login = '';
    for (const url of ['https://github.com/settings/organizations', 'https://github.com/notifications?query=reason%3Ainvitation', 'https://github.com/']) {
      try {
        const info = await withPage(a.id, url, extract, 20000);
        login ||= parseUserLogin(info?.login);
        found.push(...invitationsFromLinks(info?.links));
      } catch (error) { deps.log('WARN', `GitHub 工具：读取 ${new URL(url).pathname} 失败 ${error?.message || error}`); }
    }
    if (!login) return { invitations: [], text: `「${a.name}」没有登录 GitHub（或读取失败），请先在 HarkTabs 里登录。` };
    const seen = new Set(), candidates = [];
    for (const t of [...extra, ...found]) { const k = t.type + ':' + t.name.toLowerCase(); if (!seen.has(k)) { seen.add(k); candidates.push(t); } }
    const rows = [];
    for (const t of candidates.slice(0, 20)) { // 每个都打开邀请页确认还在待处理
      try { const s = await checkTarget(a.id, t); if (s.pending) rows.push({ type: t.type, name: t.name, url: t.url }); }
      catch (error) { deps.log('WARN', `GitHub 工具：检查邀请 ${t.name} 失败 ${error?.message || error}`); }
    }
    const text = rows.length ? `「${a.name}」（${login}）待处理的邀请：\n` + rows.map(r => `${r.type === 'org' ? '组织' : '仓库'}　${r.name}　${r.url}`).join('\n')
      : `「${a.name}」（${login}）没有找到待处理的邀请。GitHub 没有列出全部仓库邀请的页面；知道仓库名时可以用 check 参数直接检查（例如 owner/repo）。`;
    return { invitations: rows, text };
  }
  async function respond(request, { confirm }) {
    const a = accountOf(request.account), target = parseInviteTarget(request.target);
    const op = request.op === 'decline' ? 'decline' : request.op === 'accept' ? 'accept' : null;
    if (!op) throw Error('操作只能是 accept 或 decline');
    const before = await checkTarget(a.id, target);
    if (!before.login) throw Error(`「${a.name}」没有登录 GitHub，请先在 HarkTabs 里登录`);
    if (!before.pending || !before[op]) throw Error(`「${a.name}」在 ${target.name} 没有可以${op === 'decline' ? '拒绝' : '接受'}的待处理邀请`);
    const ok = await confirm(inviteDialog({ key: request.key, account: a.name, login: before.login, target, op }));
    if (ok !== true) { deps.log('INFO', `GitHub 工具：用户没有允许${op} ${target.name}（${a.name}）`); throw Error('电脑上的用户拒绝了（或没有及时回应），什么都没做。'); }
    const result = await withPage(a.id, target.url, async p => {
      const r = await p.run(pickScript(target.base, op));
      if (!r?.submitted) return { submitted: false };
      try { await p.waitNavigation(20000); } catch {}
      return { submitted: true };
    }, 30000);
    if (!result.submitted) throw Error('邀请页上没找到对应的按钮（页面可能改版了），什么都没做。');
    let after = null;
    try { after = await checkTarget(a.id, target); } catch {}
    const done = after && !after.pending;
    deps.log('INFO', `GitHub 工具：${op} ${target.name}（${a.name}）${done ? '完成' : '已提交，未能确认结果'}`);
    return { done, text: done ? `已${op === 'decline' ? '拒绝' : '接受'}「${a.name}」（${before.login}）在 ${target.name} 的邀请。`
      : `已在「${a.name}」提交${op === 'decline' ? '拒绝' : '接受'}，但邀请页看起来还在，请用 github_read_page 打开 ${target.url} 确认。` };
  }
  // 入口：先按连接权限和工具开关判断，再分派
  async function handle(request, ctx = {}) {
    const check = allowed(request.action, deps.grant(request));
    if (!check.ok) throw Error(check.reason);
    if (request.action === 'accounts') return accounts();
    if (request.action === 'open') return open(request);
    if (request.action === 'read') return read(request);
    if (request.action === 'invitations') return invitations(request);
    if (request.action === 'respond') {
      if (typeof ctx.confirm !== 'function') throw Error('需要在电脑上确认，但确认通道不可用');
      return respond(request, ctx);
    }
    throw Error('未知操作');
  }
  return { handle };
}

module.exports = { TOOL_LEVELS, ACTIONS, allowed, checkGithubUrl, redact, clipText, parseUserLogin, parseInviteTarget, invitationsFromLinks,
  pickInviteForm, inviteState, inviteDialog, pickScript, EXTRACT_JS, TEXT_JS, createGithubRunner, MAX_TEXT };
