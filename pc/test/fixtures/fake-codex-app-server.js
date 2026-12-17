'use strict';
// 假的 `codex app-server`：stdio 一行一条 JSON-RPC（省略 jsonrpc 字段），只模拟 codex-bridge.js 用到的方法。
// 测试专用：fake/log 返回收到的全部消息，fake/crash 让进程退出，fake/notify / fake/request 让它主动推通知 / 发服务端请求。
const received = [];
let turnSeq = 0, srvSeq = 900;
const running = new Map(); // threadId -> { turnId, finish }
const waiting = new Map(); // 服务端请求 id -> resolve

const send = o => process.stdout.write(JSON.stringify(o) + '\n');
// 故意把一行拆成两块写，测试半行拼接
function sendSplit(o) {
  const s = JSON.stringify(o) + '\n', mid = Math.floor(s.length / 2);
  process.stdout.write(s.slice(0, mid));
  setTimeout(() => process.stdout.write(s.slice(mid)), 15);
}
const notify = (method, params) => send({ method, params });
const ask = (method, params) => new Promise(resolve => { const id = srvSeq++; waiting.set(id, resolve); send({ id, method, params }); });

const thread = (id, extra = {}) => ({ id, name: '会话 ' + id, preview: 'x'.repeat(300), cwd: 'E:\\work\\' + id, source: 'vscode', status: { type: 'notLoaded' },
  updatedAt: 1763300000, createdAt: 1763200000, cliVersion: '0.167.0', ephemeral: false, modelProvider: 'openai', sessionId: id, projectId: null, turns: [], ...extra });

const fullTurn = {
  id: 'turn-b', status: 'completed', startedAt: 1763300100, completedAt: 1763300200, itemsView: 'full', items: [
    { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '帮我看看', text_elements: [] }, { type: 'localImage', path: 'C:\\a.png' }] },
    { type: 'reasoning', id: 'r1', summary: ['先读文件', '再改'], content: ['raw'] },
    { type: 'commandExecution', id: 'c1', command: 'npm test', cwd: 'E:\\work', status: 'completed', exitCode: 0, aggregatedOutput: 'A'.repeat(5000) + 'END', commandActions: [] },
    { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: 'a.js', kind: { type: 'update', move_path: null }, diff: '+x' }, { path: 'b.js', kind: { type: 'add' }, diff: 'D'.repeat(5000) }] },
    { type: 'mcpToolCall', id: 'm1', server: 'hark', tool: 'read', status: 'failed', arguments: {}, error: { message: '没权限' } },
    { type: 'agentMessage', id: 'a1', text: '好了' },
    { type: 'contextCompaction', id: 'x1' },
  ] };
const summaryTurn = { id: 'turn-a', status: 'completed', startedAt: 1763300000, completedAt: 1763300050, itemsView: 'summary', items: [] };

function startTurn(threadId, text) {
  const turnId = 'turn-' + (++turnSeq);
  const done = status => {
    if (running.get(threadId)?.turnId !== turnId) return;
    running.delete(threadId);
    notify('item/completed', { threadId, turnId, completedAtMs: 2, item: { type: 'agentMessage', id: 'msg-' + turnId, text: '你好！' } });
    notify('turn/completed', { threadId, turn: { id: turnId, status, items: [] } });
  };
  running.set(threadId, { turnId, finish: done }); // 回应 turn/start 时回合已经在跑（和真的一样）
  setTimeout(async () => {
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
    notify('item/started', { threadId, turnId, startedAtMs: 1, item: { type: 'agentMessage', id: 'msg-' + turnId, text: '' } });
    for (const d of ['你', '好', '！']) notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-' + turnId, delta: d });
    if (text.includes('慢')) return;
    if (text.includes('批准')) {
      await ask('item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd-' + turnId, command: 'rm -rf build', cwd: 'E:\\work', reason: '要清理', startedAtMs: 3 });
    } else if (text.includes('文件')) {
      notify('item/started', { threadId, turnId, startedAtMs: 4, item: { type: 'fileChange', id: 'fc-' + turnId, status: 'inProgress', changes: [{ path: 'E:\\work\\x.txt', kind: { type: 'add' }, diff: '+hello' }] } });
      await ask('item/fileChange/requestApproval', { threadId, turnId, itemId: 'fc-' + turnId, startedAtMs: 5 });
    }
    done('completed');
  }, 5);
  return turnId;
}

// P1.1：分组（threadSection/*）、移动、重命名、归档、分叉。FAKE_NO_SECTIONS=1 模拟老版本 codex（method not found）
const sections = [
  { id: 'sec-a', name: '置顶', appearance: { color: '#7b68ee' } },
  { id: 'sec-b', name: 'cos 准备', appearance: { color: 'pink', icon: 'star' } },
  { id: 'sec-c', name: '杂项', appearance: null },
];
let secSeq = 0;
const threadSections = new Map([['t1', 'sec-a']]);
const archivedIds = new Set(['old-1']);
const names = new Map();
const secOf = id => { const sid = threadSections.get(id); return sid ? sections.find(x => x.id === sid) || null : null; };
const listed = id => thread(id, { name: names.get(id) ?? '会话 ' + id, section: secOf(id) });
const NEED_SECTIONS = /^(threadSection\/|thread\/section\/)/;

function handle(m) {
  const p = m.params || {};
  const ok = result => send({ id: m.id, result });
  const err = (message, code = -32000) => send({ id: m.id, error: { code, message } });
  if (process.env.FAKE_NO_SECTIONS && NEED_SECTIONS.test(m.method)) return err('Invalid request: unknown variant `' + m.method + '`', -32600);
  switch (m.method) {
    case 'initialize': return ok({ userAgent: 'codex_cli_rs/0.167.0-alpha.4.1 (Windows 10.0.26100; x86_64) harktabs', codexHome: process.env.FAKE_CODEX_HOME || '', platformFamily: 'windows', platformOs: 'windows' });
    case 'account/read': return ok({ account: { type: 'chatgpt', email: 'a@b.c', planType: 'plus' }, requiresOpenaiAuth: false });
    case 'account/rateLimits/read':
      if (process.env.FAKE_NO_LIMITS) return err('rate limits unavailable');
      return ok({ rateLimits: { planType: 'plus', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1763310000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1763800000 } }, rateLimitResetCredits: { availableCount: 2 } });
    case 'thread/list':
      if (p.archived) return ok({ data: [...archivedIds].map(id => thread(id, { name: '旧会话 ' + id })), nextCursor: null });
      return sendSplit({ id: m.id, result: { data: [
        { ...listed('t1'), projectId: 'proj-harktabs', gitInfo: { branch: 'main', sha: 'abc', originUrl: null }, model: 'gpt-5.5', reasoningEffort: 'high' },
        thread('t2', { name: null, status: { type: 'active', activeFlags: [] }, source: { custom: 'desk' } })], nextCursor: 'next-1' } });
    case 'thread/turns/list': {
      if (p.itemsView === 'notLoaded') { const r = running.get(p.threadId); return ok({ data: r ? [{ id: r.turnId, status: 'inProgress', items: [], itemsView: 'notLoaded' }] : [], nextCursor: null }); }
      return ok({ data: [fullTurn, summaryTurn], nextCursor: 'turn-cursor' });
    }
    case 'thread/items/list':
      return ok({ data: [{ turnId: p.turnId, item: { type: 'userMessage', id: 'u0', content: [{ type: 'text', text: '第一句', text_elements: [] }] } },
        { turnId: p.turnId, item: { type: 'agentMessage', id: 'a0', text: '收到' } }], nextCursor: null });
    case 'thread/resume':
      if (p.threadId === 'locked-thread') return err('thread is locked by another process (thread-writer-lock)');
      return ok({ thread: thread(p.threadId, { status: { type: 'idle' } }), model: 'gpt-5.5', reasoningEffort: 'medium' });
    case 'thread/start': return ok({ thread: thread('new-thread', { cwd: p.cwd, status: { type: 'idle' } }), model: p.model || 'gpt-5.5', reasoningEffort: 'medium' });
    // P1.3：模型列表（两页，第二页有一个隐藏的）
    case 'model/list':
      if (process.env.FAKE_NO_MODELS) return err('Invalid request: unknown variant `model/list`', -32600);
      if (!p.cursor) return ok({ data: [
        { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', description: '默认', hidden: false, isDefault: true, defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'high', description: '' }, { reasoningEffort: 'xhigh', description: '' }] }],
        nextCursor: 'm2' });
      return ok({ data: [
        { id: 'gpt-5.5-mini', model: 'gpt-5.5-mini', displayName: 'GPT-5.5 mini', description: '', hidden: false, isDefault: false, defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }, { reasoningEffort: 'bogus', description: '' }] },
        { id: 'secret', model: 'secret', displayName: 'Secret', description: '', hidden: true, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [] }],
        nextCursor: null });
    case 'turn/start': return ok({ turn: { id: startTurn(p.threadId, (p.input || []).map(i => i.text || '').join('')), status: 'inProgress', items: [] } });
    case 'turn/steer': {
      const r = running.get(p.threadId);
      if (!r || r.turnId !== p.expectedTurnId) return err('no active turn to steer');
      return ok({ turnId: r.turnId });
    }
    case 'turn/interrupt': {
      const r = running.get(p.threadId);
      ok({});
      if (r && r.turnId === p.turnId) setTimeout(() => r.finish('interrupted'), 5);
      return;
    }
    case 'threadSection/list': {
      // 每页 2 个，测试翻页
      const start = p.cursor ? Number(p.cursor) : 0, page = sections.slice(start, start + 2);
      return ok({ data: page, nextCursor: start + 2 < sections.length ? String(start + 2) : null });
    }
    case 'threadSection/create': {
      if (!p.name) return err('name required', -32602);
      const sec = { id: 'sec-new-' + (++secSeq), name: p.name, appearance: p.appearance ?? null };
      sections.push(sec); return ok({ section: sec });
    }
    case 'threadSection/update': {
      const sec = sections.find(x => x.id === p.sectionId);
      if (!sec) return err('section not found');
      sec.name = p.name;
      if ('appearance' in p) sec.appearance = p.appearance;
      return ok({ section: sec });
    }
    case 'threadSection/delete': {
      const i = sections.findIndex(x => x.id === p.sectionId);
      if (i < 0) return err('section not found');
      sections.splice(i, 1);
      for (const [t, sid] of threadSections) if (sid === p.sectionId) threadSections.delete(t);
      return ok({});
    }
    case 'thread/section/move': {
      if (p.sectionId && !sections.some(x => x.id === p.sectionId)) return err('section not found');
      if (p.sectionId) threadSections.set(p.threadId, p.sectionId); else threadSections.delete(p.threadId);
      ok({}); return notify('thread/section/changed', { threadId: p.threadId, sectionId: p.sectionId ?? null });
    }
    case 'thread/name/set': names.set(p.threadId, p.name); ok({}); return notify('thread/name/updated', { threadId: p.threadId, threadName: p.name });
    case 'thread/archive': archivedIds.add(p.threadId); ok({}); return notify('thread/archived', { threadId: p.threadId });
    case 'thread/unarchive': archivedIds.delete(p.threadId); ok({ thread: listed(p.threadId) }); return notify('thread/unarchived', { threadId: p.threadId });
    case 'thread/fork': return ok({ thread: thread('fork-of-' + p.threadId, { name: null, forkedFromId: p.threadId, status: { type: 'idle' } }),
      model: 'gpt-5.5', modelProvider: 'openai', cwd: 'E:\\work\\' + p.threadId, approvalPolicy: 'untrusted', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' } });
    case 'project/list':
      if (!process.env.FAKE_PROJECTS) return err('Invalid request: unknown variant `project/list`', -32600);
      return ok({ data: [
        { id: 'proj-harktabs', name: 'HarkTabs', roots: [{ path: '\\\\?\\E:\\work\\t1' }], metadata: {}, createdAt: 1, updatedAt: 2, recencyAt: null },
        { id: 'proj-dup', name: 'HarkTabs 旧记录', roots: [{ path: 'e:/work/t1/' }], metadata: {}, createdAt: 1, updatedAt: 1, recencyAt: null },
        { id: 'proj-q', name: 'QuantLab', roots: [{ path: 'E:\\WORK\\T2' }], metadata: {}, createdAt: 1, updatedAt: 1, recencyAt: null }], nextCursor: null });
    case 'fake/log': return ok({ received });
    case 'fake/crash': process.exit(3); return;
    case 'fake/notify': ok({}); return notify(p.method, p.params);
    case 'fake/request': ok({}); return void ask(p.method, p.params);
    default: return err('unknown method ' + m.method, -32601);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (!String(m.method || '').startsWith('fake/')) received.push(m);
    if (m.method && m.id !== undefined) handle(m);
    else if (!m.method && m.id !== undefined && waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); r(m); }
  }
});
process.stdin.on('end', () => process.exit(0));
