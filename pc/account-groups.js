'use strict';
// 侧边栏账号分组（纯函数，main.js 和测试共用；安卓版 Store.kt 按同样的规则实现）。
// cfg.groups = [{ id, name, collapsed, pinned, order }]，账号上记 groupId（没有 = 未分组）。
// cfg.accounts 始终按侧边栏显示顺序排好：置顶的组 → 其他组（按 order）→ 未分组。
// 备份 / 手机同步里的格式：root.groups = [{ id, name, collapsed, pinned, order }]，root.accounts[].groupId = 组 id 或 ''。

const VALID_GID = /^g[A-Za-z0-9_-]{1,40}$/;

function sortGroups(groups) {
  return [...(groups || [])].sort((a, b) => (!!b.pinned - !!a.pinned) || (a.order - b.order));
}

function normalize(cfg) {
  if (!Array.isArray(cfg.groups)) cfg.groups = [];
  if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
  const seen = new Set();
  cfg.groups = cfg.groups.filter(g => g && typeof g === 'object' && VALID_GID.test(g.id) && !seen.has(g.id) && seen.add(g.id))
    .map((g, i) => ({ id: g.id, name: String(g.name || '').trim().slice(0, 20) || '分组', collapsed: !!g.collapsed, pinned: !!g.pinned,
      order: Number.isFinite(+g.order) ? +g.order : i }));
  cfg.groups = sortGroups(cfg.groups).map((g, i) => ({ ...g, order: i }));
  const rank = new Map(cfg.groups.map((g, i) => [g.id, i]));
  for (const a of cfg.accounts) if (a.groupId !== undefined && !rank.has(a.groupId)) delete a.groupId;
  const r = a => (rank.has(a.groupId) ? rank.get(a.groupId) : cfg.groups.length);
  cfg.accounts = cfg.accounts.map((a, i) => [a, i]).sort((x, y) => r(x[0]) - r(y[0]) || x[1] - y[1]).map(x => x[0]);
  return cfg;
}

// 备份里的分组：同 id 的更新，没有的加上；replace = 先清空本机分组并用备份里的顺序
function importGroups(cfg, list, replace) {
  if (!Array.isArray(cfg.groups)) cfg.groups = [];
  const inc = (Array.isArray(list) ? list : []).filter(g => g && typeof g === 'object' && VALID_GID.test(g.id));
  if (replace) cfg.groups = [];
  const base = cfg.groups.length;
  inc.forEach((g, i) => {
    const old = cfg.groups.find(x => x.id === g.id), o = old || { id: g.id, order: base + i };
    o.name = String(g.name || '').trim().slice(0, 20) || o.name || '分组';
    o.collapsed = !!g.collapsed; o.pinned = !!g.pinned;
    if (replace) o.order = Number.isFinite(+g.order) ? +g.order : i;
    if (!old) cfg.groups.push(o);
  });
}

const exportGroups = cfg => sortGroups(cfg.groups).map(g => ({ id: g.id, name: g.name, collapsed: !!g.collapsed, pinned: !!g.pinned, order: g.order }));

// 账号对象上的 groupId：导出时总带（'' = 未分组）；导入时备份里没有这个字段就保持本机现状
const exportGroupId = a => a.groupId || '';
function importGroupId(a, o) {
  if (!o || !('groupId' in o)) return;
  if (typeof o.groupId === 'string' && o.groupId) a.groupId = o.groupId; else delete a.groupId;
}

module.exports = { VALID_GID, sortGroups, normalize, importGroups, exportGroups, exportGroupId, importGroupId };
