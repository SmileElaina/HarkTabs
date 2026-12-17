'use strict';

const { randomUUID, createHash } = require('node:crypto');
// Only recognized message fields are eligible; never guess the longest string.
const TEXT_PATHS = [['message'], ['prompt'], ['content'], ['text'], ['message', 'content'], ['message', 'text']];
const CONV_KEYS = ['conversationId', 'conversation_id', 'convId', 'threadId'];
const at = (o, p) => p.reduce((v, k) => v?.[k], o);
const put = (o, p, v) => { let obj = o; for (const k of p.slice(0, -1)) obj = obj[k]; obj[p.at(-1)] = v; };
function conversationId(o) {
  if (!o || typeof o !== 'object') return null;
  for (const key of CONV_KEYS) if (typeof o[key] === 'string' && o[key]) return o[key];
  if (typeof o.conversation?.id === 'string') return o.conversation.id;
  return o.data ? conversationId(o.data) : null;
}
function lastAssistant(o) {
  const snapshot = o?.conversation || o?.data || o;
  let list = Array.isArray(o) ? o : snapshot?.messages || [];
  // Current Hark snapshots use {log:[{kind:'message',id}], messages:{id:message}}.
  if (!Array.isArray(list) && list && Array.isArray(snapshot?.log)) {
    list = snapshot.log.filter(e => e.kind === 'message').map(e => list[e.id] && { ...list[e.id], id:list[e.id].id || e.id }).filter(Boolean);
  }
  if (!Array.isArray(list)) return null;
  for (const m of [...list].reverse()) {
    if (m?.role !== 'assistant' && m?.author?.role !== 'assistant' && m?.sender !== 'assistant') continue;
    const content = m.content ?? m.text;
    if (!(typeof content === 'string' ? content.trim() : Array.isArray(content) && content.some(p => p?.type === 'text' && p.text?.trim()))) continue;
    return m;
  }
  return null;
}
function assistantText(o) {
  const m = lastAssistant(o), content = m?.content ?? m?.text;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(c => c?.type === 'text' ? c.text : '').filter(Boolean).join('\n') : '';
}
const finished = state => ['unread', 'completed', 'complete', 'done', 'finished'].includes(state);
function explicitlyFinished(o) {
  return [o, o?.data, o?.conversation, lastAssistant(o)].some(v => v &&
    (finished(v.status) || v.completed === true || v.isComplete === true || v.isStreaming === false));
}
function messageTemplate(body, allowExisting = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!allowExisting && (CONV_KEYS.some(k => body[k]) || body.conversation?.id)) return null;
  if (allowExisting && (CONV_KEYS.filter(k => body[k]).length !== 1 || body.conversation?.id)) return null;
  // A retained transcript/attachments cannot be silently replayed into another task.
  if (['messages', 'attachments', 'files', 'images'].some(k => Array.isArray(body[k]) && body[k].length)) return null;
  const paths = TEXT_PATHS.filter(p => typeof at(body, p) === 'string');
  if (paths.length !== 1) return null;
  const copy = structuredClone(body); put(copy, paths[0], '');
  return { body: copy, textPath: paths[0] };
}
const newTemplate = body => messageTemplate(body);
function modernTemplate(tpl) {
  const b = tpl?.body;
  // Verified against Hark's Vite client: conversations.create POSTs
  // {title,timezone,autoTitle} to /api/conversations; messages.sendMessage POSTs
  // {timezone,conversationId,message,idempotencyKey,responseMessageId,expectedUserId}.
  // It creates a server conversation first, rather than inventing a client ID.
  const fields = ['timezone','conversationId','message','idempotencyKey','responseMessageId','expectedUserId'];
  if (!b || Object.keys(b).some(k => !fields.includes(k)) || fields.some(k => typeof b[k] !== 'string')) return null;
  return { ...structuredClone(tpl), conversationKey:'conversationId', createBody: { title:'HarkTabs subagent', timezone:b.timezone, autoTitle:true } };
}

const validConversation = value => typeof value === 'string' && !!value.trim() && value.length <= 200;
// Hash the complete snapshot, including its ordered log and user/tool records.
// Text equality alone cannot distinguish a completed turn from a newer turn.
const historyHash = history => createHash('sha256').update(JSON.stringify(history)).digest('hex');
const stopActions = '(?:stop|cancel|abort)';
function stopTemplate(request, origin) {
  // A captured stop must address only a conversation. Run/message IDs and
  // arbitrary extra parameters cannot safely be replayed on a later turn.
  if (request.method !== 'POST') return null;
  let url; try { url = new URL(request.url); } catch { return null; }
  if (url.origin !== origin || url.username || url.password || url.hash) return null;
  const scoped = url.pathname.match(new RegExp(`^/api/(?:conversations|threads)/([^/]+)/${stopActions}$`));
  if (!scoped && !new RegExp(`^/api/(?:messages|conversations|threads)/${stopActions}$`).test(url.pathname)) return null;
  let pathConversation = null;
  try { if (scoped) pathConversation = decodeURIComponent(scoped[1]); } catch { return null; }
  const query = [...url.searchParams];
  if (query.length > 1 || query.some(([key, value]) => !CONV_KEYS.includes(key) || !validConversation(value))) return null;
  let body = null, bodyKey = null;
  if (request.postData != null && request.postData !== '') {
    try { body = JSON.parse(request.postData); } catch { return null; }
    if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(key => !CONV_KEYS.includes(key) && key !== 'expectedUserId')) return null;
    const keys = CONV_KEYS.filter(key => Object.hasOwn(body, key));
    if (keys.length > 1 || keys.some(key => !validConversation(body[key])) || (Object.hasOwn(body, 'expectedUserId') && typeof body.expectedUserId !== 'string')) return null;
    bodyKey = keys[0] || null;
  }
  const targets = [pathConversation, query[0]?.[1], bodyKey && body[bodyKey]].filter(value => value != null);
  if (!targets.length || targets.some(value => !validConversation(value) || value !== targets[0])) return null;
  const conv = targets[0];
  if (bodyKey) body[bodyKey] = '';
  const path = scoped ? url.pathname.replace(/^(\/api\/(?:conversations|threads)\/)[^/]+(\/(?:stop|cancel|abort))$/, '$1{id}$2') : url.pathname;
  return { origin, conversationId:conv, path,
    queryKey:query[0]?.[0] || null, bodyKey, body };
}

function stopRequest(template, conv) {
  const url = new URL(template.origin + template.path.replace('{id}', encodeURIComponent(conv)));
  if (template.queryKey) url.searchParams.set(template.queryKey, conv);
  const body = template.body == null ? null : structuredClone(template.body);
  if (template.bodyKey && body) body[template.bodyKey] = conv;
  return { url:url.href, method:'POST', ...(body == null ? {} : {postData:JSON.stringify(body)}) };
}

class HarkTransport {
  constructor({ config, store, sessionFor, quota, save, changed, pollIntervalMs = 2500, onTaskOrigin = () => {}, onTaskAccepted = () => {} }) {
    Object.assign(this, { config, store, sessionFor, quota, save, changed, pollIntervalMs, onTaskOrigin, onTaskAccepted });
    store.templates ||= {}; store.replyEndpoints ||= {}; store.conversations ||= {}; store.createTemplates ||= {}; store.conversationTemplates ||= {}; store.sourceUncertain ||= {};
    store.stopTemplates ||= {}; store.statusEndpoints ||= {}; store.conversationUncertain ||= {}; store.conversationProjects ||= {}; store.completedTurns ||= {};
    for (const [id, conversations] of Object.entries(store.conversationTemplates)) {
      const captured = Object.values(conversations).reverse().find(t => t.origin === new URL(this.config().startUrl).origin && modernTemplate(t));
      if (captured) {
        if (!store.templates[id]) store.templates[id] = modernTemplate(captured);
        // The same Vite client reads arbitrary conversations through history v2;
        // /conversations/main initializes the main chat and is not an ID template.
        store.replyEndpoints[id] = { path:'/api/messages/history?conversationId={id}&v=2', origin:captured.origin };
      }
    }
    this.headers = new Map();
  }
  observeRequest(id, request) {
    let u; try { u = new URL(request.url); } catch { return; }
    if (u.origin !== new URL(this.config().startUrl).origin) return;
    const stop = stopTemplate(request, u.origin);
    if (stop) {
      (this.store.stopTemplates[id] ||= {})[stop.conversationId] = stop;
      this.captureHeaders(id, request, u.origin); this.save(); this.changed(); return;
    }
    if (request.method === 'GET') {
      if (u.pathname === '/api/conversations/status' && !u.search) {
        this.store.statusEndpoints[id] = {origin:u.origin, path:u.pathname};
        this.captureHeaders(id, request, u.origin); this.save(); this.changed(); return;
      }
      // Discover the reply route from real requests, never probe guessed endpoints.
      const match = u.pathname.match(/^\/api\/conversations\/([^/]+)(\/messages)?$/);
      const history = u.pathname === '/api/messages/history';
      const queryId = ['/api/messages','/api/messages/history'].includes(u.pathname) ? u.searchParams.get('conversationId') : null;
      if (match || queryId) {
        if (match && ['status','search','main'].includes(match[1])) {
          if (match[1] !== 'search') this.captureHeaders(id, request, u.origin);
          return;
        }
        this.store.replyEndpoints[id] = { path: match ? '/api/conversations/{id}' + (match[2] || '') : '/api/messages'+(history?'/history':'')+'?conversationId={id}'+(history?'&v=2':''), origin: u.origin };
        this.captureHeaders(id, request, u.origin);
        this.save(); this.changed();
      }
      if (u.pathname === '/api/conversations/status') this.captureHeaders(id, request, u.origin);
    }
    if (request.method !== 'POST' || !['/api/messages/send', '/api/conversations'].includes(u.pathname) || !request.postData) return;
    let body; try { body = JSON.parse(request.postData); } catch { return; }
    if (u.pathname === '/api/conversations') {
      if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(k => !['id','title','name','projectId','model','modelId','timezone','autoTitle'].includes(k))) return;
      const copy = structuredClone(body);
      for (const k of ['title','name']) if (Object.hasOwn(copy,k)) copy[k] = 'HarkTabs subagent';
      this.store.createTemplates[id] = { origin:u.origin, body:copy }; this.save(); this.changed(); return;
    }
    const conv = conversationId(body);
    if (conv) this.onTaskOrigin(id, conv, { source: 'direct', kind: 'native-message',
      order: request.taskOriginOrder, turnId: request.taskOriginRequestId });
    if (conv) this.store.conversations[id] = conv;
    if (conv && this.store.completedTurns[id]?.[conv]) { delete this.store.completedTurns[id][conv]; this.save(); this.changed(); }
    if (conv && Object.hasOwn(body, 'projectId') && (body.projectId === null || typeof body.projectId === 'string')) {
      (this.store.conversationProjects[id] ||= {})[conv] = body.projectId;
    }
    const existing = conv && messageTemplate(body,true);
    const existingKey = CONV_KEYS.find(k => body[k] === conv);
    if(existing && existingKey) {
      (this.store.conversationTemplates[id] ||= {})[conv] = {...existing,conversationKey:existingKey,origin:u.origin};
      this.save();this.changed();
    }
    const create = this.store.createTemplates[id];
    const convKey = CONV_KEYS.find(k => typeof body[k] === 'string' && body[k]);
    const tpl = newTemplate(body) || modernTemplate(existing && { ...existing, origin:u.origin }) || (create?.origin === u.origin && convKey ? { ...messageTemplate(body, true), conversationKey:convKey } : null);
    if (tpl && !tpl.textPath) return;
    if (tpl) {
      this.store.templates[id] = { ...tpl, origin: u.origin };
      if (tpl.createBody) this.store.replyEndpoints[id] = { path:'/api/messages/history?conversationId={id}&v=2', origin:u.origin };
      this.save(); this.changed();
    }
    this.captureHeaders(id, request, u.origin);
  }
  captureHeaders(id, request, origin) {
    const restored = this.headers.get(id)?.origin !== origin;
    const headers = {};
    for (const [k, v] of Object.entries(request.headers || {})) {
      if (!/^(:|cookie$|host$|connection$|content-length$|accept-encoding$|if-|sec-)/i.test(k)) headers[k] = v;
    }
    this.headers.set(id, { origin, values: headers });
    if (restored) this.changed();
  }
  async restoreSession(id) {
    const origin = new URL(this.config().startUrl).origin;
    if (this.store.templates[id]?.origin !== origin ||
        (this.headers.get(id)?.origin === origin && this.store.statusEndpoints[id]?.origin === origin)) return;
    const response = await this.sessionFor(id).fetch(origin + '/api/conversations/status', {
      credentials: 'include', cache: 'no-store', redirect: 'error',
      headers: this.headers.get(id)?.origin === origin ? this.headers.get(id).values : { accept: 'application/json' }, signal: AbortSignal.timeout(10000)
    });
    if (response.ok) {
      if (this.headers.get(id)?.origin !== origin) this.captureHeaders(id, { headers: { accept: 'application/json' } }, origin);
      this.rememberStatusEndpoint(id, origin);
    }
    await response.arrayBuffer();
  }
  rememberStatusEndpoint(id, origin) {
    if (this.store.statusEndpoints[id]?.origin === origin && this.store.statusEndpoints[id].path === '/api/conversations/status') return;
    this.store.statusEndpoints[id] = {origin, path:'/api/conversations/status'}; this.save(); this.changed();
  }
  observeResponse(id, body) {
    const conv = conversationId(body);
    if (conv) { this.store.conversations[id] = conv; this.rememberProject(id, conv, body); this.save(); this.changed(); }
  }
  rememberProject(id, conv, history) {
    const snapshot = history?.conversation || history?.data?.conversation || history?.data || history;
    const observed = conversationId(snapshot) || snapshot?.id;
    if (!snapshot || typeof snapshot !== 'object' || (observed && observed !== conv)) return;
    const project = snapshot.projectId ?? snapshot.project_id ?? snapshot.project?.id;
    if (typeof project === 'string' && project) (this.store.conversationProjects[id] ||= {})[conv] = project;
    else if (['projectId','project_id','project'].some(key => Object.hasOwn(snapshot, key) && snapshot[key] === null)) {
      (this.store.conversationProjects[id] ||= {})[conv] = null;
    }
  }
  async inspectConversation(id, conv, { signal } = {}) {
    if (!validConversation(conv)) throw Error('会话 ID 无效');
    const origin = new URL(this.config().startUrl).origin, route = this.store.replyEndpoints[id];
    if (this.headers.get(id)?.origin !== origin || route?.origin !== origin || !route.path.includes('{id}')) throw Error('此账号尚未识别会话读取协议');
    const options = {credentials:'include', cache:'no-store', redirect:'error', headers:this.headers.get(id).values, signal};
    const reply = await this.sessionFor(id).fetch(origin + route.path.replace('{id}', encodeURIComponent(conv)), options);
    if (!reply.ok) throw Error(`Hark 会话读取失败 HTTP ${reply.status}`);
    const history = await reply.json(), returned = conversationId(history);
    if (returned && returned !== conv) throw Error('会话读取返回了其他会话 ID');
    this.rememberProject(id, conv, history);
    let rawStatus = null, statusObserved = false;
    const endpoint = this.store.statusEndpoints[id];
    if (endpoint?.origin === origin && endpoint.path === '/api/conversations/status') {
      // Read status last: an older completed assistant message cannot prove
      // that the current generation (or its outstanding tools) has stopped.
      const response = await this.sessionFor(id).fetch(origin + endpoint.path, options);
      if (!response.ok) throw Error(`Hark 状态读取失败 HTTP ${response.status}`);
      const json = await response.json(), statuses = json?.statuses || json?.data?.statuses || json;
      rawStatus = statuses && typeof statuses === 'object' && Object.hasOwn(statuses, conv) ? statuses[conv] : null;
      statusObserved = true;
    }
    const value = typeof rawStatus === 'object' && rawStatus ? rawStatus.status : rawStatus;
    const status = typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
    const replyId = lastAssistant(history)?.id ?? null, checkpoint = this.store.completedTurns[id]?.[conv];
    const completedFromCheckpoint = statusObserved && rawStatus == null && !!replyId && checkpoint?.replyId === replyId && checkpoint.historyHash === historyHash(history);
    const idle = status === 'idle', completed = finished(status) || completedFromCheckpoint, needsInput = !!status && /needs?[_ -]?input|approval/.test(status);
    const stopped = ['stopped','canceled','cancelled','aborted'].includes(status);
    const statusKnown = idle || finished(status) || stopped || needsInput || ['running','processing','streaming','queued','pending','generating','thinking','error','failed'].includes(status);
    this.save(); this.changed();
    return {conversationId:conv, history, text:assistantText(history), replyId, rawStatus, status, statusKnown, idle, completed, stopped,
      settled:idle || completed || stopped, completedFromCheckpoint, needsInput};
  }
  async stopConversation(id, conv, { signal } = {}) {
    if (!validConversation(conv)) throw Error('会话 ID 无效');
    const origin = new URL(this.config().startUrl).origin;
    const templates = this.store.stopTemplates[id] || {};
    const candidates = [templates[conv], ...Object.values(templates)].filter(Boolean);
    for (const template of candidates) {
      if (template.origin !== origin || this.headers.get(id)?.origin !== origin) continue;
      let request;
      try { request = stopRequest(template, conv); } catch { continue; }
      if (!stopTemplate(request, origin)) continue;
      const response = await this.sessionFor(id).fetch(request.url, {method:'POST', credentials:'include', redirect:'error', signal,
        headers:{...this.headers.get(id).values, ...(request.postData == null ? {} : {'content-type':'application/json'})},
        ...(request.postData == null ? {} : {body:request.postData})});
      const accepted = response.ok;
      // An HTTP acknowledgement never transfers ownership. The caller must
      // inspect this exact conversation and reconcile outstanding local work.
      await response.arrayBuffer();
      return {supported:true, sent:true, accepted, httpStatus:response.status};
    }
    return {supported:false, sent:false, accepted:false, reason:'尚未观察到可安全绑定此会话的停止协议，请等待当前轮次完成'};
  }
  uncertainConversation(id, conv) {
    const conversations = this.store.conversationUncertain[id];
    return !!conversations?.[conv] || (!!this.store.sourceUncertain[id] && !Object.keys(conversations || {}).length);
  }
  status(id) {
    const q = this.quota(id);
    const remainingPct = q?.dailyLimit ? Math.max(0, Math.min(q.dailyLimit - q.dailyUsed, q.poolLimit ? q.poolLimit - q.poolUsed : Infinity) / q.dailyLimit * 100) : null;
    const origin = new URL(this.config().startUrl).origin;
    const hasTemplate = this.store.templates[id]?.origin === origin, hasReply = this.store.replyEndpoints[id]?.origin === origin, hasSession = this.headers.get(id)?.origin === origin;
    const uncertainConversationIds = Object.keys(this.store.conversationUncertain[id] || {}).filter(conv => this.store.conversationUncertain[id][conv]);
    return { ready: hasTemplate && hasReply && hasSession, remainingPct,
      busy:!!this.store.sourceUncertain[id] && !Object.keys(this.store.conversationUncertain[id] || {}).length, uncertainConversationIds,
      reason: !hasTemplate ? '请在此账号正常发送一条消息，以识别发送协议' : !hasSession ? '请打开账号以恢复连接' : !hasReply ? '请在此账号打开已有会话，以识别结果读取协议' : '就绪' };
  }
  canAsk(id,conv) {
    const origin = new URL(this.config().startUrl).origin;
    return !!conv && this.store.conversationTemplates[id]?.[conv]?.origin===origin && this.store.replyEndpoints[id]?.origin===origin && this.headers.get(id)?.origin===origin && !this.uncertainConversation(id,conv);
  }
  async ask(id,conv,prompt,{signal = new AbortController().signal} = {}) {
    if(!this.canAsk(id,conv))throw Error('主脑会话未就绪或远端状态尚未确认');
    const tpl=structuredClone(this.store.conversationTemplates[id][conv]);
    (this.store.conversationUncertain[id] ||= {})[conv]=true;
    this.store.sourceUncertain[id]=true;this.save();this.changed();
    const result=await this.run({workerId:id,prompt},{signal,onStarted(){},bound:{conv,tpl}});
    this.store.conversationUncertain[id][conv]=false;
    this.store.sourceUncertain[id]=Object.values(this.store.conversationUncertain[id]).some(Boolean);this.save();this.changed();return result;
  }
  async run(job, { signal = new AbortController().signal, onStarted = () => {}, onProgress = () => {},
    onBeforeSend = () => {}, onSendAccepted = () => {}, bound = null } = {}) {
    const cfg = this.config(), id = job.workerId;
    if (job.resumeConversationId && !bound) {
      const captured = this.store.conversationTemplates[id]?.[job.resumeConversationId];
      const origin = new URL(cfg.startUrl).origin;
      if (!captured?.conversationKey || captured.origin !== origin) throw Error('此会话尚未识别继续发送的协议，请先在执行账号打开并发送一条消息');
      if (this.headers.get(id)?.origin !== origin || this.store.replyEndpoints[id]?.origin !== origin) throw Error('执行账号未就绪，请打开账号并正常发送一条消息');
      bound = { conv: job.resumeConversationId, tpl: captured };
    }
    if (!bound && !this.status(id).ready) throw Error(this.status(id).reason);
    const tpl = bound?.tpl || this.store.templates[id], body = structuredClone(tpl.body);
    let project;
    if (!bound) {
      if (job.projectId !== undefined) {
        if (job.projectId !== null && (typeof job.projectId !== 'string' || !job.projectId.trim() || job.projectId.length > 200)) throw Error('项目 ID 无效');
        project = job.projectId;
      } else if (job.sourceConversationId && Object.hasOwn(this.store.conversationProjects[id] || {}, job.sourceConversationId)) {
        project = this.store.conversationProjects[id][job.sourceConversationId];
      }
      if (Object.hasOwn(body, 'projectId')) {
        if (project === undefined) delete body.projectId;
        else body.projectId = project;
      }
    }
    put(body, tpl.textPath, job.prompt);
    for (const k of ['messageId', 'requestId', 'clientMessageId', 'idempotencyKey', 'responseMessageId']) if (Object.hasOwn(body, k)) body[k] = randomUUID();
    if (body.message && typeof body.message === 'object' && typeof body.message.id === 'string') body.message.id = randomUUID();
    const origin = new URL(cfg.startUrl).origin;
    let createdConversation = bound?.conv || null, previousReply = '', previousReplyId = null;
    if (bound) {
      body[tpl.conversationKey]=bound.conv;
      const route=this.store.replyEndpoints[id].path.replace('{id}',encodeURIComponent(bound.conv));
      const before=await this.sessionFor(id).fetch(origin+route,{credentials:'include',cache:'no-store',headers:this.headers.get(id).values,redirect:'error',signal});
      if(!before.ok)throw Error('无法读取主脑会话基线，未发送消息');
      const baseline = await before.json();
      this.rememberProject(id, bound.conv, baseline);
      previousReply=assistantText(baseline);previousReplyId=lastAssistant(baseline)?.id ?? null;
    }
    if (!bound && tpl.conversationKey) {
      const creation = this.store.createTemplates[id] || (tpl.createBody && { origin:tpl.origin, body:tpl.createBody });
      if (creation?.origin !== origin) throw Error('缺少已观察的会话创建协议');
      const payload = structuredClone(creation.body);
      // Account-wide creation templates may have come from an unrelated chat.
      // Only an explicitly selected or source-bound project may follow a task.
      if (project === undefined) delete payload.projectId;
      else payload.projectId = project;
      if (Object.hasOwn(payload,'id')) payload.id = randomUUID();
      const created = await this.sessionFor(id).fetch(origin+'/api/conversations', {method:'POST',credentials:'include',redirect:'error',signal,
        headers:{...this.headers.get(id).values,'content-type':'application/json'},body:JSON.stringify(payload)});
      if (!created.ok) throw Error(`Hark 会话创建失败 HTTP ${created.status}`);
      const json = await created.json(); createdConversation = conversationId(json) || (typeof json.id === 'string' ? json.id : null);
      if (!createdConversation) throw Error('创建会话后未能识别 ID，不会复用旧会话');
      if (project !== undefined) (this.store.conversationProjects[id] ||= {})[createdConversation] = project;
      body[tpl.conversationKey] = createdConversation;
    }
    // Let the caller durably save this turn's baseline before a side effect is
    // attempted. A synchronous throw or rejected save prevents the POST.
    await onBeforeSend({conversationId:createdConversation, previousReplyText:previousReply, previousReplyId});
    if (signal.aborted) throw Error('已停止发送，未派发消息');
    let notificationTurn = null;
    if (['direct', 'controlled'].includes(job.notificationOrigin)) {
      notificationTurn = { source: job.notificationOrigin, kind: job.notificationKind || 'message', turnId: job.id };
      notificationTurn = this.onTaskOrigin(id, createdConversation, notificationTurn) || notificationTurn;
    }
    if (createdConversation && this.store.completedTurns[id]?.[createdConversation]) {
      delete this.store.completedTurns[id][createdConversation]; this.save(); this.changed();
    }
    const response = await this.sessionFor(id).fetch(origin + '/api/messages/send', {
      method: 'POST', credentials: 'include', redirect: 'error', signal,
      headers: { ...this.headers.get(id).values, 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!response.ok) throw Error(`Hark 发送失败 HTTP ${response.status}；不会自动重发`);
    if (notificationTurn && createdConversation) this.onTaskAccepted(id, createdConversation, notificationTurn);
    await onSendAccepted({conversationId:createdConversation});
    let conv = createdConversation, started = false, sendFinished = false;
    const noteStarted = () => {
      if (!conv || started) return;
      started = true;
      if (notificationTurn && conv !== createdConversation) {
        this.onTaskOrigin(id, conv, notificationTurn); this.onTaskAccepted(id, conv, notificationTurn);
      }
      // Preserve the observed payload shape (with an empty prompt) so a follow-up
      // can continue this exact conversation without creating another chat.
      const keys = CONV_KEYS.filter(k => Object.hasOwn(tpl.body, k));
      const conversationKey = tpl.conversationKey || (keys.length === 1 ? keys[0] : null);
      if (conversationKey) {
        (this.store.conversationTemplates[id] ||= {})[conv] = { ...structuredClone(tpl), conversationKey, origin };
        this.save(); this.changed();
      }
      onStarted(conv);
    };
    noteStarted();
    const type = response.headers.get('content-type') || '';
    if (/json/.test(type) && !/ndjson/.test(type)) {
      const sent = await response.json(), returned=conversationId(sent);
      sendFinished = explicitlyFinished(sent);
      if(bound && returned && returned!==bound.conv)throw Error('主脑响应返回了其他会话 ID，已停止');
      conv=returned||conv;
    }
    else if (/event-stream|ndjson/.test(type)) {
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let pending = '', total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > 16e6) throw Error('Hark 返回流超出识别限制');
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\n'); pending = lines.pop();
          for (let line of lines) {
            line = line.replace(/^data:\s*/, '').trim();
            try { const event = JSON.parse(line); conv ||= conversationId(event); sendFinished ||= explicitlyFinished(event); } catch {}
            noteStarted();
          }
        }
        if (pending.trim()) { try { const event = JSON.parse(pending.replace(/^data:\s*/, '')); conv ||= conversationId(event); sendFinished ||= explicitlyFinished(event); } catch {} }
      } finally { await reader.cancel().catch(() => {}); }
    }
    if (!conv) throw Error('Hark 已接受发送，但响应中的会话 ID 未能识别；不会猜测会话或自动重发');
    noteStarted();
    const route = this.store.replyEndpoints[id].path.replace('{id}', encodeURIComponent(conv));
    let seenRunning = false, waitingInput = false;
    while (!signal.aborted) {
      await new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(Error('已停止等待')); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, this.pollIntervalMs);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      const statuses = await this.sessionFor(id).fetch(origin + '/api/conversations/status', { credentials: 'include', cache: 'no-store', headers: this.headers.get(id).values, redirect: 'error', signal });
      if (!statuses.ok) throw Error(`Hark 状态读取失败 HTTP ${statuses.status}`);
      this.rememberStatusEndpoint(id, origin);
      const json = await statuses.json(), raw = (json.statuses || json)[conv];
      const state = String(typeof raw === 'object' && raw ? raw.status : raw ?? '').trim().toLowerCase();
      if (state === 'needs_input' || /needs?[_ -]?input|approval/.test(state)) {
        if (!waitingInput) onProgress({ state: 'needs_input', message: '请在执行账号中确认或补充信息，处理后会继续等待结果' });
        waitingInput = true;
        continue;
      }
      if (/error|fail|abort|cancel/.test(state)) throw Error('子任务执行异常');
      if (waitingInput) { waitingInput = false; onProgress({ state: 'running', message: '' }); }
      const idle = !state || state === 'idle';
      if (!idle && !finished(state)) { seenRunning = true; continue; }
      // Looking at a chat clears "unread". A known running → idle transition is
      // also completion; initial absence of a status alone is not completion.
      const reply = await this.sessionFor(id).fetch(origin + route, { credentials: 'include', cache: 'no-store', headers: this.headers.get(id).values, redirect: 'error', signal });
      if (!reply.ok) throw Error(`Hark 结果读取失败 HTTP ${reply.status}`);
      const contents = await reply.json(), result = assistantText(contents);
      if (!(finished(state) || sendFinished || (seenRunning && idle) || explicitlyFinished(contents))) continue;
      if (!result) continue; // Status and message storage can arrive a poll apart.
      const assistant = lastAssistant(contents), replyId = assistant?.id ?? null;
      if (bound && (replyId && previousReplyId ? replyId === previousReplyId : result === previousReply)) continue;
      const assistantBusy = assistant?.isStreaming === true || ['running','streaming','processing','pending','queued'].includes(String(assistant?.status || '').toLowerCase());
      if (replyId && !assistantBusy && (finished(state) || sendFinished || explicitlyFinished(contents))) {
        (this.store.completedTurns[id] ||= {})[conv] = {replyId, historyHash:historyHash(contents), at:Date.now()};
        this.save(); this.changed();
      }
      return result;
    }
    throw Error('已停止等待');
  }
}
module.exports = { HarkTransport, newTemplate, conversationId, assistantText };
