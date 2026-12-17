'use strict';
// 假的 `agy acp`：stdio 一行一条 JSON-RPC 2.0（ACP），只模拟 agy-bridge.js 用到的方法。测试专用，不读写任何文件。
// fake/log 返回收到的全部消息（含桥对权限请求的回应），fake/crash 让进程退出。
// 环境变量（另见下面 FAKE_LAUNCH_SESSION）：FAKE_ENDLESS=1 session/list 永远有下一页（测试翻页上限）；FAKE_URI_CWD=1 多一个 cwd 是 "/e%3A/…" 的对话（agy 1.5.9 的真实样子）。
const received = [];
let newSeq = 0, srvSeq = 700;
const waiting = new Map();      // 服务端请求 id → resolve
const slow = new Map();         // sessionId → resolve（等 session/cancel）

const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
function sendSplit(o) {
  const s = JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n', mid = Math.floor(s.length / 2);
  process.stdout.write(s.slice(0, mid));
  setTimeout(() => process.stdout.write(s.slice(mid)), 10);
}
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const ask = (method, params) => new Promise(resolve => { const id = srvSeq++; waiting.set(id, resolve); send({ id, method, params }); });
const text = t => ({ type: 'text', text: t });
const MODES = { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept Edits' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] };
// ACP configOptions：模型（带分组的 options）+ 思考强度。默认值；FAKE_SET_FAIL=1 时 set_config_option 报错
const CONFIG = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3-pro',
    options: [{ group: 'google', name: 'Google', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }, { value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
      { group: 'other', name: 'Other', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] }] },
  { id: 'thought', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'medium',
    options: [{ value: 'low', name: 'low' }, { value: 'medium', name: 'medium' }, { value: 'high', name: 'high' }] },
  { id: 'toggle', name: 'Toggle', type: 'boolean', currentValue: true },
];
const configs = new Map(); // sessionId → 当前 configOptions（load 时故意重置成默认，模拟 agy #1460）
const OPTIONS = [
  { optionId: 'opt-always', name: 'Always Allow', kind: 'allow_always' },
  { optionId: 'opt-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
  { optionId: 'opt-reject-always', name: 'Never', kind: 'reject_always' },
];
const ALL = [
  { sessionId: 's1', cwd: 'E:\\work\\app', title: '修登录', updatedAt: '2026-11-16T09:00:00Z' },
  { sessionId: 's2', cwd: 'E:\\work\\app', title: '写测试', updatedAt: '2026-11-16T10:00:00Z' },
  { sessionId: 's3', cwd: 'D:\\proj\\site', title: '网站', updatedAt: '2026-11-15T10:00:00Z' },
  { sessionId: 'replay-1', cwd: 'D:\\proj\\site', title: '有历史', updatedAt: '2026-11-14T10:00:00Z' },
  { sessionId: 's7', cwd: 'C:\\Users\\me', title: '杂事', updatedAt: '2026-11-13T10:00:00Z' },
];
// FAKE_LAUNCH_SESSION=1：多一个「没有文件夹」的桌面版对话，agy 1.5.9 把它的 cwd 报成 agy 自己的启动目录
if (process.env.FAKE_LAUNCH_SESSION) ALL.push({ sessionId: 's9', cwd: process.cwd(), title: '随便问问', updatedAt: 'Wed 2026-11-11 1:30 PM (UTC+08:00)' });
if (process.env.FAKE_URI_CWD) ALL.push({ sessionId: 's8', cwd: '/e%3A/Projects/DemoGame', title: 'DemoGame', updatedAt: 'Thu 2026-11-12 6:00 PM (UTC+08:00)' });

async function prompt(m) {
  const p = m.params || {}, sid = p.sessionId;
  const t = (p.prompt || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const ok = r => send({ id: m.id, result: r });
  if (t.includes('出错')) return send({ id: m.id, error: { code: -32000, message: 'session is locked by another client' } });
  update(sid, { sessionUpdate: 'agent_thought_chunk', content: text('想一想') });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: text('你') });
  update(sid, { sessionUpdate: 'agent_message_chunk', content: text('好') });
  if (t.includes('读文件')) await ask('fs/read_text_file', { sessionId: sid, path: 'E:\\work\\app\\a.txt' });
  if (t.includes('批准')) {
    const loc = 'E:\\work\\app\\a.js';
    const toolCall = { toolCallId: 'call-1', title: '删除构建目录', kind: 'execute', status: 'pending',
      rawInput: { command: 'rm -rf build' }, locations: [{ path: loc }] };
    update(sid, { sessionUpdate: 'tool_call', ...toolCall });
    const r = await ask('session/request_permission', { sessionId: sid, toolCall, options: t.includes('只拒绝') ? OPTIONS.filter(o => o.kind.startsWith('reject')) : OPTIONS });
    const chosen = r?.outcome?.optionId;
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: chosen === 'opt-once' ? 'completed' : 'failed',
      content: [{ type: 'content', content: text(chosen === 'opt-once' ? '已删除' : '没运行') }], rawOutput: { exitCode: chosen === 'opt-once' ? 0 : 1 } });
    if (r?.outcome?.outcome === 'cancelled') return ok({ stopReason: 'cancelled' });
  }
  if (t.includes('改文件')) {
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-2', title: '编辑 a.js', kind: 'edit', status: 'in_progress', locations: [{ path: 'E:\\work\\app\\a.js' }] });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'completed',
      content: [{ type: 'diff', path: 'E:\\work\\app\\a.js', oldText: 'a\nb\nc', newText: 'a\nB\nc' }, { type: 'diff', path: 'E:\\work\\app\\new.js', oldText: null, newText: 'x' }] });
    update(sid, { sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'completed', priority: 'high' }, { content: '改代码', status: 'in_progress', priority: 'high' }] });
  }
  if (t.includes('慢')) {
    await new Promise(r => slow.set(sid, r));
    return ok({ stopReason: 'cancelled' });
  }
  update(sid, { sessionUpdate: 'agent_message_chunk', content: text('！') });
  ok({ stopReason: 'end_turn' });
}

function handle(m) {
  const p = m.params || {};
  const ok = result => send({ id: m.id, result });
  const err = (message, code = -32000) => send({ id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true },
      sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} } }, agentInfo: { name: 'agy', version: '1.5.9' }, authMethods: [] });
    case 'session/list': {
      const page = p.cursor ? Number(String(p.cursor).slice(1)) : 0, size = 2;
      const data = process.env.FAKE_ENDLESS ? [{ ...ALL[0], sessionId: 'e' + page }] : ALL.slice(page * size, page * size + size);
      const more = process.env.FAKE_ENDLESS || (page + 1) * size < ALL.length;
      return sendSplit({ id: m.id, result: { sessions: data, ...(more ? { nextCursor: 'p' + (page + 1) } : {}) } });
    }
    case 'session/new': { const id = 'new-' + (++newSeq); configs.set(id, CONFIG()); return ok({ sessionId: id, modes: MODES, models: { currentModelId: 'gemini-3-pro', availableModels: [] }, configOptions: configs.get(id), _meta: {} }); }
    case 'session/set_config_option': {
      if (process.env.FAKE_SET_FAIL) return err('config option rejected');
      const c = configs.get(p.sessionId) || CONFIG(); configs.set(p.sessionId, c);
      const o = c.find(x => x.id === p.configId); if (o) o.currentValue = p.value;
      return ok({ configOptions: c });
    }
    case 'session/load': {
      if (p.sessionId === 'replay-1') {
        const u = x => update(p.sessionId, x);
        u({ sessionUpdate: 'user_message_chunk', content: text('第一句') });
        u({ sessionUpdate: 'agent_message_chunk', content: text('收') });
        u({ sessionUpdate: 'agent_message_chunk', content: text('到') });
        u({ sessionUpdate: 'tool_call', toolCallId: 'r-1', title: '运行 npm test', kind: 'execute', status: 'completed', rawInput: { command: 'npm test' }, content: [{ type: 'content', content: text('ok') }] });
        u({ sessionUpdate: 'agent_message_chunk', content: text('测试过了') });
        u({ sessionUpdate: 'user_message_chunk', content: [text('第二句'), { type: 'image', mimeType: 'image/png', data: 'AAAA' }] });
        u({ sessionUpdate: 'agent_message_chunk', content: text('好的') });
      } else update(p.sessionId, { sessionUpdate: 'session_info_update', title: '修登录（新）' });
      configs.set(p.sessionId, CONFIG()); // 每次 load 都重置成默认（agy #1460）
      const modes = p.sessionId === 's1' ? { ...MODES, currentModeId: 'accept-edits' } : p.sessionId === 's7' ? { ...MODES, currentModeId: 'auto' } : MODES;
      return setTimeout(() => ok({ modes, models: {}, configOptions: configs.get(p.sessionId), _meta: {} }), 5);
    }
    case 'session/set_mode': ok(null); return update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: p.modeId });
    case 'session/prompt': return void prompt(m);
    case 'session/cancel': { const r = slow.get(p.sessionId); if (r) { slow.delete(p.sessionId); r(); } return; }
    case 'fake/log': return ok({ received });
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
    else if (waiting.has(m.id)) { const r = waiting.get(m.id); waiting.delete(m.id); r(m.result ?? null); }
  }
});
process.stdin.on('end', () => process.exit(0));
