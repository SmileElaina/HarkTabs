'use strict';
// 假的 ZCode app-server（`zcode.cjs app-server --stdio`）：一行一条 JSON，没有 jsonrpc 字段；只模拟 zcode-bridge.js 用到的方法。
// 测试专用，不读写任何文件。fake/log 返回收到的全部消息（含桥对服务端请求的回应），fake/crash 让进程退出，
// fake/desktopTurn 模拟有人在电脑上的 ZCode 里发了一条（桥要能补建回合）。
// 环境变量：FAKE_NO_MODEL=1 session/setModel / setThoughtLevel 回 -32601；FAKE_ARGV_LOG=1 把 argv 和关键环境变量放进 fake/log。
const received = [];
let srvSeq = 1, newSeq = 0, rev = 1;
const waiting = new Map();
const running = new Map();     // sessionId → { stop() }
const prefsAsked = new Set();  // 已经回答过运行时偏好的会话

const send = o => process.stdout.write(JSON.stringify(o) + '\n');
const ask = (method, params) => new Promise(resolve => { const id = 'server-' + (srvSeq++); waiting.set(id, resolve); send({ id, method, params }); });
const ev = (sessionId, type, payload = {}, extra = {}) => send({ method: 'session/event', params: { sessionId, eventId: 'e' + (rev++), deliveryKind: 'desktop-continuous', type, payload, ...extra } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const WS = { app: { workspacePath: 'E:\\work\\app', workspaceKey: 'k-app' }, site: { workspacePath: 'D:\\proj\\site', workspaceKey: 'k-site' }, home: { workspacePath: 'C:\\Users\\me', workspaceKey: 'k-home' } };
const T0 = Date.parse('2026-11-16T10:00:00Z');
const SESSIONS = [
  ['z1', '修登录', WS.app, 1, 'build'], ['z2', '写测试', WS.app, 2, 'yolo'], ['z3', '网站', WS.site, 3, 'build'], ['z4', '杂事', WS.home, 4, 'plan'],
  ['z5', '删掉的', WS.home, 5, 'build'], ['z6', '归档的', WS.site, 6, 'build'], ['z7', '置顶的', WS.home, 7, 'edit'],
].map(([sessionId, title, workspace, i, mode]) => ({ sessionId, title, titleSource: 'user', createdAt: T0 - i * 7200000, updatedAt: T0 - i * 3600000, mode, status: 'idle',
  sessionKind: 'primary', traceId: 't' + i, workspace }));
// FAKE_MANY=N：再加 N 个旧会话（测分页）；FAKE_LIST_CAP=N：session/list 最多返回 N 个（不管 limit，模拟不支持 limit 的版本）；
// FAKE_STRICT_OLD=1：带 limit 直接报参数错（老版本的严格 schema）；FAKE_NO_IDS=1：不支持按 sessionIds 取
for (let i = 1; i <= (Number(process.env.FAKE_MANY) || 0); i++) SESSIONS.push({ sessionId: 'm' + i, title: '旧会话' + i, titleSource: 'user', createdAt: T0 - (100 + i) * 7200000,
  updatedAt: T0 - (100 + i) * 3600000, mode: 'build', status: 'idle', sessionKind: 'primary', traceId: 'm' + i, workspace: WS.home });
const modes = new Map(SESSIONS.map(s => [s.sessionId, s.mode]));
const models = new Map(), thoughts = new Map();
const MODELS = [{ ref: { providerId: 'zai', modelId: 'glm-4.6' }, label: 'GLM-4.6', providerLabel: 'Z.ai', contextWindow: 200000, maxOutputTokens: 32000, reasoning: true, properties: {} },
  { ref: 'zai/glm-4.5-air', label: 'GLM-4.5-Air', providerLabel: 'Z.ai', contextWindow: 128000, maxOutputTokens: 16000, reasoning: false, properties: {} }];
function state(id) {
  const s = SESSIONS.find(x => x.sessionId === id) || { sessionId: id, title: '', workspace: {} };
  const m = models.get(id) || { providerId: 'zai', modelId: 'glm-4.6' };
  return { session: { ...s, mode: modes.get(id) }, settings: {
    model: { available: MODELS, current: { ...m, options: { reasoningLevel: 'high' } } },
    thoughtLevel: { available: [{ label: '低', value: 'low' }, { label: '高', value: 'high' }], current: thoughts.get(id) || 'high', enabled: true },
    mode: { current: modes.get(id) || 'build' }, permission: { mode: 'ask' } },
    projection: { status: running.has(id) ? 'running' : 'idle', mode: modes.get(id) || 'build', pendingPermissions: [] } };
}
async function prefs(sessionId) {
  if (prefsAsked.has(sessionId)) return;
  const r = await ask('session/requestRuntimePreferences', { sessionId, scope: 'session' }); // 不答就一直挂着（真机行为）
  if (r && r.memoryEnabled === false) prefsAsked.add(sessionId);
}
const OPTS = (toolName, ruleContent) => [
  { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'Approved once' } },
  { optionId: 'allow_project', kind: 'allow_always', description: 'Always allow in this project', name: 'Allow for project',
    response: { decision: 'allow', permissionUpdates: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName, ruleContent }] }], reason: 'Approved for project' } },
  { optionId: 'deny', kind: 'deny', name: 'Deny', response: { decision: 'deny', reason: 'User denied' } },
];
async function turn(id, text, desktop = false) {
  const turnId = 'turn-' + (rev++), amid = 'am-' + rev;
  let stopped = false, wake = null;
  running.set(id, { stop() { stopped = true; wake?.(); } });
  ev(id, 'turn.started', {}, { turnId });
  send({ method: 'v4/telemetry/event', params: { x: 1 } });
  send({ method: 'state.updated', params: { sessionId: id, patch: { status: 'running' } } });
  const stream = (kind, extra) => ev(id, 'model.streaming', { kind, assistantMessageId: amid, ...extra }, { turnId });
  stream('reasoning_delta', { delta: '想一想' });
  stream('text_delta', { delta: '你' });
  stream('text_delta', { delta: '好' });
  let result = 'success';
  const perm = async (toolCallId, toolName, input, ruleContent) => {
    stream('tool_input_start', { toolCallId }); stream('tool_call', { toolCallId, toolName, input });
    ev(id, 'tool.updated', { kind: 'scheduled', toolCallId }, { turnId });
    ev(id, 'permission.requested', { requestId: 'perm_' + toolCallId, toolCallId }, { turnId });
    const r = await ask('interaction/requestPermission', { requestId: 'perm_' + toolCallId, sessionId: id, turnId, toolCallId, toolName, input,
      reason: 'Tool requires approval', riskLevel: 'high', options: OPTS(toolName, ruleContent) });
    ev(id, 'permission.resolved', { requestId: 'perm_' + toolCallId, decision: r?.decision }, { turnId });
    if (r?.decision === 'allow') {
      ev(id, 'tool.updated', { kind: 'started', toolCallId, readOnly: false, sideEffectScope: 'workspace' }, { turnId });
      ev(id, 'tool.updated', { kind: 'result', toolCallId, result: { content: [{ type: 'text', text: '已完成' }] } }, { turnId });
      return true;
    }
    ev(id, 'tool.updated', { kind: 'result', toolCallId, result: { content: 'denied', isError: true } }, { turnId });
    return false;
  };
  if (text.includes('只读')) {
    stream('tool_call', { toolCallId: 'tc-ro', toolName: 'Bash', input: { command: 'echo hi' } });
    ev(id, 'tool.updated', { kind: 'batch', updates: [{ kind: 'started', toolCallId: 'tc-ro', readOnly: true }, { kind: 'result', toolCallId: 'tc-ro', result: { content: 'hi' } }] }, { turnId });
  }
  if (text.includes('批准') && !(await perm('tc-bash', 'Bash', { command: 'rm -rf build', description: '删除构建目录' }, 'rm -rf build'))) result = 'success';
  if (text.includes('写文件')) await perm('tc-write', 'Write', { file_path: 'E:\\work\\app\\new.txt', content: 'a\nb' }, 'new.txt');
  if (text.includes('问我')) { const r = await ask('interaction/requestUserInput', { sessionId: id, turnId, questions: [{ question: '选哪个？' }] }); received.push({ userInputReply: r }); }
  if (text.includes('重试')) ev(id, 'session.updated', { message: 'Model proxy unreachable', baseURL: 'http://127.0.0.1:9', attempt: 1, maxAttempts: 3 });
  if (text.includes('慢')) { await new Promise(r => { wake = r; if (stopped) r(); }); result = 'cancelled'; }
  if (text.includes('改标题')) ev(id, 'session.titleUpdated', { title: '新标题' });
  stream('text_delta', { delta: '！' });
  running.delete(id);
  if (!text.includes('不完成')) ev(id, 'turn.completed', { response: '你好！', usage: { inputTokens: 1 }, toolCallCount: 0, duration: 5, resultType: result }, { turnId });
  send({ method: 'state.updated', params: { sessionId: id, patch: { status: 'idle' } } });
}

function handle(m) {
  const p = m.params || {};
  const ok = result => send({ id: m.id, result });
  const err = (message, code = -32000) => send({ id: m.id, error: { code, message } });
  switch (m.method) {
    case 'session/list': {
      // 真机（3.16.3）：参数 { workspace?, sessionIds?(1..64), limit? }，没有 cursor；不给 limit 默认 50
      if (Array.isArray(p.sessionIds)) {
        if (process.env.FAKE_NO_IDS || p.sessionIds.length > 64) return err('Invalid params', -32602);
        return ok({ sessions: SESSIONS.filter(x => p.sessionIds.includes(x.sessionId)) });
      }
      if (p.limit !== undefined && process.env.FAKE_STRICT_OLD) return err("Unrecognized key(s) in object: 'limit'", -32602);
      const cap = Math.min(p.limit ?? 50, Number(process.env.FAKE_LIST_CAP) || Infinity);
      return ok({ sessions: SESSIONS.slice(0, cap) });
    }
    case 'session/create': return void (async () => {
      const id = 'new-' + (++newSeq);
      await ask('fake/unknownRequest', {}); // 桥要回 -32601
      await prefs(id);
      SESSIONS.unshift({ sessionId: id, title: '', titleSource: 'auto', createdAt: Date.now(), updatedAt: Date.now(), mode: 'build', status: 'idle', sessionKind: 'primary', traceId: 'n', workspace: { ...p.workspace, workspaceKey: p.workspace?.workspaceKey || 'k-new' } });
      modes.set(id, 'build');
      await sleep(20);
      ok(state(id));
    })();
    case 'session/resume': return void (async () => {
      if (!SESSIONS.some(s => s.sessionId === p.sessionId)) return err('Session not found');
      await prefs(p.sessionId);
      ok(state(p.sessionId));
    })();
    case 'session/subscribe': return ok({ subscribed: true });
    case 'session/messages': {
      if (p.sessionId !== 'z1') return ok({ messages: [] });
      const part = (type, text, extra = {}) => ({ messageId: 'm', partId: 'p' + (rev++), sessionId: 'z1', type, text, ...extra });
      return ok({ messages: [
        { info: { role: 'user', time: { created: T0 - 3600000 } }, parts: [part('text', '第一句')] },
        { info: { role: 'assistant', time: { created: T0 - 3590000, completed: T0 - 3500000 }, agent: 'build' }, parts: [part('reasoning', '想'), part('text', '收到'),
          { type: 'tool', tool: 'Bash', callID: 'c1', state: { status: 'completed', input: { command: 'npm test' }, output: 'ok' } }] },
        { info: { role: 'user', time: { created: T0 - 600000 } }, parts: [part('text', '第二句')] },
        { info: { role: 'assistant', time: { created: T0 - 590000 } }, parts: [part('text', '好的')] },
      ] });
    }
    case 'session/send': {
      if (!prefsAsked.has(p.sessionId)) return; // 没回答运行时偏好：一直挂着
      if (running.has(p.sessionId) || String(p.content).includes('忙')) return err('A prompt is already running for this session', -32010);
      ok({ accepted: true, sessionId: p.sessionId, stateRevision: rev });
      return void setTimeout(() => turn(p.sessionId, String(p.content)), 5);
    }
    case 'session/stop': { const r = running.get(p.sessionId); r?.stop(); return ok({ stopped: !!r }); }
    case 'session/close': return ok({ closed: true });
    case 'session/setMode': modes.set(p.sessionId, p.mode); return ok(state(p.sessionId));
    case 'session/setModel': if (process.env.FAKE_NO_MODEL) return err('Method not found', -32601); models.set(p.sessionId, { providerId: p.model.providerId, modelId: p.model.modelId }); return ok(state(p.sessionId));
    case 'session/setThoughtLevel': if (process.env.FAKE_NO_MODEL) return err('Method not found', -32601); thoughts.set(p.sessionId, p.thoughtLevel); return ok({ ok: true });
    case 'fake/log': return ok({ received, argv: process.env.FAKE_ARGV_LOG ? process.argv.slice(2) : [],
      env: process.env.FAKE_ARGV_LOG ? { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE, ZCODE_APP_VERSION: process.env.ZCODE_APP_VERSION,
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE } : {} });
    case 'fake/desktopTurn': ok({}); return void turn(p.sessionId, '电脑上发的', true);
    case 'fake/crash': process.exit(3); return;
    default: if (m.id !== undefined) return err('Method not found', -32601);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (!String(m.method || '').startsWith('fake/')) received.push(m);
    if (m.method) handle(m);
    else if (waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); r(m.result ?? (m.error ? { error: m.error } : null)); }
  }
});
process.stdin.on('end', () => process.exit(0));
