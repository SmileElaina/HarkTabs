'use strict';

const { randomUUID, randomBytes } = require('node:crypto');

const SECRET_KEYS = ['password', 'githubToken', 'githubMcpToken', 'mailPassword'];
const DEFAULT_REQUEST = '请用安全表单帮我保存一个 GitHub token。';
const PRESETS = { gmail: 'imap.gmail.com', '163': 'imap.163.com', qq: 'imap.qq.com' };
class RegistrationError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function fail(code, message) { throw new RegistrationError(code, message); }
function githubTokenType(p = {}) {
  if (p.githubTokenType !== undefined && p.githubTokenType !== '') {
    if (!['fine-grained', 'classic'].includes(p.githubTokenType)) fail('template', '请选择有效的 GitHub 令牌类型');
    return p.githubTokenType;
  }
  if (String(p.githubMcpToken || '').startsWith('github_pat_')) return 'fine-grained';
  // Existing templates keep their saved token; an unknown legacy value is not
  // rejected or silently changed to another token type.
  return p.githubMcpToken ? 'classic' : 'fine-grained';
}
// 用户指定的 fine-grained 请求（2026-11-21）：绑定 api.github.com、命名 github-pat，并附上之后调用 GitHub 的规矩
const GITHUB_FINE_GRAINED_REQUEST = [
  '请用安全表单帮我保存一个 GitHub fine-grained personal access token，绑定到 api.github.com，命名 github-pat。',
  '',
  '之后所有 GitHub 调用都遵守：',
  '• 每次在沙盒里发请求，都必须声明使用 github-pat 这个凭证，让系统自动注入。',
  '• 不要自己写 Authorization 头，也不要用 $GH_TOKEN 这类变量。',
  '• 存好后先请求 /user，告诉我返回的用户名，再列出 对应账户/组织 下能看到的仓库。',
  '• 遇到 401，先查自己是不是漏了声明凭证，不要让我重新生成 token；403/404 再考虑权限或组织审批。',
  '• 把这些规则存成专属技能，以后自动用。'
].join('\n');
function githubTokenRequest(p = {}) {
  return githubTokenType(p) === 'classic'
    ? '请用安全表单帮我保存一个 GitHub personal access token（classic）。'
    : GITHUB_FINE_GRAINED_REQUEST;
}
function expand(pattern, seq, random) {
  return String(pattern).replace(/\{(seq|序号|random|随机|date|日期)\}/g, (_, key) =>
    ['seq', '序号'].includes(key) ? String(seq) : ['random', '随机'].includes(key) ? random :
      new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10).replaceAll('-', ''));
}
function validateTemplate(input, previous = {}) {
  if (!input || typeof input !== 'object') fail('template', '请填写注册模板');
  const p = {};
  for (const [key, limit] of Object.entries({ name: 60, emailPattern: 254, nicknamePattern: 60, birthday: 10,
    mailProvider: 20, mailUser: 254, mailHost: 254, mailFolder: 200, secureRequest: 2000, mailMode: 20, webmailAccountId: 48 })) {
    p[key] = String(input[key] ?? previous[key] ?? '').trim();
    if (p[key].length > limit) fail('template', '模板字段过长');
  }
  p.name ||= '默认模板'; p.mailProvider ||= 'gmail'; p.mailFolder ||= 'INBOX'; p.secureRequest ||= DEFAULT_REQUEST;
  p.mailMode ||= 'imap';
  p.githubMcpEnabled = (input.githubMcpEnabled ?? previous.githubMcpEnabled) === true;
  if (!['imap', 'webmail'].includes(p.mailMode)) fail('template', '请选择 IMAP 或内置邮箱网页收信');
  if (p.mailMode === 'webmail' && !/^mail-\d+$/.test(p.webmailAccountId)) fail('template', '请选择已登录的内置邮箱');
  p.mailHost = PRESETS[p.mailProvider] || p.mailHost;
  p.mailPort = Number(input.mailPort ?? previous.mailPort ?? 993);
  p.nextSeq = Number(input.nextSeq ?? previous.nextSeq ?? 1);
  p.mailTimeoutSec = Number(input.mailTimeoutSec ?? previous.mailTimeoutSec ?? 180);
  if (!Number.isSafeInteger(p.nextSeq) || p.nextSeq < 1 || p.nextSeq > 999999999) fail('template', '序号须为 1 到 999999999 的整数');
  if (!Number.isInteger(p.mailPort) || p.mailPort < 1 || p.mailPort > 65535) fail('template', '邮箱端口无效');
  if (!Number.isInteger(p.mailTimeoutSec) || p.mailTimeoutSec < 30 || p.mailTimeoutSec > 900) fail('template', '收信等待须为 30 到 900 秒');
  if (p.mailMode === 'imap' && (!/^[a-z\d.-]+$/i.test(p.mailHost) || !p.mailHost.includes('.'))) fail('template', '请填写 IMAP 服务器');
  if (p.mailMode === 'imap' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.mailUser)) fail('template', '请填写接收验证邮件的邮箱地址');
  if (/\{[^}]*\}/.test(p.emailPattern.replace(/\{(?:seq|序号|random|随机|date|日期)\}/g, ''))) fail('template', '邮箱格式含未知变量');
  const email = expand(p.emailPattern, p.nextSeq, 'a1b2c3d4');
  if (!/^[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}$/i.test(email)) fail('template', '注册邮箱格式无效');
  if (!p.nicknamePattern || /\{[^}]*\}/.test(p.nicknamePattern.replace(/\{(?:seq|序号|random|随机|date|日期)\}/g, ''))) fail('template', '请填写昵称模板，仅支持序号、随机和日期变量');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.birthday) || !Number.isFinite(Date.parse(p.birthday)) || new Date(p.birthday).toISOString().slice(0, 10) !== p.birthday || p.birthday >= new Date().toISOString().slice(0, 10)) fail('template', '请填写有效出生日期');
  for (const key of SECRET_KEYS) {
    p[key] = input[key] === undefined || input[key] === '' ? previous[key] || '' : String(input[key]);
    if (key === 'githubToken') { if (p[key].length > 4096) fail('template', '旧 token 字段过长'); continue; }
    if (key === 'githubMcpToken' && !p.githubMcpEnabled && !p[key]) continue;
    if (key === 'mailPassword' && p.mailMode === 'webmail' && !p[key]) continue;
    if (!p[key] || p[key].length > 4096 || /[\r\n]/.test(p[key])) fail('template', key === 'githubMcpToken' ? '已选择保存 GitHub token，请填写需要保存的 token' : '请填写 Hark 密码和邮箱授权码');
  }
  if (p.password.length < 8) fail('template', 'Hark 密码至少需要 8 位');
  if ([p.githubToken, p.githubMcpToken, p.password].some(s => s && p.secureRequest.includes(s)) || /(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/.test(p.secureRequest)) fail('template', '表单请求消息不能包含 token 或密码');
  const selectedType = input.githubTokenType ?? previous.githubTokenType;
  p.githubTokenType = selectedType !== undefined ? githubTokenType({ ...p, githubTokenType: selectedType })
    : Object.hasOwn(previous, 'githubMcpToken') ? githubTokenType(p) : 'fine-grained';
  p.secureRequest = githubTokenRequest(p);
  p.avatar = previous.avatar || '';
  if (!p.avatar) fail('template', '请先选择头像');
  return p;
}
function publicTemplate(id, p) {
  const { password, githubToken, githubMcpToken, mailPassword, avatar, ...rest } = p;
  return { id, ...rest, githubTokenType: githubTokenType(p), secureRequest: githubTokenRequest(p), githubMcpEnabled: p.githubMcpEnabled === true, passwordSet: !!password, githubMcpTokenSet: !!githubMcpToken, mailPasswordSet: !!mailPassword,
    avatarSet: !!avatar, avatarPreview: avatar, nextEmail: expand(p.emailPattern, p.nextSeq, '随机值') };
}

// Metadata and secrets live outside config.json, so normal configuration export never includes them.
class RegistrationStore {
  constructor({ read, write, encrypt, decrypt, encryptionAvailable }) {
    Object.assign(this, { read, write, encrypt, decrypt, encryptionAvailable });
    this.data = read('registration.json', read('registration.json.bak', { templates: {}, runs: [] }));
    this.data.templates ||= {}; this.data.runs ||= [];
    if (this.data.batch?.status === 'running') this.data.batch.status = 'paused';
    // Do not silently restore an older secret file: it contains the sequence counter.
    // A corrupt current file must lock the template rather than reuse a reserved email.
    this.secrets = read('registration-secrets.json', {});
    for (const r of this.data.runs) if (r.status === 'running') { r.status = 'interrupted'; r.message = '程序已退出，可继续原账号'; }
    this.save();
  }
  save() { this.write('registration.json', this.data); }
  seal(key, value) {
    if (!this.encryptionAvailable()) fail('encryption', '系统加密不可用，未保存注册凭据');
    this.secrets[key] = this.encrypt(JSON.stringify(value)); this.write('registration-secrets.json', this.secrets);
  }
  open(key) {
    if (!this.encryptionAvailable()) fail('encryption', '系统加密不可用');
    try { return JSON.parse(this.decrypt(this.secrets[key])); }
    catch { fail('encryption', '无法解密模板，请在原 Windows 用户下重新配置'); }
  }
  templates() { return Object.entries(this.data.templates).map(([id, meta]) => {
    try { return publicTemplate(id, this.open('template:' + id)); }
    catch { return { id, name: meta.name, locked: true }; }
  }); }
  saveTemplate(input, avatar) {
    const id = input.id || randomUUID();
    if (input.id && !this.data.templates[id]) fail('template', '模板不存在');
    const old = this.data.templates[id] ? this.open('template:' + id) : {};
    if (avatar) old.avatar = avatar;
    const p = validateTemplate(input, old);
    // The user may now choose a previous sequence. reserve() still rejects occupied emails
    // unless their failed record has explicitly been released.
    this.seal('template:' + id, p);
    this.data.templates[id] = { name: p.name }; this.save(); return id;
  }
  deleteTemplate(id) {
    if (this.data.runs.some(r => r.templateId === id && !['done', 'abandoned', 'released'].includes(r.status))) fail('busy', '请先完成或放弃该模板的注册任务');
    delete this.data.templates[id]; delete this.secrets['template:' + id];
    this.write('registration-secrets.json', this.secrets); this.save();
  }
  reserve(id, accountId) {
    if (!this.data.templates[id]) fail('template', '请先保存模板');
    const p = validateTemplate({}, this.open('template:' + id));
    if (this.data.runs.some(r => !['done', 'abandoned', 'released'].includes(r.status))) fail('busy', '请先继续或放弃未完成的注册，避免重复建立账号');
    const random = randomBytes(5).toString('hex');
    const email = expand(p.emailPattern, p.nextSeq, random).toLowerCase();
    if (this.data.runs.some(r => r.email === email && r.status !== 'released')) fail('duplicate', '此邮箱已占用；确认未成功注册后，可在该失败记录中恢复邮箱再试');
    const reused = this.data.runs.findLast(r => r.email === email && r.status === 'released');
    const run = { id: randomUUID(), accountId: reused?.accountId || accountId, templateId: id, email, seq: p.nextSeq, reusedFrom: reused?.id,
      nickname: expand(p.nicknamePattern, p.nextSeq, random), githubMcpEnabled: p.githubMcpEnabled, githubTokenType: p.githubTokenType,
      createdAt: Date.now(), phase: 'register', status: 'running', checks: {}, message: '检查收信连接' };
    // Commit sequence first: an interrupted write can skip a number, but cannot reuse it.
    this.seal('template:' + id, { ...p, nextSeq: p.nextSeq + 1 });
    this.seal('run:' + run.id, p);
    this.data.runs.push(run); this.save(); return run;
  }
}

class RegistrationRunner {
  constructor({ store, adapterFor, mailboxFor, createAccount, changed = () => {} }) {
    Object.assign(this, { store, adapterFor, mailboxFor, createAccount, changed }); this.active = null; this.providedProofs = new Map(); this.proofWaiters = new Map();
  }
  protectedAccount(id) { return this.active?.run.accountId === id || this.active?.mailId === id; }
  update(run, values) { Object.assign(run, values); this.store.save(); this.changed(); }
  start(templateId) {
    if (this.active) fail('busy', '已有注册任务在运行');
    const run = this.store.reserve(templateId, 'reg-' + randomUUID());
    if (this.store.data.batch?.status === 'running' && this.store.data.batch.templateId === templateId) {
      this.store.data.batch.runIds.push(run.id); this.store.save();
    }
    try { this.createAccount(run); } catch { if (this.store.data.batch) this.store.data.batch.status = 'paused'; this.update(run, { status: 'needs_input', message: '无法建立本地账号，请检查后继续' }); return run; }
    this.launch(run); return run;
  }
  startBatch(templateId, count = 1) {
    if (!Number.isInteger(count) || count < 1 || count > 50) fail('batch', '批量次数须为 1 到 50 的整数');
    if (this.active || this.store.data.runs.some(r => !['done','abandoned','released'].includes(r.status))) fail('busy', '请先处理未完成任务');
    const p = this.store.open('template:' + templateId);
    if (count > 1 && !/\{(?:seq|序号|random|随机)\}/.test(p.emailPattern)) fail('batch', '批量注册的邮箱格式需要序号或随机变量');
    this.store.data.batch = { id: randomUUID(), templateId, count, runIds: [], status: 'running', createdAt: Date.now() };
    this.store.save();
    try { return this.start(templateId); } catch (e) { this.store.data.batch.status = 'paused'; this.store.save(); throw e; }
  }
  resumeBatch() {
    if (this.active) fail('busy', '已有注册任务在运行');
    const b = this.store.data.batch;
    if (!b || ['done','cancelled'].includes(b.status)) fail('batch', '没有可继续的批量任务');
    if (b.runIds.length >= b.count && b.runIds.every(id => this.store.data.runs.find(r => r.id === id)?.status === 'done')) { b.status = 'done'; this.store.save(); this.changed(); return null; }
    const pending = b.runIds.map(id => this.store.data.runs.find(r => r.id === id)).find(r => r && !['done','released','abandoned'].includes(r.status));
    if (b.runIds.some(id => ['released','abandoned'].includes(this.store.data.runs.find(r => r.id === id)?.status))) fail('batch', '批次中有已放弃或恢复的邮箱，请重新设置批量次数并使用模板');
    b.status = 'running'; this.store.save();
    try { return pending ? this.resume(pending.id) : this.start(b.templateId); }
    catch (e) { b.status = 'paused'; this.store.save(); throw e; }
  }
  pauseBatch() {
    if (this.store.data.batch?.status === 'running') { this.store.data.batch.status = 'paused'; this.store.save(); }
    if (this.active) this.stop(this.active.run.id);
    this.changed();
  }
  releaseEmail(id) {
    if (this.active) fail('busy', '请先停止正在运行的注册');
    const r = this.store.data.runs.find(r => r.id === id);
    if (!r || r.checks.login || r.checks.passwordSubmitted || r.status === 'done') fail('release', '此账号已登录或设置过密码，不能作为未注册邮箱恢复');
    r.status = 'released'; r.message = '已由用户确认恢复邮箱，可重新使用此序号'; r.releasedAt = Date.now();
    if (this.store.data.batch?.runIds.includes(id)) this.store.data.batch.status = 'cancelled';
    if (this.store.data.templates[r.templateId]) {
      const p = this.store.open('template:' + r.templateId);
      let seq = r.seq;
      if (!seq) {
        const parts = p.emailPattern.split(/(\{(?:seq|序号|random|随机|date|日期)\})/);
        const expression = parts.map(s => /\{(?:seq|序号)\}/.test(s) ? '(\\d+)' : /^\{/.test(s) ? '.+?' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('');
        const match = r.email.match(new RegExp('^' + expression + '$', 'i')); if (match?.[1]) seq = Number(match[1]);
      }
      if (Number.isSafeInteger(seq) && seq > 0) { p.nextSeq = seq; this.store.seal('template:' + r.templateId, p); }
    }
    this.store.save(); this.changed();
  }
  resume(id) {
    if (this.active) fail('busy', '已有注册任务在运行');
    const run = this.store.data.runs.find(r => r.id === id);
    if (!run || ['done', 'abandoned', 'released'].includes(run.status)) fail('run', '该任务不能继续');
    // Receive settings can be fixed without changing the account's registration credentials.
    if (this.store.data.templates[run.templateId]) {
      const original = this.store.open('run:' + run.id), current = this.store.open('template:' + run.templateId);
      const folderChanged = original.mailFolder !== current.mailFolder;
      for (const key of ['mailMode','webmailAccountId','mailProvider','mailUser','mailHost','mailPort','mailPassword','mailFolder','mailTimeoutSec']) original[key] = current[key];
      original.mailMode ||= 'imap';
      if (original.mailMode !== 'imap' && run.mailBaseline?.mode !== 'webmail') delete run.mailBaseline;
      if (original.mailMode !== 'webmail' && run.mailBaseline?.mode === 'webmail') delete run.mailBaseline;
      if (folderChanged) { delete run.mailBaseline; run.recoverExistingMail = true; }
      this.store.seal('run:' + run.id, original);
    }
    this.createAccount(run); this.launch(run); return run;
  }
  offerProof(proof) {
    const eligible = r => r && !r.checks.login && !r.checks.emailVerified && ['register','mail','verify'].includes(r.phase);
    const run = eligible(this.active?.run) ? this.active.run : this.store.data.runs.findLast(r => ['needs_input','stopped','interrupted'].includes(r.status) && eligible(r));
    if (!run || (this.active && this.active.run !== run)) return false;
    if (this.active?.run === run && run.phase === 'verify') return true; // Ignore duplicate clicks while consuming this link.
    const waiter = this.proofWaiters.get(run.id);
    if (waiter) waiter(proof);
    else { this.providedProofs.set(run.id, proof); if (!this.active) this.resume(run.id); }
    return true;
  }
  waitForProvidedProof(id, signal) {
    if (this.providedProofs.has(id)) { const p = this.providedProofs.get(id); this.providedProofs.delete(id); return Promise.resolve(p); }
    return new Promise((resolve, reject) => {
      const abort = () => { this.proofWaiters.delete(id); reject(signal.reason); };
      this.proofWaiters.set(id, p => { signal.removeEventListener('abort', abort); this.proofWaiters.delete(id); resolve(p); });
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  stop(id) {
    const run = this.store.data.runs.find(r => r.id === id);
    if (!run || run.status === 'done') return;
    if (this.active?.run === run) this.active.controller.abort();
    this.update(run, { status: 'stopped', message: '已停止，将保留原账号和进度' });
  }
  abandon(id) {
    if (this.active?.run.id === id) fail('busy', '请先停止任务');
    const r = this.store.data.runs.find(r => r.id === id);
    if (!r || r.status === 'done') fail('run', '任务不存在或已经完成');
    this.update(r, { status: 'abandoned', message: '已放弃，本地账号保留，邮箱不再复用' });
    if (this.store.data.batch?.runIds.includes(id)) { this.store.data.batch.status = 'cancelled'; this.store.save(); }
    delete this.store.secrets['run:' + id]; this.store.write('registration-secrets.json', this.store.secrets);
  }
  launch(run) {
    const controller = new AbortController();
    const active = { run, controller }; this.active = active;
    this.update(run, { status: 'running', errorCode: '', message: '恢复注册进度' });
    active.promise = this.execute(run, controller.signal).catch(e => {
      if (controller.signal.aborted) return;
      this.update(run, { status: 'needs_input', message: e instanceof RegistrationError ? e.message : '自动操作未完成，请检查账号页面后继续', errorCode: e.code || 'unexpected' });
    }).finally(() => {
      controller.abort();
      if (this.active === active) this.active = null;
      const b = this.store.data.batch;
      if (b?.status === 'running' && b.runIds.includes(run.id)) {
        if (run.status !== 'done') b.status = 'paused';
        else if (b.runIds.length >= b.count) b.status = 'done';
        else { try { this.start(b.templateId); } catch { b.status = 'paused'; } }
        this.store.save();
      }
      this.changed();
    });
  }
  async execute(run, signal) {
    const p = this.store.open('run:' + run.id), adapter = this.adapterFor(run, signal);
    let mailbox;
    const checkpoint = (key, value = true) => { signal.throwIfAborted(); run.checks[key] = value; this.store.save(); this.changed(); };
    const phase = (name, message) => { signal.throwIfAborted(); this.update(run, { phase: name, message }); };
    try {
      if (!run.checks.login) {
        if (!run.checks.emailVerified && run.checks.verificationOpened) {
          await adapter.prepareVerification?.();
          if (await adapter.emailVerified?.()) checkpoint('emailVerified');
        }
        if (!run.checks.emailVerified) {
          if (!this.providedProofs.has(run.id)) {
            if (p.mailMode === 'webmail' && this.active?.run.id === run.id) this.active.mailId = p.webmailAccountId;
            mailbox = this.mailboxFor(p, signal, message => {
              if (!signal.aborted && ['register','mail'].includes(run.phase)) this.update(run, { message });
            });
            await mailbox.connect(); signal.throwIfAborted();
            if (!run.mailBaseline) {
              run.mailBaseline = await mailbox.baseline();
              if (run.recoverExistingMail && p.mailMode !== 'webmail') delete run.mailBaseline.uidNext;
              if (run.recoverExistingMail && p.mailMode === 'webmail') { run.mailBaseline.seen = []; run.mailBaseline.proofs = []; }
              this.store.save();
            }
          }
          phase('register', '填写邮箱和出生日期');
          const supplied = this.providedProofs.has(run.id);
          if (supplied) await adapter.prepareVerification?.();
          const screen = supplied ? 'link' : await adapter.register(p, { checkpoint, checks: run.checks });
          if (screen !== 'authenticated' && screen !== 'password') {
            phase('mail', '自动等待并读取验证邮件');
            const provided = this.waitForProvidedProof(run.id, signal);
            const proof = mailbox ? await Promise.race([mailbox.waitForProof({ email: run.email, baseline: run.mailBaseline, since: run.createdAt,
              timeoutSec: p.mailTimeoutSec, kind: screen, dateFallback: !run.reusedFrom }), provided]) : await provided;
            this.proofWaiters.delete(run.id);
            await mailbox?.close(); mailbox = null;
            signal.throwIfAborted(); phase('verify', '确认邮箱验证链接并等待返回 Hark'); checkpoint('verificationOpened'); await adapter.verify(proof);
          }
          checkpoint('emailVerified');
        }
        await adapter.prepareVerification?.();
        phase('password', '设置密码并核实登录账号');
        await adapter.password(p.password, { checkpoint, checks: run.checks }); checkpoint('login');
      }
      await mailbox?.close(); mailbox = null;
      // A resumed authenticated account may have been unloaded or closed since
      // the last run. Reopen its existing partition before inspecting identity.
      if (run.checks.login) await adapter.prepareVerification?.();
      await adapter.assertIdentity();
      phase('profile', '保存并核实 Hark 昵称和头像');
      if (!run.checks.nickname) { await adapter.nickname(run.nickname); checkpoint('nickname'); }
      if (!run.checks.avatar) { await adapter.avatar(p.avatar, { checkpoint, checks: run.checks }); checkpoint('avatar'); }
      if (p.githubMcpEnabled === true && !run.checks.githubTokenSaved) {
        phase('github_token', '通过 Hark 安全表单保存 GitHub token');
        await adapter.saveGithubToken(p, { checkpoint, checks: run.checks }); checkpoint('githubTokenSaved');
      }
      signal.throwIfAborted(); await adapter.finish(p);
      this.update(run, { status: 'done', phase: 'done', errorCode: '', message: p.githubMcpEnabled ? '注册完成，已设置资料并保存 GitHub token' : '注册完成，已设置昵称和头像', completedAt: Date.now() });
      // Completed runs no longer need an extra copy of template secrets.
      delete this.store.secrets['run:' + run.id]; this.store.write('registration-secrets.json', this.store.secrets);
    } finally { this.proofWaiters.delete(run.id); this.providedProofs.delete(run.id); await mailbox?.close(); await adapter.dispose?.(); }
  }
}

module.exports = { RegistrationError, fail, expand, validateTemplate, publicTemplate, RegistrationStore, RegistrationRunner, PRESETS, DEFAULT_REQUEST, githubTokenType, githubTokenRequest };
