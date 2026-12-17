'use strict';

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { fail } = require('./registration-core');

function verificationUrl(value) {
  try {
    const u = new URL(value.replaceAll('&amp;', '&'));
    if (u.protocol !== 'https:' || !['hark.com','auth.hark.com'].includes(u.hostname) || u.port || u.username || u.password) return null;
    if (!['/api/auth/magic-link/verify', '/api/auth/verify-email'].includes(u.pathname) || !u.searchParams.get('token')) return null;
    for (const key of ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL']) {
      const v = u.searchParams.get(key); if (!v) continue;
      const dest = new URL(v, 'https://hark.com');
      if (!['https://hark.com','https://auth.hark.com'].includes(dest.origin) || dest.username || dest.password) return null;
    }
    return u.href;
  } catch { return null; }
}
function addresses(value) {
  return (String(value || '').toLowerCase().match(/[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}/g) || []);
}
function proofFromMail(mail, email, kind) {
  const from = mail.from?.value || [];
  if (!from.some(a => /@(?:[\w-]+\.)?hark\.com$/i.test(a.address || ''))) return null;
  const recipients = (mail.to?.value || []).flatMap(a => addresses(a.address));
  for (const key of ['x-original-to', 'x-forwarded-to', 'envelope-to', 'delivered-to', 'x-envelope-to', 'resent-to']) {
    const raw = mail.headers?.get(key);
    for (const item of Array.isArray(raw) ? raw : [raw]) recipients.push(...addresses(typeof item === 'string' ? item : item?.text));
  }
  // Do not accept a body that merely mentions another address in forwarded text.
  if (!recipients.includes(email.toLowerCase())) return null;
  if (kind === 'code') {
    const otpHeader = mail.headers?.get('otp-token');
    const text = String(mail.text || '');
    const matches = [...text.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(m => m[0]);
    const code = /^\d{6}$/.test(String(otpHeader)) ? String(otpHeader) : new Set(matches).size === 1 ? matches[0] : null;
    return code ? { kind: 'code', code } : null;
  }
  const content = String(mail.html || '') + '\n' + String(mail.text || '');
  const links = [...content.matchAll(/https:\/\/[^\s<>"']+/g)].map(m => verificationUrl(m[0].replace(/[)\],.;]+$/, ''))).filter(Boolean);
  const unique = [...new Set(links)];
  return unique.length === 1 ? { kind: 'link', url: unique[0] } : null;
}
function pause(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = () => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
class RegistrationMailbox {
  constructor(p, signal, { Client = ImapFlow, parse = simpleParser, sleep = pause, operationTimeoutMs = 35000, onProgress = () => {} } = {}) {
    Object.assign(this, { p, signal, Client, parse, sleep, operationTimeoutMs, onProgress }); this.closed = false;
    this.controller = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
  }
  transient(error) { return ['ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','EConnectionClosed','NoConnection','ConnectionNotAvailable','SocketTimeout'].includes(error?.code); }
  disconnect() {
    this.signal?.removeEventListener('abort', this.abort);
    try { this.client?.close(); } catch {}
  }
  async bounded(action) {
    this.signal?.throwIfAborted();
    let timer, abort;
    try {
      return await Promise.race([Promise.resolve().then(action), new Promise((_, reject) => {
        abort = () => reject(this.signal.reason); this.signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { this.disconnect(); reject(Object.assign(new Error('IMAP timeout'), { code: 'ETIMEDOUT' })); }, this.operationTimeoutMs);
      })]);
    } finally { clearTimeout(timer); this.signal?.removeEventListener('abort', abort); }
  }
  async connect() {
    for (let attempt = 0; ; attempt++) {
      this.onProgress(attempt ? `收信连接中断，正在重连（${attempt}/2）` : '正在连接收信邮箱');
      try { await this.open(); return; }
      catch (error) {
        this.disconnect(); this.signal?.throwIfAborted();
        if (!this.transient(error) || attempt >= 2) fail('mail_auth', '收信连接失败，请检查 IMAP 服务、授权码和网络（Gmail 需可用的应用专用密码）');
        await this.sleep(1000 * (attempt + 1), this.signal);
      }
    }
  }
  async open() {
    this.signal?.throwIfAborted();
    this.client = new this.Client({ host: this.p.mailHost, port: this.p.mailPort, secure: true,
      auth: { user: this.p.mailUser, pass: this.p.mailPassword }, logger: false, logRaw: false,
      connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 30000,
      disableAutoIdle: true, clientInfo: { name: 'HarkTabs', version: '0.9.0' }, tls: { rejectUnauthorized: true } });
    this.client.on('error', () => {}); // IMAP errors can contain authentication material; never log them.
    this.abort = () => this.client.close(); this.signal?.addEventListener('abort', this.abort, { once: true });
    await this.bounded(() => this.client.connect()); this.signal?.throwIfAborted();
  }
  async locked(action) {
    this.signal?.throwIfAborted();
    const client = this.client;
    return this.bounded(async () => {
      const lock = await client.getMailboxLock(this.p.mailFolder, { readOnly: true });
      try { this.signal?.throwIfAborted(); return await action(client); } finally { lock.release(); }
    });
  }
  async baseline(attempt = 0) {
    try { return await this.locked(async client => {
      let uidNext = client.mailbox.uidNext;
      // 163 EXAMINE can omit UIDNEXT. Snapshot existing UIDs instead of issuing "undefined:*".
      if (!Number.isSafeInteger(uidNext) || uidNext < 1) {
        const existing = await client.search({ all: true }, { uid: true });
        uidNext = (existing || []).reduce((n, uid) => Math.max(n, uid), 0) + 1;
      }
      return { uidNext, uidValidity: String(client.mailbox.uidValidity) };
    }); }
    catch (error) {
      this.signal?.throwIfAborted();
      if (this.transient(error) && attempt < 2) { this.disconnect(); await this.sleep(1000 * (attempt + 1), this.signal); await this.connect(); return this.baseline(attempt + 1); }
      fail('mail_folder', '无法打开收信文件夹，请检查文件夹名称和网络');
    }
  }
  async poll({ email, baseline, since, kind, dateFallback = false }) {
    return this.locked(async client => {
      if (String(client.mailbox.uidValidity) !== baseline.uidValidity) fail('mail_reset', '邮箱索引已改变，请核对本次验证邮件后重新开始注册');
      // Older failed runs may already contain a missing UIDNEXT. Their original timestamp
      // still bounds the search, so they can be continued without allocating another email.
      const hasUid = Number.isSafeInteger(baseline.uidNext) && baseline.uidNext > 0;
      const SKEW = 10 * 60 * 1000; // 电脑时钟和邮件服务器可能差几分钟：时间只按 10 分钟宽限判断
      let uids, extra = [];
      try {
        uids = await client.search(hasUid ? { uid: `${baseline.uidNext}:*` } : { since: new Date(since - 86400000) }, { uid: true });
        // 新邮箱（不是复用的旧邮箱）再按日期补查一遍：中途停下又继续、或服务器的 UIDNEXT 不准时，验证邮件的编号可能落在基线前面
        if (hasUid && dateFallback) extra = await client.search({ since: new Date(since - 86400000) }, { uid: true }) || [];
      }
      catch (error) { if (this.transient(error)) throw error; fail('mail_search', '邮箱拒绝了邮件查询。可改用内置邮箱网页，或测试收信配置后继续原账号'); }
      const inRange = uid => !hasUid || uid >= baseline.uidNext;
      const newer = [...new Set([...(uids || []).filter(inRange), ...extra])].sort((a, b) => b - a).slice(0, 30);
      this.scanned = newer.length; this.harkMails = 0;
      for (const uid of newer) {
        this.signal?.throwIfAborted();
        const meta = await client.fetchOne(String(uid), { size: true, envelope: true, internalDate: true }, { uid: true });
        if (!meta || meta.size > 512 * 1024 || !meta.internalDate || +new Date(meta.internalDate) < since - SKEW) continue;
        if (!meta.envelope?.from?.some(a => /@(?:[\w-]+\.)?hark\.com$/i.test(a.address || ''))) continue;
        this.harkMails++;
        const msg = await client.fetchOne(String(uid), { source: { start: 0, maxLength: 512 * 1024 } }, { uid: true });
        if (!msg?.source) continue;
        let mail;
        try { mail = await this.parse(msg.source, { skipTextToHtml: true, skipImageLinks: true }); } catch { continue; }
        const proof = proofFromMail(mail, email, kind); if (proof) return proof;
      }
      return null;
    });
  }
  async waitForProof(options) {
    const deadline = Date.now() + options.timeoutSec * 1000;
    const started = Date.now();
    let recoveries = 0;
    while (Date.now() < deadline) {
      this.signal?.throwIfAborted();
      let proof;
      try { proof = await this.poll(options); }
      catch (e) {
        this.signal?.throwIfAborted();
        if (this.transient(e) && recoveries < 2 && Date.now() < deadline) {
          this.onProgress(`读取邮件时连接中断，正在恢复原任务（${recoveries + 1}/2）`);
          recoveries++; this.disconnect(); await this.sleep(1000 * recoveries, this.signal); await this.connect(); continue;
        }
        if (['mail_reset','mail_search'].includes(e.code)) throw e;
        fail('mail_read', '读取邮件失败，进度已保存，可改用内置邮箱网页继续原账号');
      }
      if (proof) return proof;
      this.onProgress(`等待本次验证邮件：本轮扫描 ${this.scanned || 0} 封新邮件（其中 Hark 来信 ${this.harkMails || 0} 封），尚未匹配；已等待 ${Math.floor((Date.now() - started) / 1000)}/${options.timeoutSec} 秒`);
      await this.sleep(4000, this.signal);
    }
    fail('mail_timeout', '等待验证邮件超时，请检查转发规则和收信文件夹后继续；不会重新创建账号');
  }
  async close() {
    if (this.closed) return; this.closed = true;
    this.disconnect();
    this.controller.abort(); // Cancel the losing mailbox reader after a manual link wins.
  }
}

module.exports = { RegistrationMailbox, verificationUrl, proofFromMail, pause };
