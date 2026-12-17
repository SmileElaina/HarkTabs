'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseNetstat, parseProcessJson, isHarkMcpProcess } = require('../port-owner');

const SAMPLE = `
活动连接

  协议  本地地址          外部地址        状态           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1100
  TCP    127.0.0.1:8765         0.0.0.0:0              LISTENING       23456
  TCP    127.0.0.1:8765         127.0.0.1:50122        ESTABLISHED     23456
  TCP    127.0.0.1:50122        127.0.0.1:8765         ESTABLISHED     7788
  TCP    [::]:8765              [::]:0                 侦听            23457
  TCP    192.168.1.5:18765      0.0.0.0:0              LISTENING       999
  UDP    0.0.0.0:8765           *:*                                    555
`;

test('netstat: only listeners on exactly that port', () => {
  assert.deepStrictEqual(parseNetstat(SAMPLE, 8765), [23456, 23457]);
  assert.deepStrictEqual(parseNetstat(SAMPLE, 18765), [999]);
  assert.deepStrictEqual(parseNetstat(SAMPLE, 9999), []);
  assert.deepStrictEqual(parseNetstat('', 8765), []);
});

test('process info and hark_mcp detection', () => {
  const info = parseProcessJson('{"ProcessId":23456,"Name":"python.exe","CommandLine":"C:\\\\Python313\\\\python.exe -u hark_mcp.py"}');
  assert.deepStrictEqual(info, { pid: 23456, name: 'python.exe', cmd: 'C:\\Python313\\python.exe -u hark_mcp.py' });
  assert.strictEqual(isHarkMcpProcess(info), true);
  assert.strictEqual(isHarkMcpProcess({ cmd: 'node server.js' }), false);
  assert.strictEqual(parseProcessJson(''), null);
  assert.strictEqual(parseProcessJson('[{"ProcessId":1,"Name":"a","CommandLine":null}]').cmd, '');
});
