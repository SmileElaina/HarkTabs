'use strict';
// 本地连接「Agent 传话」工具：连上本机的 Hark 通过电脑 MCP（hark_mcp.py）给电脑上的本地 Agent（Codex / Antigravity / ZCode）
// 发消息、等它做完再取回复。
// 通道：hark_mcp.py → 本机确认通道（pc-confirm.js，127.0.0.1 随机端口 + 每次启动随机令牌）的 POST /relay → 这里的 relay。
// 真正干活的是本地 Agent 页和手机远控共用的各家桥（local-agents.js），这里只做权限检查和整理文字。
// Claude Code 不在这里：宿主机绝不本地运行 claude（只在统筹中心的 VM 里跑，见 hub-claude.js）。
// 规矩：
// - 三个工具默认全关，要在「本地连接 → 工具 → Agent 传话」里打开；发消息要连接权限「查看、修改文件和运行命令」。
// - 不读写各家 Agent 自己的设置；Agent 要批准的操作照旧走批准卡片。
// 纯逻辑不依赖 Electron，单测在 test/agent-relay.test.js。

const { extractFileRefs, isImagePath } = require('./file-preview');

// 工具名 → 需要的连接权限（与 hark_mcp.py 的 RELAY_TOOL_LEVELS 保持一致）
const TOOL_LEVELS = Object.freeze({
  agent_list_sessions: 'read',
  agent_send: 'full',
  agent_wait_reply: 'read'
});
// 通道里的 action → 工具名
const ACTIONS = Object.freeze({ list: 'agent_list_sessions', send: 'agent_send', wait: 'agent_wait_reply' });
const AGENTS = Object.freeze({ codex: 'Codex', agy: 'Antigravity', zcode: 'ZCode' });
const RANK = { none: -1, read: 0, write: 1, full: 2 };
const LEVEL_TEXT = { read: '查看文件', write: '查看和修改文件', full: '查看、修改文件和运行命令' };
const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_TEXT = 20000;
const MAX_REPLY = 60000;
const MAX_LIST = 30;
const DEFAULT_WAIT_SEC = 85;     // 经 Cloudflare 隧道的请求大约 100 秒就会被断开，默认留点余量
const MAX_WAIT_SEC = 300;        // 本机确认通道的请求最长约 6 分钟
const POLL_MS = 3000;

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function allowed(action, { permission = 'none', enabled = true, tools = {} } = {}) {
  const tool = ACTIONS[action];
  if (!tool) return { ok: false, reason: '未知操作' };
  if (!enabled) return { ok: false, reason: '这条连接已停用或已删除' };
  if (tools?.[tool] !== true) return { ok: false, reason: `「${tool}」在 HarkTabs 本地连接 → 工具 → Agent 传话 里是关闭的` };
  const need = TOOL_LEVELS[tool];
  if ((RANK[permission] ?? -1) < RANK[need]) return { ok: false, reason: `这条连接的权限不够：需要「${LEVEL_TEXT[need]}」` };
  return { ok: true, tool, level: need };
}

// 'codex' / 'agy' / 'zcode'；也认 antigravity、Codex 等写法
function agentOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'antigravity') return 'agy';
  if (AGENTS[s]) return s;
  throw Error('agent 只能是 codex、agy（Antigravity）或 zcode。Claude Code 不能在这台电脑上直接运行，请用本地统筹中心');
}

const timeText = sec => {
  if (!sec) return '';
  const d = new Date(sec * 1000), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// 一个回合 → 给 Hark 看的文字：AI 的回复原文；命令 / 改文件 / 工具只列一行；用户原话、思考和其它不给
function turnText(turn) {
  const lines = [];
  for (const it of turn?.items || []) {
    if (it.kind === 'agent') { if (it.text) lines.push(String(it.text)); continue; }
    let what = '';
    if (it.kind === 'command') what = '运行命令：' + clip(it.command, 200);
    else if (it.kind === 'fileChange') what = '改文件：' + (it.files || []).map(f => f.path).slice(0, 5).join('、');
    else if (it.kind === 'tool') what = '工具：' + clip(it.name || '工具', 100);
    if (what) lines.push(`（${what}${it.status === 'failed' ? '，失败' : ''}）`);
  }
  return lines.join('\n\n').trim();
}

// 从这一轮里找出提到的本地图片和文件（Markdown 链接、反引号文件名、改动文件），解析成真实路径供附送图片和后续读取
function collectTurnRefs(turn, cwd, resolveFile) {
  const raw = [];
  for (const it of turn?.items || []) {
    if (it.kind === 'agent' && it.text) raw.push(...extractFileRefs(it.text));
    else if (it.kind === 'fileChange') for (const f of it.files || []) if (f?.path) raw.push(String(f.path));
  }
  if (!raw.length || typeof resolveFile !== 'function') return { images: [], files: [] };
  const seen = new Set(), images = [], files = [];
  for (const cand of raw) {
    let r = null;
    try { r = resolveFile(cand, cwd || ''); } catch { r = null; }
    if (!r?.ok || !r.path) continue;
    const key = r.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isImagePath(r.path)) { if (images.length < 4) images.push(r.path); }
    else if (files.length < 8) files.push(r.path);
  }
  return { images, files };
}

// deps：call(kind, op, args) → local-agents.js 的 call；resolveFile?(raw, cwd)；now()；sleep(ms)；log(level, msg)；grant(request)
function createAgentRelay(deps) {
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const log = deps.log || (() => {});
  const must = r => { if (!r?.ok) throw Error(r?.error || 'Agent 没有回应'); return r.result || {}; };
  const needId = v => { const s = typeof v === 'string' ? v.trim() : ''; if (!ID_RE.test(s)) throw Error('会话 ID 不对，先用 agent_list_sessions 查看'); return s; };

  async function listOne(kind) {
    const r = must(await deps.call(kind, 'list', {}));
    const rows = (r.threads || []).slice(0, MAX_LIST);
    if (!rows.length) return `【${AGENTS[kind]}】没有对话。`;
    return `【${AGENTS[kind]}】（agent=${kind}，新 → 旧，最多 ${MAX_LIST} 个）\n` + rows.map(t =>
      `${t.id}　${clip(t.name || t.preview || '（无标题）', 80)}　${t.running ? '运行中' : '空闲'}　${timeText(t.updatedAt)}${t.cwd ? '　' + clip(t.cwd, 120) : ''}`).join('\n');
  }

  async function list(request) {
    const kinds = request.agent ? [agentOf(request.agent)] : Object.keys(AGENTS);
    const parts = [];
    for (const k of kinds) {
      try { parts.push(await listOne(k)); }
      catch (e) { if (request.agent) throw e; parts.push(`【${AGENTS[k]}】用不了：${clip(e.message, 200)}`); }
    }
    return { text: parts.join('\n\n') };
  }

  async function send(request) {
    const kind = agentOf(request.agent), id = needId(request.sessionId);
    const text = typeof request.text === 'string' ? request.text : '';
    if (!text.trim()) throw Error('消息不能为空');
    if (text.length > MAX_TEXT) throw Error(`消息太长（最多 ${MAX_TEXT} 字）`);
    const r = must(await deps.call(kind, 'send', { id, text }));
    log('INFO', `Agent 传话：已发给 ${AGENTS[kind]} 对话 ${id}（${request.key || '未知连接'}）`);
    return { text: `已发给 ${AGENTS[kind]} 对话 ${r.id || id}。用 agent_wait_reply 等它做完并取回复。` };
  }

  async function wait(request) {
    const kind = agentOf(request.agent), id = needId(request.sessionId), name = AGENTS[kind];
    const sec = Math.max(5, Math.min(Number(request.waitSec) || DEFAULT_WAIT_SEC, MAX_WAIT_SEC));
    const deadline = now() + sec * 1000;
    for (;;) {
      const r = must(await deps.call(kind, 'open', { id }));
      const turns = r.turns || [];
      const last = turns[turns.length - 1];
      const running = Boolean(r.thread?.running) || turns.some(t => t.status === 'inProgress' || t.status === 'running');
      if (!running) {
        if (!last) return { text: '这个对话里还没有内容。' };
        const body = turnText(last) || '（这一轮没有文字回复）';
        const state = last.status === 'failed' ? '出错结束' : last.status === 'interrupted' ? '被停止' : '已完成';
        const cwd = r.thread?.cwd || '';
        const refs = collectTurnRefs(last, cwd, deps.resolveFile);
        const refLines = [...refs.images, ...refs.files];
        const meta = (cwd ? `\n\n工作目录：${cwd}` : '') + (refLines.length ? '\n相关本地文件（可用 read_image / read_file 打开）：\n' + refLines.map(p => `- ${p}`).join('\n') : '');
        return { done: true, text: `${name} ${state}（对话 ${id}）：\n\n` + clip(body, MAX_REPLY) + meta, images: refs.images };
      }
      if (now() + POLL_MS > deadline) {
        const sofar = turnText(last);
        return { done: false, text: `${name} 还在做（已等 ${sec} 秒）。稍后再调用 agent_wait_reply 继续等。` + (sofar ? '\n\n到目前为止的回复：\n' + clip(sofar, 4000) : '') };
      }
      await sleep(POLL_MS);
    }
  }

  async function handle(request) {
    const check = allowed(request.action, deps.grant(request));
    if (!check.ok) throw Error(check.reason);
    if (request.action === 'list') return list(request);
    if (request.action === 'send') return send(request);
    if (request.action === 'wait') return wait(request);
    throw Error('未知操作');
  }
  return { handle };
}

module.exports = { createAgentRelay, allowed, agentOf, turnText, TOOL_LEVELS, ACTIONS, AGENTS, DEFAULT_WAIT_SEC, MAX_WAIT_SEC };
