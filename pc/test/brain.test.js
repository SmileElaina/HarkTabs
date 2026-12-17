'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, canCall, updateGroup, isMaster } = require('../brain-policy');
const { BrainEngine } = require('../brain-engine');
const { createMcpServer } = require('../brain-mcp');
const { newTemplate, assistantText, HarkTransport } = require('../brain-hark');
const tick = () => new Promise(r => setImmediate(r));
function fixture(run = async () => '子任务结果') {
  const cfg = normalize({ accounts: [
    { id: 'd', groupId: 'display-a' }, { id: 'e', groupId: 'display-b' },
    { id: 'o1', groupId: 'display-a' }, { id: 'o2', groupId: 'display-b' }, { id: 's' }
  ], groups: [{id:'display-a',name:'常用'}, {id:'display-b',name:'其他'}],
  brain: { schemaVersion:3,enabled:true,teams:[
    {id:'dev',name:'开发',enabled:true,memberIds:['d','e'],masterIds:['d']},
    {id:'other',name:'审阅',enabled:true,memberIds:['o1','o2'],masterIds:['o1']}
  ] } });
  const store = {};
  const engine = new BrainEngine({ config: () => cfg, store, save() {}, changed() {},
    transport: { status: () => ({ ready: true, remainingPct: 90 }), run } });
  const connection = engine.createConnection('d', 'source-chat');
  return { cfg, store, engine, connection };
}

test('only group masters can dispatch to workers in the same enabled group', () => {
  const {cfg}=fixture();
  assert.equal(canCall(cfg,'d','e'),true);
  for(const [from,to] of [['d','d'],['d','o2'],['d','s'],['e','d'],['e','o2'],['o1','d']])assert.equal(canCall(cfg,from,to),false);
  cfg.brain.teams[0].masterIds.push('e');assert.equal(canCall(cfg,'d','e'),false);
  cfg.brain.enabled=false;assert.equal(canCall(cfg,'o1','o2'),false);
});
test('collaboration changes apply while display-group moves leave permissions unchanged', () => {
  const {cfg}=fixture();
  updateGroup(cfg,{id:'dev',enabled:false});assert.equal(canCall(cfg,'d','e'),false);
  updateGroup(cfg,{id:'dev',enabled:true,masterIds:['e']});assert.equal(canCall(cfg,'e','d'),true);
  assert.throws(()=>updateGroup(cfg,{id:'dev',masterIds:['o1']}),/参与账号/);
  assert.equal(isMaster(cfg,cfg.accounts.find(a=>a.id==='e')),true);
  cfg.accounts.find(a=>a.id==='d').groupId='display-b';cfg.groups=[];normalize(cfg);assert.equal(canCall(cfg,'e','d'),true);
});
test('migration keeps accounts and display groups while removing the four old roles', () => {
  const cfg=normalize({accounts:[{id:'a',groupId:'g',role:'Operator',permissionGroups:['旧组']},{id:'b',role:'Soloist'}],groups:[{id:'g',name:'原分组'}],brain:{enabled:true,defaultRole:'Operator',groups:['旧组']}});
  assert.deepEqual(cfg.accounts.map(a=>a.id),['a','b']);assert.equal(cfg.accounts[0].groupId,'g');
  assert.equal(cfg.groups[0].name,'原分组');assert.equal(cfg.groups[0].collaborationEnabled,undefined);
  assert.ok(cfg.accounts.every(a=>!('role' in a)));assert.equal(cfg.brain.defaultRole,undefined);assert.equal(cfg.brain.setupRequired,true);
  assert.equal(canCall(cfg,'a','b'),false);
});
test('legacy cooperation is migrated once without moving or renaming display groups',()=>{
  const cfg={accounts:[{id:'m',groupId:'visible'},{id:'w',groupId:'visible'}],groups:[{id:'visible',name:'原显示分组',collapsed:true,order:2,collaborationEnabled:true,masterIds:['m']}],brain:{schemaVersion:2,enabled:true}};
  normalize(cfg);const team=structuredClone(cfg.brain.teams[0]);
  assert.deepEqual(team.memberIds,['m','w']);assert.deepEqual(team.masterIds,['m']);assert.equal(canCall(cfg,'m','w'),true);
  assert.equal(cfg.groups[0].collapsed,true);assert.equal(cfg.groups[0].name,'原显示分组');assert.equal(cfg.accounts[1].groupId,'visible');
  cfg.groups[0].name='只改显示名字';delete cfg.accounts[1].groupId;normalize(cfg);
  assert.deepEqual(cfg.brain.teams,[team]);assert.equal(canCall(cfg,'m','w'),true);
});
test('a new collaboration team can select accounts across display groups and be deleted independently',()=>{
  const {cfg}=fixture();const before=JSON.stringify(cfg.groups);
  const team=updateGroup(cfg,{name:'跨组协作',enabled:true,memberIds:['d','o2'],masterIds:['d']});
  assert.equal(canCall(cfg,'d','o2'),true);assert.equal(JSON.stringify(cfg.groups),before);
  updateGroup(cfg,{id:team.id,op:'delete'});assert.equal(canCall(cfg,'d','o2'),false);assert.equal(JSON.stringify(cfg.groups),before);
});
test('membership and master status are evaluated independently in each collaboration team',()=>{
  const {cfg}=fixture();updateGroup(cfg,{id:'other',memberIds:['o1','o2','e'],masterIds:['o1','e']});
  assert.equal(canCall(cfg,'d','e'),true);assert.equal(canCall(cfg,'o1','e'),false);assert.equal(canCall(cfg,'e','o2'),true);
});
test('sending reserves capacity, idempotent retry cannot duplicate or change task', async () => {
  let settle, calls=0;
  const f = fixture(dispatched => { assert.equal(dispatched.notificationOrigin, 'controlled'); calls++; return new Promise(r=>settle=r); });
  const args={target:'e',task:'实现验证',requestId:'request-1'};
  const job=await f.engine.spawn(f.connection.id,args);
  const queued=await f.engine.spawn(f.connection.id,{...args,requestId:'request-2'});
  assert.equal(queued.state,'queued');
  f.engine.cancel(f.connection.id,queued.id);
  assert.equal((await f.engine.spawn(f.connection.id,args)).id,job.id);
  await assert.rejects(f.engine.spawn(f.connection.id,{...args,task:'不同任务'}),/不同任务/);
  assert.equal(calls,1); settle('完成'); await tick();
  assert.equal(f.engine.readTask(f.connection.id,job.id).result,'完成');
  assert.equal(f.engine.readTask(f.connection.id,job.id).sourceConversationId,'source-chat');
});
test('connections cannot inspect each other, credentials hashed and immediately revocable', async () => {
  const f=fixture(); const second=f.engine.createConnection('d','other-chat');
  const j=await f.engine.spawn(f.connection.id,{target:'e',task:'a',requestId:'1'});await tick();
  assert.throws(()=>f.engine.readTask(second.id,j.id),/不属于/);
  assert.equal(JSON.stringify(f.store).includes(f.connection.token),false);
  assert.equal(f.engine.authenticate(f.connection.token).id,f.connection.id);
  f.engine.revoke(f.connection.id);
  assert.throws(()=>f.engine.authenticate(f.connection.token));
});
test('permission revocation aborts tracking and withholds late results', async () => {
  let finish, signal;
  const f=fixture((_j,opts)=>{signal=opts.signal;return new Promise(r=>finish=r);});
  const j=await f.engine.spawn(f.connection.id,{target:'e',task:'a',requestId:'1'});await tick();
  f.cfg.brain.teams[0].memberIds=f.cfg.brain.teams[0].memberIds.filter(id=>id!=='e');f.engine.reconcile();
  assert.equal(signal.aborted,true);finish('不能泄露');await tick();
  assert.equal(f.store.jobs[0].state,'revoked');assert.equal(f.store.jobs[0].result,'');
  assert.throws(()=>f.engine.readTask(f.connection.id,j.id));
});
test('automatic selection filters permission groups and unavailable accounts', async () => {
  const f=fixture();
  const j=await f.engine.spawn(f.connection.id,{group:'开发',task:'a',requestId:'1'});await tick();
  assert.equal(j.workerId,'e');f.cfg.accounts.find(a=>a.id==='e').flag='不可用';
  assert.ok(!f.engine.listAgents(f.connection.id).some(a=>a.id==='e'));
});
test('canceled and restarted jobs retain uncertain remote capacity', async () => {
  let finish;const f=fixture(()=>new Promise(r=>finish=r));
  const j=await f.engine.spawn(f.connection.id,{target:'e',task:'a',requestId:'1'});await tick();
  f.engine.cancel(f.connection.id,j.id);
  assert.equal(f.engine.listAgents(f.connection.id).find(a=>a.id==='e').busy,true);
  finish('late');await tick();assert.equal(f.store.jobs[0].result,'');
  const store={jobs:[{id:'old',state:'sending',workerId:'e'}]};
  const e=new BrainEngine({config:()=>f.cfg,store,save(){},changed(){},transport:{status:()=>({ready:true})}});
  assert.equal(store.jobs[0].state,'interrupted');assert.equal(store.jobs[0].remoteUncertain,true);e.close();
});
test('adapter only captures new-conversation messages and explicit assistant output', () => {
  assert.equal(newTemplate({conversationId:'existing',message:'hi'}),null);
  assert.equal(newTemplate({message:'hi',prompt:'ambiguous'}),null);
  assert.equal(newTemplate({message:'hi',attachments:[{id:'private'}]}),null);
  assert.equal(newTemplate({unrelated:'longest text is not a message'}),null);
  assert.deepEqual(newTemplate({conversationId:null,message:'hi'}).textPath,['message']);
  assert.equal(assistantText({messages:[{role:'user',content:'private'},{role:'tool',content:'tool output'}]}),'');
  assert.equal(assistantText({messages:[{role:'assistant',content:'verified'}]}),'verified');
});
test('adapter learns per-account routes, keeps auth memory-only and rejects another origin', () => {
  const cfg={startUrl:'https://hark.com'},store={};
  const t=new HarkTransport({config:()=>cfg,store,quota:()=>null,save(){},changed(){}});
  t.observeRequest('e',{url:'https://hark.com/api/messages/send',method:'POST',postData:JSON.stringify({conversationId:null,message:'hello'}),headers:{Authorization:'secret',Cookie:'private'}});
  t.observeRequest('e',{url:'https://hark.com/api/conversations/a/messages',method:'GET'});
  assert.equal(t.status('e').ready,true);assert.equal(t.status('d').ready,false);
  assert.equal(JSON.stringify(store).includes('secret'),false);assert.equal(JSON.stringify(store).includes('private'),false);
  cfg.startUrl='https://other.example';assert.equal(t.status('e').ready,false);
});
test('real HTTP MCP initialize, discovery, dispatch, wait and authorization isolation', async t => {
  const f=fixture(),server=await createMcpServer({engine:f.engine,port:0});
  t.after(()=>{server.close();server.closeAllConnections();f.engine.close();});
  const url=`http://127.0.0.1:${server.address().port}/mcp`;
  const rpc=async(method,params={},token=f.connection.token,headers={})=>{
    const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token,...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return {status:r.status,data:await r.json()};
  };
  assert.equal((await rpc('initialize',{protocolVersion:'2025-06-18'})).data.result.protocolVersion,'2025-06-18');
  assert.equal((await rpc('tools/list')).data.result.tools.length,7);
  assert.equal((await rpc('tools/list',{},'wrong')).status,401);
  assert.equal((await rpc('tools/list',{},f.connection.token,{origin:'https://evil.example'})).status,403);
  assert.equal((await rpc('tools/call',{name:'spawn_agent',arguments:{task:'a',requestId:'1',from:'d'}})).data.error.code,-32602);
  const spawn=await rpc('tools/call',{name:'spawn_agent',arguments:{target:'e',task:'中文任务 🧠',requestId:'unique'}});
  const job=JSON.parse(spawn.data.result.content[0].text);
  const wait=await rpc('tools/call',{name:'wait_task',arguments:{id:job.id,seconds:1}});
  assert.equal(JSON.parse(wait.data.result.content[0].text).result,'子任务结果');
  f.engine.revoke(f.connection.id);assert.equal((await rpc('tools/list')).status,401);
});

test('one worker queues a second task and starts it exactly once after the first completes', async t => {
  const pending = [], calls = [];
  const f = fixture(job => { calls.push(job.id); return new Promise(resolve => pending.push(resolve)); });
  t.after(() => f.engine.close());
  const a = await f.engine.spawn(f.connection.id, { target: 'e', task: 'first', requestId: 'a' });
  const b = await f.engine.spawn(f.connection.id, { target: 'e', task: 'second', requestId: 'b' });
  assert.equal(b.state, 'queued'); await tick(); assert.deepEqual(calls, [a.id]);
  pending.shift()('first result'); await tick();
  assert.deepEqual(calls, [a.id, b.id]);
  pending.shift()('second result'); await tick();
  assert.deepEqual(f.engine.listTasks(f.connection.id).map(j => j.state), ['done', 'done']);
});

test('follow-up preserves the worker and conversation, and needs_input keeps the account occupied', async t => {
  let finish;
  const f = fixture((job, { onStarted, onProgress }) => {
    onStarted(job.resumeConversationId || 'child-conversation');
    if (!job.parentTaskId) return 'first result';
    assert.equal(job.resumeConversationId, 'child-conversation');
    onProgress({ state: 'needs_input', message: '等待处理' });
    return new Promise(resolve => { finish = resolve; });
  });
  t.after(() => f.engine.close());
  const a = await f.engine.spawn(f.connection.id, { target: 'e', task: 'first', requestId: 'a' }); await tick();
  const b = await f.engine.followup(f.connection.id, { id: a.id, task: 'continue', requestId: 'b' }); await tick();
  assert.equal(f.engine.readTask(f.connection.id, b.id).state, 'needs_input');
  assert.equal(f.engine.listAgents(f.connection.id).find(a => a.id === 'e').busy, true);
  const other = f.engine.createConnection('d');
  await assert.rejects(f.engine.followup(other.id, { id: a.id, task: 'steal', requestId: 'x' }), /不属于/);
  finish('follow-up result'); await tick();
  assert.equal(f.engine.readTask(f.connection.id, b.id).parentTaskId, a.id);
  assert.equal(f.engine.readTask(f.connection.id, b.id).result, 'follow-up result');
});

test('queued tasks are revoked before dispatch and are never replayed after restart', async t => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  t.after(() => f.engine.close());
  await f.engine.spawn(f.connection.id, { target: 'e', task: 'first', requestId: 'a' });
  const b = await f.engine.spawn(f.connection.id, { target: 'e', task: 'second', requestId: 'b' }); await tick();
  f.engine.revoke(f.connection.id); f.engine.reconcile();
  assert.equal(f.store.jobs.find(j => j.id === b.id).state, 'revoked');
  finish('late'); await tick();
  const store = { jobs: [{ id: 'queued', state: 'queued', workerId: 'e' }] };
  const restarted = new BrainEngine({ config: () => f.cfg, store, save() {}, changed() {}, transport: f.engine.transport });
  assert.equal(store.jobs[0].state, 'interrupted'); assert.equal(store.jobs[0].remoteUncertain, false); restarted.close();
});
