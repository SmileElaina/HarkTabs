'use strict';
// 设置 → 性能 →「各页面占用」：把 Electron 的进程用量（app.getAppMetrics）对到 HarkTabs 的页面上（纯逻辑，有单测）
// 用来找「体感卡」是谁：哪个账号页面、哪个内部页面、还是主进程本身在吃 CPU / 内存。只读，不改任何东西。
const TYPE_LABEL = { Browser: '主进程', GPU: '显卡进程', Utility: '辅助进程', Zygote: '辅助进程', 'Pepper Plugin': '插件' };

// metrics: [{ pid, type, cpu: { percentCPUUsage }, memory: { workingSetSize (KB) } }]
// labels: { [pid]: ['账号 A', '设置'] }（同一个进程可能有好几个页面）
function perfRows(metrics, labels = {}) {
  const rows = (Array.isArray(metrics) ? metrics : []).map(m => {
    const names = labels[m.pid] || [];
    const label = names.length ? names.join('、') : (TYPE_LABEL[m.type] || (m.type === 'Tab' ? '其它页面' : m.type || '未知'));
    return { pid: m.pid, label, cpu: Math.round(((m.cpu && m.cpu.percentCPUUsage) || 0) * 10) / 10,
      memMB: Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024) };
  });
  rows.sort((a, b) => b.cpu - a.cpu || b.memMB - a.memMB);
  const total = rows.reduce((t, r) => ({ cpu: t.cpu + r.cpu, memMB: t.memMB + r.memMB }), { cpu: 0, memMB: 0 });
  total.cpu = Math.round(total.cpu * 10) / 10;
  return { rows, total };
}
module.exports = { perfRows, TYPE_LABEL };
