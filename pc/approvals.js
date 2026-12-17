'use strict';
// HarkTabs 专属批准卡片：电脑 MCP 需要批准时，把请求放到发起请求的那个 Hark 账号的窗口里（电脑和手机都显示）。
// 卡片内容是固定模板，只用 pc-workspaces.js 那几个 *Dialog() 生成的字段（message / detail / buttons / defaultId / cancelId），不放 AI 生成的文字。
// 谁先回答算谁的（电脑或手机），回答一次后其他地方的卡片消失；超时 / 取消 = 没有回答（调用方按拒绝处理）。
const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');

const MAX_ITEMS = 20;
const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
// 按账号限时信任：只能选这三档（分钟）。只存在内存里，重启 HarkTabs 就没了，不写配置文件。
const TRUST_MINUTES = Object.freeze([15, 60, 240]);
const validTrustMs = ms => Number.isInteger(ms) && TRUST_MINUTES.some(m => m * 60000 === ms);
// 各个 *Dialog() 的约定：0 = 拒绝，1 = 允许一次（或同等的一次性允许），2 = 允许并记住 / 加入名单（永久规则）。
// 信任期内自动允许只选 1，不会替你写永久规则。
const ALLOW_ONCE = 1;
const canTrust = pub => pub.buttons.length > ALLOW_ONCE && pub.cancelId !== ALLOW_ONCE && !pub.noTrust;

class ApprovalHub extends EventEmitter {
  constructor({ now = Date.now, timers = { setTimeout, clearTimeout } } = {}) {
    super();
    this.now = now;
    this.timers = timers;
    this.items = new Map(); // id -> { pub, resolve, timer }
    this.trusts = new Map(); // accountId -> { until, timer }
    this.version = 0;
  }
  changed() { this.version++; this.emit('change'); }
  // 返回 { id, promise, cancel }；promise 解析为 { choice, via }，被取消 / 超时则为 null
  // trust=false：这张卡片不吃信任期（例如统筹中心删除不干净或未合入 main 的 worktree），一定放卡片等人回答
  offer({ accountId, kind, dialog, ttlMs = 120000, trust = true } = {}) {
    if (typeof accountId !== 'string' || !accountId) throw Error('accountId is required');
    const d = dialog && typeof dialog === 'object' ? dialog : {};
    const buttons = (Array.isArray(d.buttons) ? d.buttons : []).filter(b => typeof b === 'string').slice(0, 4).map(b => b.slice(0, 40));
    if (buttons.length < 2) throw Error('dialog needs at least two buttons');
    const inRange = n => Number.isInteger(n) && n >= 0 && n < buttons.length;
    const cancelId = inRange(d.cancelId) ? d.cancelId : 0;
    const defaultId = inRange(d.defaultId) ? d.defaultId : cancelId;
    // 这个账号在信任期内：不放卡片，直接按「允许一次」处理（只对发起请求的这个账号）
    const until = this.trustUntil(accountId);
    if (until && trust !== false && buttons.length > ALLOW_ONCE && cancelId !== ALLOW_ONCE) {
      const auto = { accountId: accountId.slice(0, 200), kind: str(kind, 40), choice: ALLOW_ONCE, button: buttons[ALLOW_ONCE], remainingMs: until - this.now() };
      this.emit('auto', auto);
      return { id: '', auto: true, promise: Promise.resolve({ choice: ALLOW_ONCE, via: 'trust' }), cancel: () => false };
    }
    while (this.items.size >= MAX_ITEMS) this.finish(this.items.keys().next().value, null); // 不会发生（确认通道一次只问一个），兜底
    const id = randomBytes(12).toString('base64url');
    const createdAt = this.now();
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, 30 * 60000) : 120000;
    const pub = { id, accountId: accountId.slice(0, 200), kind: str(kind, 40), message: str(d.message, 300), detail: str(d.detail, 8000),
      buttons, defaultId, cancelId, createdAt, expiresAt: createdAt + ttl, ...(trust === false ? { noTrust: true } : {}) };
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const timer = setTimeout(() => this.finish(id, null), ttl);
    this.items.set(id, { pub, resolve, timer });
    this.changed();
    return { id, promise, cancel: () => this.finish(id, null) };
  }
  finish(id, result) {
    const item = this.items.get(id);
    if (!item) return false;
    this.items.delete(id);
    clearTimeout(item.timer);
    item.resolve(result);
    this.changed();
    return true;
  }
  // 回答：choice 必须是按钮范围内的整数；只算第一次，之后返回 false。
  // trustMs（可选）：同时信任这个账号一段时间，只能是 15 / 60 / 240 分钟，且 choice 必须是「允许一次」；不合法整个回答都不算
  answer(id, choice, via = 'pc', trustMs) {
    const item = this.items.get(typeof id === 'string' ? id : '');
    if (!item || !Number.isInteger(choice) || choice < 0 || choice >= item.pub.buttons.length) return false;
    const by = via === 'phone' ? 'phone' : 'pc';
    if (trustMs !== undefined && trustMs !== null) {
      if (!validTrustMs(trustMs) || choice !== ALLOW_ONCE || !canTrust(item.pub)) return false;
      this.finish(item.pub.id, { choice, via: by, trustMs });
      this.setTrust(item.pub.accountId, trustMs, by); // 同一账号已在排队的卡片也一起放行（setTrust 里做）
      return true;
    }
    return this.finish(item.pub.id, { choice, via: by });
  }
  // ---- 按账号限时信任 ----
  // 返回到期时间（ms），时长不合法返回 0。再次设置会覆盖（重新计时）
  setTrust(accountId, ms, via = 'pc') {
    if (typeof accountId !== 'string' || !accountId || !validTrustMs(ms)) return 0;
    accountId = accountId.slice(0, 200);
    this.clearTrustTimer(accountId);
    const until = this.now() + ms;
    const timer = this.timers.setTimeout(() => this.expireTrust(accountId), ms);
    timer?.unref?.();
    this.trusts.set(accountId, { until, timer });
    this.emit('trust', { accountId, until, ms, via: via === 'phone' ? 'phone' : 'pc', reason: 'set' });
    // 同一个账号已经在排队的卡片：一起按「允许一次」放行（别的账号不动；没有「允许一次」按钮的卡片不动）
    for (const { pub } of [...this.items.values()]) {
      if (pub.accountId !== accountId || !canTrust(pub)) continue;
      this.emit('auto', { accountId, kind: pub.kind, choice: ALLOW_ONCE, button: pub.buttons[ALLOW_ONCE], remainingMs: ms, queued: true });
      this.finish(pub.id, { choice: ALLOW_ONCE, via: 'trust' });
    }
    this.changed();
    return until;
  }
  clearTrustTimer(accountId) { const t = this.trusts.get(accountId); if (t) this.timers.clearTimeout(t.timer); }
  // 到期时间；没有信任或已过期返回 0（过期的顺手清掉）
  trustUntil(accountId) {
    const t = this.trusts.get(accountId);
    if (!t) return 0;
    if (t.until > this.now()) return t.until;
    this.expireTrust(accountId);
    return 0;
  }
  expireTrust(accountId) {
    const t = this.trusts.get(accountId);
    if (!t) return false;
    if (t.until > this.now()) { // 计时器早到了一点：按剩下的再等
      this.timers.clearTimeout(t.timer);
      t.timer = this.timers.setTimeout(() => this.expireTrust(accountId), t.until - this.now()); t.timer?.unref?.();
      return false;
    }
    this.trusts.delete(accountId);
    this.timers.clearTimeout(t.timer);
    this.emit('trust', { accountId, until: 0, reason: 'expired' });
    this.changed();
    return true;
  }
  // 提前取消；没有信任返回 false
  cancelTrust(accountId) {
    const t = this.trusts.get(accountId);
    if (!t) return false;
    this.trusts.delete(accountId);
    this.timers.clearTimeout(t.timer);
    this.emit('trust', { accountId, until: 0, reason: 'cancel' });
    this.changed();
    return true;
  }
  has(id) { return this.items.has(id); }
  get(id) { const x = this.items.get(id); return x ? { ...x.pub, buttons: [...x.pub.buttons] } : null; }
  // 公开字段，最早的在前
  list(accountId) {
    const out = [];
    for (const { pub } of this.items.values()) if (accountId === undefined || pub.accountId === accountId) out.push({ ...pub, buttons: [...pub.buttons] });
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }
  cancelAll() { for (const id of [...this.items.keys()]) this.finish(id, null); }
}

module.exports = { ApprovalHub, MAX_ITEMS, TRUST_MINUTES, validTrustMs, canTrust, ALLOW_ONCE };
