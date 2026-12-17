'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const workspaceLib = require('./pc-workspaces');
// v2：工作区（只读 / 可读写）、工具开关、运行命令需在电脑上确认。v3：文件访问范围（受限 / 沙箱模式 / 完全访问）、永久禁止列表、应用控制。
// 旧脚本不认识这些设置，需要先「更新本机 MCP」
const ACCESS_VERSION = 4;
const scriptVersion = text => Number((/HARKTABS_ACCESS_VERSION = (\d+)/.exec(text) || [])[1] || 0);
const PERMISSIONS = ['none', 'read', 'write', 'full'];
// 连接角色：normal（普通，默认）/ hub（本地统筹中心执行者）。hub_* 统筹工具只对 hub 角色的密钥可见可调；
// 普通连接只能用 hub_board 只读看板。角色挂在密钥上（每条连接一把密钥），可单独停用、轮换、吊销
const ROLES = ['normal', 'hub', 'relay']; // relay：Agent 传话连接（只决定连接指引；Agent 传话工具本身按工具开关和权限检查）
const hash = value => createHash('sha256').update(value).digest('hex');

function location(service) {
  if (!service?.cwd || !/\bhark_mcp\.py\b/i.test(service.cmd || '')) throw Error('此服务暂不支持密钥管理');
  const directory = path.resolve(service.cwd);
  const home = path.resolve(service.home || directory);
  return { directory, home, script: path.join(directory, 'hark_mcp.py'), config: path.join(home, 'config.json') };
}
function read(service) {
  const files = location(service);
  const source = fs.existsSync(files.config) ? files.config : path.join(files.directory, 'config.json');
  const config = fs.existsSync(source) ? JSON.parse(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, '')) :
    { roots: [path.join(require('node:os').homedir(), 'Projects')], port: service.port || 8765, public_hostname: '', keys: {}, file_access: 'sandbox' };
  config.keys ||= {};
  return { ...files, configPath: files.config, config };
}
function atomicWrite(file, content) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  catch (error) {
    if (error.code !== 'EXDEV') { fs.unlinkSync(temporary); throw error; }
    fs.copyFileSync(temporary, file); fs.unlinkSync(temporary);
  }
}
function save(record) { fs.mkdirSync(record.home, { recursive: true }); atomicWrite(record.configPath, JSON.stringify(record.config, null, 2)); }
function metadata(id, value) {
  const legacy = typeof value === 'string';
  return { id, name: legacy ? id : value.name || id, accountId: legacy ? '' : value.accountId || '',
    permission: legacy ? 'full' : value.permission || 'read', enabled: legacy || value.enabled !== false,
    createdAt: legacy ? null : value.createdAt || null, legacy,
    collaborationEnabled: !legacy && !!value.collaboration, connectionId: legacy ? null : value.collaboration?.connectionId || null,
    role: !legacy && ROLES.includes(value.role) ? value.role : 'normal',
    // 指纹：统筹中心的协调者锁绑定「密钥 id + 指纹」，轮换后旧锁自动作废（不暴露散列本身）
    fingerprint: legacy ? '' : value.hash ? createHash('sha256').update(String(value.hash)).digest('hex').slice(0, 16) : '' };
}
function describe(service) {
  try {
    const record = read(service);
    const hostname = record.config.public_hostname || '';
    const workspaces = workspaceLib.workspacesOf(record.config);
    return { supported: true, installed: scriptVersion(fs.readFileSync(record.script, 'utf8')) >= ACCESS_VERSION,
      configPath: record.configPath, publicUrl: service.publicUrl || (hostname ? `https://${hostname}/mcp` : ''),
      roots: workspaces.map(w => w.path), workspaces, tools: workspaceLib.toolsOf(record.config), commands: workspaceLib.commandsOf(record.config, service.platform || process.platform),
      fileAccess: workspaceLib.fileAccessOf(record.config), appControl: workspaceLib.appControlOf(record.config), keys: Object.entries(record.config.keys).map(([id, value]) => metadata(id, value)) };
  } catch (error) { return { supported: false, installed: false, keys: [], reason: error.message }; }
}
function requireInstalled(service) {
  const record = read(service);
  if (scriptVersion(fs.readFileSync(record.script, 'utf8')) < ACCESS_VERSION) throw Error('请先更新本机 MCP；旧密钥会保留');
  return record;
}
function fields(input = {}) {
  const result = {};
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim()) throw Error('请填写密钥名称');
    result.name = input.name.trim().slice(0, 80);
  }
  if (input.accountId !== undefined) {
    if (typeof input.accountId !== 'string') throw Error('账号无效');
    result.accountId = input.accountId.slice(0, 200);
  }
  if (input.permission !== undefined) {
    if (!PERMISSIONS.includes(input.permission)) throw Error('请选择电脑操作权限');
    result.permission = input.permission;
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw Error('启用状态无效');
    result.enabled = input.enabled;
  }
  if (input.role !== undefined) {
    if (!ROLES.includes(input.role)) throw Error('连接角色无效');
    result.role = input.role;
  }
  if (input.collaboration !== undefined) {
    if (input.collaboration !== null) {
      const url = new URL(input.collaboration.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/mcp' || typeof input.collaboration.token !== 'string') throw Error('协作入口必须是本机 HarkTabs 服务');
    }
    result.collaboration = input.collaboration;
  }
  return result;
}
// 统筹中心连接和其他类型连接分开：必须是本地连接，且不能同时带协作入口（一条连接一把密钥，可单独停用 / 轮换 / 吊销）
const checkRole = v => {
  if (v?.role === 'relay') {
    if ((v.permission || 'read') !== 'full') throw Error('Agent 传话连接需要「查看、修改文件和运行命令」权限');
    if (v.collaboration) throw Error('Agent 传话连接要单独一把密钥，不能同时用于多代理协作');
    return;
  }
  if (v?.role !== 'hub') return;
  if ((v.permission || 'read') === 'none') throw Error('统筹中心连接必须是本地连接（不能只用于协作）');
  if (v.collaboration) throw Error('统筹中心连接要单独一把密钥，不能同时用于多代理协作');
};
function issue(record, id, values) {
  checkRole(values);
  const key = 'hmcp_' + randomBytes(32).toString('base64url');
  record.config.keys[id] = { ...values, hash: hash(key) };
  save(record);
  return { key, id, ...metadata(id, record.config.keys[id]) };
}
function create(service, input) {
  const record = requireInstalled(service), values = fields(input);
  if (!values.name) throw Error('请填写密钥名称');
  return issue(record, randomUUID(), { permission: 'read', enabled: true, createdAt: Date.now(), accountId: '', ...values });
}
function update(service, input) {
  const record = requireInstalled(service), old = record.config.keys[input?.id];
  if (!old) throw Error('密钥不存在');
  const changes = fields(input);
  // Legacy plaintext keys are hashed on their first edit without changing the credential.
  const next = { ...(typeof old === 'string' ? { name: input.id, permission: 'full', enabled: true, hash: hash(old) } : old), ...changes };
  checkRole(next);
  record.config.keys[input.id] = next;
  save(record);
  return metadata(input.id, record.config.keys[input.id]);
}
function rotate(service, id) {
  const record = requireInstalled(service), old = record.config.keys[id];
  if (!old) throw Error('密钥不存在');
  return issue(record, id, { ...(typeof old === 'string' ? { name: id, permission: 'full', accountId: '', enabled: true, createdAt: Date.now() } : old), rotatedAt: Date.now() });
}
// 「生成密钥」：一条连接只存一把密钥（一个 hash），所以另建一条独立连接，沿用原连接的账号和权限，原密钥继续有效。
// 只用于本地连接：不带协作入口（协作有自己的连接）
function duplicate(service, id) {
  const record = requireInstalled(service), old = record.config.keys[id];
  if (!old) throw Error('密钥不存在');
  const base = typeof old === 'string' ? { name: id, permission: 'full', accountId: '' } : old;
  const permission = PERMISSIONS.includes(base.permission) ? base.permission : 'read';
  if (permission === 'none') throw Error('这条密钥只用于协作，不能在本地连接中生成');
  const name = String(base.name || id).replace(/ · 新密钥( \d+)?$/, '');
  const taken = new Set(Object.entries(record.config.keys).map(([k, v]) => typeof v === 'string' ? k : v.name || k));
  let label = name + ' · 新密钥';
  for (let n = 2; taken.has(label); n++) label = `${name} · 新密钥 ${n}`;
  // 生成的新密钥一律是普通连接：统筹中心角色只能在连接设置里单独指定，不随「生成密钥」复制
  return issue(record, randomUUID(), { name: label.slice(0, 80), accountId: base.accountId || '', permission, enabled: true, createdAt: Date.now(), copiedFrom: id, role: 'normal' });
}
function revoke(service, id) {
  const record = requireInstalled(service);
  if (!Object.hasOwn(record.config.keys, id)) throw Error('密钥不存在');
  delete record.config.keys[id]; save(record);
}
function legacyToken(service, id) {
  const value = read(service).config.keys[id];
  return typeof value === 'string' ? value : null;
}
function setLocalAccess(service, enabled) {
  const files = location(service);
  if (!fs.existsSync(files.config) && !fs.existsSync(path.join(files.directory, 'config.json'))) return;
  const record = read(service);
  if (record.config.computer_enabled === enabled) return;
  record.config.computer_enabled = enabled; save(record);
}
function configureEndpoint(service) {
  if (!service.publicUrl) return false;
  const files = location(service);
  // Let the service migrate an older config before creating a new data file.
  if (!fs.existsSync(files.config) && !fs.existsSync(path.join(files.directory, 'config.json'))) return false;
  const record = read(service), hostname = new URL(service.publicUrl).host;
  if (record.config.public_hostname === hostname) return false;
  record.config.public_hostname = hostname; save(record); return true;
}
// 工作区：保存新列表，同时写 roots（旧版脚本只认 roots；降级时不至于把文件工具全部关掉）
function setWorkspaces(service, list, options = {}) {
  const record = requireInstalled(service);
  const workspaces = workspaceLib.normalizeWorkspaces(list, { ...options, protectedDirs: [record.home, record.directory, ...(options.protectedDirs || [])] });
  record.config.workspaces = workspaces;
  record.config.roots = workspaces.map(w => w.path);
  save(record);
  return workspaces;
}
function setTools(service, changes) {
  const record = requireInstalled(service);
  record.config.tools = { ...workspaceLib.toolsOf(record.config), ...workspaceLib.normalizeTools(changes) };
  save(record);
  return record.config.tools;
}
// 运行命令的授权：approval（每次确认 / 按规则放行 / 全部放行）和规则。规则只能指向可读写工作区或全部可读写工作区
function setCommands(service, changes, { platform = process.platform } = {}) {
  const record = requireInstalled(service);
  const current = workspaceLib.commandsOf(record.config, platform);
  record.config.commands = workspaceLib.normalizeCommands(changes, { platform, workspaces: workspaceLib.workspacesOf(record.config), current });
  save(record);
  return record.config.commands;
}
// 确认框「允许并记住」：在现有规则后追加一条（已有相同规则时不重复）
function addCommandRule(service, rule, { platform = process.platform } = {}) {
  const record = requireInstalled(service);
  const current = workspaceLib.commandsOf(record.config, platform);
  record.config.commands = workspaceLib.normalizeCommands({ rules: [...current.rules, rule] }, { platform, workspaces: workspaceLib.workspacesOf(record.config), current });
  save(record);
  return record.config.commands;
}
// 文件访问范围：受限 / 沙箱模式 / 完全访问
function setFileAccess(service, level) {
  const record = requireInstalled(service);
  record.config.file_access = workspaceLib.normalizeFileAccess(level);
  save(record);
  return record.config.file_access;
}
// 升级迁移（一次）：已有配置没有 file_access 时改为沙箱模式。配置还不存在时不写（全新安装由 hark_mcp.py 生成，默认就是沙箱模式）。
// 返回 true 表示改了（HarkTabs 会提示用户，可以改回受限）
function migrateFileAccess(service) {
  const files = location(service);
  if (!fs.existsSync(files.config) && !fs.existsSync(path.join(files.directory, 'config.json'))) return false;
  const record = read(service);
  if (workspaceLib.FILE_ACCESS.includes(record.config.file_access)) return false;
  record.config.file_access = 'sandbox';
  save(record);
  return true;
}
// 应用控制：名单（程序文件名）和「每次输入前确认」
function setAppControl(service, changes) {
  const record = requireInstalled(service);
  record.config.app_control = workspaceLib.normalizeAppControl(changes, workspaceLib.appControlOf(record.config));
  save(record);
  return workspaceLib.appControlOf(record.config);
}
// 确认框「允许并加入工作区」：把文件夹加为可读写工作区（已是只读工作区的改成可读写），同样经过受保护目录检查
function addWorkspaces(service, folders, options = {}) {
  const record = read(service);
  const list = workspaceLib.workspacesOf(record.config);
  const key = (options.platform || process.platform) === 'win32' ? p => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p => String(p);
  for (const folder of folders) {
    const same = list.find(w => key(w.path) === key(folder));
    if (same) same.mode = 'write'; else list.push({ path: folder, mode: 'write' });
  }
  return setWorkspaces(service, list, options);
}
function install(service) {
  const record = read(service);
  const content = fs.readFileSync(path.join(__dirname, 'hark-mcp', 'hark_mcp.py'), 'utf8');
  const current = fs.readFileSync(record.script, 'utf8');
  let backupPath = null;
  if (current !== content) {
    backupPath = record.script + '.backup-' + Date.now();
    fs.copyFileSync(record.script, backupPath);
    atomicWrite(record.script, content);
  }
  return { backupPath };
}
module.exports = { describe, install, create, update, rotate, duplicate, revoke, legacyToken, setLocalAccess, configureEndpoint, setWorkspaces, setTools, setCommands, addCommandRule,
  setFileAccess, migrateFileAccess, setAppControl, addWorkspaces, PERMISSIONS, ROLES, ACCESS_VERSION };
