'use strict';

const { createHash } = require('node:crypto');
const { fail } = require('./registration-core');
const { verificationUrl, pause } = require('./registration-mail');

const hash = s => createHash('sha256').update(s).digest('hex');
function webmailOperation(op, data) {
  const visible = el => el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const text = el => (el.innerText || el.textContent || '').trim();
  const elements = [...document.querySelectorAll('a,button,[role="button"],li,span,div')].filter(visible);
  const leaves = elements.filter(el => !el.children.length);
  if (op === 'folder') {
    const names = data.folder.toUpperCase() === 'INBOX' ? ['INBOX','Inbox','收件箱'] : [data.folder];
    const el = leaves.find(el => names.includes(text(el))) || elements.find(el => names.includes(text(el)));
    if (el) { el.click(); return true; }
    return false;
  }
  if (op === 'refresh') {
    const el = elements.find(el => /^(?:收信|刷新|刷新邮件|Refresh|Check mail)$/i.test(el.getAttribute('aria-label') || el.title || text(el)));
    if (el) { el.click(); return true; } return false;
  }
  if (op === 'rows') {
    const candidates = [...document.querySelectorAll('[role="row"],tr,.js-component-email,[data-mid],[data-message-id],.nui-mlItem')].filter(visible);
    const rows = candidates.filter(el => /hark|noreply@hark\.com/i.test(text(el)));
    return rows.slice(0, 20).map((el, index) => ({ key: el.getAttribute('data-mid') || el.getAttribute('data-message-id') || el.id || text(el).slice(0, 500), index }));
  }
  if (op === 'open-row') {
    const candidates = [...document.querySelectorAll('[role="row"],tr,.js-component-email,[data-mid],[data-message-id],.nui-mlItem')].filter(visible).filter(el => /hark|noreply@hark\.com/i.test(text(el)));
    const el = candidates[data.index]; if (!el) return false; el.click(); return true;
  }
  if (op === 'proof') {
    // Only return links from the mail document. Matching recipient/sender headers is done
    // across this provider's trusted frames; link content never goes into logs or state.
    const body = text(document.body);
    const headers = [...document.querySelectorAll('[email],[mailaddr],[data-email],.nui-addr-name,.nui-addr-email,.mailHeader,[class*="header"],[class*="Header"],[class*="recipient"],[class*="Recipient"]')];
    const headerText = headers.map(el => [el.getAttribute('email'), el.getAttribute('mailaddr'), el.getAttribute('data-email'), text(el)].join(' ')).join('\n');
    return { headerText: headerText.slice(0, 20000), harkSender: /noreply@hark\.com|[\w.+-]+@(?:[\w-]+\.)?hark\.com/i.test(headerText),
      links: [...document.querySelectorAll('a[href]')].map(a => a.href).filter(h => /^https:\/\/(?:auth\.)?hark\.com\/api\/auth\//i.test(h)),
      codes: /(?:verification code|验证码|sign.?in code)/i.test(body) ? [...new Set((body.match(/(?<!\d)\d{6}(?!\d)/g) || []))] : [] };
  }
  if (op === 'login') return !!document.querySelector('input[type="password"]');
  return null;
}
function trustedFrame(frame, provider) {
  let current = frame;
  while (current) {
    try {
      if (current.url === 'about:blank' || current.url.startsWith('about:srcdoc')) { current = current.parent; continue; }
      const u = new URL(current.url);
      const domains = provider === '163' ? ['163.com','126.com','yeah.net'] : provider === 'qq' ? ['mail.qq.com'] : ['mail.google.com'];
      return u.protocol === 'https:' && domains.some(d => u.hostname === d || u.hostname.endsWith('.' + d));
    } catch { return false; }
  }
  return false;
}
class RegistrationWebmail {
  constructor(p, signal, { ensureMail, getMail, showMail, providerFor }) {
    Object.assign(this, { p, signal, ensureMail, getMail, showMail, providerFor }); this.provider = providerFor(p.webmailAccountId); this.closed = false;
  }
  async connect() {
    this.signal.throwIfAborted();
    if (!this.provider) fail('webmail_missing', '所选内置邮箱已删除，请在模板中重新选择');
    this.ensureMail(this.p.webmailAccountId);
    for (let n = 0; n < 50; n++) {
      this.signal.throwIfAborted(); const wc = this.getMail(this.p.webmailAccountId);
      if (wc && !wc.isDestroyed() && !wc.isLoadingMainFrame() && wc.mainFrame.framesInSubtree.some(f => trustedFrame(f, this.provider))) {
        this.contents = wc; this.previousThrottle = wc.getBackgroundThrottling(); wc.setBackgroundThrottling(false); return;
      }
      await pause(400, this.signal);
    }
    fail('webmail_login', '请先打开并登录模板中选择的内置邮箱，再继续原账号');
  }
  frames() {
    const wc = this.getMail(this.p.webmailAccountId);
    return wc && !wc.isDestroyed() ? wc.mainFrame.framesInSubtree.filter(f => trustedFrame(f, this.provider)) : [];
  }
  async run(frame, op, data = {}) {
    this.signal.throwIfAborted();
    if (!trustedFrame(frame, this.provider)) return null;
    try { return await frame.executeJavaScript(`(${webmailOperation.toString()})(${JSON.stringify(op)},${JSON.stringify(data)})`); } catch { return null; }
  }
  async collect() {
    const parts = [];
    for (const frame of this.frames()) { const p = await this.run(frame, 'proof'); if (p) parts.push(p); }
    return parts;
  }
  async baseline() {
    let found = false;
    for (let n = 0; n < 25 && !found; n++) {
      for (const frame of this.frames()) if (await this.run(frame, 'folder', { folder: this.p.mailFolder })) found = true;
      if (!found) await pause(400, this.signal);
    }
    if (!found) fail('webmail_folder', '未找到内置邮箱的目标文件夹，请确认已登录，并在网页中展开该文件夹后继续');
    await pause(400, this.signal);
    const seen = [];
    for (const frame of this.frames()) for (const row of await this.run(frame, 'rows') || []) seen.push(hash(row.key));
    const proofs = (await this.collect()).flatMap(p => p.links).map(hash);
    return { mode: 'webmail', seen: [...new Set(seen)], proofs: [...new Set(proofs)] };
  }
  async waitForProof({ email, baseline, timeoutSec, kind }) {
    this.showMail(this.p.webmailAccountId);
    const end = Date.now() + timeoutSec * 1000, opened = new Set(); let refreshed = 0;
    const expected = email.toLowerCase();
    while (!this.closed && Date.now() < end) {
      this.signal.throwIfAborted();
      if (Date.now() - refreshed > 12000) {
        for (const frame of this.frames()) { await this.run(frame, 'folder', { folder: this.p.mailFolder }); await this.run(frame, 'refresh'); }
        refreshed = Date.now(); await pause(600, this.signal);
      }
      const parts = await this.collect();
      const headerText = parts.map(p => p.headerText).join('\n').toLowerCase();
      const addresses = headerText.match(/[a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d.-]+\.[a-z]{2,}/g) || [];
      if (addresses.includes(expected) && parts.some(p => p.harkSender)) {
        const urls = [...new Set(parts.flatMap(p => p.links).map(verificationUrl).filter(Boolean))].filter(u => !baseline.proofs?.includes(hash(u)));
        if (kind === 'link' && urls.length === 1) return { kind: 'link', url: urls[0] };
        const codes = [...new Set(parts.flatMap(p => p.codes))];
        if (kind === 'code' && codes.length === 1) return { kind: 'code', code: codes[0] };
      }
      for (const frame of this.frames()) {
        const rows = await this.run(frame, 'rows') || [];
        const row = rows.find(r => !baseline.seen?.includes(hash(r.key)) && !opened.has(hash(r.key)));
        if (row) { opened.add(hash(row.key)); await this.run(frame, 'open-row', { index: row.index }); await pause(500, this.signal); break; }
      }
      await pause(1000, this.signal);
    }
    fail('webmail_timeout', '内置邮箱暂未匹配到验证邮件。可打开对应邮件，直接点击验证链接或右键“在注册账号中打开”，无需外部浏览器');
  }
  async close() {
    this.closed = true;
    if (this.contents && !this.contents.isDestroyed() && this.previousThrottle !== undefined) this.contents.setBackgroundThrottling(this.previousThrottle);
    this.contents = null;
  }
}

module.exports = { RegistrationWebmail, webmailOperation, trustedFrame };
