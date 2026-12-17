'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const S = require('../phone-sync');

function get(port, headers = {}, p = S.PATH, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject); req.end();
  });
}
async function withServer(opts, fn) {
  const srv = S.createSyncServer(opts);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { srv.close(); srv.closeAllConnections(); }
}
const SECRET = S.newSecret();
const payload = () => ({ app: 'HarkTabs', format: 1, parts: ['accounts', 'settings'],
  accounts: [{ id: 'a1', name: '一', groupId: 'g1', pcKey: 'should-not-leak', quota: { x: 1 } }],
  groups: [{ id: 'g1', name: '组', order: 0 }],
  settings: { theme: 'cream', pcLink: { dir: 'C:\\x' } }, mail: [{ id: 'mail-1' }], agent: {}, ghToken: 'ghp_x', cookies: 'c' });

test('secret: 32 random bytes, base64url, unique', () => {
  assert.equal(Buffer.from(SECRET, 'base64url').length, 32);
  assert.ok(S.validSecret(SECRET));
  assert.notEqual(S.newSecret(), SECRET);
  assert.equal(S.validSecret('short'), false);
});

test('constant-time compare', () => {
  assert.equal(S.safeEqual(SECRET, SECRET), true);
  assert.equal(S.safeEqual(SECRET, SECRET.slice(0, -1) + (SECRET.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(S.safeEqual('', ''), false);
  assert.equal(S.safeEqual(undefined, SECRET), false);
});

test('sync requires the bearer secret; payload is scrubbed', async () => {
  let synced = null;
  await withServer({ getSecret: () => SECRET, buildPayload: payload, onSync: i => { synced = i; } }, async port => {
    assert.equal((await get(port)).status, 401);
    assert.equal((await get(port, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await get(port, { Authorization: 'Basic ' + SECRET })).status, 401);
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET }, '/other')).status, 404);
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET }, S.PATH, 'POST')).status, 405);
    const ok = await get(port, { Authorization: 'Bearer ' + SECRET });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.deepEqual(ok.body.accounts, [{ id: 'a1', name: '一', groupId: 'g1' }]);
    assert.deepEqual(ok.body.groups, [{ id: 'g1', name: '组', order: 0 }]);
    assert.deepEqual(ok.body.settings, { theme: 'cream' });
    for (const k of ['mail', 'agent', 'ghToken', 'cookies']) assert.equal(k in ok.body, false, k);
    assert.equal(synced.accounts, 1);
  });
});

test('rate limit: 5 failures lock the source, even for the right key', async () => {
  let t = 0;
  const limiter = new S.FailLimiter({ now: () => t });
  await withServer({ getSecret: () => SECRET, buildPayload: payload, limiter }, async port => {
    for (let i = 0; i < 5; i++) assert.equal((await get(port, { Authorization: 'Bearer nope' })).status, 401);
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET })).status, 429);
    t += 11 * 60 * 1000;
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET })).status, 200);
  });
});

test('tunnel clients (loopback + CF-Connecting-IP) are limited separately', async () => {
  const limiter = new S.FailLimiter();
  await withServer({ getSecret: () => SECRET, buildPayload: payload, limiter }, async port => {
    for (let i = 0; i < 5; i++) await get(port, { Authorization: 'Bearer nope', 'CF-Connecting-IP': '203.0.113.9' });
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET, 'CF-Connecting-IP': '203.0.113.9' })).status, 429);
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET, 'CF-Connecting-IP': '198.51.100.7' })).status, 200);
  });
});

test('regenerated secret invalidates the old one', async () => {
  let cur = SECRET;
  await withServer({ getSecret: () => cur, buildPayload: payload }, async port => {
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET })).status, 200);
    cur = S.newSecret();
    assert.equal((await get(port, { Authorization: 'Bearer ' + SECRET })).status, 401);
  });
});

test('pair link, remote url validation, LAN addresses, QR', () => {
  const link = S.pairLink({ lanIp: '192.168.1.5', port: 47831, remoteUrl: 'https://sync.example.com', secret: SECRET });
  const u = new URL(link);
  assert.equal(u.protocol, 'harktabs:');
  assert.equal(u.searchParams.get('lan'), 'http://192.168.1.5:47831');
  assert.equal(u.searchParams.get('remote'), 'https://sync.example.com');
  assert.equal(u.searchParams.get('key'), SECRET);
  assert.equal(S.cleanRemote('sync.example.com/'), 'https://sync.example.com');
  assert.throws(() => S.cleanRemote('http://sync.example.com'));
  assert.throws(() => S.cleanRemote('https://u:p@sync.example.com'));
  assert.throws(() => S.cleanRemote('https://sync.example.com/x?y=1'));
  assert.deepEqual(S.lanAddresses({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    'vEthernet (WSL)': [{ address: '172.20.1.1', family: 'IPv4', internal: false }],
    'Wi-Fi': [{ address: '192.168.1.5', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
    pub: [{ address: '8.8.8.8', family: 'IPv4', internal: false }] }).map(x => x.ip), ['192.168.1.5', '172.20.1.1']);
  assert.match(S.qrDataUrl(link), /^data:image\/svg\+xml;base64,/);
  const c = S.normalizeConfig({ port: 80, remoteUrl: 'http://bad', auto: 'yes', lanIp: 'x' });
  assert.deepEqual(c, { auto: false, port: 47831, remoteUrl: '', includeSettings: false, lanIp: '', syncLogins: false, approvals: true, codex: false, codexMode: 'approve', antigravity: false, agyMode: 'approve', zcode: false, zcodeMode: 'approve', zcodeDir: '' });
});

// ---------- 登录状态同步：端到端加密、身份哈希、Cookie 导出 ----------
// 固定测试向量：安卓 SyncCryptoTest.kt 里用的是同一组，保证两边算法一致
const TV_SECRET = 'HarkTabsTestVectorSecret_0123456789abcdefXYZ';
const TV_ENV = { app: 'HarkTabs', kind: 'logins', v: 1, alg: 'A256GCM', iv: 'AAECAwQFBgcICQoL',
  ct: 'pXxIy1cmO3wLOPqf+YIj/L0n2fSS1AVLwRNjWVdNz8grKGO3HiSNbxhBx3xG75SNbdpg0/ngrwVBfu05Q3NFr6UDnEu8PrY78p9i64t+a2DE277oXL4+hL5y7i7ifGLsywrDtiLlOVgHNeuITx+gfA8jMsuaIGNdqgksaHIuoxAxL36Y/RE4MSjEQBE1w5GuNtkA153SJPzPbqiPsoIEXMRa4pNBf1Pb3fSOSp2F5BjBBdEADpqTgEz4KZJD3Riy+fMOFhV7rWZV+uvO5DCQh7a6dj6DOUJI/0hV6WjFScokdzVXWviVQEdJPM+/U6uX+vHJ/So8C9HdjvhjAofJA32TnfvTEYs+9DpCcVm8YFieV7Yk9VSrPawG' };
const TV_PLAIN = { app: 'HarkTabs', kind: 'logins', accounts: [{ id: 'a1', cookies: [{ name: '__Secure-better-auth.session_token', value: 'tok.123', domain: 'hark.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 1900000000 }] }], note: '中文' };

test('logins: AES-256-GCM round trip, random IV, fixed vector, tamper and wrong key rejected', () => {
  const env = S.encryptLogins(SECRET, TV_PLAIN);
  assert.equal(env.alg, 'A256GCM'); assert.equal(Buffer.from(env.iv, 'base64').length, 12);
  assert.ok(!JSON.stringify(env).includes('tok.123'), 'ciphertext must not contain the cookie');
  assert.deepEqual(S.decryptLogins(SECRET, env), TV_PLAIN);
  assert.notEqual(S.encryptLogins(SECRET, TV_PLAIN).iv, env.iv);
  assert.deepEqual(S.decryptLogins(TV_SECRET, TV_ENV), TV_PLAIN);
  assert.deepEqual(S.encryptLogins(TV_SECRET, TV_PLAIN, Buffer.from('000102030405060708090a0b', 'hex')), TV_ENV);
  assert.equal(S.deriveKey(TV_SECRET, S.LOGINS_INFO).toString('hex'), '9fec8f0e8f6bbc492eaed3ed3f7b44e5642458861519f22195f98fd44ce89c41');
  assert.notEqual(S.deriveKey(TV_SECRET, S.IDENTITY_INFO).toString('hex'), S.deriveKey(TV_SECRET, S.LOGINS_INFO).toString('hex'));
  const bad = Buffer.from(TV_ENV.ct, 'base64'); bad[3] ^= 1;
  assert.throws(() => S.decryptLogins(TV_SECRET, { ...TV_ENV, ct: bad.toString('base64') }));
  assert.throws(() => S.decryptLogins(SECRET, TV_ENV));
});

test('identity: HMAC hashes of user id / normalized email, keyed by the pairing secret', () => {
  assert.deepEqual(S.identityHashes(TV_SECRET, { id: 'user_42', email: 'smile@example.com' }), ['fdcd016b1cf37b9265fb81528963f27c', '1643c4d4d7a2be108e7878115fae161a']);
  assert.deepEqual(S.identityHashes(TV_SECRET, S.harkIdentity({ session: {}, user: { id: 'user_42', email: '  Smile@Example.COM ' } })), ['fdcd016b1cf37b9265fb81528963f27c', '1643c4d4d7a2be108e7878115fae161a']);
  assert.notDeepEqual(S.identityHashes(SECRET, { id: 'user_42' }), S.identityHashes(TV_SECRET, { id: 'user_42' }));
  assert.deepEqual(S.identityHashes(TV_SECRET, null), []);
  assert.equal(S.harkIdentity({ session: null }), null);
  assert.equal(S.harkIdentity(null), null);
});

test('cookies: only Hark domains, keeps HttpOnly/SameSite/expiry, drops expired', () => {
  const now = 1_800_000_000_000;
  const out = S.exportCookies([
    { name: 's', value: 'v', domain: 'hark.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 1_900_000_000.5 },
    { name: 'w', value: 'x', domain: '.hark.com', path: '/api', secure: true, httpOnly: false, sameSite: 'no_restriction', session: true },
    { name: 'old', value: 'x', domain: 'hark.com', expirationDate: 1_700_000_000 },
    { name: 'g', value: 'x', domain: '.google.com', expirationDate: 1_900_000_000 },
    { name: 'evil', value: 'x', domain: 'nothark.com', expirationDate: 1_900_000_000 }], ['hark.com'], now);
  assert.deepEqual(out.map(c => c.name), ['s', 'w']);
  assert.deepEqual(out[0], { name: 's', value: 'v', domain: 'hark.com', hostOnly: true, path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: 1_900_000_000 });
  assert.equal(out[1].sameSite, 'None'); assert.equal(out[1].expires, 0);
});

test('logins endpoint: auth required, 403 when disabled, encrypted when enabled', async () => {
  let enabled = false;
  const buildLogins = async secret => enabled ? Object.assign(S.encryptLogins(secret, TV_PLAIN), { count: 1 }) : null;
  const got = [];
  await withServer({ getSecret: () => SECRET, buildPayload: payload, buildLogins, onLogins: i => got.push(i) }, async port => {
    assert.equal((await get(port, {}, S.LOGINS_PATH)).status, 401);
    assert.equal((await get(port, { authorization: 'Bearer ' + SECRET }, S.LOGINS_PATH)).status, 403);
    enabled = true;
    const r = await get(port, { authorization: 'Bearer ' + SECRET }, S.LOGINS_PATH);
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.body).includes('tok.123'));
    assert.deepEqual(S.decryptLogins(SECRET, r.body), TV_PLAIN);
    assert.equal(got.length, 1);
    assert.equal((await get(port, { authorization: 'Bearer ' + SECRET }, S.LOGINS_PATH + '/x')).status, 404);
  });
});

test('config: syncLogins defaults off', () => {
  assert.equal(S.normalizeConfig({}).syncLogins, false);
  assert.equal(S.normalizeConfig({ syncLogins: 'yes' }).syncLogins, false);
  assert.equal(S.normalizeConfig({ syncLogins: true }).syncLogins, true);
});

// ---------- 批准卡片：签名头认证 + 加密包 ----------
// 固定测试向量：安卓 SyncCryptoTest.kt 里用的是同一组
const { ApprovalHub } = require('../approvals');
const TA = { ts: 1800000000, nonce: 'nonce_ABCDEFGHIJKLMNOP',
  authKey: '4d6e887108bbfcb62a0ea4540e1997954a52886c1541a63729092187bce83e5d',
  aesKey: '591f3ecde4f2901ade5fb7308ab8746a8fffd1e14b4b31baec9aa3bb15572168',
  getPath: '/harktabs/approvals?v=3', getMac: '88c1c9cfa60359ca3a746b2c831d2393cdb98f68fd5fd228b0304a14759ebd3e',
  answerPlain: '{"id":"card_1","choice":1}',
  answerBody: '{"app":"HarkTabs","kind":"approvals","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"PkNsQsJjLnJoxEFjj0nnMdDS5t0gnxn4YvfokXeRkhfwf1IucMDHORZI"}',
  postMac: '9002503f2c5ffcee547a3ba0983b6acb279bec7c2479a049e8c67d90e50328f9',
  pcEnv: { app: 'HarkTabs', kind: 'approvals', v: 1, alg: 'A256GCM', iv: 'AAECAwQFBgcICQoL',
    ct: 'AXXhm6UjrCF8S15WcKRwl5YJmo5rOIBbcgUcd32OHz3+AkYSk8jTj396i5uGmQ7o+hTSfD3bw1FC35ET/OUb0rUGOskvgGhQga3EBWkhu8vQkENr/8qB91VXVPQc0q4Nfh1js+QNR82pb5Rxiaec6Ah+qLV3RKCYhBX2EfZ1Jr81mKQX37tbSqWmuSMgh+KNRJhy+g/XQu5sUndUMSsBZdngvYCFsi8nQb3KRxLqbN5R7VppRj4YbZnjfJCsVMjjuQpJYqFL8crZXwBTyKzHCt9/MO1PW8UAsA8mM67PpNB9DTHM0lptab0K6NY4FTf+01VmroNfgxDU0bqwkO/RcXcF7rc59R8E5zPLiFvBJyifLe5dEEX3RyYQF2fWj4w+L6z3YXYiGwHfyHLC5WlqT8Zu4Vb20zgwE69ThZuxcmBOjB41Od6z2Ur8cVtIeH8wKRY=' },
  pcPlain: { nonce: 'nonce_ABCDEFGHIJKLMNOP', version: 3, now: 1800000000000, items: [{ id: 'card_1', accountId: 'a1', kind: 'file_write',
    message: 'Hark 请求在工作区外写入文件', detail: '连接：手机', buttons: ['拒绝', '允许一次'], defaultId: 0, cancelId: 0, createdAt: 1800000000000, expiresAt: 1800000120000 }] } };

test('approvals crypto: fixed vectors (shared with Android), direction-bound AAD', () => {
  assert.equal(S.deriveKey(TV_SECRET, S.APPROVALS_AUTH_INFO).toString('hex'), TA.authKey);
  assert.equal(S.deriveKey(TV_SECRET, S.APPROVALS_INFO).toString('hex'), TA.aesKey);
  assert.equal(S.approvalsMac(TV_SECRET, 'GET', TA.getPath, TA.ts, TA.nonce, ''), TA.getMac);
  assert.equal(S.approvalsMac(TV_SECRET, 'POST', S.APPROVALS_ANSWER_PATH, TA.ts, TA.nonce, TA.answerBody), TA.postMac);
  assert.equal(S.approvalsAuthHeader(TV_SECRET, 'GET', TA.getPath, '', { ts: TA.ts, nonce: TA.nonce }), `${TA.ts}.${TA.nonce}.${TA.getMac}`);
  assert.deepEqual(S.decryptApprovals(TV_SECRET, TA.pcEnv, 'pc'), TA.pcPlain);
  assert.deepEqual(S.encryptApprovals(TV_SECRET, TA.pcPlain, 'pc', Buffer.from('000102030405060708090a0b', 'hex')), TA.pcEnv);
  assert.deepEqual(S.encryptApprovals(TV_SECRET, JSON.parse(TA.answerPlain), 'phone', Buffer.from('0c0d0e0f1011121314151617', 'hex')), JSON.parse(TA.answerBody));
  assert.deepEqual(S.decryptApprovals(TV_SECRET, JSON.parse(TA.answerBody), 'phone'), { id: 'card_1', choice: 1 });
  assert.throws(() => S.decryptApprovals(TV_SECRET, TA.pcEnv, 'phone'), 'AAD binds the direction');
  assert.throws(() => S.decryptApprovals(SECRET, TA.pcEnv, 'pc'), 'wrong key');
  assert.throws(() => S.decryptApprovals(TV_SECRET, { ...TA.pcEnv, kind: 'logins' }, 'pc'));
  const env = S.encryptApprovals(SECRET, { a: '中文' }, 'pc');
  assert.notEqual(S.encryptApprovals(SECRET, { a: '中文' }, 'pc').iv, env.iv);
  assert.deepEqual(S.decryptApprovals(SECRET, env, 'pc'), { a: '中文' });
  for (const k of [S.APPROVALS_AUTH_INFO, S.APPROVALS_INFO]) for (const o of [S.LOGINS_INFO, S.IDENTITY_INFO]) assert.notEqual(S.deriveKey(TV_SECRET, k).toString('hex'), S.deriveKey(TV_SECRET, o).toString('hex'));
});

test('approvals auth: good, bad hmac, stale timestamp, replay, bad format', () => {
  const now = TA.ts * 1000 + 1000, nonces = new S.NonceCache();
  const req = h => ({ method: 'GET', path: TA.getPath, header: h, body: Buffer.alloc(0) });
  const good = `${TA.ts}.${TA.nonce}.${TA.getMac}`;
  assert.deepEqual(S.checkApprovalsAuth(TV_SECRET, req(good), { now, nonces }), { ok: true, nonce: TA.nonce });
  assert.equal(S.checkApprovalsAuth(TV_SECRET, req(good), { now, nonces }).reason, 'replay');
  const fresh = S.approvalsAuthHeader(TV_SECRET, 'GET', TA.getPath, '', { ts: TA.ts, nonce: 'another_nonce_123456' });
  const flipped = fresh.slice(0, -1) + (fresh.endsWith('0') ? '1' : '0');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, req(flipped), { now, nonces }).reason, 'mac');
  assert.equal(S.checkApprovalsAuth(SECRET, req(fresh), { now, nonces }).reason, 'mac', 'wrong secret');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, { ...req(fresh), path: '/harktabs/approvals?v=4' }, { now, nonces }).reason, 'mac', 'path is signed');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, { ...req(fresh), method: 'POST' }, { now, nonces }).reason, 'mac', 'method is signed');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, { ...req(fresh), body: Buffer.from('x') }, { now, nonces }).reason, 'mac', 'body is signed');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, req(fresh), { now: now + 301000, nonces }).reason, 'stale');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, req(fresh), { now: now - 302000, nonces }).reason, 'stale');
  assert.equal(S.checkApprovalsAuth(TV_SECRET, req(fresh), { now: now + 299000, nonces }).ok, true, 'within 300 s');
  for (const h of ['', 'x', `${TA.ts}.short.${TA.getMac}`, `${TA.ts}.${TA.nonce}.${TA.getMac.toUpperCase()}`, `${TA.ts}.${'n'.repeat(65)}.${TA.getMac}`, `${TA.ts}.bad nonce here 123.${TA.getMac}`])
    assert.equal(S.checkApprovalsAuth(TV_SECRET, req(h), { now, nonces }).reason, 'format', h);
  const c = new S.NonceCache({ ttlMs: 1000 });
  assert.equal(c.use('n1', 0), true); assert.equal(c.use('n1', 500), false); assert.equal(c.use('n1', 1500), true, 'forgotten after ttl');
});

function call(port, { method = 'GET', path: p = S.APPROVALS_PATH, headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject); req.end(body);
  });
}
const signed = (method, p, body = '') => ({ method, path: p, body, headers: { 'x-harktabs-auth': S.approvalsAuthHeader(SECRET, method, p, body) } });

test('approvals endpoints: no bearer, long poll, answer once, disabled, limiter', async () => {
  const hub = new ApprovalHub();
  let enabled = true;
  const limiter = new S.FailLimiter();
  await withServer({ getSecret: () => SECRET, buildPayload: payload, approvals: () => enabled ? hub : null, approvalsPollMs: 300, limiter }, async port => {
    // 旧的 Bearer 不能用在这里；没签名 → 401
    assert.equal((await call(port, { headers: { authorization: 'Bearer ' + SECRET } })).status, 401);
    // 空的时候等到超时，返回空列表
    const t0 = Date.now();
    let r = await call(port, signed('GET', S.APPROVALS_PATH));
    assert.equal(r.status, 200); assert.ok(Date.now() - t0 >= 250);
    let plain = S.decryptApprovals(SECRET, r.body, 'pc');
    assert.deepEqual(plain.items, []); assert.equal(typeof plain.version, 'number');
    // 有卡片时马上返回；返回里带请求的随机数
    const pending = call(port, signed('GET', S.APPROVALS_PATH));
    setTimeout(() => hub.offer({ accountId: 'a1', kind: 'app_input', dialog: { message: 'm', detail: 'd', buttons: ['拒绝', '允许输入'], defaultId: 0, cancelId: 0 } }), 50);
    const offered = new Promise(res => hub.once('change', () => res(hub.list()[0])));
    r = await pending;
    const card = await offered;
    plain = S.decryptApprovals(SECRET, r.body, 'pc');
    assert.equal(plain.items.length, 1); assert.equal(plain.items[0].id, card.id); assert.deepEqual(plain.items[0].buttons, ['拒绝', '允许输入']);
    assert.match(plain.nonce, /^[A-Za-z0-9_-]{16,64}$/);
    // ?v=当前版本 → 等到变化（这里是被回答）
    const vPath = S.APPROVALS_PATH + '?v=' + plain.version;
    const waiting = call(port, signed('GET', vPath));
    const answer = JSON.stringify(S.encryptApprovals(SECRET, { id: card.id, choice: 1 }, 'phone'));
    const ok = await call(port, signed('POST', S.APPROVALS_ANSWER_PATH, answer));
    assert.equal(ok.status, 200);
    assert.equal(S.decryptApprovals(SECRET, ok.body, 'pc').ok, true);
    const after = S.decryptApprovals(SECRET, (await waiting).body, 'pc');
    assert.deepEqual(after.items, []); assert.notEqual(after.version, plain.version);
    // 再回答一次 → 409；方向不对的包 → 400；按钮越界 → 409
    assert.equal((await call(port, signed('POST', S.APPROVALS_ANSWER_PATH, answer))).status, 409);
    const o2 = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: { buttons: ['拒绝', '允许运行'] } });
    assert.equal((await call(port, signed('POST', S.APPROVALS_ANSWER_PATH, JSON.stringify(S.encryptApprovals(SECRET, { id: o2.id, choice: 1 }, 'pc'))))).status, 400);
    assert.equal((await call(port, signed('POST', S.APPROVALS_ANSWER_PATH, JSON.stringify(S.encryptApprovals(SECRET, { id: o2.id, choice: 5 }, 'phone'))))).status, 409);
    assert.equal(hub.has(o2.id), true);
    o2.cancel();
    // 重放同一个签名头 → 401
    const replay = signed('GET', S.APPROVALS_PATH);
    assert.equal((await call(port, replay)).status, 200);
    assert.equal((await call(port, replay)).status, 401);
    // 关掉「发到手机」→ 403（认证通过之后才说）
    enabled = false;
    assert.equal((await call(port, signed('GET', S.APPROVALS_PATH))).status, 403);
    assert.equal((await call(port, { method: 'POST', path: S.APPROVALS_PATH, headers: {} })).status, 405);
    // 连续失败 5 次 → 锁住，正确签名也 429
    for (let i = 0; i < 5; i++) await call(port, { headers: { 'x-harktabs-auth': 'bad' } });
    assert.equal((await call(port, signed('GET', S.APPROVALS_PATH))).status, 429);
  });
  await withServer({ getSecret: () => SECRET, buildPayload: payload }, async port => {
    assert.equal((await call(port, signed('GET', S.APPROVALS_PATH))).status, 404, 'no hub → no endpoint');
  });
});

test('approvals answer with trustMs: whitelist only, trusts that card\'s account', async () => {
  const hub = new ApprovalHub();
  await withServer({ getSecret: () => SECRET, buildPayload: payload, approvals: hub, approvalsPollMs: 300 }, async port => {
    const post = msg => call(port, signed('POST', S.APPROVALS_ANSWER_PATH, JSON.stringify(S.encryptApprovals(SECRET, msg, 'phone'))));
    const o = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: { buttons: ['拒绝', '允许运行', '允许并记住'] } });
    for (const bad of [5 * 60000, 30 * 60000, '900000', -1, 1.5]) assert.equal((await post({ id: o.id, choice: 1, trustMs: bad })).status, 400, String(bad));
    assert.equal((await post({ id: o.id, choice: 2, trustMs: 900000 })).status, 409, 'trust only with allow-once');
    assert.equal(hub.has(o.id), true); assert.equal(hub.trustUntil('a1'), 0);
    assert.equal((await post({ id: o.id, choice: 1, trustMs: 900000 })).status, 200);
    assert.deepEqual(await o.promise, { choice: 1, via: 'phone', trustMs: 900000 });
    assert.ok(hub.trustUntil('a1') > Date.now());
    assert.equal(hub.trustUntil('a2'), 0);
    const auto = hub.offer({ accountId: 'a1', kind: 'run_command', dialog: { buttons: ['拒绝', '允许运行'] } });
    assert.equal(auto.auto, true);
    hub.cancelTrust('a1');
  });
});

// ---------- 配对记忆：随程序启动默认开、密钥重启不变、局域网地址发给手机 ----------
test('随程序启动默认开；已存过的布尔值保留', () => {
  assert.equal(S.DEFAULTS.auto, true);
  assert.equal(S.normalizeConfig({}).auto, true);
  assert.equal(S.normalizeConfig(undefined).auto, true);
  assert.equal(S.normalizeConfig({ auto: false }).auto, false);
  assert.equal(S.normalizeConfig({ auto: true }).auto, true);
  assert.equal(S.normalizeConfig({ auto: 'yes' }).auto, false);
});

test('配对密钥：重启后读出同一个，不重写文件', () => {
  const key = S.newSecret();
  const box = new Map();
  const io = { available: true, encrypt: k => { const id = 'e' + box.size; box.set(id, k); return id; }, decrypt: id => { if (!box.has(id)) throw Error('bad'); return box.get(id); } };
  const first = S.loadSecret({}, { ...io, fresh: () => key });
  assert.equal(first.key, key); assert.ok(first.write.enc); assert.equal(first.warn, '');
  // 模拟重启：只读文件
  for (let i = 0; i < 3; i++) {
    const again = S.loadSecret(first.write, io);
    assert.equal(again.key, key); assert.equal(again.write, null); assert.equal(again.warn, '');
  }
});

test('配对密钥：系统加密暂时不可用时不覆盖已保存的密钥', () => {
  const r = S.loadSecret({ enc: 'xxx' }, { available: false, encrypt: () => { throw Error('不该加密'); }, decrypt: () => { throw Error('不该解密'); } });
  assert.equal(r.write, null); assert.equal(r.temp, true); assert.ok(S.validSecret(r.key)); assert.match(r.warn, /临时/);
  assert.ok(!r.warn.includes(r.key));
});

test('配对密钥：明文旧格式能加密时升级、密钥不变；解不开才重新生成', () => {
  const key = S.newSecret();
  const up = S.loadSecret({ plain: key }, { available: true, encrypt: k => 'E:' + k, decrypt: () => '' });
  assert.equal(up.key, key); assert.deepEqual(up.write, { enc: 'E:' + key });
  const keep = S.loadSecret({ plain: key }, { available: false, encrypt: () => '', decrypt: () => '' });
  assert.equal(keep.key, key); assert.equal(keep.write, null);
  const bad = S.loadSecret({ enc: 'zz' }, { available: true, encrypt: k => 'E:' + k, decrypt: () => { throw Error('x'); } });
  assert.notEqual(bad.key, key); assert.ok(S.validSecret(bad.key)); assert.deepEqual(bad.write, { enc: 'E:' + bad.key }); assert.match(bad.warn, /重新生成/);
  assert.ok(!bad.warn.includes(bad.key));
  const fresh = S.loadSecret({}, { available: false, encrypt: () => '', decrypt: () => '' });
  assert.deepEqual(fresh.write, { plain: fresh.key });
});

test('局域网地址列表：只发私有 IPv4，最多 4 个，去重', () => {
  assert.deepEqual(S.lanUrls(47831, [{ ip: '192.168.1.5' }, { ip: '192.168.1.5' }, { ip: '8.8.8.8' }, { ip: '10.0.0.2' }]), ['http://192.168.1.5:47831', 'http://10.0.0.2:47831']);
  assert.deepEqual(S.lanUrls(5000, [1, 2, 3, 4, 5].map(i => ({ ip: '10.0.0.' + i }))).length, 4);
  assert.deepEqual(S.lanUrls(5000, []), []);
});

test('同步数据里的 lan 列表不会被过滤掉', async () => {
  const secret = S.newSecret();
  const srv = S.createSyncServer({ getSecret: () => secret, buildPayload: async () => ({ app: 'HarkTabs', accounts: [], lan: ['http://192.168.1.5:47831'] }) });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await get(srv.address().port, { authorization: 'Bearer ' + secret });
    assert.equal(r.status, 200); assert.deepEqual(r.body.lan, ['http://192.168.1.5:47831']);
  } finally { srv.close(); }
});

test('远程文件预览通道（/harktabs/preview/rpc）：固定跨语言测试向量与开关鉴权', async () => {
  const vecSecret = 'HarkTabsTestVectorSecret_0123456789abcdefXYZ';
  const iv = Buffer.from('000102030405060708090a0b', 'hex');
  const iv2 = Buffer.from('0c0d0e0f1011121314151617', 'hex');
  assert.equal(S.deriveKey(vecSecret, S.PREVIEW_AUTH_INFO).toString('hex'), '79398fa9cab8d019d7d3aa55b84f7872189c8673e55bc564d94368c4537bc1b2');
  assert.equal(S.deriveKey(vecSecret, S.PREVIEW_INFO).toString('hex'), '09312d91195fc782089bc140b00d010e5d27423959d2b3219c19920f79eb1a82');
  const reqEnv = S.encryptPreview(vecSecret, { op: 'file.preview', args: { path: 'preview-compare-r5-dark.png' } }, 'phone', iv2);
  assert.equal(reqEnv.ct, 'aBLrRaXh6Qu8PV+rQxCJO2HP89QTWEh7mVo5YB347Bgyc2NYNKHK7biuRDtCOrli1ow3GNr9wWYQlawPcss+kRgCW1xA/iAppPWjy/tCd7iATPs=');
  const hdr = S.previewAuthHeader(vecSecret, 'POST', S.PREVIEW_RPC_PATH, Buffer.from(JSON.stringify(reqEnv), 'utf8'), { ts: 1800000000, nonce: 'nonce_ABCDEFGHIJKLMNOP' });
  assert.equal(hdr, '1800000000.nonce_ABCDEFGHIJKLMNOP.f2f1a0d3468bbc00ce8ae7ed64f7f1eaa8edd88abb440f82b322d085e2737f30');
  const resEnv = S.encryptPreview(vecSecret, { nonce: 'nonce_ABCDEFGHIJKLMNOP', ok: true, result: { kind: 'text', path: 'E:\\work\\build_r5.py', name: 'build_r5.py', size: 12, truncated: false, line: 3, text: 'print("ok")\n' } }, 'pc', iv);
  assert.equal(resEnv.ct, 'rnuvl+uhkouQKHhlour0yZ7X9tU5Tb5hUOqVWnYmGH9GCJsMXX3CFnMDahPVHef7FUAuJGdBLNWejbq8FcG/rlUKguxFJ3HeKwk1iPqhNDeLuaNtapKHc7q7aMfJg2Tgp/ljYVs33YBMoP1144Qtnpw+/csYGIeZsayG9jtMQNL9Us3FoJ2dJzVGNeKJy6COJ6bsJBGRiyWc5nN4KH9eKw72NmQMyIXCq/8yjqiOoYVscKHm6BJXc4uV19rbvv0vPAwY1In+kA==');

  let on = false;
  const bridge = { call: async (op, args) => ({ ok: true, result: { kind: 'text', path: args.path, name: args.path, size: 2, truncated: false, line: 0, text: 'ok' } }), waitEvents: async () => ({ epoch: '1', seq: 0, reset: false, events: [] }) };
  await withServer({ getSecret: () => SECRET, buildPayload: payload, preview: () => (on ? bridge : null) }, async port => {
    const body = JSON.stringify(S.encryptPreview(SECRET, { op: 'file.preview', args: { path: 'a.py' } }, 'phone'));
    const mk = () => ({ method: 'POST', path: S.PREVIEW_RPC_PATH, body, headers: { 'x-harktabs-auth': S.previewAuthHeader(SECRET, 'POST', S.PREVIEW_RPC_PATH, body) } });
    assert.equal((await call(port, mk())).status, 403);
    on = true;
    const r = await call(port, mk());
    assert.equal(r.status, 200);
    assert.equal(S.decryptPreview(SECRET, r.body, 'pc').result.text, 'ok');
  });
});
