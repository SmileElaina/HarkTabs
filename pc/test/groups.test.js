'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../account-groups');

const pcCfg = () => ({
  groups: [{ id: 'gwork', name: '工作', collapsed: false, pinned: false, order: 1 }, { id: 'gmain', name: '主力', collapsed: true, pinned: true, order: 5 }],
  accounts: [{ id: 'a1', name: '一' }, { id: 'a2', name: '二', groupId: 'gwork' }, { id: 'a3', name: '三', groupId: 'gmain' }, { id: 'a4', name: '四', groupId: 'gone' }]
});
// 模拟 exportConfig / importConfig 里和分组相关的部分
const exportRoot = cfg => ({ app: 'HarkTabs', format: 1, parts: ['accounts'],
  accounts: cfg.accounts.map(a => ({ id: a.id, name: a.name, groupId: G.exportGroupId(a) })), groups: G.exportGroups(cfg) });
function importRoot(cfg, root, replace) {
  const incoming = root.accounts.map(o => { const a = cfg.accounts.find(x => x.id === o.id) || { id: o.id, name: o.name }; G.importGroupId(a, o); return a; });
  G.importGroups(cfg, root.groups, replace);
  cfg.accounts = replace ? incoming : [...cfg.accounts, ...incoming.filter(a => !cfg.accounts.includes(a))];
  return G.normalize(cfg);
}

test('normalize: pinned groups first, accounts sorted by group, unknown groupId dropped', () => {
  const c = G.normalize(pcCfg());
  assert.deepEqual(c.groups.map(g => [g.id, g.order]), [['gmain', 0], ['gwork', 1]]);
  assert.deepEqual(c.accounts.map(a => a.id), ['a3', 'a2', 'a1', 'a4']);
  assert.equal('groupId' in c.accounts[3], false);
});

test('export → import (replace) into an empty device round-trips groups and groupId exactly', () => {
  const src = G.normalize(pcCfg());
  const root = JSON.parse(JSON.stringify(exportRoot(src)));
  assert.deepEqual(root.groups[0], { id: 'gmain', name: '主力', collapsed: true, pinned: true, order: 0 });
  assert.equal(root.accounts.find(a => a.id === 'a1').groupId, '');
  const dst = importRoot({ groups: [], accounts: [] }, root, true);
  assert.deepEqual(dst.groups, src.groups);
  assert.deepEqual(dst.accounts.map(a => [a.id, a.groupId || '']), src.accounts.map(a => [a.id, a.groupId || '']));
  // 再导出一次，内容完全一样
  assert.deepEqual(exportRoot(dst), exportRoot(src));
});

test('Android-format backup (same keys as Screens.kt doExport) imports into PC', () => {
  const android = { app: 'HarkTabs', format: 1, version: '0.5.3', platform: 'android', exportedAt: 1, parts: ['accounts'],
    current: 'a2',
    accounts: [{ id: 'a1', name: '一', flag: false, note: '', pin: false, groupId: '' }, { id: 'a2', name: '二', flag: false, note: '', pin: true, groupId: 'gphone' }],
    groups: [{ id: 'gphone', name: '手机建的', collapsed: false, pinned: false, order: 0 }] };
  const c = importRoot({ groups: [], accounts: [] }, android, true);
  assert.deepEqual(c.groups.map(g => g.id), ['gphone']);
  assert.deepEqual(c.accounts.map(a => a.id), ['a2', 'a1']);
});

test('merge keeps local groups; old backup without groupId keeps local membership', () => {
  const c = G.normalize(pcCfg());
  importRoot(c, { accounts: [{ id: 'a2', name: '二' }, { id: 'a9', name: '九', groupId: 'gnew' }], groups: [{ id: 'gnew', name: '新', order: 0 }] }, false);
  assert.deepEqual(c.groups.map(g => g.id).sort(), ['gmain', 'gnew', 'gwork']);
  assert.equal(c.accounts.find(a => a.id === 'a2').groupId, 'gwork');
  assert.equal(c.accounts.find(a => a.id === 'a9').groupId, 'gnew');
});

test('invalid group ids and names are cleaned', () => {
  const c = G.normalize({ groups: [{ id: 'bad', name: 'x' }, { id: 'gok', name: '   ' }, { id: 'gok', name: 'dup' }, null], accounts: [] });
  assert.deepEqual(c.groups, [{ id: 'gok', name: '分组', collapsed: false, pinned: false, order: 0 }]);
});
