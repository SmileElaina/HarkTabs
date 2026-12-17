'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentRelay, allowed, agentOf, turnText } = require('../agent-relay');
const { TOOLS, toolsOf } = require('../pc-workspaces');

const ON = { agent_list_sessions: true, agent_send: true, agent_wait_reply: true };
const full = { permission: 'full', enabled: true, tools: ON };

test('三个工具默认关闭，权限按工具检查', () => {
  const list = TOOLS.filter(t => t.group === 'relay').map(t => t.name);
  assert.deepEqual(list, ['agent_list_sessions', 'agent_send', 'agent_wait_reply']);
  const t = toolsOf({});
  for (const n of list) assert.equal(t[n], false);
  assert.equal(allowed('send', { permission: 'read', tools: ON }).ok, false);
  assert.equal(allowed('wait', { permission: 'read', tools: ON }).ok, true);
  assert.equal(allowed('send', { permission: 'full', tools: {} }).ok, false);
  assert.equal(allowed('send', { permission: 'full', enabled: false, tools: ON }).ok, false);
  assert.equal(allowed('nope', full).ok, false);
});

test('agent 只认 codex / agy / zcode，Claude Code 不行', () => {
  assert.equal(agentOf('Codex'), 'codex'); assert.equal(agentOf('antigravity'), 'agy'); assert.equal(agentOf('zcode'), 'zcode');
  assert.throws(() => agentOf('claude'), /统筹中心/); assert.throws(() => agentOf(''), /agent/);
});

test('回合文字：只给 AI 回复和工具一行，不给思考', () => {
  const s = turnText({ items: [{ kind: 'user', text: '你好' }, { kind: 'reasoning', text: '想' }, { kind: 'agent', text: '做完了' },
    { kind: 'command', command: 'npm test', status: 'failed' }, { kind: 'other', type: 'plan' }] });
  assert.match(s, /做完了/); assert.doesNotMatch(s, /你好|想|plan/); assert.match(s, /运行命令：npm test，失败/);
});

test('发消息、等回复（各家用同一套）', async () => {
  const calls = [];
  let opens = 0, t = 0;
  const relay = createAgentRelay({ grant: () => full, now: () => t, sleep: async ms => { t += ms; },
    call: async (kind, op, args) => {
      calls.push([kind, op, args]);
      if (op === 'send') return { ok: true, result: { id: args.id, turnId: 'x' } };
      if (op === 'open') { opens++; return { ok: true, result: { turns: [{ status: opens < 3 ? 'inProgress' : 'completed', items: [{ kind: 'agent', text: '已完成 A' }] }] } }; }
      if (kind === 'zcode') return { ok: false, error: 'ZCode 没开' };
      return { ok: true, result: { threads: [{ id: 's1', name: '任务', running: false, updatedAt: 0 }] } };
    } });
  const all = (await relay.handle({ action: 'list' })).text;
  assert.match(all, /【Codex】/); assert.match(all, /【Antigravity】/); assert.match(all, /【ZCode】用不了：ZCode 没开/);
  await assert.rejects(relay.handle({ action: 'list', agent: 'zcode' }), /ZCode 没开/);
  calls.length = 0;
  assert.match((await relay.handle({ action: 'send', agent: 'codex', sessionId: 's1', text: '请继续' })).text, /已发给 Codex/);
  assert.deepEqual(calls[0], ['codex', 'send', { id: 's1', text: '请继续' }]);
  const r = await relay.handle({ action: 'wait', agent: 'agy', sessionId: 's1', waitSec: 60 });
  assert.equal(r.done, true); assert.match(r.text, /Antigravity 已完成/); assert.match(r.text, /已完成 A/);
  await assert.rejects(relay.handle({ action: 'send', agent: 'codex', sessionId: 'bad id', text: 'x' }), /会话 ID/);
  await assert.rejects(relay.handle({ action: 'send', agent: 'codex', sessionId: 's1', text: '  ' }), /不能为空/);
  await assert.rejects(relay.handle({ action: 'send', agent: 'claude', sessionId: 's1', text: 'x' }), /统筹中心/);
});

test('等太久就先返回「还在做」', async () => {
  let t = 0;
  const relay = createAgentRelay({ grant: () => full, now: () => t, sleep: async ms => { t += ms; },
    call: async () => ({ ok: true, result: { turns: [{ status: 'inProgress', items: [{ kind: 'agent', text: '一半' }] }] } }) });
  const r = await relay.handle({ action: 'wait', agent: 'zcode', sessionId: 's1', waitSec: 10 });
  assert.equal(r.done, false); assert.match(r.text, /ZCode 还在做/); assert.match(r.text, /一半/);
});

test('多轮 Antigravity/ZCode 历史：经 local-agents 后取最新一轮回复，并解析引用的本地图片与文件', async () => {
  const { EventEmitter } = require('node:events');
  const { createLocalAgents } = require('../local-agents');
  // 模拟 AgyBridge / ZcodeBridge turnsOut 按「新 → 旧」返回：[第 2 轮最新, 第 1 轮最旧]
  const agyBridge = {
    events: new EventEmitter(),
    call: async op => {
      if (op === 'session.open') {
        return {
          ok: true,
          result: {
            thread: { id: 's1', cwd: 'E:\\proj', running: false },
            turns: [
              { id: 't2', status: 'completed', items: [{ kind: 'agent', text: '最新进展：`preview-compare-r5-dark.png` 与 `build_r5.py` 已生成' }] },
              { id: 't1', status: 'completed', items: [{ kind: 'agent', text: '第一轮历史旧回复' }] }
            ]
          }
        };
      }
      return { ok: true, result: {} };
    }
  };
  const la = createLocalAgents({ bridgeOf: k => (k === 'agy' ? agyBridge : null) });
  const relay = createAgentRelay({
    grant: () => full,
    call: (k, op, args) => la.call(k, op, args),
    resolveFile: (ref, cwd) => ({
      ok: true,
      path: `${cwd}\\${ref}`
    })
  });
  const r = await relay.handle({ action: 'wait', agent: 'agy', sessionId: 's1', waitSec: 10 });
  assert.equal(r.done, true);
  assert.match(r.text, /最新进展/);
  assert.doesNotMatch(r.text, /第一轮历史旧回复/);
  assert.deepEqual(r.images, ['E:\\proj\\preview-compare-r5-dark.png']);
  assert.match(r.text, /E:\\proj\\build_r5\.py/);
});
