'use strict';

const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { RegistrationStore, RegistrationRunner, RegistrationError } = require('./registration-core');
const { RegistrationMailbox } = require('./registration-mail');
const { HarkRegistrationAdapter } = require('./registration-browser');
const { RegistrationWebmail } = require('./registration-webmail');
const { verificationUrl } = require('./registration-mail');

function installRegistration({ ipcMain, safeStorage, dialog, nativeImage, page, window, read, write,
  createAccount, getContents, otherContents, openAccount, mirror, changed, webmail }) {
  const store = new RegistrationStore({ read, write,
    encryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: text => safeStorage.encryptString(text).toString('base64'),
    decrypt: text => safeStorage.decryptString(Buffer.from(text, 'base64')) });
  const runner = new RegistrationRunner({ store, changed, createAccount,
    mailboxFor: (p, signal, onProgress) => p.mailMode === 'webmail' ? new RegistrationWebmail(p, signal, webmail) : new RegistrationMailbox(p, signal, { onProgress }),
    adapterFor: (run, signal) => new HarkRegistrationAdapter({ run, signal,
      getContents: () => getContents(run.accountId), otherContents: () => otherContents?.(run.accountId) || [], openAccount: () => openAccount(run.accountId), mirror }) });
  let pendingAvatar = '';
  const view = () => ({ templates: store.templates(), encryptionAvailable: safeStorage.isEncryptionAvailable(),
    active: runner.active?.run.id || '', mailAccounts: webmail?.accounts() || [], batch: store.data.batch ? { ...store.data.batch,
      completed: store.data.batch.runIds.filter(id => store.data.runs.find(r => r.id === id)?.status === 'done').length } : null,
    runs: store.data.runs.slice(-30).reverse().map(r => ({ id: r.id, templateId: r.templateId,
      accountId: r.accountId, email: r.email, nickname: r.nickname, phase: r.phase, status: r.status, message: r.message,
      createdAt: r.createdAt, completedAt: r.completedAt, githubMcpEnabled: r.githubMcpEnabled === true, githubTokenType: r.githubTokenType || '',
      canRelease: !r.checks.login && !r.checks.passwordSubmitted && !['running','done','released'].includes(r.status),
      checks: { ...Object.fromEntries(['login', 'nickname', 'avatar'].map(k => [k, !!r.checks[k]])),
        githubTokenSaved: !!(r.checks.githubTokenSaved || r.checks.githubMcp || r.status === 'done' && r.checks.tokenSaveConfirmed) } })) });
  const wantRegPath = path.resolve(__dirname, 'registration.html');
  function sameLocalFile(rawUrl, wantPath) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'file:' || u.search || u.hash) return false;
      const got = path.resolve(fileURLToPath(u));
      return process.platform === 'win32' ? got.toLowerCase() === wantPath.toLowerCase() : got === wantPath;
    } catch { return false; }
  }
  function trusted(e) {
    const wc = page()?.webContents;
    if (!wc || e.sender !== wc || e.senderFrame !== wc.mainFrame ||
      !sameLocalFile(wc.getURL(), wantRegPath)) throw Error('注册操作仅限本地注册模板页');
  }
  function handle(name, fn) {
    ipcMain.handle('registration-' + name, async (e, p) => {
      trusted(e);
      try { const result = await fn(p); changed(); return { ok: true, ...result }; }
      catch (error) { return { ok: false, msg: error instanceof RegistrationError ? error.message : '操作未完成，请检查配置和系统状态' }; }
    });
  }
  handle('get', () => ({ state: view() }));
  handle('save', p => { const id = store.saveTemplate(p, pendingAvatar); pendingAvatar = ''; return { id, state: view(), msg: '模板已加密保存' }; });
  handle('delete', id => { store.deleteTemplate(id); return { state: view(), msg: '模板已删除' }; });
  handle('avatar', async () => {
    const r = await dialog.showOpenDialog(window(), { title: '选择注册模板头像', properties: ['openFile'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    let image = nativeImage.createFromPath(r.filePaths[0]);
    if (image.isEmpty()) throw new RegistrationError('image', '图片无法读取');
    const { width, height } = image.getSize(), side = Math.min(width, height);
    image = image.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side }).resize({ width: 256, height: 256 });
    pendingAvatar = 'data:image/png;base64,' + image.toPNG().toString('base64');
    return { avatar: pendingAvatar };
  });
  handle('discard-avatar', () => { pendingAvatar = ''; return {}; });
  handle('test-mail', async id => {
    const p = store.open('template:' + id), controller = new AbortController();
    const m = p.mailMode === 'webmail' ? new RegistrationWebmail(p, controller.signal, webmail) : new RegistrationMailbox(p, controller.signal);
    const timer = setTimeout(() => controller.abort(), 30000);
    try { await m.connect(); await m.baseline(); return { msg: p.mailMode === 'webmail' ? '内置邮箱已打开，请确认已登录且所选文件夹可见；注册时会自动刷新并匹配邮件' : '收信连接成功，文件夹和新邮件查询可用（未标记已读）' }; }
    finally { clearTimeout(timer); await m.close(); }
  });
  handle('start', p => ({ runId: runner.startBatch(typeof p === 'string' ? p : p.templateId, typeof p === 'string' ? 1 : p.count).id, state: view(), msg: '已使用保存的模板，注册任务将依次执行' }));
  handle('resume', id => ({ runId: runner.resume(id).id, state: view(), msg: '正在继续原账号' }));
  handle('stop', id => { runner.stop(id); return { state: view(), msg: '正在停止，保留原账号进度' }; });
  handle('abandon', id => { runner.abandon(id); return { state: view(), msg: '已放弃任务，原邮箱不会复用' }; });
  handle('release', id => { runner.releaseEmail(id); return { state: view(), msg: '邮箱已恢复；可重新选择该模板，检查序号后点击“使用模板”' }; });
  handle('batch-resume', () => { runner.resumeBatch(); return { state: view(), msg: '继续批量任务，先完成原账号' }; });
  handle('batch-pause', () => { runner.pauseBatch(); return { state: view(), msg: '批量任务已暂停，剩余次数尚未分配序号' }; });
  return { runner, view, openVerification: url => {
    const checked = verificationUrl(url); return !!checked && runner.offerProof({ kind: 'link', url: checked });
  }, close: () => runner.active && runner.pauseBatch() };
}

module.exports = { installRegistration };
