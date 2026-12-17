'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseListenPorts, agyQuotaOf } = require('../agy-bridge');

test('parseListenPorts 只取这个 pid 在 127.0.0.1 上监听的端口', () => {
  const text = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:51358        0.0.0.0:0              LISTENING       44996',
    '  TCP    127.0.0.1:51359        0.0.0.0:0              LISTENING       44996',
    '  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4',
    '  TCP    127.0.0.1:51358        127.0.0.1:60000        ESTABLISHED     44996',
  ].join('\r\n');
  assert.deepStrictEqual(parseListenPorts(text, 44996), [51358, 51359]);
  assert.deepStrictEqual(parseListenPorts(text, 1), []);
});

test('agyQuotaOf 把同一模型的几档合成一行，取最少的', () => {
  const r = { userStatus: { planStatus: { planInfo: { planName: 'Pro' } }, cascadeModelConfigData: { clientModelConfigs: [
    { label: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 0.4, resetTime: '2026-11-18T17:54:00Z' } },
    { label: 'Claude Opus 5.5 (Low)', quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-18T17:54:00Z' } },
    { label: 'Gemini 4 Argon (Medium)', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-25T12:54:00Z' } },
    { label: 'Gemini 4 Carbon', quotaInfo: {} },
  ] } } };
  const q = agyQuotaOf(r);
  assert.strictEqual(q.plan, 'Pro');
  assert.deepStrictEqual(q.items.map(i => [i.label, i.left]), [['Claude Opus 5.5', 40], ['Gemini 4 Argon', 100]]);
  assert.strictEqual(q.items[0].resetsAt, Date.parse('2026-11-18T17:54:00Z') / 1000);
});
