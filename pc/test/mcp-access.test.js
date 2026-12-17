'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const access = require('../mcp-access');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-mcp-keys-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'hark_mcp.py'), '# original server\n');
  fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({ roots: [cwd], port: 8765,
    public_hostname: 'pc.example.test', keys: { original: 'legacy-secret' }, extra: { keep: true } }));
  return { cwd, cmd: 'py -u hark_mcp.py', port: 8765 };
}
test('install preserves old credentials and backs up the original server', t => {
  const service = fixture(t);
  assert.equal(access.describe(service).installed, false);
  assert.throws(() => access.create(service, { name: 'a' }), /先启用|先更新/);
  const installed = access.install(service);
  assert.equal(fs.readFileSync(installed.backupPath, 'utf8'), '# original server\n');
  assert.equal(access.describe(service).installed, true);
  assert.equal(access.describe(service).keys[0].legacy, true);
  assert.equal(access.describe(service).keys[0].permission, 'full');
  assert.equal(JSON.parse(fs.readFileSync(path.join(service.cwd, 'config.json'))).keys.original, 'legacy-secret');
  assert.equal(access.install(service).backupPath, null);
});
test('multiple account credentials can be changed, rotated and revoked without exposing stored secrets', t => {
  const service = fixture(t); access.install(service);
  const a = access.create(service, { name: '主脑', accountId: 'a1', permission: 'read' });
  const b = access.create(service, { name: '执行', accountId: 'a2', permission: 'write' });
  assert.notEqual(a.key, b.key);
  let view = access.describe(service);
  assert.ok(!JSON.stringify(view).includes(a.key));
  assert.ok(!JSON.stringify(view).includes('legacy-secret'));
  const file = () => JSON.parse(fs.readFileSync(path.join(service.cwd, 'config.json')));
  assert.ok(!JSON.stringify(file()).includes(a.key));
  access.update(service, { id: a.id, enabled: false });
  assert.equal(access.describe(service).keys.find(x => x.id === a.id).enabled, false);
  const link = { url: 'http://127.0.0.1:47831/mcp', token: 'internal-token', connectionId: 'c1' };
  access.update(service, { id: b.id, collaboration: link });
  assert.ok(!JSON.stringify(access.describe(service)).includes('internal-token'));
  const replacement = access.rotate(service, b.id);
  assert.notEqual(replacement.key, b.key);
  assert.deepEqual(file().keys[b.id].collaboration, link);
  const pausedReplacement = access.rotate(service, a.id);
  assert.equal(pausedReplacement.enabled, false);
  access.update(service, { id: 'original', accountId: 'a3', permission: 'read' });
  assert.equal(typeof file().keys.original.hash, 'string');
  assert.ok(!JSON.stringify(file()).includes('legacy-secret'));
  access.revoke(service, a.id);
  assert.ok(!access.describe(service).keys.some(x => x.id === a.id));
  assert.deepEqual(file().extra, { keep: true });
  assert.throws(() => access.update(service, { id: b.id, collaboration: { ...link, url: 'https://other.example/mcp' } }), /本机/);
});

test('collaboration-only credentials use persistent data home without changing bundled files or old keys', t => {
  const service = fixture(t); access.install(service);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-mcp-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  service.home = home;
  const link = { url: 'http://127.0.0.1:47831/mcp', token: 'internal-only', connectionId: 'c2' };
  const key = access.create(service, { name: '只安排账号任务', accountId: 'a1', permission: 'none', collaboration: link });
  assert.equal(key.permission, 'none');
  assert.equal(access.describe(service).configPath, path.join(home, 'config.json'));
  const stored = JSON.parse(fs.readFileSync(path.join(home, 'config.json')));
  assert.equal(stored.keys.original, 'legacy-secret');
  assert.equal(stored.keys[key.id].permission, 'none');
  assert.equal(JSON.parse(fs.readFileSync(path.join(service.cwd, 'config.json'))).keys[key.id], undefined);
  assert.equal(access.describe(service).keys.find(k => k.id === key.id).collaborationEnabled, true);
});

test('生成密钥：新增一条独立连接（同账号、同权限），原密钥继续有效', t => {
  const service = fixture(t); access.install(service);
  const file = () => JSON.parse(fs.readFileSync(path.join(service.cwd, 'config.json')));
  const a = access.create(service, { name: '主脑 · 本地连接', accountId: 'a1', permission: 'write' });
  const before = file().keys[a.id].hash;
  const g = access.duplicate(service, a.id);
  assert.notEqual(g.id, a.id);
  assert.notEqual(g.key, a.key);
  assert.match(g.key, /^hmcp_/);
  assert.equal(file().keys[a.id].hash, before); // 原密钥没被作废
  assert.equal(g.accountId, 'a1');
  assert.equal(g.permission, 'write');
  assert.equal(g.enabled, true);
  assert.equal(g.name, '主脑 · 本地连接 · 新密钥');
  assert.ok(!JSON.stringify(file()).includes(g.key));
  assert.equal(file().keys[g.id].collaboration, undefined);
  assert.equal(access.duplicate(service, a.id).name, '主脑 · 本地连接 · 新密钥 2');
  assert.equal(access.duplicate(service, g.id).name, '主脑 · 本地连接 · 新密钥 3'); // 从新密钥再生成也不会越叠越长
  const legacy = access.duplicate(service, 'original');
  assert.equal(legacy.permission, 'full');
  assert.equal(file().keys.original, 'legacy-secret'); // 旧版明文密钥保持原样
  const collab = access.create(service, { name: '协作', accountId: 'a2', permission: 'none' });
  assert.throws(() => access.duplicate(service, collab.id), /协作/);
  assert.throws(() => access.duplicate(service, 'missing'), /不存在/);
});
