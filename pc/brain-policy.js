'use strict';
const { randomUUID } = require('node:crypto');
const unique = list => [...new Set(Array.isArray(list) ? list.filter(id => typeof id === 'string') : [])];
const teamsFor = (cfg, account) => !account || account.flag ? [] : (cfg.brain?.teams || []).filter(g => g.enabled && g.memberIds.includes(account.id));
const participates = (cfg, account) => teamsFor(cfg, account).length > 0;
const isMaster = (cfg, account) => teamsFor(cfg, account).some(g => g.masterIds.includes(account.id));
const roleOf = (account, cfg) => !participates(cfg, account) ? 'independent' : isMaster(cfg, account) ? 'master' : 'worker';
function normalize(cfg) {
  const raw = cfg.brain || {};
  const legacy = cfg.accounts.some(a => a.role || a.permissionGroups?.length || a.operatorPeers?.length);
  let teams = Array.isArray(raw.teams) ? raw.teams : [];
  // Copy earlier cooperation choices once; display groups then become presentation only.
  if (raw.schemaVersion !== 3 && !Array.isArray(raw.teams)) {
    teams = (cfg.groups || []).filter(g => g.collaborationEnabled || g.masterIds?.length).map(g => ({
      id: 'collab-' + g.id, name: g.name, enabled: g.collaborationEnabled === true,
      memberIds: cfg.accounts.filter(a => a.groupId === g.id).map(a => a.id), masterIds: g.masterIds || []
    }));
  }
  const ids = new Set(cfg.accounts.map(a => a.id)), seen = new Set();
  teams = teams.filter(g => g && typeof g.id === 'string' && g.id && !seen.has(g.id) && seen.add(g.id)).map(g => {
    const memberIds = unique(g.memberIds).filter(id => ids.has(id));
    return { id: g.id, name: String(g.name || '协作组').trim().slice(0, 40) || '协作组', enabled: g.enabled === true,
      memberIds, masterIds: unique(g.masterIds).filter(id => memberIds.includes(id)) };
  });
  cfg.brain = {
    schemaVersion: 3, setupRequired: raw.setupRequired === true || (raw.schemaVersion !== 3 && legacy && !teams.length),
    enabled: raw.enabled === true, teams, perAccount: 1,
    timeoutMin: Math.max(1, Math.min(240, Number(raw.timeoutMin) || 30)),
    reservePct: Math.max(0, Math.min(90, Number(raw.reservePct) || 0)),
    port: Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535 ? raw.port : 47831,
    publicUrl: typeof raw.publicUrl === 'string' ? raw.publicUrl : ''
  };
  for (const group of cfg.groups || []) { delete group.collaborationEnabled; delete group.masterIds; }
  for (const account of cfg.accounts) { delete account.role; delete account.permissionGroups; delete account.operatorPeers; }
  return cfg;
}
function callableTeams(cfg, fromId, toId) {
  const from = cfg.accounts.find(a => a.id === fromId), to = cfg.accounts.find(a => a.id === toId);
  if (!from || !to || from.flag || to.flag || fromId === toId) return [];
  return teamsFor(cfg, from).filter(g => g.masterIds.includes(fromId) && g.memberIds.includes(toId) && !g.masterIds.includes(toId));
}
const canCall = (cfg, fromId, toId) => !!cfg.brain?.enabled && callableTeams(cfg, fromId, toId).length > 0;
function updateGroup(cfg, patch) {
  if (!patch || typeof patch !== 'object') throw Error('请填写协作组');
  const existing = patch.id && cfg.brain.teams.find(g => g.id === patch.id);
  if (patch.id && !existing) throw Error('协作组不存在');
  if (patch.op === 'delete') {
    if (!existing) throw Error('请先选择协作组');
    cfg.brain.teams = cfg.brain.teams.filter(g => g.id !== existing.id);
    return { ...existing, deleted: true };
  }
  const group = existing || { id: 'team-' + randomUUID(), name: '', enabled: false, memberIds: [], masterIds: [] };
  const name = String(patch.name ?? group.name).trim();
  const enabled = patch.enabled ?? group.enabled;
  const memberIds = patch.memberIds === undefined ? group.memberIds : unique(patch.memberIds);
  const masterIds = patch.masterIds === undefined ? group.masterIds : unique(patch.masterIds);
  if (!name || name.length > 40) throw Error('请填写不超过 40 字的协作组名称');
  if (typeof enabled !== 'boolean') throw Error('请选择是否开启协作');
  if (memberIds.some(id => !cfg.accounts.some(a => a.id === id))) throw Error('参与账号已被移除，请重新选择');
  if (masterIds.some(id => !memberIds.includes(id) || cfg.accounts.find(a => a.id === id)?.flag)) throw Error('请从本组参与账号中选择可用主控');
  if (enabled && !masterIds.length) throw Error('请选择至少一个负责安排任务的主控账号');
  Object.assign(group, { name, enabled, memberIds, masterIds });
  if (!existing) cfg.brain.teams.push(group);
  cfg.brain.setupRequired = false; return group;
}
module.exports = { normalize, canCall, callableTeams, updateGroup, roleOf, isMaster, participates, teamsFor };
