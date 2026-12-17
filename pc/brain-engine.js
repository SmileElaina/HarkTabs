'use strict';

const { randomBytes, randomUUID, createHash, timingSafeEqual } = require('node:crypto');
const { canCall, callableTeams, isMaster } = require('./brain-policy');
const hash = s => createHash('sha256').update(s).digest('hex');
const active = j => ['queued', 'sending', 'running', 'needs_input'].includes(j.state);
const occupying = j => ['sending', 'running', 'needs_input'].includes(j.state) || j.remoteUncertain;

class BrainEngine {
  constructor({ config, store, save, changed, transport, now = Date.now }) {
    Object.assign(this, { config, store, save, changed, transport, now });
    store.connections ||= [];
    store.jobs ||= [];
    // A restart cannot prove whether a remote send was accepted. Never replay it.
    for (const j of store.jobs) if (active(j)) {
      j.remoteUncertain = j.state !== 'queued'; j.state = 'interrupted'; j.error = '程序重启，未自动重发任务'; j.endedAt = now();
    }
    this.controllers = new Map();
    this.persist();
  }
  persist() { this.save(); this.changed(); }
  connection(id) {
    const c = this.store.connections.find(c => c.id === id && !c.revoked);
    const a = c && this.config().accounts.find(a => a.id === c.accountId);
    if (!c || !isMaster(this.config(), a) || !this.config().brain.enabled) throw Error('请开启协作组，并把这个账号设为主控');
    return c;
  }
  createConnection(accountId, conversationId) {
    const a = this.config().accounts.find(a => a.id === accountId);
    if (!isMaster(this.config(), a)) throw Error('请先把这个账号设为协作组的主控');
    if (conversationId != null && (typeof conversationId !== 'string' || conversationId.length > 200)) throw Error('会话 ID 无效');
    const token = randomBytes(32).toString('base64url');
    const c = { id: randomUUID(), accountId, conversationId: conversationId?.trim() || '', tokenHash: hash(token), createdAt: this.now() };
    this.store.connections.push(c); this.persist();
    return { id: c.id, token };
  }
  authenticate(token) {
    if (typeof token !== 'string' || token.length > 200) throw Error('无效凭据');
    const digest = Buffer.from(hash(token), 'hex');
    const c = this.store.connections.find(c => !c.revoked && typeof c.tokenHash === 'string' &&
      /^[a-f0-9]{64}$/.test(c.tokenHash) && timingSafeEqual(Buffer.from(c.tokenHash, 'hex'), digest));
    if (!c) throw Error('无效凭据');
    return this.connection(c.id);
  }
  revoke(id) {
    const c = this.store.connections.find(c => c.id === id);
    if (c) c.revoked = true;
    this.persist();
  }
  reconcile() {
    for (const j of this.store.jobs.filter(active)) {
      let allowed = false;
      try { const c = this.connection(j.connectionId); allowed = canCall(this.config(), c.accountId, j.workerId); } catch {}
      if (!allowed) {
        this.controllers.get(j.id)?.abort();
        j.state = 'revoked'; j.error = '权限已撤销，已停止本地跟踪；远端任务可能仍在执行'; j.endedAt = this.now();
      }
    }
    this.persist();
    this.drain();
  }
  listAgents(connectionId) {
    const c = this.connection(connectionId), cfg = this.config();
    return cfg.accounts.filter(a => canCall(cfg, c.accountId, a.id)).map(a => ({
      id: a.id, name: a.name, role: 'worker', groups: callableTeams(cfg, c.accountId, a.id).map(g => g.name),
      ...this.transport.status(a.id), busy: !!this.transport.status(a.id).busy ||
        !!this.store.localRuns?.some(r => r.masterId === a.id && ['planning','routing','executing','summarizing'].includes(r.state)) ||
        this.store.jobs.some(j => j.workerId === a.id && occupying(j))
    }));
  }
  readTask(connectionId, id) {
    const c = this.connection(connectionId), j = this.store.jobs.find(j => j.id === id && j.connectionId === c.id);
    if (!j) throw Error('任务不存在或不属于此连接');
    if (!canCall(this.config(), c.accountId, j.workerId)) throw Error('对该账号的权限已撤销');
    return { ...j };
  }
  listTasks(connectionId) {
    const c = this.connection(connectionId);
    return this.store.jobs.filter(j => j.connectionId === c.id && canCall(this.config(), c.accountId, j.workerId)).slice(-100)
      .map(j => ({ id: j.id, workerId: j.workerId, state: j.state, title: j.prompt?.slice(0, 120), parentTaskId: j.parentTaskId,
        conversationId: j.conversationId, message: j.message, error: j.error, createdAt: j.createdAt }));
  }
  async followup(connectionId, args = {}) {
    const previous = this.readTask(connectionId, args.id);
    if (previous.state !== 'done' || !previous.conversationId) throw Error('只能继续已经完成并有会话记录的任务');
    return this.spawn(connectionId, { task: args.task, requestId: args.requestId, target: previous.workerId, parentTaskId: previous.id });
  }
  async spawn(connectionId, args = {}, allowedIds = null) {
    const c = this.connection(connectionId), cfg = this.config();
    if (typeof args.task !== 'string' || !args.task.trim() || args.task.length > 32000) throw Error('任务长度必须为 1–32000 字符');
    if (typeof args.requestId !== 'string' || !args.requestId || args.requestId.length > 100) throw Error('需要唯一 requestId，重试时复用以防重复执行');
    const previous = this.store.jobs.find(j => j.connectionId === c.id && j.requestId === args.requestId);
    if (previous) {
      if (previous.prompt !== args.task || previous.requestedTarget !== (args.target || null) || previous.requestedGroup !== (args.group || null) || (previous.parentTaskId || null) !== (args.parentTaskId || null)) throw Error('requestId 已用于不同任务');
      return this.readTask(connectionId, previous.id);
    }
    let candidates = this.listAgents(c.id).filter(a => a.ready && (a.remainingPct == null || a.remainingPct >= cfg.brain.reservePct));
    if (allowedIds) candidates = candidates.filter(a => allowedIds.includes(a.id));
    if (args.target !== undefined) candidates = candidates.filter(a => a.id === args.target);
    if (args.group !== undefined) candidates = candidates.filter(a => a.groups?.includes(args.group));
    const queued = id => this.store.jobs.filter(j => j.workerId === id && j.state === 'queued').length;
    candidates.sort((a, b) => Number(a.busy) - Number(b.busy) || queued(a.id) - queued(b.id) || (b.remainingPct ?? 0) - (a.remainingPct ?? 0));
    const target = candidates[0];
    if (!target) throw Error('没有已授权且已就绪的目标账号；用 list_agents 检查');
    const parent = args.parentTaskId && this.readTask(connectionId, args.parentTaskId);
    // Reservation occurs synchronously, before any await, including the sending phase.
    const j = { id: randomUUID(), connectionId: c.id, sourceId: c.accountId, sourceConversationId: c.conversationId,
      workerId: target.id, requestId: args.requestId, prompt: args.task, requestedTarget: args.target || null,
      requestedGroup: args.group || null, parentTaskId: parent?.id || null, resumeConversationId: parent?.conversationId || null,
      state: target.busy ? 'queued' : 'sending', createdAt: this.now(), result: '', error: '' };
    this.store.jobs.push(j); this.persist();
    if (j.state !== 'queued') this.start(j);
    return { ...j };
  }
  start(j) {
    const cfg = this.config(), c = this.connection(j.connectionId);
    j.state = 'sending'; this.persist();
    const ctrl = new AbortController(); this.controllers.set(j.id, ctrl);
    const timer = setTimeout(() => {
      if (active(j)) { j.state = 'timeout'; j.error = '本地等待超时，远端执行状态未知'; j.endedAt = this.now(); ctrl.abort(); this.persist(); }
    }, cfg.brain.timeoutMin * 60000);
    Promise.resolve().then(async () => {
      this.connection(c.id);
      if (!active(j) || !canCall(this.config(), c.accountId, j.workerId)) throw Error('派遣前权限已撤销');
      j.remoteUncertain = true; this.persist();
      const result = await this.transport.run({ ...j, notificationOrigin: 'controlled', notificationKind: 'collaboration' }, { signal: ctrl.signal, onProgress: progress => {
        if (active(j)) { j.state = progress.state; j.message = progress.message; this.persist(); }
      }, onStarted: convId => {
        if (active(j)) { j.state = 'running'; j.conversationId = convId; this.persist(); }
      } });
      if (active(j)) {
        this.connection(c.id);
        if (!canCall(this.config(), c.accountId, j.workerId)) throw Error('权限已撤销');
        if (typeof result !== 'string' || !result.trim()) throw Error('没有取得有效的执行结果');
        j.state = 'done'; j.message = ''; j.remoteUncertain = false; j.result = result.slice(0, 64000); j.endedAt = this.now();
      }
    }).catch(e => {
      if (active(j)) { j.state = 'error'; j.error = e.message || String(e); j.endedAt = this.now(); }
    }).finally(() => { clearTimeout(timer); this.controllers.delete(j.id); this.persist(); this.drain(); });
  }
  drain() {
    if (this.closing) return;
    for (const j of this.store.jobs.filter(j => j.state === 'queued')) {
      try {
        const c = this.connection(j.connectionId);
        if (!canCall(this.config(), c.accountId, j.workerId)) throw Error('账号授权已撤销');
        const worker = this.listAgents(c.id).find(a => a.id === j.workerId);
        if (worker?.ready && !worker.busy) this.start(j);
      } catch (e) { j.state = 'revoked'; j.error = e.message; j.endedAt = this.now(); this.persist(); }
    }
  }
  cancel(connectionId, id) {
    const visible = this.readTask(connectionId, id), j = this.store.jobs.find(j => j.id === visible.id);
    if (active(j)) { j.state = 'canceled'; j.error = '已停止本地等待；远端任务可能仍在执行'; j.endedAt = this.now(); this.controllers.get(j.id)?.abort(); this.persist(); }
    return { ...j };
  }
  async wait(connectionId, id, seconds = 20) {
    const until = this.now() + Math.max(0, Math.min(25, Number(seconds) || 0)) * 1000;
    let j = this.readTask(connectionId, id);
    while (active(j) && this.now() < until) {
      await new Promise(r => setTimeout(r, 250));
      j = this.readTask(connectionId, id);
    }
    return j;
  }
  close() { this.closing = true; for (const ctrl of this.controllers.values()) ctrl.abort(); }
}

module.exports = { BrainEngine, active };
