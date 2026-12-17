'use strict';

const { fail, RegistrationError, githubTokenRequest } = require('./registration-core');
const { pause, verificationUrl } = require('./registration-mail');
const { createHash } = require('node:crypto');
const imageHash = value => createHash('sha256').update(String(value)).digest('hex');

function parsedToolValue(value) {
  if (typeof value === 'string') { try { return JSON.parse(value); } catch {} }
  return value;
}
function harkHistorySnapshot(history) { return history?.conversation || history?.data || history; }
function orderedHarkMessages(snapshot) {
  const messages = Array.isArray(snapshot) ? snapshot : snapshot?.messages || [];
  if (Array.isArray(messages)) return messages;
  return Array.isArray(snapshot?.log)
    ? snapshot.log.filter(e => e?.kind === 'message').map(e => messages[e.id] && { ...messages[e.id], id: messages[e.id].id || e.id }).filter(Boolean)
    : Object.entries(messages).map(([id, message]) => ({ ...message, id: message.id || id }));
}
const GITHUB_TOKEN_SCOPES = new Set(['github.com', 'api.github.com', 'api.githubcopilot.com']);
const safeHint = value => typeof value === 'string' && value.length <= 240 && !/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/.test(value) ? value.trim() : '';
function secretScreenSummary(screen, form) {
  const type = safeHint(screen?.secret?.type || form?.type).toLowerCase();
  const rawScope = screen?.secret?.scope ?? form?.scope;
  if (rawScope != null && typeof rawScope !== 'string') return null;
  const scope = safeHint(rawScope).toLowerCase();
  const title = safeHint(screen?.header?.title || form?.title);
  if (!['api_key', 'token'].includes(type) || scope && !GITHUB_TOKEN_SCOPES.has(scope)) return null;
  if (!/\bgithub\b/i.test(title) && !GITHUB_TOKEN_SCOPES.has(scope)) return null;
  const fields = (Array.isArray(screen?.components) ? screen.components : [])
    .filter(c => c && ['text_input', 'vault_input'].includes(c.type))
    .map(c => ({ label: safeHint(c.label), placeholder: safeHint(c.placeholder), inputType: ['text', 'password'].includes(c.input_type) ? c.input_type : '' }))
    .filter(c => c.label || c.placeholder).slice(0, 8);
  return { type, scope, title, fields, primaryLabel: safeHint(screen?.primary_action?.label) };
}
// Native secret requests expose their current screen in userInputRequest.
// Keep only safe field labels: component values and stored secret previews never
// enter checkpoints, scripts or logs. The newest request supersedes old proofs.
function githubSecretRequest(history) {
  const snapshot = harkHistorySnapshot(history);
  const asks = Array.isArray(snapshot?.asks) ? snapshot.asks
    : Object.entries(snapshot?.asks || {}).map(([id, ask]) => ({ ...ask, id: ask.id || id }));
  for (const message of [...orderedHarkMessages(snapshot)].reverse()) {
    for (const tool of [...(Array.isArray(message?.toolCalls) ? message.toolCalls : [])].reverse()) {
      const input = parsedToolValue(tool?.input);
      const name = tool?.toolName === 'deferred_tool' ? input?.tool : tool?.toolName;
      if (name !== 'request_secret' || typeof tool.dispatchId !== 'string' || !tool.dispatchId) continue;
      const linked = asks.filter(a => a?.dispatchId === tool.dispatchId);
      const ask = linked.at(-1), resolution = ask?.resolution;
      const request = tool.userInputRequest || ask?.request;
      const screen = request?.screen;
      const form = resolution?.secretForm || request?.secretForm;
      const summary = secretScreenSummary(screen, form);
      if (!summary) {
        // Known other providers are unrelated; an unclassified newer secret
        // request must not accidentally reuse an older GitHub completion.
        if (!screen && !form) return null;
        continue;
      }
      const requestId = safeHint(request?.requestId || resolution?.requestId);
      if (!requestId) return null;
      const resolvedForm = secretScreenSummary(null, resolution?.secretForm);
      const answered = tool.status === 'completed' && ask?.status === 'completed' &&
        resolution?.displayHint === 'secure_screen' && resolution.outcome === 'answered' &&
        (!resolution.requestId || resolution.requestId === requestId) && resolvedForm &&
        resolvedForm.type === summary.type && resolvedForm.scope === summary.scope;
      const messageId = safeHint(message.id);
      const askId = safeHint(ask?.id);
      return { dispatchId: tool.dispatchId, requestId, ...(messageId ? { messageId } : {}), ...(askId ? { askId } : {}), ...summary, answered };
    }
  }
  return null;
}
function githubSecretReceipt(history, expected) {
  const request = githubSecretRequest(history);
  if (!request?.answered || expected && (request.dispatchId !== expected.dispatchId || request.requestId !== expected.requestId)) return null;
  return { ok: true, dispatchId: request.dispatchId, requestId: request.requestId };
}

// Executed only in an account's Hark document. Results contain state, never input values.
function pageOperation(op, data) {
  const visible = el => !!el && !el.hidden && getComputedStyle(el).visibility !== 'hidden' && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const all = selector => [...document.querySelectorAll(selector)].filter(visible);
  const test = name => document.querySelector(`[data-testid="${name}"]`);
  const set = (el, value) => {
    if (!el) return false;
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true;
  };
  const click = el => { if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false; el.click(); return true; };
  const label = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
  const button = pattern => all('button,[role="button"],a').find(el => pattern.test(label(el)));
  const avatarInputs = () => [...document.querySelectorAll('input[type="file"]')].filter(el => {
    if (!/image/.test(el.accept)) return false;
    const scope = el.closest('[role="dialog"],form,section,[data-testid*="avatar"],[class*="avatar"],[class*="Avatar"]');
    if (scope && /avatar|profile|photo|头像|照片|资料/i.test([scope.getAttribute('aria-label'), scope.getAttribute('data-testid'), scope.className, scope.textContent].join(' '))) return true;
    // Hark's profile keeps the hidden file input beside an accessible avatar button,
    // inside ordinary CSS-module divs, outside its portalled photo menu.
    for (let parent = el.parentElement, depth = 0; parent && parent !== document.body && depth < 4; parent = parent.parentElement, depth++) {
      const buttons = [...parent.querySelectorAll('button,[role="button"]')];
      if (buttons.some(b => /^(?:更换头像|修改头像|选择照片|Change (?:photo|avatar)|Edit avatar)/i.test(label(b))) &&
        [...parent.querySelectorAll('input[type="file"]')].filter(i => /image/.test(i.accept)).length === 1) return true;
    }
    return false;
  });
  if (op === 'screen') {
    if (test('signup-card') || test('confirm-age-locked') || test('two-factor-challenge') || test('sign-in-paused')) return 'challenge';
    if (test('password-step')) return 'existing';
    if (test('set-password')) return 'password';
    if (test('email-code-step')) return 'code';
    if (test('confirmation-sent')) return 'link';
    if (test('confirm-age')) return 'age';
    if (test('entry-input')) return 'entry';
    return 'unknown';
  }
  if (op === 'error') {
    const errs = all('[data-testid$="-error"],[role="alert"]').map(el => el.textContent.trim()).filter(Boolean);
    if (!errs.length) return '';
    // 「无法发送链接。请重试。」/ Couldn't send link：是 Hark 发信失败（多半是发得太频繁），不是拒绝注册，可以等一会再点继续
    return errs.some(t => /无法发送|发送失败|(?:couldn.?t|could not|unable to|failed to) send|try again/i.test(t)) ? 'send' : 'error';
  }
  if (op === 'fill-entry') return set(test('entry-input'), data.email);
  if (op === 'submit-entry') return click(test('entry-continue'));
  if (op === 'fill-age') {
    const [year, month, day] = data.birthday.split('-');
    return set(test('confirm-age-year'), String(Number(year))) && set(test('confirm-age-month'), String(Number(month))) && set(test('confirm-age-day'), String(Number(day)));
  }
  if (op === 'submit-age') return click(test('confirm-age-continue'));
  if (op === 'resend-mail') return click(test('resend-confirmation') || test('email-code-resend'));
  if (op === 'fill-code') return set(test('email-code'), data.code);
  if (op === 'submit-code') return click(test('email-code-submit'));
  if (op === 'fill-password') return set(test('new-password'), data.password);
  if (op === 'submit-password') return click(test('set-password')?.querySelector('button[type="submit"]'));
  if (op === 'profile-nav') {
    if (avatarInputs().length || button(/^(?:change|edit|upload|update) (?:photo|avatar|picture)|更换头像|修改头像|上传头像/i)) return 'ready';
    const profile = button(/^(?:profile|my profile|edit profile|个人资料|编辑资料|我的资料)$/i);
    if (profile) return click(profile) ? 'clicked' : '';
    const settings = button(/^(?:settings|account settings|设置|账号设置)$/i) || all('a[href]').find(a => /\/settings(?:\/profile)?$/.test(a.pathname));
    if (settings) return click(settings) ? 'clicked' : '';
    const menu = document.querySelector('[data-testid="user-menu-trigger"],[data-testid="account-menu"],button[aria-label="Open user menu"],button[aria-label="User menu"],button[aria-label="Profile"]');
    return click(menu) ? 'clicked' : '';
  }
  if (op === 'avatar-input') {
    const inputs = avatarInputs();
    return inputs.length === 1;
  }
  if (op === 'avatar-open') return click(button(/^(?:change|edit|upload|update) (?:photo|avatar|picture)|更换头像|修改头像|上传头像/i));
  if (op === 'avatar-fill') {
    const inputs = avatarInputs();
    if (inputs.length !== 1) return false;
    const bytes = Uint8Array.from(atob(data.avatar.split(',')[1]), c => c.charCodeAt(0));
    const transfer = new DataTransfer(); transfer.items.add(new File([bytes], 'harktabs-avatar.png', { type: 'image/png' }));
    inputs[0].files = transfer.files; inputs[0].dispatchEvent(new Event('change', { bubbles: true })); return true;
  }
  if (op === 'avatar-save') {
    const dialogs = all('[role="dialog"],form').filter(el => /photo|avatar|picture|move and scale|头像|照片|移动.*缩放|裁剪/i.test((el.getAttribute('aria-label') || '') + ' ' + el.textContent));
    if (dialogs.length !== 1) return false;
    const save = [...dialogs[0].querySelectorAll('button')].find(el => /^(save|apply|done|crop|保存|应用|完成|裁剪)$/i.test(label(el)));
    return click(save);
  }
  if (op === 'composer-fill' || op === 'composer-state' || op === 'composer-replace') {
    let editors = all('textarea[data-testid="chat-input"]');
    if (!editors.length) editors = all('[contenteditable="true"][role="textbox"],textarea[placeholder]');
    editors = editors.filter(el => !el.closest('[role="dialog"]') && !/search|搜索/i.test(el.getAttribute('placeholder') || ''));
    if (editors.length !== 1) return false;
    // 多行请求：输入框和已发消息里的换行、项目符号前后空白会被页面改写，比较时忽略所有空白
    const flat = v => String(v || '').replace(/\s+/g, '');
    const el = editors[0], draft = (el.value || el.innerText || el.textContent || '').trim();
    if (op === 'composer-state') {
      const want = flat(data.message);
      const sent = all('p,div,span').some(e => !e.contains(el) && !e.closest('[aria-hidden="true"],[data-composer-pill],[data-composer-glass]') && flat(e.textContent) === want);
      return { empty: !draft, matching: flat(draft) === want, sent };
    }
    if (flat(draft) === flat(data.message)) return true;
    if (op === 'composer-replace' ? flat(draft) !== flat(data.from) : !!draft) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA') return set(el, data.message);
    if (op === 'composer-replace') { const range = document.createRange(); range.selectNodeContents(el); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); }
    document.execCommand('insertText', false, data.message); el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: data.message })); return true;
  }
  if (op === 'composer-send' || op === 'composer-send-target') {
    const send = all('[data-testid="send-button"],[data-testid="composer-send"]').find(e => /^(?:send|send message|send prompt|发送|发送消息)$/i.test(label(e))) || button(/^(?:send|send message|send prompt|发送|发送消息)$/i);
    // Hark reuses send-button for dictation when the composer is empty.
    if (send && /dictat|听写|录音/i.test(label(send))) return false;
    if (op === 'composer-send-target') {
      if (!send || send.disabled || send.getAttribute('aria-disabled') === 'true' || send.getAttribute('aria-busy') === 'true' || send.closest('[inert]')) return false;
      const rect = send.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    return click(send);
  }
  if (op === 'secure-open-target') {
    const binding = data.binding;
    if (!binding?.dispatchId || !binding.requestId || !['api_key', 'token'].includes(binding.type) || !binding.title) return false;
    const norm = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    // The collapsed request is a native pill in the transcript's ask entry,
    // outside the form. Its label is based on the title, not primary_action.
    const entries = all('[data-entry-kind][data-message-id]');
    const asks = binding.askId ? entries.filter(el => el.getAttribute('data-entry-kind') === 'ask' && el.getAttribute('data-message-id') === binding.askId) : [];
    const scopes = binding.askId ? asks : binding.messageId ? entries.filter(el => el.getAttribute('data-entry-kind') === 'message' && el.getAttribute('data-message-id') === binding.messageId) : [];
    if (scopes.length !== 1) return false;
    const candidates = [...scopes[0].querySelectorAll('button._145ao0g1')].filter(el => visible(el) && !el.disabled &&
      el.getAttribute('aria-disabled') !== 'true' && !el.closest('[inert],[aria-hidden="true"],[role="status"]') &&
      norm(label(el)).includes(norm(binding.title)));
    if (candidates.length !== 1) return false;
    const el = candidates[0];
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const rect = el.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    const style = getComputedStyle(el), hit = document.elementFromPoint(x, y);
    if (!rect.width || !rect.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || style.pointerEvents === 'none' || style.opacity === '0' || !hit || !el.contains(hit)) return false;
    return { x, y };
  }
  if (['secure-present', 'secure-fill', 'secure-submit'].includes(op)) {
    const binding = data.binding;
    if (!binding?.dispatchId || !binding.requestId || !['api_key', 'token'].includes(binding.type)) return false;
    const norm = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const tokenField = value => /token|\bpat\b|personal.?access|api[ _-]?key|令牌|密钥/i.test(value);
    const matchesTitle = scope => binding.title ? norm(scope.textContent).includes(norm(binding.title)) : /github/i.test(scope.textContent) && tokenField(scope.textContent);
    // Only the observed Hark native secret component is eligible. Its title is
    // in the header, while inputs and the primary action may be siblings.
    const scopes = all('div._1ew7c311,div._1ew7c318').filter(el => !el.querySelector('textarea,[contenteditable="true"],iframe') && matchesTitle(el));
    const roots = scopes.filter(s => !scopes.some(parent => parent !== s && parent.contains(s)));
    const hints = (binding.fields || []).filter(f => tokenField([f.label, f.placeholder].join(' ')));
    const eligibleHints = hints.length ? hints : binding.fields?.length === 1 ? binding.fields : [];
    const inputs = [...new Set(roots.flatMap(scope => [...scope.querySelectorAll('input')].filter(el => {
      if (!visible(el) || el.disabled || !['text', 'password'].includes(el.type)) return false;
      const labels = [...(el.labels || [])].map(l => norm(l.textContent));
      const text = [el.name, el.placeholder, el.getAttribute('aria-label'), ...labels].join(' ');
      return tokenField(text) || eligibleHints.some(h =>
        h.label && labels.includes(norm(h.label)) || h.placeholder && norm(el.placeholder) === norm(h.placeholder) || h.label && norm(el.placeholder).startsWith(norm(h.label)));
    })))];
    if (inputs.length !== 1) return false;
    const input = inputs[0], scope = roots.find(s => s.contains(input));
    if (op === 'secure-present') return true;
    if (op === 'secure-fill') return (!input.value || input.value === data.token) && set(input, data.token);
    const primary = [...scope.querySelectorAll('button')].filter(visible).filter(el =>
      el.matches('._1ew7c311e') || binding.primaryLabel && norm(label(el)) === norm(binding.primaryLabel));
    return primary.length === 1 && click(primary[0]);
  }
  return false;
}

// 在 Hark 页面里找 Cloudflare 验证框（它画在隐藏输入框 cf-turnstile-response 旁边的容器里，或直接是 iframe），返回页面坐标
function cloudflareBox() {
  const fit = el => { if (!el) return null; const r = el.getBoundingClientRect();
    return r.width >= 200 && r.width <= 600 && r.height >= 40 && r.height <= 140 && r.bottom > 0 && r.top < innerHeight ? { x: r.left, y: r.top, w: r.width, h: r.height } : null; };
  for (const f of document.querySelectorAll('iframe')) { if (/challenges\.cloudflare\.com/.test(f.src || '')) { const b = fit(f); if (b) return b; } }
  for (const i of document.querySelectorAll('input[name="cf-turnstile-response"],input[name="cf-chl-widget"],input[id^="cf-chl-widget"]')) {
    for (let el = i.parentElement, n = 0; el && n < 4; el = el.parentElement, n++) { for (const c of [...el.children, el]) { const b = fit(c); if (b) return b; } }
  }
  return null;
}

class HarkRegistrationAdapter {
  constructor({ run, signal, getContents, otherContents = () => [], openAccount, mirror }) {
    Object.assign(this, { run, signal, getContents, otherContents, openAccount, mirror }); this.responses = new Map(); this.secureSaved = false; this.observers = new Map(); this.throttledContents = new Map();
  }
  keepRunning(wc) {
    if (wc && !wc.isDestroyed() && !this.throttledContents.has(wc.id) && typeof wc.getBackgroundThrottling === 'function') {
      this.throttledContents.set(wc.id, { wc, previous: wc.getBackgroundThrottling() }); wc.setBackgroundThrottling(false);
    }
  }
  wc() {
    this.signal.throwIfAborted(); const wc = this.getContents();
    if (!wc || wc.isDestroyed()) fail('page_closed', '账号页面已关闭，请打开后继续'); this.keepRunning(wc); return wc;
  }
  async bounded(action, ms, timeout) {
    this.signal.throwIfAborted();
    let timer, abort;
    try {
      return await Promise.race([Promise.resolve().then(action), new Promise((_, reject) => {
        abort = () => reject(this.signal.reason);
        this.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { try { timeout?.(); } catch {} reject(new RegistrationError('page_timeout', '页面响应超时，已保留原账号进度，请检查网络后继续')); }, ms);
      })]);
    } finally { clearTimeout(timer); this.signal.removeEventListener('abort', abort); }
  }
  async navigate(url) {
    const wc = this.wc();
    return this.bounded(() => wc.loadURL(url), 35000, () => wc.stop());
  }
  async js(op, data = {}, frame) {
    this.signal.throwIfAborted(); const wc = this.wc();
    const target = frame || wc.mainFrame;
    let url; try { url = new URL(target.url); } catch { fail('origin', '等待 Hark 页面加载后继续'); }
    const allowed = frame ? ['hark.com', 'secure.hark.com', 'secured.hark.com'] : ['hark.com'];
    if (url.protocol !== 'https:' || !allowed.includes(url.hostname) || url.port) fail('origin', '当前页面不是已确认的 Hark 页面，已暂停自动填写');
    const expires = Date.now() + 8000;
    try { return await this.bounded(() => target.executeJavaScript(`Date.now()>${expires}?null:(${pageOperation.toString()})(${JSON.stringify(op)},${JSON.stringify(data)})`), 8500); }
    catch { this.signal.throwIfAborted(); return null; }
  }
  async api(path, method = 'GET', body) {
    this.signal.throwIfAborted(); const wc = this.wc();
    if (new URL(wc.getURL()).origin !== 'https://hark.com') fail('origin', '请先返回 Hark 页面');
    // Do not include response bodies in thrown errors or application logs.
    const expires = Date.now() + 17000;
    try { return await this.bounded(() => wc.executeJavaScript(`(async()=>{if(Date.now()>${expires})return null;const c=new AbortController(),t=setTimeout(()=>c.abort(),15000);try{const r=await fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},credentials:'include',headers:{'Content-Type':'application/json'},${body ? 'body:' + JSON.stringify(JSON.stringify(body)) + ',' : ''}signal:c.signal});if(!r.ok)return null;return await r.json()}catch{return null}finally{clearTimeout(t)}})()`), 18000); }
    catch { return null; }
  }
  async ownSession(fresh = false) {
    const s = await this.api('/api/auth/get-session' + (fresh ? '?disableCookieCache=true' : '')); const user = s?.user || s?.data?.user;
    if (!user) return null;
    if (user.email?.toLowerCase() !== this.run.email.toLowerCase()) fail('identity', '当前登录邮箱与本次注册不一致，已暂停');
    return user;
  }
  async assertIdentity() { await this.wait(() => this.ownSession(true), 20, '尚未确认本次账号登录成功，请检查页面后继续'); }
  async emailVerified() {
    try { if (new URL(this.wc().getURL()).origin !== 'https://hark.com') return false; } catch { return false; }
    return !!await this.ownSession(true);
  }
  async prepareVerification() {
    this.openAccount();
    await this.wait(() => {
      const wc = this.getContents();
      if (!wc || wc.isDestroyed() || wc.isLoadingMainFrame()) return false;
      try { return new URL(wc.getURL()).origin === 'https://hark.com'; } catch { return false; }
    }, 40, '原账号页面未加载完成，请检查网络后继续');
  }
  // Cloudflare 自带的「确认你是真人」勾选框：在 challenges.cloudflare.com 的框里，页面脚本点不了（要真实点击），
  // 所以先在 Hark 页面里量出勾选框的位置，再用窗口级的鼠标事件点一下；每 7 秒最多点一次，点 4 次还没过就停下请用户手动点
  async cloudflare() {
    const wc = this.getContents(); if (!wc || wc.isDestroyed()) return false;
    let frames = []; try { frames = wc.mainFrame?.framesInSubtree || []; } catch { return false; }
    if (!frames.some(f => { try { return new URL(f.url).hostname === 'challenges.cloudflare.com'; } catch { return false; } })) { this.cfTries = 0; return false; }
    if (Date.now() < (this.cfNext || 0)) return true;
    if ((this.cfTries || 0) >= 4) { this.cfTries = 0; this.cfNext = 0; fail('cloudflare', 'Cloudflare 人工验证没能自动通过，请在账号页面手动点一下勾选框，通过后点击继续'); }
    let box = null;
    try { box = await this.bounded(() => wc.mainFrame.executeJavaScript(`(${cloudflareBox.toString()})()`), 4000); } catch { this.signal.throwIfAborted(); }
    this.cfNext = Date.now() + 7000;
    if (!box) return true; // 勾选框还没画出来：等下一轮
    this.cfTries = (this.cfTries || 0) + 1;
    const z = (() => { try { return wc.getZoomFactor() || 1; } catch { return 1; } })();
    const x = Math.round((box.x + Math.min(30, box.w / 2) + Math.random() * 6 - 3) * z), y = Math.round((box.y + box.h / 2 + Math.random() * 6 - 3) * z);
    try {
      wc.sendInputEvent({ type: 'mouseMove', x: x - 40, y: y + 12 }); await pause(120, this.signal);
      wc.sendInputEvent({ type: 'mouseMove', x, y }); await pause(90, this.signal);
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 }); await pause(70 + Math.random() * 60, this.signal);
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    } catch { this.signal.throwIfAborted(); }
    return true;
  }
  async wait(predicate, seconds = 45, error = '页面没有进入预期状态，请检查后继续') {
    let end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      this.signal.throwIfAborted();
      if (await this.cloudflare()) { end = Math.max(end, Date.now() + 15000); await pause(700, this.signal); continue; } // 过验证的时间不算进超时
      const r = await predicate(); if (r) return r; await pause(700, this.signal);
    }
    fail('page_timeout', error);
  }
  async register(p, { checkpoint, checks }) {
    await this.prepareVerification();
    if (await this.ownSession()) return 'authenticated';
    if (!this.wc().getURL().includes('/login')) {
      checkpoint('entrySubmitted', false); checkpoint('ageSubmitted', false);
      await this.navigate('https://hark.com/login');
    }
    let ageFilled = false, sendFails = 0, retryAt = 0;
    return this.wait(async () => {
      const screen = await this.js('screen');
      if (['link', 'code'].includes(screen) && this.run.reusedFrom && !checks.retryMailSent) {
        if (await this.js('resend-mail')) { checkpoint('retryMailSent'); return screen; }
        // A newly submitted age step already requested a fresh email.
        if (checks.ageSubmitted) { checkpoint('retryMailSent'); return screen; }
        return false;
      }
      if (['link', 'code', 'password'].includes(screen)) return screen;
      if (screen === 'challenge') fail('challenge', 'Hark 要求额外身份验证，请在账号页面完成后点击继续');
      if (screen === 'existing') fail('existing', '此邮箱已有密码，已停止新账号注册；请更换邮箱模板');
      const err = await this.js('error');
      if (err === 'send' && screen === 'age') {
        // 页面明说链接没发出去：先等 8 秒再点一次「继续」，再不行等 15 秒点第二次；还失败就停下，用户过几分钟点继续会重新提交
        if (Date.now() < retryAt) return false;
        if (!retryAt) { retryAt = Date.now() + 8000; return false; }
        if (sendFails >= 2) { checkpoint('ageSubmitted', false); fail('mail_send', 'Hark 暂时发不出验证邮件（多半是短时间内发得太多），请等几分钟后点击继续'); }
        sendFails++; checkpoint('ageSubmitted', false);
        if (await this.js('submit-age')) checkpoint('ageSubmitted');
        retryAt = Date.now() + (sendFails === 1 ? 15000 : 10000);
        return false;
      }
      if (err) fail('registration_refused', 'Hark 拒绝了当前注册步骤，请查看账号页面的提示后继续');
      if (screen === 'entry' && !checks.entrySubmitted) {
        if (await this.js('fill-entry', { email: this.run.email })) {
          await pause(200, this.signal);
          if (await this.js('submit-entry')) checkpoint('entrySubmitted');
        }
      } else if (screen === 'age' && !checks.ageSubmitted) {
        if (!ageFilled) { ageFilled = await this.js('fill-age', { birthday: p.birthday }); await pause(200, this.signal); }
        if (ageFilled && await this.js('submit-age')) checkpoint('ageSubmitted');
      }
      return false;
    }, 75, '注册页面未继续。若网络中断导致提交结果不明，请查看页面；系统不会自动重复发送验证邮件');
  }
  async verify(proof) {
    // A one-time link may already have completed its redirect before an earlier
    // timeout or stop. Confirm this account's session before consuming it again.
    const verified = () => this.emailVerified();
    if (await verified()) return;
    if (proof.kind === 'link') {
      const url = verificationUrl(proof.url); if (!url) fail('verification', '验证链接不在允许范围内');
      await this.navigate(url).catch(() => { this.signal.throwIfAborted(); });
    } else {
      if (!await this.js('fill-code', { code: proof.code })) fail('verification', '当前页面没有邮件验证码输入框');
      await pause(200, this.signal); if (!await this.js('submit-code')) fail('verification', '邮件验证码未能提交');
    }
    await this.wait(verified, 40, '邮箱验证尚未确认返回 Hark，已保留原账号；请检查网络或原页面后继续，不必重新注册');
  }
  async password(password, { checkpoint, checks }) {
    await this.assertIdentity();
    await this.wait(async () => {
      const screen = await this.js('screen');
      if (screen === 'password') {
        if (!checks.passwordSubmitted) {
          await this.js('fill-password', { password }); await pause(200, this.signal);
          if (await this.js('submit-password')) checkpoint('passwordSubmitted');
        }
        if (await this.js('error')) fail('password', 'Hark 未接受密码，请查看页面提示后继续');
        return false;
      }
      // An authenticated session on set-password still has not set a password.
      if (this.wc().getURL().includes('/set-password')) return false;
      if (!await this.ownSession()) return false;
      // Password provider metadata is not exposed by get-session. Successful navigation after
      // the native password form submission is the confirmation used by Hark itself.
      if (!checks.passwordSubmitted) fail('password_unknown', '已登录但未确认设置密码，请核对账号页面后继续');
      return true;
    }, 60);
    await this.assertIdentity();
  }
  async nickname(nickname) {
    await this.assertIdentity();
    let profile = await this.api('/api/profile');
    const name = p => p?.profile?.nickname ?? p?.nickname ?? p?.data?.profile?.nickname;
    if (name(profile) !== nickname) {
      const r = await this.api('/api/profile', 'PATCH', { updates: { nickname } });
      if (!r || r.error || r.success === false) fail('nickname', 'Hark 昵称保存失败，请检查后继续');
    }
    await this.wait(async () => name(await this.api('/api/profile')) === nickname, 15, '未能确认 Hark 昵称已保存');
  }
  async avatar(avatar, { checkpoint, checks }) {
    await this.assertIdentity();
    const user = await this.ownSession(true);
    if (!checks.avatarBefore) checkpoint('avatarBefore', { image: user.image || '', monogramColor: user.monogramColor || '' });
    const changed = async () => {
      const u = await this.ownSession(true);
      return !!u?.image && (checks.avatarUploadReceipt ? imageHash(u.image) === checks.avatarUploadReceipt.imageHash : u.image !== checks.avatarBefore.image);
    };
    if (checks.avatarSubmitted && await changed()) return;
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(avatar) || avatar.length > 4e6) fail('avatar_image', '模板头像无法读取，请重新选择头像');
    // This is Hark's own PUT /api/account/photo flow observed in its live settings
    // module. Match its 256px WebP encoding, credentials and locale header. Avoid
    // the native OS file picker and crop dialog, which require foreground input.
    checkpoint('avatarSubmitted');
    this.signal.throwIfAborted();
    const wc = this.wc();
    if (new URL(wc.getURL()).origin !== 'https://hark.com') fail('origin', '请先返回 Hark 页面');
    let result;
    try {
      result = await wc.executeJavaScript(`(async()=>{const c=new AbortController(),timer=setTimeout(()=>c.abort(),30000);try{
        const bytes=Uint8Array.from(atob(${JSON.stringify(avatar.split(',')[1])}),x=>x.charCodeAt(0));
        const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
        const canvas=document.createElement('canvas');canvas.width=256;canvas.height=256;
        const ctx=canvas.getContext('2d');if(!ctx)return {ok:false,code:'image'};
        ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(bitmap,0,0,256,256);bitmap.close();
        const body=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',0.9));if(!body)return {ok:false,code:'image'};
        const r=await fetch('/api/account/photo',{method:'PUT',credentials:'include',headers:{'Content-Type':body.type,'X-Hark-Locale':document.querySelector('meta[name="hark-locale"]')?.content||'en'},body,signal:c.signal});
        if(!r.ok)return {ok:false,status:r.status};const j=await r.json();
        return {ok:!j.error&&typeof j.image==='string'&&!!j.image,image:j.image};
      }catch{return {ok:false,code:'request'}}finally{clearTimeout(timer)}})()`);
    } catch { this.signal.throwIfAborted(); }
    this.signal.throwIfAborted();
    if (!result?.ok) fail('avatar_upload', result?.status === 401 ? '头像上传需要重新登录，请在原账号登录后继续' : 'Hark 头像上传未确认成功，已保留原账号，请检查网络后继续');
    let image; try { image = new URL(result.image, 'https://hark.com'); } catch {}
    if (!image || image.protocol !== 'https:') fail('avatar_upload', 'Hark 返回了无法确认的头像地址，已暂停');
    checkpoint('avatarUploadReceipt', { imageHash: imageHash(result.image), at: Date.now() });
    await this.wait(changed, 25, '头像上传已返回成功，但尚未读到服务端资料更新；可继续原账号核实，无需重新注册');
  }
  observeSecure(wc = this.wc()) {
    this.keepRunning(wc);
    if (this.observers.has(wc.id)) return;
    const dbg = wc.debugger;
    let attached = false;
    if (!dbg.isAttached()) { try { dbg.attach('1.3'); attached = true; } catch { return; } }
    const responses = new Map();
    const onMessage = async (_e, method, p) => {
      if (this.signal.aborted) return;
      if (method === 'Network.requestWillBeSent') {
        let u; try { u = new URL(p.request.url); } catch { return; }
        if (!this.requestDispatched && this.secureRequestText && u.origin === 'https://hark.com' && u.pathname === '/api/messages/send' && p.request.method === 'POST') {
          try {
            const body = JSON.parse(p.request.postData);
            if (String(body.message || '').replace(/\s+/g, '') !== this.secureRequestText.replace(/\s+/g, '')) return;
            if (typeof body.conversationId !== 'string' || !body.conversationId) return;
            this.requestDispatched = true; this.confirmConversation?.(body.conversationId); this.confirmRequest?.();
          } catch {}
        }
        if (u.origin !== 'https://hark.com' || !/^\/api\/secrets(?:\/collected)?$/.test(u.pathname) || p.request.method !== 'POST' || !this.submittingToken) return;
        let body; try { body = JSON.parse(p.request.postData); } catch { return; }
        const binding = this.submissionBinding;
        if (!binding || body.type !== binding.type || String(body.scope || '').trim().toLowerCase() !== binding.scope ||
          body.conversationId && body.conversationId !== binding.conversationId ||
          body.label && binding.title && body.label !== binding.title ||
          u.pathname === '/api/secrets' && body.conversationId !== binding.conversationId) return;
        responses.set(p.requestId, { status: 0, binding });
      } else if (method === 'Network.responseReceived' && responses.has(p.requestId)) {
        responses.get(p.requestId).status = p.response.status;
      } else if (method === 'Network.loadingFailed') responses.delete(p.requestId);
      else if (method === 'Network.loadingFinished' && responses.has(p.requestId)) {
        const { status, binding } = responses.get(p.requestId); responses.delete(p.requestId);
        if (status < 200 || status >= 300 || binding.requestId !== this.secretBinding?.requestId || binding.dispatchId !== this.secretBinding?.dispatchId) return;
        try {
          const r = await dbg.sendCommand('Network.getResponseBody', { requestId: p.requestId });
          const j = JSON.parse(r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body);
          if (!j.error && j.success !== false && (j.success === true || j.id || j.secret?.id)) {
            this.secureSaved = true; this.confirmToken?.();
          }
        } catch {}
      }
    };
    dbg.on('message', onMessage); dbg.sendCommand('Network.enable').catch(() => {});
    this.observers.set(wc.id, { dbg, onMessage, attached });
  }
  frames() {
    return [this.wc(), ...this.otherContents()].filter(wc => !wc.isDestroyed()).flatMap(wc => {
      this.observeSecure(wc); return wc.mainFrame.framesInSubtree;
    }).filter(f => { try { const u = new URL(f.url); return u.protocol === 'https:' && ['hark.com', 'secure.hark.com', 'secured.hark.com'].includes(u.hostname) && !u.port; } catch { return false; } });
  }
  async openSecureForm(binding) {
    if (!binding?.requestId || !binding.dispatchId) return false;
    const contents = [...new Map([this.wc(), ...this.otherContents()].filter(wc => !wc.isDestroyed()).map(wc => [wc.id, wc])).values()];
    const targets = [];
    for (const wc of contents) {
      const frame = wc.mainFrame;
      try { if (new URL(frame.url).origin !== 'https://hark.com') continue; } catch { continue; }
      this.observeSecure(wc);
      const point = await this.js('secure-open-target', { binding }, frame);
      if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) targets.push({ wc, frame });
    }
    if (targets.length !== 1) return false;
    await this.assertIdentity();
    if (this.secretBinding && (this.secretBinding.requestId !== binding.requestId || this.secretBinding.dispatchId !== binding.dispatchId)) return false;
    const { wc, frame } = targets[0];
    // Recheck immediately before using Chromium's input path. Only main-frame
    // opener coordinates are used, so no child-frame offset can hit another UI.
    const point = await this.js('secure-open-target', { binding }, frame);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    const mouse = type => this.bounded(() => wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: point.x, y: point.y,
      ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) }), 8500);
    await mouse('mouseMoved'); await mouse('mousePressed'); await mouse('mouseReleased');
    return true;
  }
  async secureFrame(binding = this.secretBinding) {
    if (!binding) return null;
    for (const f of this.frames()) if (await this.js('secure-present', { binding }, f)) return f;
    return null;
  }
  async secretHistory(checks, checkpoint) {
    let id = checks.secureConversationId;
    if (!id && checks.secureRequested && new URL(this.wc().getURL()).pathname === '/chat') {
      const main = await this.api('/api/conversations/main?timezone=' + encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone));
      if (typeof main?.conversationId === 'string' && main.conversationId) { id = main.conversationId; checkpoint('secureConversationId', id); }
    }
    return id ? this.api('/api/messages/history?conversationId=' + encodeURIComponent(id) + '&v=2') : null;
  }
  async githubSecretIds(binding) {
    if (!binding || !binding.title) return null;
    const result = await this.api('/api/secrets');
    const items = Array.isArray(result) ? result : result?.secrets || result?.items || result?.data?.secrets;
    if (!Array.isArray(items)) return null;
    return items.filter(s => s && typeof s.id === 'string' && s.type === binding.type && String(s.scope || '').trim().toLowerCase() === binding.scope &&
      (s.label || s.title) === binding.title).map(s => s.id);
  }
  async saveGithubToken(p, { checkpoint, checks }) {
    await this.assertIdentity();
    if (checks.tokenSaveConfirmed) return;
    this.observeSecure(); this.confirmToken = () => checkpoint('tokenSaveConfirmed');
    const inspect = async () => {
      if (checks.tokenSaveConfirmed || this.secureSaved) { checkpoint('tokenSaveConfirmed'); return true; }
      const history = await this.secretHistory(checks, checkpoint);
      const current = githubSecretRequest(history);
      if (history) {
        if (this.secretBinding?.requestId !== current?.requestId) this.secureSaved = false;
        this.secretBinding = current ? (({ answered, ...binding }) => binding)(current) : null;
        if (current) checkpoint('githubSecretRequest', this.secretBinding);
      }
      if (current?.answered) {
        checkpoint('githubSecretReceipt', { ok: true, dispatchId: current.dispatchId, requestId: current.requestId });
        checkpoint('tokenSaveConfirmed'); return true;
      }
      const binding = this.secretBinding;
      if (checks.tokenSubmitted && binding && checks.tokenBaselineRequestId === binding.requestId &&
        checks.tokenBaselineDispatchId === binding.dispatchId && Array.isArray(checks.tokenBeforeIds)) {
        const ids = await this.githubSecretIds(binding);
        if (ids?.some(id => !checks.tokenBeforeIds.includes(id))) { checkpoint('tokenSaveConfirmed'); return true; }
      }
      return false;
    };
    if (await inspect()) return;
    if (checks.tokenSubmitted) fail('token_uncertain', 'token 提交结果尚未确认，请核对原安全表单后继续；未重复填写或提交');
    const message = githubTokenRequest(p);
    this.secureRequestText = message;
    this.confirmConversation = id => checkpoint('secureConversationId', id);
    this.confirmRequest = () => { checkpoint('secureRequested'); checkpoint('secureDispatchConfirmed'); };
    if (!this.secretBinding && !checks.secureDispatchConfirmed) {
      let state = await this.js('composer-state', { message });
      if (state?.sent) this.confirmRequest();
      else {
        const old = typeof p.secureRequest === 'string' ? p.secureRequest.trim() : '';
        const safeOld = old && old !== message && ![p.password, p.githubToken, p.githubMcpToken].some(v => v && old.includes(v)) && !/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/.test(old);
        if (checks.secureRequested && !state?.matching && safeOld) {
          const oldState = await this.js('composer-state', { message: old });
          if (oldState?.matching && await this.js('composer-replace', { from: old, message })) state = await this.js('composer-state', { message });
          else if (oldState?.sent) { this.confirmRequest(); }
        }
        if (!checks.secureDispatchConfirmed) {
          if (!state?.matching && !checks.secureRequested) await this.navigate('https://hark.com/chat');
          if (checks.secureRequested && !state?.matching) fail('secure_request_unknown', '上次安全表单请求的发送结果不明，请查看原对话；未自动重复发送');
          await this.wait(() => this.js('composer-fill', { message }), 40, '未识别到空白的 Hark 消息输入框，请返回对话页面后继续');
          await this.wait(async () => {
            const state = await this.js('composer-state', { message });
            if (this.requestDispatched || state?.sent) { this.confirmRequest(); return true; }
            if (!state?.matching) return false;
            const point = await this.js('composer-send-target'); if (!point) return false;
            checkpoint('secureRequested');
            const dbg = this.wc().debugger;
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
            await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
            await pause(700, this.signal); return false;
          }, 40, '请求文字已保留，但尚未确认发送，请检查网络后继续原账号');
        }
      }
    }
    const saved = {};
    const frame = await this.wait(async () => {
      if (await inspect()) return saved;
      const binding = this.secretBinding;
      if (!binding) return false;
      let found = await this.secureFrame(binding);
      if (!found) { await this.openSecureForm(binding); found = await this.secureFrame(binding); }
      return found;
    }, 120, '尚未识别到当前账号提出的 GitHub token 安全表单，请查看原对话后继续');
    if (frame === saved || await inspect()) return;
    const binding = this.secretBinding;
    if (!binding) fail('secure_form', '安全表单请求已改变，请查看原对话后继续');
    checkpoint('tokenFormOpened');
    const ids = await this.githubSecretIds(binding);
    if (ids) { checkpoint('tokenBeforeIds', ids); checkpoint('tokenBaselineRequestId', binding.requestId); checkpoint('tokenBaselineDispatchId', binding.dispatchId); }
    await this.assertIdentity();
    if (!await this.js('secure-fill', { binding, token: p.githubMcpToken }, frame)) fail('secure_form', '未能确定唯一的 token 输入框，或已有人工输入；请查看原安全表单后继续');
    await pause(250, this.signal);
    if (await inspect()) return;
    if (binding.requestId !== this.secretBinding?.requestId || binding.dispatchId !== this.secretBinding?.dispatchId) fail('secure_form', '安全表单请求已改变，请查看原对话后继续');
    await this.assertIdentity();
    checkpoint('tokenSubmitted'); this.submittingToken = true; this.submissionBinding = { ...binding, conversationId: checks.secureConversationId };
    if (!await this.js('secure-submit', { binding }, frame)) { this.submittingToken = false; checkpoint('tokenSubmitted', false); fail('secure_form', '安全表单未能提交，请查看原窗口后继续'); }
    await this.wait(inspect, 35, 'token 已提交，但尚未确认安全保存；已保留原账号，避免重复提交');
  }
  async finish(p) { await this.assertIdentity(); await this.mirror(this.run, p); }
  async dispose() {
    for (const { dbg, onMessage, attached } of this.observers.values()) { try { dbg.removeListener('message', onMessage); if (attached) dbg.detach(); } catch {} }
    this.observers.clear();
    for (const { wc, previous } of this.throttledContents.values()) { try { if (!wc.isDestroyed()) wc.setBackgroundThrottling(previous); } catch {} }
    this.throttledContents.clear();
    this.responses.clear();
  }
}

module.exports = { HarkRegistrationAdapter, pageOperation, githubSecretRequest, githubSecretReceipt };
