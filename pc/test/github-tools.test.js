'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const gh = require('../github-tools');
const { TOOLS, toolsOf, normalizeTools } = require('../pc-workspaces');
const { createConfirmServer } = require('../pc-confirm');

const allOn = Object.fromEntries(Object.values(gh.ACTIONS).map(n => [n, true]));

test('GitHub 工具：网址只允许 https://github.com 及其子路径', () => {
  assert.equal(gh.checkGithubUrl('https://github.com'), 'https://github.com/');
  assert.equal(gh.checkGithubUrl(' https://github.com/SmileElaina/HarkTabs/pulls?q=is%3Aopen#top '), 'https://github.com/SmileElaina/HarkTabs/pulls?q=is%3Aopen');
  for (const bad of ['http://github.com/', 'https://gist.github.com/x', 'https://api.github.com/user', 'https://github.com.evil.com/',
    'https://evil.com/github.com', 'https://user:pw@github.com/', 'https://github.com:444/', 'https://github.com\\@evil.com',
    'javascript:alert(1)', 'file:///C:/x', 'https://github.com/a b', '', 'https://GITHUB.com.cn/', 42]) {
    assert.throws(() => gh.checkGithubUrl(bad), undefined, String(bad));
  }
  assert.throws(() => gh.checkGithubUrl('https://github.com/' + 'a'.repeat(2100)));
});

test('GitHub 工具：令牌、密钥、安全设置、登录和下载页不能读取文字（但可以打开）', () => {
  for (const p of ['/settings/tokens', '/settings/personal-access-tokens/new', '/settings/keys', '/settings/security', '/settings/apps/x',
    '/orgs/acme/settings/secrets', '/organizations/acme/settings/profile', '/a/b/settings/secrets/actions', '/a/b/settings/hooks',
    '/login', '/sessions/two-factor', '/a/b/archive/refs/heads/main.zip', '/a/b/releases/download/v1/x.exe', '/a/b/raw/main/x']) {
    assert.throws(() => gh.checkGithubUrl('https://github.com' + p, { purpose: 'read' }), /不能读取/, p);
    assert.equal(gh.checkGithubUrl('https://github.com' + p), 'https://github.com' + p);
  }
  for (const p of ['/', '/settings/profile', '/settings/organizations', '/a/b', '/a/b/settings', '/a/b/invitations', '/orgs/acme/invitation', '/notifications'])
    assert.ok(gh.checkGithubUrl('https://github.com' + p, { purpose: 'read' }));
});

test('GitHub 工具：权限判断——默认全关；读类要「查看文件」，邀请要「查看、修改文件和运行命令」', () => {
  assert.equal(gh.allowed('accounts', { permission: 'full', enabled: true, tools: {} }).ok, false); // 工具没开
  assert.equal(gh.allowed('accounts', { permission: 'read', enabled: true, tools: allOn }).ok, true);
  assert.equal(gh.allowed('read', { permission: 'none', enabled: true, tools: allOn }).ok, false);
  assert.equal(gh.allowed('open', { permission: 'write', enabled: true, tools: allOn }).ok, true);
  assert.equal(gh.allowed('invitations', { permission: 'read', enabled: true, tools: allOn }).ok, true);
  assert.equal(gh.allowed('respond', { permission: 'read', enabled: true, tools: allOn }).ok, false);
  assert.equal(gh.allowed('respond', { permission: 'write', enabled: true, tools: allOn }).ok, false);
  assert.match(gh.allowed('respond', { permission: 'write', enabled: true, tools: allOn }).reason, /查看、修改文件和运行命令/);
  assert.equal(gh.allowed('respond', { permission: 'full', enabled: true, tools: allOn }).ok, true);
  assert.equal(gh.allowed('respond', { permission: 'full', enabled: false, tools: allOn }).ok, false); // 连接停用
  assert.equal(gh.allowed('click', { permission: 'full', enabled: true, tools: allOn }).ok, false); // 没有别的操作
  assert.equal(gh.allowed('accounts').ok, false);
});

test('GitHub 工具：工具目录里的开关默认全关，并且和 TOOL_LEVELS 一致', () => {
  const list = TOOLS.filter(t => t.group === 'github');
  assert.deepEqual(list.map(t => t.name).sort(), Object.keys(gh.TOOL_LEVELS).sort());
  for (const t of list) { assert.equal(t.on, false); assert.equal(t.level, gh.TOOL_LEVELS[t.name]); }
  const tools = toolsOf({});
  for (const t of list) assert.equal(tools[t.name], false);
  assert.deepEqual(normalizeTools({ github_respond_invitation: true }), { github_respond_invitation: true });
});

test('GitHub 工具：解析登录名和邀请对象', () => {
  assert.equal(gh.parseUserLogin('octocat'), 'octocat');
  for (const bad of ['', ' ', '-x', 'a--b', 'x-', 'a'.repeat(40), '<b>', null, 3]) assert.equal(gh.parseUserLogin(bad), '');
  assert.deepEqual(gh.parseInviteTarget('SmileElaina/HarkTabs'), { type: 'repo', owner: 'SmileElaina', repo: 'HarkTabs', name: 'SmileElaina/HarkTabs',
    base: '/SmileElaina/HarkTabs/invitations', url: 'https://github.com/SmileElaina/HarkTabs/invitations' });
  assert.equal(gh.parseInviteTarget('org:example-org').url, 'https://github.com/orgs/example-org/invitation');
  assert.equal(gh.parseInviteTarget('orgs/acme').type, 'org');
  assert.equal(gh.parseInviteTarget('https://github.com/orgs/acme/invitation?via_email=1').name, 'acme');
  assert.equal(gh.parseInviteTarget('https://github.com/a/b.js/invitations').name, 'a/b.js');
  for (const bad of ['', 'a', 'a/b/c', '../x', 'a/..', 'orgs/x/y', 'a/b.git', 'org:a/b', 'https://github.com/a/b', 'https://evil.com/a/b/invitations', 'a b/c', null])
    assert.throws(() => gh.parseInviteTarget(bad), undefined, String(bad));
});

test('GitHub 工具：从页面链接里找邀请（去重，只要 github.com 的邀请页）', () => {
  const found = gh.invitationsFromLinks(['https://github.com/orgs/acme/invitation', 'https://github.com/orgs/ACME/invitation?x=1',
    'https://github.com/a/b/invitations', 'https://github.com/a/b/invitations#top', '/c/d/invitations', 'https://evil.com/e/f/invitations',
    'https://github.com/orgs/acme/people/pending_invitations', 'https://github.com/a/b/invitations/accept', 'https://github.com/a/b/issues', 7, null]);
  assert.deepEqual(found.map(t => t.type + ':' + t.name), ['org:acme', 'repo:a/b', 'repo:c/d']);
  assert.deepEqual(gh.invitationsFromLinks(null), []);
});

test('GitHub 工具：邀请页表单——只认这个邀请自己的 post 表单', () => {
  const repo = gh.parseInviteTarget('a/b');
  const forms = [
    { action: 'https://github.com/search', method: 'get', text: 'Search' },
    { action: 'https://github.com/a/b/invitations/accept', method: 'post', text: 'Accept invitation' },
    { action: 'https://github.com/a/b/invitations/decline', method: 'post', text: 'Decline' }
  ];
  assert.equal(gh.pickInviteForm(forms, repo.base, 'accept'), 1);
  assert.equal(gh.pickInviteForm(forms, repo.base, 'decline'), 2);
  assert.deepEqual(gh.inviteState({ forms }, repo), { pending: true, accept: true, decline: true });
  // 其他仓库的表单、get 表单、github.com 以外的表单都不算
  assert.equal(gh.pickInviteForm([{ action: 'https://github.com/a/bb/invitations/accept', method: 'post', text: 'Accept' }], repo.base, 'accept'), -1);
  assert.equal(gh.pickInviteForm([{ action: 'https://github.com/a/b/invitations/accept', method: 'get', text: 'Accept' }], repo.base, 'accept'), -1);
  assert.equal(gh.pickInviteForm([{ action: 'https://evil.com/a/b/invitations/accept', method: 'post', text: 'Accept' }], repo.base, 'accept'), -1);
  // action 里没写 accept 时按按钮文字认（组织邀请页的「加入」）
  const org = gh.parseInviteTarget('org:acme');
  const orgForms = [{ action: '/orgs/acme/invitation', method: 'POST', text: 'Join acme' }, { action: '/orgs/acme/invitation/decline', method: 'post', text: 'Decline' }];
  assert.equal(gh.pickInviteForm(orgForms, org.base, 'accept'), 0);
  assert.equal(gh.pickInviteForm(orgForms, org.base, 'decline'), 1);
  assert.deepEqual(gh.inviteState({ forms: [] }, org), { pending: false, accept: false, decline: false });
  // 注入页面的脚本里带着同一个函数
  assert.match(gh.pickScript(repo.base, 'accept'), /requestSubmit/);
  assert.ok(gh.pickScript(repo.base, 'accept').includes(JSON.stringify(repo.base)));
});

test('GitHub 工具：返回的文字隐藏令牌并限制长度', () => {
  const t = 'x ghp_' + 'A'.repeat(36) + ' y github_pat_' + 'b_'.repeat(20) + ' z';
  assert.doesNotMatch(gh.redact(t), /ghp_|github_pat_/);
  assert.equal(gh.clipText('a'.repeat(100000), 999999).length < 61000, true);
  assert.match(gh.clipText('a'.repeat(3000), 1000), /已截断/);
});

test('GitHub 工具：确认框只有拒绝 / 允许，默认拒绝，写明账号、对象和操作', () => {
  const d = gh.inviteDialog({ key: '本地连接', account: 'GitHub 1', login: 'octo', target: gh.parseInviteTarget('a/b'), op: 'accept' });
  assert.deepEqual(d.buttons.length, 2);
  assert.equal(d.defaultId, 0); assert.equal(d.cancelId, 0);
  assert.match(d.detail, /GitHub 1（octo）/); assert.match(d.detail, /仓库：a\/b/); assert.match(d.detail, /接受邀请/);
  assert.match(gh.inviteDialog({ account: 'G', target: gh.parseInviteTarget('org:acme'), op: 'decline' }).detail, /组织：acme[\s\S]*拒绝邀请/);
});

function fakeDeps({ grant = { permission: 'full', enabled: true, tools: allOn }, pages = {}, current = null } = {}) {
  const calls = { loads: [], shown: [], scripts: [] };
  const deps = {
    accounts: () => [{ id: 'github', name: 'GitHub 1' }, { id: 'github-2', name: 'GitHub 2' }],
    grant: () => grant,
    log: () => {},
    showUrl: async (id, url) => { calls.shown.push([id, url]); },
    currentPage: () => current,
    loadHidden: async (id, url) => {
      calls.loads.push([id, url]);
      const page = pages[url] || { url, login: 'octo', title: 'GitHub', links: [], forms: [] };
      return { run: async js => { calls.scripts.push(js); if (js.includes('requestSubmit')) { page.forms = []; return { submitted: true }; } return js.includes('document.body.innerText') ? { url, title: 't', text: 'hello ghp_' + 'Z'.repeat(36) } : page; },
        waitNavigation: async () => {}, close: () => {} };
    }
  };
  return { deps, calls };
}

test('GitHub 工具 runner：列出账号、打开、读取', async () => {
  const { deps, calls } = fakeDeps();
  const r = gh.createGithubRunner(deps);
  const list = await r.handle({ action: 'accounts' });
  assert.match(list.text, /github　GitHub 1　已登录：octo/);
  await r.handle({ action: 'open', account: 'github-2', url: 'https://github.com/a/b' });
  assert.deepEqual(calls.shown, [['github-2', 'https://github.com/a/b']]);
  await assert.rejects(r.handle({ action: 'open', account: 'github-2', url: 'https://evil.com/' }));
  await assert.rejects(r.handle({ action: 'open', account: 'github-9', url: 'https://github.com/' }), /找不到/);
  const read = await r.handle({ action: 'read', account: 'github', url: 'https://github.com/a/b' });
  assert.match(read.text, /hello/); assert.doesNotMatch(read.text, /ghp_/);
  await assert.rejects(r.handle({ action: 'read', account: 'github', url: 'https://github.com/settings/tokens' }), /不能读取/);
  await assert.rejects(r.handle({ action: 'read', account: 'github' }), /没有打开/); // 当前页面休眠
});

test('GitHub 工具 runner：没开工具或权限不够时什么都不做', async () => {
  const { deps, calls } = fakeDeps({ grant: { permission: 'read', enabled: true, tools: allOn } });
  const r = gh.createGithubRunner(deps);
  let asked = 0;
  await assert.rejects(r.handle({ action: 'respond', account: 'github', target: 'a/b', op: 'accept' }, { confirm: async () => { asked++; return true; } }), /权限不够/);
  assert.equal(asked, 0); assert.equal(calls.loads.length, 0);
  const off = gh.createGithubRunner(fakeDeps({ grant: { permission: 'full', enabled: true, tools: {} } }).deps);
  await assert.rejects(off.handle({ action: 'accounts' }), /关闭/);
});

test('GitHub 工具 runner：接受邀请每次都确认；拒绝 = 不提交', async () => {
  const url = 'https://github.com/a/b/invitations';
  const pageOf = () => ({ [url]: { url, login: 'octo', links: [], forms: [{ action: 'https://github.com/a/b/invitations/accept', method: 'post', text: 'Accept' }] } });
  // 用户拒绝
  let { deps, calls } = fakeDeps({ pages: pageOf() });
  let dialogs = [];
  await assert.rejects(gh.createGithubRunner(deps).handle({ action: 'respond', account: 'github', target: 'a/b', op: 'accept', key: 'K' },
    { confirm: async d => { dialogs.push(d); return false; } }), /拒绝了/);
  assert.equal(dialogs.length, 1); assert.match(dialogs[0].detail, /a\/b/);
  assert.equal(calls.scripts.some(s => s.includes('requestSubmit')), false);
  // 用户允许：提交一次，然后复查邀请页
  ({ deps, calls } = fakeDeps({ pages: pageOf() }));
  dialogs = [];
  const r = gh.createGithubRunner(deps);
  const done = await r.handle({ action: 'respond', account: 'github', target: 'a/b', op: 'accept' }, { confirm: async d => { dialogs.push(d); return true; } });
  assert.equal(dialogs.length, 1); assert.equal(done.done, true); assert.match(done.text, /已接受/);
  assert.equal(calls.scripts.filter(s => s.includes('requestSubmit')).length, 1);
  // 再来一次：已经没有待处理邀请，不弹框
  await assert.rejects(r.handle({ action: 'respond', account: 'github', target: 'a/b', op: 'accept' }, { confirm: async d => { dialogs.push(d); return true; } }), /没有可以接受/);
  assert.equal(dialogs.length, 1);
  // 没有确认通道就不做
  await assert.rejects(gh.createGithubRunner(fakeDeps({ pages: pageOf() }).deps).handle({ action: 'respond', account: 'github', target: 'a/b', op: 'accept' }), /确认通道/);
  await assert.rejects(r.handle({ action: 'respond', account: 'github', target: 'a/b', op: 'merge' }, { confirm: async () => true }), /accept 或 decline/);
});

test('GitHub 工具 runner：列出邀请会逐个复查', async () => {
  const pages = {
    'https://github.com/settings/organizations': { login: 'octo', links: ['https://github.com/orgs/acme/invitation', 'https://github.com/orgs/old/invitation'], forms: [] },
    'https://github.com/orgs/acme/invitation': { login: 'octo', links: [], forms: [{ action: '/orgs/acme/invitation/accept', method: 'post', text: 'Join' }] },
    'https://github.com/orgs/old/invitation': { login: 'octo', links: [], forms: [] },
    'https://github.com/x/y/invitations': { login: 'octo', links: [], forms: [{ action: '/x/y/invitations/accept', method: 'post', text: 'Accept' }] }
  };
  const r = gh.createGithubRunner(fakeDeps({ pages }).deps);
  const res = await r.handle({ action: 'invitations', account: 'github', check: ['x/y'] });
  assert.deepEqual(res.invitations.map(i => i.name), ['x/y', 'acme']);
  const signedOut = gh.createGithubRunner(fakeDeps({ pages: { 'https://github.com/settings/organizations': { login: '', links: [], forms: [] },
    'https://github.com/notifications?query=reason%3Ainvitation': { login: '', links: [], forms: [] }, 'https://github.com/': { login: '', links: [], forms: [] } } }).deps);
  assert.match((await signedOut.handle({ action: 'invitations', account: 'github' })).text, /没有登录/);
});

async function post(url, token, body, path = '/github') {
  const u = new URL(url); u.pathname = path;
  const r = await fetch(u, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

test('确认通道 /github：同一个令牌；确认走同一个排队；不传就 404', async () => {
  let seen = null, asked = [];
  const server = createConfirmServer({ timeoutMs: 500, ask: async req => { asked.push(req); return req.dialog?.ok === true; },
    github: async (request, { confirm }) => { seen = request; if (request.action === 'respond') return { text: (await confirm({ ok: request.op === 'accept' })) ? 'yes' : 'no' }; if (request.action === 'boom') throw Error('坏了'); return { text: 'hi' }; } });
  const url = await server.start();
  try {
    assert.equal((await post(url, 'wrong', { action: 'accounts' })).status, 401);
    const r = await post(url, server.token, { action: 'accounts', key_id: 'k1', service: 's', account: 'github', extra: 'x', check: ['a/b', 3] });
    assert.deepEqual(r.body, { ok: true, text: 'hi' });
    assert.equal(seen.keyId, 'k1'); assert.equal(seen.extra, undefined); assert.deepEqual(seen.check, ['a/b']);
    assert.deepEqual((await post(url, server.token, { action: 'boom' })).body, { ok: false, error: '坏了' });
    assert.equal((await post(url, server.token, { action: 'respond', op: 'accept' })).body.text, 'yes');
    assert.equal((await post(url, server.token, { action: 'respond', op: 'decline' })).body.text, 'no');
    assert.equal(asked.length, 2); assert.equal(asked[0].kind, 'github_invite');
    // /confirm 的请求带不进确认框内容
    await post(url, server.token, { kind: 'github_invite', dialog: { ok: true }, command: 'x', cwd: 'y' }, '/confirm');
    assert.equal(asked[2].dialog, undefined);
  } finally { server.close(); }
  const plain = createConfirmServer({ ask: async () => true });
  const u2 = await plain.start();
  try { assert.equal((await post(u2, plain.token, { action: 'accounts' })).status, 404); } finally { plain.close(); }
});
