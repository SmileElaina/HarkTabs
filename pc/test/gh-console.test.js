'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../gh-console');

const ids = ['github', 'github-2', 'github-3'];

test('区域判断：控制台和各 GitHub 账号属于 GitHub 区域', () => {
  assert.equal(g.inGhArea('gh-console'), true);
  assert.equal(g.inGhArea('github'), true);
  assert.equal(g.inGhArea('github-12'), true);
  assert.equal(g.inGhArea('dashboard'), false);
  assert.equal(g.inGhArea('github-x'), false);
  assert.equal(g.inGhArea('mail-1'), false);
});

test('侧栏点 GitHub 总是进控制台', () => {
  for (const current of ['dashboard', 'github-2', 'gh-console']) assert.equal(g.ghNav('entry', { current, ids, last: 'github-2' }), 'gh-console');
});

test('Ctrl+G：外面 → 控制台 → 上次的账号 → 下一个 → 最后一个回控制台', () => {
  const o = { ids, last: 'github-2' };
  assert.equal(g.ghNav('cycle', { ...o, current: 'dashboard' }), 'gh-console');
  assert.equal(g.ghNav('cycle', { ...o, current: 'gh-console' }), 'github-2');
  assert.equal(g.ghNav('cycle', { ...o, current: 'github' }), 'github-2');
  assert.equal(g.ghNav('cycle', { ...o, current: 'github-2' }), 'github-3');
  assert.equal(g.ghNav('cycle', { ...o, current: 'github-3' }), 'gh-console');
  // 上次的账号已经被删了：回到第一个
  assert.equal(g.ghNav('cycle', { ids, last: 'github-9', current: 'gh-console' }), 'github');
  // 只有一个账号：控制台 ↔ 账号
  assert.equal(g.ghNav('cycle', { ids: ['github'], last: 'github', current: 'gh-console' }), 'github');
  assert.equal(g.ghNav('cycle', { ids: ['github'], last: 'github', current: 'github' }), 'gh-console');
});

test('Ctrl+Shift+G 反方向', () => {
  assert.equal(g.ghNav('back', { ids, current: 'gh-console' }), 'github-3');
  assert.equal(g.ghNav('back', { ids, current: 'github-3' }), 'github-2');
  assert.equal(g.ghNav('back', { ids, current: 'github' }), 'gh-console');
  assert.equal(g.ghNav('back', { ids, current: 'settings' }), 'gh-console');
});

test('Ctrl+数字只在 GitHub 区域里选账号，其他地方交还原来的快捷键', () => {
  assert.equal(g.ghNav('index', { ids, current: 'gh-console', n: 1 }), 'github');
  assert.equal(g.ghNav('index', { ids, current: 'github', n: 3 }), 'github-3');
  assert.equal(g.ghNav('index', { ids, current: 'github', n: 4 }), null);
  assert.equal(g.ghNav('index', { ids, current: 'dashboard', n: 1 }), null);
});

test('点标签：合法就去，不合法回控制台', () => {
  assert.equal(g.ghNav('tab', { ids, target: 'github-2' }), 'github-2');
  assert.equal(g.ghNav('tab', { ids, target: 'gh-console' }), 'gh-console');
  assert.equal(g.ghNav('tab', { ids, target: 'github-7' }), 'gh-console');
  assert.equal(g.ghNav('tab', { ids, target: 'dashboard' }), 'gh-console');
});

test('标签栏：控制台在第一个，当前高亮，休眠标灰，前 9 个有快捷键', () => {
  const accounts = Array.from({ length: 10 }, (_, i) => ({ id: i ? 'github-' + (i + 1) : 'github', name: 'GH ' + (i + 1), alive: i === 1 }));
  const t = g.ghTabs({ current: 'github-2', accounts });
  assert.equal(t.length, 11);
  assert.deepEqual(t[0], { id: 'gh-console', label: '控制台', kind: 'console', active: false, asleep: false, key: '' });
  assert.equal(t[2].active, true); assert.equal(t[2].asleep, false); assert.equal(t[2].key, 'Ctrl+2');
  assert.equal(t[1].asleep, true);
  assert.equal(t[10].key, '');
  assert.equal(g.ghTabs({ current: 'gh-console', accounts: [] })[0].active, true);
});

test('快捷入口只认固定网址', () => {
  assert.equal(g.linkUrl('pulls'), 'https://github.com/pulls');
  assert.equal(g.linkUrl('token'), 'https://github.com/settings/personal-access-tokens/new');
  assert.equal(g.linkUrl('javascript:alert(1)'), null);
  assert.equal(g.linkUrl('__proto__'), null);
  for (const k of Object.keys(g.GH_LINKS)) assert.match(g.linkUrl(k), /^https:\/\/github\.com\//);
});

test('解析登录用户名：已登录 / 未登录 / 读不到', () => {
  assert.equal(g.parseLogin('<head><meta name="user-login" content="octo-cat"></head>'), 'octo-cat');
  assert.equal(g.parseLogin('<meta name="user-login" content="">'), '');
  assert.equal(g.parseLogin('<html>nothing</html>'), null);
  assert.equal(g.parseLogin('<meta name="user-login" content="<script>">'), null);
  assert.equal(g.parseLogin(undefined), null);
});

test('解析搜索结果数、通知指示、未读条数', () => {
  assert.equal(g.parseResultCount('{"payload":{"result_count":12,"x":1}}'), 12);
  assert.equal(g.parseResultCount('{"result_count": 0}'), 0);
  assert.equal(g.parseResultCount('no count here'), null);
  assert.equal(g.parseIndicator('{"mode":"global"}'), true);
  assert.equal(g.parseIndicator('{"mode":"none"}'), false);
  assert.equal(g.parseIndicator('<html>'), null);
  assert.equal(g.parseIndicator('{}'), null);
  const li = '<li class="notifications-list-item notification-unread">';
  assert.equal(g.countUnread(`<div class="notifications-list">${li}${li}<li class="notifications-list-item notification-read"></div>`), 2);
  assert.equal(g.countUnread('<div class="notifications-list"></div>'), 0);
  assert.equal(g.countUnread('<html>login page</html>'), null);
});

test('合成摘要', () => {
  const page = (login, count) => ({ status: 200, html: `<meta name="user-login" content="${login}">{"result_count":${count}}` });
  assert.deepEqual(g.buildSummary({ review: page('', 0) }), { signedIn: false, login: '', review: null, mine: null, unread: null });
  assert.equal(g.buildSummary({ review: { status: 500, html: '' } }).signedIn, null);
  assert.equal(g.buildSummary({}).signedIn, null);
  const s = g.buildSummary({ review: page('me', 3), mine: page('me', 5), indicator: { status: 200, text: '{"mode":"global"}' },
    unread: { status: 200, html: '<ul class="notifications-list"><li class="notification-unread"></li></ul>' } });
  assert.deepEqual(s, { signedIn: true, login: 'me', review: 3, mine: 5, unread: 1 });
  // 没有未读
  assert.equal(g.buildSummary({ review: page('me', 3), indicator: { status: 200, text: '{"mode":"none"}' } }).unread, 0);
  // 指示有未读但没数到：至少 1，不显示 0
  assert.equal(g.buildSummary({ review: page('me', 3), indicator: { status: 200, text: '{"mode":"global"}' }, unread: { status: 200, html: '<ul class="notifications-list"></ul>' } }).unread, 1);
  // 指示失败：未知
  assert.equal(g.buildSummary({ review: page('me', 3), indicator: { status: 404, text: '' } }).unread, null);
  // 我的 PR 页面换了账号（中途登出 / 换号）：不采用
  assert.equal(g.buildSummary({ review: page('me', 3), mine: page('other', 9) }).mine, null);
});

test('数字显示：读不到「—」，满一页「25+」', () => {
  assert.equal(g.fmtCount(null), '—');
  assert.equal(g.fmtCount(NaN), '—');
  assert.equal(g.fmtCount(0), '0');
  assert.equal(g.fmtCount(7, 25), '7');
  assert.equal(g.fmtCount(25, 25), '25+');
});

test('摘要缓存：ttl 内复用、同时只请求一次、失败保留旧值并短缓存、force 忽略缓存', async () => {
  let t = 1000, calls = 0, fail = false;
  const c = new g.SummaryCache({ ttl: 100, failTtl: 10, now: () => t });
  const f = async () => { calls++; await new Promise(r => setTimeout(r, 5)); if (fail) throw new Error('boom https://github.com/secret?x=1'); return { n: calls }; };
  const [a, b] = await Promise.all([c.load('x', f), c.load('x', f)]);
  assert.equal(calls, 1); assert.equal(a, b); assert.deepEqual(a.value, { n: 1 });
  assert.equal(c.loading('x'), false);
  t += 50; await c.load('x', f); assert.equal(calls, 1);
  await c.load('x', f, { force: true }); assert.equal(calls, 2);
  t += 200; fail = true;
  const e = await c.load('x', f);
  assert.equal(calls, 3); assert.deepEqual(e.value, { n: 2 }); assert.equal(e.error.includes('github.com'), false); assert.match(e.error, /boom/);
  t += 5; await c.load('x', f); assert.equal(calls, 3); // 失败短缓存
  t += 20; fail = false; await c.load('x', f); assert.equal(calls, 4);
  c.keep(['y']); assert.equal(c.peek('x'), null);
});

test('超时：到点 reject，名字是 TimeoutError，错误信息简短', async () => {
  await assert.rejects(g.timeout(new Promise(() => {}), 20), e => e.name === 'TimeoutError');
  assert.equal(await g.timeout(Promise.resolve(5), 50), 5);
  const e = new Error('x'); e.name = 'AbortError';
  assert.equal(g.shortError(e), '超时');
});

test('卡片视图：已登录 / 未登录 / 失败 / 读取中', () => {
  const acc = { id: 'github', name: 'GH', alive: true };
  const ok = g.cardView(acc, { value: { signedIn: true, login: 'me', review: 2, mine: null, unread: 30, avatar: 'data:image/png;base64,AA' }, at: 5 }, { current: 'github', last: 'github' });
  assert.equal(ok.status, 'in'); assert.equal(ok.label, '已登录 @me'); assert.equal(ok.unread, '25+'); assert.equal(ok.mine, '—'); assert.equal(ok.current, true);
  assert.equal(ok.avatar, 'data:image/png;base64,AA');
  const out = g.cardView(acc, { value: { signedIn: false, login: '' }, at: 5 });
  assert.equal(out.status, 'out'); assert.equal(out.login, ''); assert.equal(out.review, '—');
  assert.equal(g.cardView(acc, { value: null, error: '超时', at: 5 }).label, '未知（读取失败）');
  assert.equal(g.cardView(acc, null, { loading: true }).status, 'loading');
  assert.equal(g.cardView(acc, null).status, 'unknown');
});

// ---------- 排序与折叠 ----------
const four = ['github', 'github-2', 'github-3', 'github-4'];
test('排序：moveTo 按挪之前的位置插入，放回原位不变，未知 id 不动', () => {
  assert.deepEqual(g.moveTo(four, 'github-4', 0), ['github-4', 'github', 'github-2', 'github-3']);
  assert.deepEqual(g.moveTo(four, 'github', 4), ['github-2', 'github-3', 'github-4', 'github']);
  assert.deepEqual(g.moveTo(four, 'github', 2), ['github-2', 'github', 'github-3', 'github-4']);
  assert.deepEqual(g.moveTo(four, 'github-2', 1), four);
  assert.deepEqual(g.moveTo(four, 'github-2', 2), four);
  assert.deepEqual(g.moveTo(four, 'nope', 0), four);
  assert.deepEqual(g.moveTo(four, 'github-3', -5), ['github-3', 'github', 'github-2', 'github-4']);
  assert.deepEqual(g.moveTo(four, 'github-3', 99), ['github', 'github-2', 'github-4', 'github-3']);
  assert.notEqual(g.moveTo(four, 'github', 0), four); // 不改原数组
});
test('排序：上移 / 下移到头就停', () => {
  assert.deepEqual(g.moveBy(four, 'github-3', -1), ['github', 'github-3', 'github-2', 'github-4']);
  assert.deepEqual(g.moveBy(four, 'github-3', 1), ['github', 'github-2', 'github-4', 'github-3']);
  assert.deepEqual(g.moveBy(four, 'github', -1), four);
  assert.deepEqual(g.moveBy(four, 'github-4', 1), four);
  assert.deepEqual(g.moveBy(four, 'github-4', -9), ['github-4', 'github', 'github-2', 'github-3']);
});
test('排序：applyOrder 按新顺序排，忽略未知和重复 id，漏掉的账号接在后面', () => {
  const accs = four.map(id => ({ id, name: id }));
  assert.deepEqual(g.applyOrder(accs, ['github-3', 'x', 'github-3', 'github']).map(a => a.id), ['github-3', 'github', 'github-2', 'github-4']);
  assert.deepEqual(g.applyOrder(accs, 'bad').map(a => a.id), four);
  assert.equal(g.applyOrder(accs, ['github-4'])[0], accs[3]); // 同一个对象，名字等字段不丢
  assert.equal(g.sameOrder(four, [...four]), true);
  assert.equal(g.sameOrder(four, g.moveBy(four, 'github', 1)), false);
});
test('排序后标签栏和 Ctrl+数字跟着新顺序', () => {
  const order = g.moveTo(four, 'github-4', 0);
  const tabs = g.ghTabs({ current: 'gh-console', accounts: order.map(id => ({ id, name: id, alive: true })) });
  assert.deepEqual(tabs.slice(1).map(t => [t.id, t.key]), [['github-4', 'Ctrl+1'], ['github', 'Ctrl+2'], ['github-2', 'Ctrl+3'], ['github-3', 'Ctrl+4']]);
  assert.equal(g.ghNav('index', { current: 'gh-console', ids: order, n: 1 }), 'github-4');
});
test('折叠：前两个卡片默认展开，其余卡片默认折叠（fold，只显示头部），手动展开的显示为 open', () => {
  assert.deepEqual(four.map((id, i) => g.cardMode(i, id, ['github-4'])), ['full', 'full', 'fold', 'open']);
  assert.deepEqual(four.map((id, i) => g.cardMode(i, id)), ['full', 'full', 'fold', 'fold']);
  assert.deepEqual(four.map((id, i) => g.cardMode(i, id, 'bad')), ['full', 'full', 'fold', 'fold']);
  // 展开记录里有前两位的账号也不影响：前两位总是完整卡片
  assert.deepEqual(four.map((id, i) => g.cardMode(i, id, ['github', 'github-3'])), ['full', 'full', 'open', 'fold']);
  // 已经不再有「一行」这种显示方式
  for (let i = 0; i < 6; i++) assert.notEqual(g.cardMode(i, 'x', []), 'row');
  assert.equal(g.FULL_CARDS, 2);
});
test('折叠：展开记录切换；拖到前两位自动成完整卡片并清掉展开记录；删掉的账号也清掉', () => {
  let ex = g.toggleExpanded([], 'github-3');
  assert.deepEqual(ex, ['github-3']);
  assert.deepEqual(g.toggleExpanded(ex, 'github-3'), []);
  assert.deepEqual(g.toggleExpanded(ex, 'github-3', true), ['github-3']);
  assert.deepEqual(g.toggleExpanded(ex, 'github-4', false), ['github-3']);
  const order = g.moveTo(four, 'github-3', 0); // 展开着的测试号拖到最前
  assert.equal(g.cardMode(order.indexOf('github-3'), 'github-3', ex), 'full');
  assert.deepEqual(g.pruneExpanded(ex, order), []);
  assert.deepEqual(g.pruneExpanded(['github-4', 'gone', 'github-4'], four), ['github-4']);
  assert.deepEqual(g.pruneExpanded('bad', four), []);
  // 前两位的账号拖到第三位：默认折叠（不会继承展开）
  const down = g.moveTo(four, 'github', 3);
  assert.equal(g.cardMode(down.indexOf('github'), 'github', g.pruneExpanded([], down)), 'fold');
});
test('拖动：放置位置（前/后）和放下后的顺序', () => {
  const r = { left: 100, top: 50, width: 200, height: 40 };
  assert.equal(g.dropSide(r, 150, 0, 'x'), 'before');
  assert.equal(g.dropSide(r, 250, 0, 'x'), 'after');
  assert.equal(g.dropSide(r, 0, 60, 'y'), 'before');
  assert.equal(g.dropSide(r, 0, 80, 'y'), 'after');
  assert.equal(g.dropSide(null, 0, 0), 'after');
  assert.deepEqual(g.dropOrder(four, 'github-4', 'github', 'before'), ['github-4', 'github', 'github-2', 'github-3']);
  assert.deepEqual(g.dropOrder(four, 'github', 'github-3', 'after'), ['github-2', 'github-3', 'github', 'github-4']);
  assert.deepEqual(g.dropOrder(four, 'github-2', 'github-3', 'before'), four); // 放回原位
  assert.deepEqual(g.dropOrder(four, 'github-2', 'nope', 'before'), four);
});

test('wheelToX：竖滚轮换成横向滚动，按行 / 按页换算，Ctrl 缩放不接管', () => {
  assert.equal(g.wheelToX(0, 100), 100);
  assert.equal(g.wheelToX(0, -100), -100);
  assert.equal(g.wheelToX(30, 5), 30);
  assert.equal(g.wheelToX(0, 3, 1), 120);
  assert.equal(g.wheelToX(0, 1, 2, 500), 500);
  assert.equal(g.wheelToX(0, 100, 0, 400, true), 0);
  assert.equal(g.wheelToX(0, 0), 0);
  assert.equal(g.wheelToX(undefined, 'x'), 0);
});
