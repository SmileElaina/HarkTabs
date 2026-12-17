'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { perfRows } = require('../perf-snapshot');

test('perfRows：按 CPU 排序、对上页面名、合计', () => {
  const r = perfRows([
    { pid: 1, type: 'Browser', cpu: { percentCPUUsage: 3.04 }, memory: { workingSetSize: 204800 } },
    { pid: 2, type: 'Tab', cpu: { percentCPUUsage: 12.5 }, memory: { workingSetSize: 307200 } },
    { pid: 3, type: 'Tab', cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 102400 } }
  ], { 2: ['账号 A'], 3: ['设置', '侧栏'] });
  assert.deepEqual(r.rows.map(x => x.label), ['账号 A', '主进程', '设置、侧栏']);
  assert.equal(r.rows[0].memMB, 300);
  assert.deepEqual(r.total, { cpu: 15.5, memMB: 600 });
});

test('perfRows：没有名字的页面和空输入', () => {
  assert.equal(perfRows([{ pid: 9, type: 'Tab' }]).rows[0].label, '其它页面');
  assert.deepEqual(perfRows(null), { rows: [], total: { cpu: 0, memMB: 0 } });
});
