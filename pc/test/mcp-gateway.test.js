'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { normalize } = require('../brain-policy');
const { BrainEngine } = require('../brain-engine');
const { createMcpServer } = require('../brain-mcp');
const access = require('../mcp-access');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Python gateway delegates to real BrainEngine with two accounts, isolates keys and revokes immediately', { timeout: 30000 }, async t => {
  const python = process.env.HARKTABS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const probe = spawnSync(python, ['-c', 'import mcp.server.mcpserver,uvicorn'], { windowsHide: true });
  if (probe.error || probe.status !== 0) {
    t.skip('HarkMCP Python dependencies are not installed; Node tests remain available');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hark-mcp-gateway-'));
  let processHandle, server, engine;
  t.after(async () => {
    engine?.close();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (processHandle && processHandle.exitCode === null) { const exited = once(processHandle, 'exit'); processHandle.kill(); await exited; }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const portProbe = net.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const pythonPort = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  fs.writeFileSync(path.join(directory, 'hark_mcp.py'), '# test server placeholder\n');
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({ roots: [directory], port: pythonPort, public_hostname: 'gateway.example.test', keys: {} }));
  const service = { cwd: directory, cmd: 'py -u hark_mcp.py', port: pythonPort };
  access.install(service);
  const cfg = normalize({ accounts: [{ id: 'master', groupId:'dev' }, { id: 'worker', groupId:'workers' }],
    groups:[{id:'dev',name:'主账号显示分组'},{id:'workers',name:'工作账号显示分组'}],
    brain: { schemaVersion:3, enabled:true, teams:[{id:'team-dev',name:'开发协作',enabled:true,memberIds:['master','worker'],masterIds:['master']}] } });
  let executions = 0;
  engine = new BrainEngine({ config: () => cfg, store: {}, save() {}, changed() {},
    transport: { status: () => ({ ready: true }), run: async (_job, { onStarted }) => { executions++; onStarted('test-worker-chat'); return '执行账号已完成'; } } });
  server = await createMcpServer({ engine, port: 0 });
  const masterConnection = engine.createConnection('master', 'master-chat');
  const workerConnection = engine.createConnection('master', 'other-master-chat');
  const masterKey = access.create(service, { name: 'master', accountId: 'master', permission: 'none' });
  const workerKey = access.create(service, { name: 'worker', accountId: 'worker', permission: 'read' });
  const localUrl = `http://127.0.0.1:${server.address().port}/mcp`;
  for (const [key, connection] of [[masterKey, masterConnection], [workerKey, workerConnection]]) {
    access.update(service, { id: key.id, collaboration: { url: localUrl, token: connection.token, connectionId: connection.id } });
  }
  let logs = '';
  processHandle = spawn(python, ['-u', 'hark_mcp.py'], { cwd: directory, windowsHide: true, env: { ...process.env, HARKMCP_HOME: directory } });
  processHandle.stdout.on('data', chunk => { logs += chunk.toString(); });
  processHandle.stderr.on('data', chunk => { logs += chunk.toString(); });
  for (let attempt = 0; attempt < 80; attempt++) {
    try { await fetch(`http://127.0.0.1:${pythonPort}/mcp`, { signal: AbortSignal.timeout(500) }); break; }
    catch { if (processHandle.exitCode !== null) assert.fail('Python service exited: ' + logs); await delay(100); }
  }
  async function rpc(key, method, params = {}) {
    const response = await fetch(`http://127.0.0.1:${pythonPort}/collaboration/mcp`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000)
    });
    return { status: response.status, json: await response.json() };
  }
  async function tool(key, name, args = {}) {
    const response = await rpc(key, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 200);
    assert.ok(!response.json.result.isError, JSON.stringify(response.json));
    return JSON.parse(response.json.result.content[0].text);
  }
  const initialized = await rpc(masterKey.key, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initialized.status, 200);
  const agents = await tool(masterKey.key, 'list_agents');
  assert.deepEqual(agents.map(a => a.id), ['worker']);
  cfg.groups=[];
  for (const account of cfg.accounts) delete account.groupId;
  assert.deepEqual((await tool(masterKey.key, 'list_agents')).map(a=>a.id), ['worker'], 'Deleting sidebar display groups must retain collaboration membership');
  assert.deepEqual((await tool(workerKey.key, 'list_agents')).map(a=>a.id), ['worker']);
  const job = await tool(masterKey.key, 'spawn_agent', { task: '返回简单结果', requestId: 'gateway-test-1' });
  const completed = await tool(masterKey.key, 'wait_task', { id: job.id, seconds: 2 });
  assert.equal(completed.state, 'done');
  assert.equal(completed.result, '执行账号已完成');
  assert.equal((await tool(masterKey.key, 'spawn_agent', { task: '返回简单结果', requestId: 'gateway-test-1' })).id, job.id);
  assert.equal(executions, 1);
  const denied = await rpc(workerKey.key, 'tools/call', { name: 'get_task', arguments: { id: job.id } });
  assert.equal(denied.json.result.isError, true);
  access.update(service, { id: masterKey.id, enabled: false });
  assert.equal((await rpc(masterKey.key, 'tools/list')).status, 401);
  assert.equal((await rpc(workerKey.key, 'tools/list')).status, 200);
  assert.ok(!logs.includes(masterKey.key));
  assert.ok(!logs.includes(masterConnection.token));
});
