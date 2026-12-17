'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { simpleParser } = require('mailparser');
const { RegistrationStore, RegistrationRunner, RegistrationError, validateTemplate } = require('../registration-core');
const { verificationUrl, proofFromMail, RegistrationMailbox } = require('../registration-mail');
const { HarkRegistrationAdapter } = require('../registration-browser');
const { trustedFrame } = require('../registration-webmail');

const template = () => ({ name: '域名测试', emailPattern: 'hark{seq}@example.com', nicknamePattern: '小明{seq}', nextSeq: 1,
  birthday: '1995-03-20', password: 'Password-test-123', githubMcpEnabled: true, githubMcpToken: 'github_pat_PRIVATE_TEST', mailProvider: 'gmail',
  mailUser: 'inbox@gmail.com', mailPassword: 'MAIL_PRIVATE_TEST', mailFolder: 'INBOX', mailPort: 993, mailTimeoutSec: 30 });
function fixture() {
  const files = {}, key = randomBytes(32);
  const options = { read: (k, d) => files[k] ? structuredClone(files[k]) : d,
    write: (k, v) => { files[k] = structuredClone(v); }, encryptionAvailable: () => true,
    encrypt: text => { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, c.update(text), c.final(), c.getAuthTag()]).toString('base64'); },
    decrypt: text => { const b = Buffer.from(text, 'base64'), c = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12)); c.setAuthTag(b.subarray(-16)); return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString(); } };
  const store = new RegistrationStore(options); const id = store.saveTemplate(template(), 'data:image/png;base64,TEST');
  return { files, store, id, options };
}
test('template credentials and run snapshots are encrypted and absent from public views', () => {
  const f = fixture(); const run = f.store.reserve(f.id, 'test-account');
  const publicData = JSON.stringify(f.store.templates()) + JSON.stringify(f.files['registration.json']);
  const all = JSON.stringify(f.files);
  for (const secret of [template().password, template().githubMcpToken, template().mailPassword]) {
    assert.ok(!publicData.includes(secret)); assert.ok(!all.includes(secret));
  }
  f.store.saveTemplate({ id: f.id, password: 'ChangedPassword-123' });
  assert.equal(f.store.open('run:' + run.id).password, template().password);
  assert.equal(f.store.templates()[0].nextSeq, 2);
});
test('manual sequence edits preserve credentials but cannot bypass occupied email records', () => {
  const f = fixture(); f.store.reserve(f.id, 'a1');
  f.store.saveTemplate({ ...template(), id: f.id, password: '', githubMcpToken: '', mailPassword: '', nextSeq: 1 });
  assert.equal(f.store.open('template:' + f.id).password, template().password);
  assert.equal(f.store.templates()[0].nextSeq, 1);
  f.store.data.runs[0].status = 'abandoned';
  assert.throws(() => f.store.reserve(f.id, 'a2'), /已占用/);
});
test('registration blocks duplicates and unfinished runs without consuming another sequence', () => {
  const f = fixture(); const run = f.store.reserve(f.id, 'a1');
  assert.throws(() => f.store.reserve(f.id, 'a2'), /未完成/);
  assert.throws(() => f.store.deleteTemplate(f.id), /先完成/);
  run.status = 'abandoned'; f.store.save();
  const next = f.store.reserve(f.id, 'a2'); assert.equal(next.email, 'hark2@example.com');
  next.status = 'done';
  f.store.saveTemplate({ ...template(), id: f.id, emailPattern: 'hark1@example.com' });
  assert.throws(() => f.store.reserve(f.id, 'a3'), /已占用/);
});
test('disabled encryption never saves a credential', () => {
  const f = fixture(); f.store.encryptionAvailable = () => false;
  const before = JSON.stringify(f.files);
  assert.throws(() => f.store.saveTemplate(template(), 'data:image/png;base64,x'), /加密/);
  assert.equal(JSON.stringify(f.files), before);
});
test('validation rejects invalid dates, unknown variables, credentials in chat and missing avatar', () => {
  const p = { ...template(), avatar: 'data:image/png;base64,x' };
  assert.throws(() => validateTemplate({ birthday: '2000-02-31' }, p), /出生日期/);
  assert.throws(() => validateTemplate({ emailPattern: '{bad}@example.com' }, p), /未知变量/);
  assert.throws(() => validateTemplate({ secureRequest: '保存 ' + p.githubMcpToken }, p), /不能包含/);
  assert.throws(() => validateTemplate(template()), /头像/);
  assert.equal(validateTemplate({ mailProvider: '163' }, p).mailHost, 'imap.163.com');
});

const valid = 'https://hark.com/api/auth/magic-link/verify?token=PRIVATE&callbackURL=%2Fset-password';
test('verification links must be HTTPS on the exact auth endpoint, with same-origin callbacks', () => {
  assert.ok(verificationUrl(valid));
  assert.ok(verificationUrl(valid.replace('https://hark.com/api','https://auth.hark.com/api')));
  for (const bad of ['https://evil.test/api/auth/magic-link/verify?token=x',
    'https://hark.com.evil.test/api/auth/magic-link/verify?token=x',
    'http://hark.com/api/auth/magic-link/verify?token=x', 'https://hark.com/chat?token=x',
    'https://user:pass@hark.com/api/auth/magic-link/verify?token=x',
    valid + '&errorCallbackURL=https://evil.test', valid.replace('%2Fset-password', '%2F%2Fevil.test')]) assert.equal(verificationUrl(bad), null);
});
async function message({ to = 'hark1@example.com', from = 'Hark <login@hark.com>', body = valid, extra = '' } = {}) {
  return simpleParser(`From: ${from}\r\nTo: ${to}\r\n${extra}Subject: Verify Hark\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`);
}
test('MIME parsing decodes quoted-printable links and preserves forwarding recipient headers', async () => {
  const raw = 'From: login@hark.com\r\nTo: inbox@gmail.com\r\nX-Original-To: hark1@example.com\r\nSubject: Verify\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<a href=3D"https://hark.com/api/auth/magic-link/verify?token=3Dabc&amp;callbackURL=3D%2Fset-password">Verify</a>';
  const proof = proofFromMail(await simpleParser(raw), 'hark1@example.com', 'link');
  assert.equal(new URL(proof.url).searchParams.get('token'), 'abc');
});
test('mail matching rejects wrong recipient, spoofed sender, body-only recipient and ambiguous links', async () => {
  assert.equal(proofFromMail(await message({ to: 'hark2@example.com' }), 'hark1@example.com', 'link'), null);
  assert.equal(proofFromMail(await message({ from: 'Hark <fake@evil.test>' }), 'hark1@example.com', 'link'), null);
  assert.equal(proofFromMail(await message({ to: 'inbox@gmail.com', body: 'hark1@example.com ' + valid }), 'hark1@example.com', 'link'), null);
  assert.equal(proofFromMail(await message({ body: valid + '\n' + valid.replace('PRIVATE', 'OTHER') }), 'hark1@example.com', 'link'), null);
});
test('OTP is accepted only from matched Hark mail and with an unambiguous six-digit code', async () => {
  assert.equal(proofFromMail(await message({ body: 'Your code is 123456' }), 'hark1@example.com', 'code').code, '123456');
  assert.equal(proofFromMail(await message({ body: '123456 or 654321' }), 'hark1@example.com', 'code'), null);
});
test('IMAP is read-only, bounded and ignores old UIDs, old dates and oversized messages', async () => {
  const calls = [], source = Buffer.from(`From: login@hark.com\r\nTo: hark1@example.com\r\nSubject: Hark\r\n\r\n${valid}`);
  class Client extends EventEmitter {
    constructor(options) { super(); this.options = options; this.mailbox = { uidNext: 10, uidValidity: 100n }; calls.push(options); }
    async connect() {}
    async getMailboxLock(folder, opts) { assert.equal(folder, 'INBOX'); assert.equal(opts.readOnly, true); return { release() {} }; }
    async search() { return [9, 10, 11, 12, 13]; }
    async fetchOne(uid, query) {
      calls.push({ uid, query });
      if (query.source) return { source };
      return { size: uid === '13' ? 600000 : 200, internalDate: new Date(uid === '12' ? 1 : Date.now()),
        envelope: { from: [{ address: uid === '11' ? 'fake@evil.test' : 'login@hark.com' }] } };
    }
    close() {}
  }
  const m = new RegistrationMailbox({ ...template(), mailHost: 'imap.gmail.com' }, new AbortController().signal, { Client });
  await m.connect(); const baseline = await m.baseline();
  const proof = await m.poll({ email: 'hark1@example.com', baseline, since: Date.now() - 1000, kind: 'link' });
  assert.equal(proof.url, valid); assert.equal(calls[0].logger, false); assert.equal(calls[0].secure, true);
  assert.deepEqual(calls.filter(c => c.query?.source).map(c => c.uid), ['10']);
  m.client.mailbox.uidValidity = 101n;
  await assert.rejects(m.poll({ email: 'hark1@example.com', baseline, since: 0 }), /索引/);
  await m.close();
});

function runnerFixture() {
  const f = fixture(), calls = [], accounts = new Set(); let rejectAvatar = false, rejectToken = false;
  const adapter = { register: async () => { calls.push('register'); return 'link'; }, verify: async () => calls.push('verify'),
    password: async () => calls.push('password'), assertIdentity: async () => {}, nickname: async () => calls.push('nickname'),
    avatar: async () => { calls.push('avatar'); if (rejectAvatar) throw new RegistrationError('avatar', '头像未确认'); },
    saveGithubToken: async () => { calls.push('token'); if (rejectToken) throw new RegistrationError('token', 'token 未确认'); },
    finish: async () => calls.push('finish') };
  const mailbox = { connect: async () => calls.push('connect'), baseline: async () => ({ uidNext: 20, uidValidity: '1' }),
    waitForProof: async () => ({ kind: 'link', url: valid }), close: async () => calls.push('close') };
  const runner = new RegistrationRunner({ store: f.store, adapterFor: () => adapter, mailboxFor: () => mailbox,
    createAccount: r => accounts.add(r.accountId) });
  return { ...f, runner, calls, accounts, adapter, mailbox, rejectAvatar: v => { rejectAvatar = v; }, rejectToken: v => { rejectToken = v; } };
}
test('one click runs all phases and only reports completion after all confirmations', async () => {
  const f = runnerFixture(), r = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(r.status, 'done'); assert.deepEqual(f.calls, ['connect', 'register', 'close', 'verify', 'password', 'nickname', 'avatar', 'token', 'finish']);
  assert.deepEqual(r.checks, { verificationOpened: true, emailVerified: true, login: true, nickname: true, avatar: true, githubTokenSaved: true });
  assert.equal(f.accounts.size, 1); assert.equal(f.store.secrets['run:' + r.id], undefined);
});
test('resuming a failed avatar uses original account, snapshot and skips already completed registration', async () => {
  const f = runnerFixture(); f.rejectAvatar(true); const r = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(r.status, 'needs_input'); assert.equal(r.checks.githubTokenSaved, undefined);
  const baseline = structuredClone(r.mailBaseline); f.calls.length = 0; f.rejectAvatar(false);
  f.adapter.prepareVerification = async () => { f.calls.push('reopen'); };
  f.runner.resume(r.id); await f.runner.active.promise;
  assert.deepEqual(f.calls, ['reopen', 'avatar', 'token', 'finish']); assert.equal(f.accounts.size, 1);
  assert.deepEqual(r.mailBaseline, baseline); assert.equal(f.store.templates()[0].nextSeq, 2);
});
test('a token failure is never reported as completion', async () => {
  const f = runnerFixture(); f.rejectToken(true); const r = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(r.status, 'needs_input'); assert.equal(r.checks.githubTokenSaved, undefined); assert.ok(!f.calls.includes('finish'));
});
test('stop interrupts before any subsequent stage and preserves original run', async () => {
  const f = runnerFixture(); let release;
  f.mailbox.connect = () => new Promise(resolve => { release = resolve; });
  const r = f.runner.start(f.id); f.runner.stop(r.id); release(); await f.runner.active.promise;
  assert.equal(r.status, 'stopped'); assert.ok(!f.calls.includes('register')); assert.equal(f.store.data.runs.length, 1);
});
test('unexpected errors are sanitized, and restart marks an unfinished run interrupted', async () => {
  const f = runnerFixture(); f.adapter.avatar = async () => { throw Error('PRIVATE_PASSWORD_IN_ERROR'); };
  const r = f.runner.start(f.id); await f.runner.active.promise;
  assert.ok(!JSON.stringify(f.store.data).includes('PRIVATE_PASSWORD_IN_ERROR'));
  r.status = 'running'; f.store.save(); const restored = new RegistrationStore(f.options);
  assert.equal(restored.data.runs[0].status, 'interrupted');
});
test('browser automation rejects identity and origin mismatches before writing secrets', async () => {
  const controller = new AbortController(); let executed = 0;
  const wc = { isDestroyed: () => false, getURL: () => 'https://evil.test/', mainFrame: { url: 'https://evil.test/', executeJavaScript: () => { executed++; } } };
  const adapter = new HarkRegistrationAdapter({ run: { email: 'hark1@example.com' }, signal: controller.signal, getContents: () => wc });
  await assert.rejects(adapter.js('fill-password', { password: 'private' }), /不是已确认/); assert.equal(executed, 0);
  wc.getURL = () => 'https://hark.com/chat'; wc.executeJavaScript = async () => ({ user: { email: 'wrong@example.com' } });
  await assert.rejects(adapter.assertIdentity(), /不一致/);
  await assert.rejects(adapter.password('must-not-fill', { checks: {}, checkpoint() {} }), /不一致/);
});
test('163 missing UIDNEXT takes an existing-UID snapshot and supports legacy failed baselines', async () => {
  const queries = [];
  class Client extends EventEmitter {
    constructor() { super(); this.mailbox = { uidValidity: 10n }; }
    async connect() {}
    async getMailboxLock() { return { release() {} }; }
    async search(query) { queries.push(query); return query.all ? [5,9,12] : []; }
    close() {}
  }
  const m = new RegistrationMailbox({ ...template(), mailHost: 'imap.gmail.com' }, new AbortController().signal, { Client });
  await m.connect(); assert.deepEqual(await m.baseline(), { uidNext: 13, uidValidity: '10' });
  assert.equal(await m.poll({ email: 'hark1@example.com', baseline: { uidValidity: '10' }, since: Date.now(), kind: 'link' }), null);
  assert.ok(queries[1].since instanceof Date); assert.ok(!JSON.stringify(queries).includes('undefined:*')); await m.close();
});
test('batch completes sequentially, increments sequence and releases completed snapshots', async () => {
  const f = runnerFixture(); f.runner.startBatch(f.id, 3);
  for (let i = 0; i < 8 && f.runner.active; i++) await f.runner.active.promise;
  assert.equal(f.store.data.batch.status, 'done'); assert.equal(f.store.data.batch.runIds.length, 3);
  assert.deepEqual(f.store.data.runs.map(r => r.email), ['hark1@example.com','hark2@example.com','hark3@example.com']);
  assert.equal(f.store.templates()[0].nextSeq, 4); assert.equal(f.accounts.size, 3);
});
test('batch failure pauses before allocating more emails; resume completes the same account first', async () => {
  const f = runnerFixture(); f.rejectAvatar(true); f.runner.startBatch(f.id, 3); await f.runner.active.promise;
  assert.equal(f.store.data.batch.status, 'paused'); assert.equal(f.store.data.runs.length, 1); assert.equal(f.store.templates()[0].nextSeq, 2);
  f.rejectAvatar(false); f.runner.resumeBatch();
  for (let i = 0; i < 8 && f.runner.active; i++) await f.runner.active.promise;
  assert.equal(f.store.data.batch.status, 'done'); assert.equal(f.accounts.size, 3); assert.equal(f.calls.filter(c => c === 'register').length, 3);
});
test('user release restores the previous sequence and reuses its partition, including legacy records', async () => {
  const f = runnerFixture(); const r = f.store.reserve(f.id, 'original-partition'); r.status = 'abandoned'; delete r.seq;
  f.store.save(); f.runner.releaseEmail(r.id);
  assert.equal(f.store.templates()[0].nextSeq, 1); assert.equal(r.status, 'released');
  const replacement = f.store.reserve(f.id, 'must-not-create-extra-partition');
  assert.equal(replacement.accountId, 'original-partition'); assert.equal(replacement.reusedFrom, r.id); assert.equal(replacement.email, r.email);
  replacement.status = 'needs_input'; replacement.checks.passwordSubmitted = true;
  assert.throws(() => f.runner.releaseEmail(replacement.id), /设置过密码/);
});
test('resume adopts corrected receive settings while preserving original registration password', async () => {
  const f = runnerFixture(); f.rejectAvatar(true); const r = f.runner.start(f.id); await f.runner.active.promise;
  f.store.saveTemplate({ id: f.id, mailMode: 'webmail', webmailAccountId: 'mail-1', mailFolder: 'fixed-folder', password: 'ChangedPassword-456' });
  f.runner.resume(r.id);
  const snapshot = f.store.open('run:' + r.id);
  assert.equal(snapshot.mailFolder, 'fixed-folder'); assert.equal(snapshot.mailMode, 'webmail'); assert.equal(snapshot.password, template().password);
  await f.runner.active.promise;
});
test('mail verification link supplied from the embedded page continues without clipboard or IMAP', async () => {
  const f = runnerFixture();
  f.mailbox.waitForProof = () => new Promise(() => {});
  const r = f.runner.start(f.id);
  for (let i = 0; i < 10 && r.phase !== 'mail'; i++) await Promise.resolve();
  assert.equal(r.phase, 'mail');
  assert.equal(f.runner.offerProof({ kind: 'link', url: valid }), true);
  await f.runner.active.promise; assert.equal(r.status, 'done'); assert.ok(f.calls.includes('verify'));
});
test('webmail permits only the selected provider and its inherited about:blank email frames', () => {
  const root = { url: 'https://mail.163.com/js6/main.jsp' };
  assert.equal(trustedFrame(root, '163'), true);
  assert.equal(trustedFrame({ url: 'about:blank', parent: root }, '163'), true);
  assert.equal(trustedFrame({ url: 'https://evil.test', parent: root }, '163'), false);
  assert.equal(trustedFrame({ url: 'https://mail.163.com.evil.test/' }, '163'), false);
  assert.equal(trustedFrame(root, 'gmail'), false);
});

test('transient IMAP disconnect reconnects without changing the original new-mail baseline', async () => {
  let connections = 0, fetches = 0, snapshots = 0;
  const source = Buffer.from(`From: login@hark.com\r\nTo: hark1@example.com\r\nSubject: Hark\r\n\r\n${valid}`);
  class Client extends EventEmitter {
    constructor() { super(); this.mailbox = { uidNext: 10, uidValidity: 100n }; }
    async connect() { connections++; }
    async getMailboxLock() { snapshots++; return { release() {} }; }
    async search(query) { assert.equal(query.uid, '10:*'); return [10]; }
    async fetchOne(uid, query) {
      if (++fetches === 1) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      return query.source ? { source } : { size: 200, internalDate: new Date(), envelope: { from: [{ address: 'login@hark.com' }] } };
    }
    close() {}
  }
  const m = new RegistrationMailbox(template(), new AbortController().signal, { Client, sleep: async () => {} });
  await m.connect(); const baseline = await m.baseline();
  const proof = await m.waitForProof({ email: 'hark1@example.com', baseline, since: Date.now() - 1000, timeoutSec: 5, kind: 'link' });
  assert.equal(proof.url, valid); assert.equal(connections, 2); assert.equal(snapshots, 3); assert.equal(baseline.uidNext, 10);
  await m.close();
});
test('a stalled IMAP lock has a bounded recovery limit and authentication errors are not retried', async () => {
  let connections = 0;
  class Client extends EventEmitter {
    async connect() { connections++; }
    getMailboxLock() { return new Promise(() => {}); }
    close() {}
  }
  const m = new RegistrationMailbox(template(), new AbortController().signal, { Client, operationTimeoutMs: 5, sleep: async () => {} });
  await m.connect(); await assert.rejects(m.baseline(), e => e.code === 'mail_folder'); assert.equal(connections, 3); await m.close();
  connections = 0;
  class Rejected extends Client { async connect() { connections++; throw Object.assign(new Error('denied'), { authenticationFailed: true }); } }
  const denied = new RegistrationMailbox(template(), new AbortController().signal, { Client: Rejected, sleep: async () => {} });
  await assert.rejects(denied.connect(), e => e.code === 'mail_auth'); assert.equal(connections, 1); await denied.close();
});
test('a verified email checkpoint resumes password setup without rereading or reusing the one-time link', async () => {
  const f = runnerFixture();
  f.adapter.password = async () => { throw new RegistrationError('password', '暂未确认'); };
  const r = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(r.checks.emailVerified, true); assert.equal(r.checks.login, undefined);
  f.calls.length = 0; f.adapter.password = async () => f.calls.push('password');
  f.runner.resume(r.id); await f.runner.active.promise;
  assert.equal(r.status, 'done'); assert.deepEqual(f.calls, ['password','nickname','avatar','token','finish']);
});
test('a link offered while the registration page is transitioning is queued for the same account', async () => {
  const f = runnerFixture(); let release;
  f.adapter.register = () => new Promise(resolve => { release = resolve; });
  f.mailbox.waitForProof = () => new Promise(() => {});
  const r = f.runner.start(f.id);
  for (let i = 0; i < 30 && !release; i++) await Promise.resolve();
  assert.equal(r.phase, 'register'); assert.equal(f.runner.offerProof({ kind: 'link', url: valid }), true);
  release('link'); await f.runner.active.promise;
  assert.equal(r.status, 'done'); assert.equal(f.accounts.size, 1); assert.equal(f.calls.filter(c => c === 'verify').length, 1);
});
test('browser timeout and stop interrupt an operation that never resolves', async () => {
  const signal = new AbortController();
  const adapter = new HarkRegistrationAdapter({ signal: signal.signal });
  await assert.rejects(adapter.bounded(() => new Promise(() => {}), 5), e => e.code === 'page_timeout');
  const pending = adapter.bounded(() => new Promise(() => {}), 10000); signal.abort();
  await assert.rejects(pending, e => e.name === 'AbortError');
});
test('eight consecutive accounts recover IMAP resets without skipping or reusing an email', async () => {
  const f = runnerFixture(); let reconnects = 0, verified = 0;
  f.runner.mailboxFor = (p, signal) => {
    let failRead = true;
    const url = valid.replace('PRIVATE', 'fixture-' + p.nextSeq);
    const source = Buffer.from(`From: login@hark.com\r\nTo: hark${p.nextSeq}@example.com\r\nSubject: Hark\r\n\r\n${url}`);
    class Client extends EventEmitter {
      constructor() { super(); this.mailbox = { uidNext: 10, uidValidity: 100n }; }
      async connect() { reconnects++; }
      async getMailboxLock() { return { release() {} }; }
      async search() { return [10]; }
      async fetchOne(uid, query) {
        if (failRead) { failRead = false; throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); }
        return query.source ? { source } : { size: 200, internalDate: new Date(), envelope: { from: [{ address: 'login@hark.com' }] } };
      }
      close() {}
    }
    return new RegistrationMailbox(p, signal, { Client, sleep: async () => {} });
  };
  f.adapter.verify = async () => { verified++; };
  f.runner.startBatch(f.id, 8);
  for (let i = 0; i < 12 && f.runner.active; i++) await f.runner.active.promise;
  assert.equal(f.store.data.batch.status, 'done'); assert.equal(f.accounts.size, 8);
  assert.equal(verified, 8); assert.equal(reconnects, 16); assert.equal(f.store.templates()[0].nextSeq, 9);
  assert.equal(new Set(f.store.data.runs.map(r => r.email)).size, 8);
  assert.ok(f.store.data.runs.every(r => r.status === 'done' && r.checks.emailVerified));
});
test('a timed out link redirect recovers the existing session before reconnecting to mail', async () => {
  const f = runnerFixture();
  f.adapter.verify = async () => { throw new RegistrationError('page_timeout', 'redirect timeout'); };
  const r = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(r.phase, 'verify'); assert.equal(r.checks.verificationOpened, true);
  f.adapter.emailVerified = async () => true; f.calls.length = 0;
  f.runner.resume(r.id); await f.runner.active.promise;
  assert.equal(r.status, 'done'); assert.deepEqual(f.calls, ['password','nickname','avatar','token','finish']);
});
test('closing the losing mail reader cancels its fetch and cannot reconnect during the next account', async () => {
  let connections = 0, release;
  class Client extends EventEmitter {
    constructor() { super(); this.mailbox = { uidNext: 10, uidValidity: 1n }; }
    async connect() { connections++; }
    async getMailboxLock() { return { release() {} }; }
    async search() { return [10]; }
    fetchOne() { return new Promise((_, reject) => { release = () => reject(Object.assign(new Error('closed'), { code: 'NoConnection' })); }); }
    close() { release?.(); }
  }
  const m = new RegistrationMailbox(template(), new AbortController().signal, { Client, sleep: async () => {} });
  await m.connect(); const baseline = await m.baseline();
  const pending = m.waitForProof({ email: 'hark1@example.com', baseline, since: Date.now(), timeoutSec: 5, kind: 'link' });
  const cancelled = assert.rejects(pending, e => e.name === 'AbortError');
  for (let i = 0; i < 20 && !release; i++) await Promise.resolve();
  assert.ok(release); await m.close(); await cancelled;
  assert.equal(connections, 1); assert.equal(m.closed, true);
});

test('GitHub token saving is optional and a legacy saved token does not silently opt in', async () => {
  const f = runnerFixture();
  const p = f.store.open('template:' + f.id);
  delete p.githubMcpEnabled; delete p.githubMcpToken; p.githubToken = 'github_pat_OLD_LEGACY';
  f.store.seal('template:' + f.id, p);
  const run = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(run.status, 'done'); assert.ok(!f.calls.includes('token'));
  assert.equal(run.checks.githubTokenSaved, undefined);
  assert.equal(f.store.templates()[0].githubMcpEnabled, false);
  assert.equal(f.store.templates()[0].githubMcpTokenSet, false);
  assert.throws(() => validateTemplate({ githubMcpEnabled: true }, p), /token/i);
});

test('saving the GitHub token completes registration without requesting or waiting for an MCP connection', async () => {
  const f = runnerFixture();
  f.adapter.saveGithubToken = async (_p, { checkpoint }) => { f.calls.push('save-token'); checkpoint('tokenSaveConfirmed'); };
  const run = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(run.status, 'done');
  assert.equal(run.checks.githubTokenSaved, true); assert.equal(run.checks.tokenSaveConfirmed, true);
  assert.equal(run.checks.githubMcp, undefined); assert.equal(run.checks.githubMcpConnected, undefined);
  assert.match(run.message, /保存 GitHub token/); assert.ok(!run.message.includes('连接'));
  assert.equal(f.calls.filter(c => c === 'save-token').length, 1);
  assert.equal(f.store.secrets['run:' + run.id], undefined);
});

test('an older run paused after token save resumes the same account and completes without old MCP follow-ups', async () => {
  const f = runnerFixture(); f.rejectToken(true);
  const run = f.runner.start(f.id); await f.runner.active.promise;
  assert.equal(run.status, 'needs_input'); const accountId = run.accountId;
  run.phase = 'github_mcp'; run.checks.tokenSaveConfirmed = true; run.checks.mcpFinishDispatchConfirmed = true;
  f.calls.length = 0;
  f.adapter.saveGithubToken = async (p, { checks }) => {
    assert.equal(checks.tokenSaveConfirmed, true); assert.equal(p.githubMcpToken, template().githubMcpToken);
    f.calls.push('verify-saved-token');
  };
  f.runner.resume(run.id); await f.runner.active.promise;
  assert.equal(run.status, 'done'); assert.equal(run.accountId, accountId); assert.equal(f.accounts.size, 1);
  assert.deepEqual(f.calls, ['verify-saved-token', 'finish']); assert.equal(run.checks.githubTokenSaved, true);
  assert.equal(f.store.templates()[0].nextSeq, 2);
});

test('new mailbox also searches by date so a verification mail below the stale UIDNEXT is still found', async () => {
  const source = Buffer.from(`From: login@hark.com\r\nTo: hark1@example.com\r\nSubject: Hark\r\n\r\n${valid}`);
  class Client extends EventEmitter {
    constructor() { super(); this.mailbox = { uidNext: 10, uidValidity: 100n }; }
    async connect() {}
    async getMailboxLock() { return { release() {} }; }
    async search(q) { return q.uid ? [9] : [7, 8]; }
    async fetchOne(uid, query) {
      if (query.source) return uid === '8' ? { source } : null;
      return { size: 200, internalDate: new Date(Date.now() - 5 * 60 * 1000), envelope: { from: [{ address: 'login@hark.com' }] } };
    }
    close() {}
  }
  const m = new RegistrationMailbox(template(), new AbortController().signal, { Client });
  await m.connect(); const baseline = await m.baseline();
  // 电脑时钟快了几分钟：邮件时间早于任务开始，仍在宽限内
  assert.equal(await m.poll({ email: 'hark1@example.com', baseline, since: Date.now(), kind: 'link' }), null);
  const proof = await m.poll({ email: 'hark1@example.com', baseline, since: Date.now(), kind: 'link', dateFallback: true });
  assert.equal(proof.url, valid); assert.equal(m.harkMails >= 1, true);
  await m.close();
});

test('Cloudflare checkbox is clicked with real input events, and stops after repeated failures', async () => {
  const events = [];
  const wc = { isDestroyed: () => false, getZoomFactor: () => 1,
    mainFrame: { url: 'https://hark.com/login', framesInSubtree: [{ url: 'https://hark.com/login' }, { url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x' }],
      executeJavaScript: async () => ({ x: 100, y: 200, w: 300, h: 65 }) },
    sendInputEvent: e => events.push(e) };
  const a = new HarkRegistrationAdapter({ run: { email: 'hark1@example.com' }, signal: new AbortController().signal, getContents: () => wc, openAccount() {} });
  assert.equal(await a.cloudflare(), true);
  const down = events.find(e => e.type === 'mouseDown');
  assert.ok(down && down.x >= 125 && down.x <= 135 && down.y >= 229 && down.y <= 235);
  assert.equal(await a.cloudflare(), true); assert.equal(events.filter(e => e.type === 'mouseDown').length, 1); // 7 秒内不重复点
  a.cfTries = 4; a.cfNext = 0;
  await assert.rejects(a.cloudflare(), /Cloudflare/);
  wc.mainFrame.framesInSubtree = [{ url: 'https://hark.com/login' }];
  assert.equal(await a.cloudflare(), false);
});
