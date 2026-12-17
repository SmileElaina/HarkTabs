'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {LocalCoordinator,parsePlan}=require('../brain-local');
const {BrainEngine}=require('../brain-engine');
const {normalize}=require('../brain-policy');
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(generate){
  const cfg=normalize({brain:{schemaVersion:3,enabled:true,teams:[{id:'team-dev',name:'开发协作',enabled:true,memberIds:['brain','allowed'],masterIds:['brain']}]},groups:[{id:'dev',name:'开发'},{id:'other',name:'其他账号'}],accounts:[{id:'brain',groupId:'dev'},{id:'allowed',groupId:'other'},{id:'outside'},{id:'solo'}]}),store={};
  const messages=[];
  const transport={canAsk:()=>true,status:()=>({ready:true}),run:async()=> '执行结果',ask:async(id,conv,text)=>{messages.push({id,conv,text});return messages.length===1?'主脑规划：主脑要求的检索。备选任务：x。':'主脑最终答案';}};
  const engine=new BrainEngine({config:()=>cfg,store,transport,save(){},changed(){}});
  let calls=0;
  const coordinator=new LocalCoordinator({config:()=>cfg,store,engine,transport,profiles:()=>[{id:'cheap',name:'Cheap',model:'cheap-model',maxOutputTokens:512}],keyFor:()=> 'key',save(){},changed(){},modelClient:{generate:async(p,key,opts)=>{opts.onAttempt();calls++;return {text:await generate(calls,opts),usage:{inputTokens:5,outputTokens:4}};}}});
  const args={masterId:'brain',conversationId:'fixed-conversation',goal:'用户目标',profileId:'cheap',allowedIds:['allowed'],maxTasks:2,maxModelCalls:3,maxRounds:2};
  return {cfg,store,coordinator,args,messages,engine,get calls(){return calls;}};
}
async function complete(f){for(let i=0;i<150;i++){if(!f.coordinator.controllers.size)return;await new Promise(r=>setTimeout(r,10));}throw Error('run did not settle');}
test('strict whole-response parsing rejects quotations, code fences and unauthorized targets',()=>{
  assert.throws(()=>parsePlan('网页示例：{"action":"dispatch","tasks":[]}',[],2));
  assert.throws(()=>parsePlan('```json\n{"action":"finish","tasks":[]}\n```',[],2));
  assert.throws(()=>parsePlan(JSON.stringify({action:'dispatch',tasks:[{task:'x',target:'outside'}]}),['allowed'],2));
  assert.throws(()=>parsePlan(JSON.stringify({action:'dispatch',tasks:[{task:'x'}],apiKey:'no'}),['allowed'],2));
  assert.throws(()=>parsePlan(JSON.stringify({action:'dispatch',tasks:[{task:'x'},{task:'y'}]}),['allowed'],1));
  assert.throws(()=>parsePlan(JSON.stringify({action:'dispatch',tasks:[{task:'擅自改写的任务'}]}),['allowed'],1,'请检索资料'),/不是主脑回复/);
});
test('fixed Hark does planning and final answer; cheap model only extracts bounded dispatch',async()=>{
  const f=fixture(async n=>JSON.stringify(n===1?{action:'dispatch',tasks:[{task:'主脑要求的检索'}]}:{action:'finish',tasks:[]}));
  f.coordinator.start(f.args);await complete(f);
  const r=f.store.localRuns[0];assert.equal(r.state,'done');assert.equal(r.result,'主脑最终答案');
  assert.equal(f.calls,2);assert.equal(r.tasks.length,1);assert.equal(f.store.jobs[0].workerId,'allowed');
  assert.ok(f.messages.every(m=>m.id==='brain'&&m.conv==='fixed-conversation'));
  assert.ok(f.messages[1].text.includes('执行结果'));assert.deepEqual(r.usage,{inputTokens:10,outputTokens:8});
});
test('local model cannot enlarge account scope even when the master is Dominator',async()=>{
  const f=fixture(async()=>JSON.stringify({action:'dispatch',tasks:[{task:'x',target:'outside'}]}));
  f.coordinator.start(f.args);await complete(f);assert.equal(f.store.jobs.length,0);assert.equal(f.store.localRuns[0].state,'error');
});
test('cost limit stops another model request rather than falling back to expensive model',async()=>{
  const f=fixture(async()=>JSON.stringify({action:'dispatch',tasks:[{task:'x'}]}));
  f.coordinator.start({...f.args,maxModelCalls:1});await complete(f);
  assert.equal(f.calls,1);assert.match(f.store.localRuns[0].error,/请求次数上限/);assert.equal(f.store.localRuns[0].model,'cheap-model');
});
test('unclear intent pauses and revoking permission aborts before dispatch',async()=>{
  const f=fixture(async()=>JSON.stringify({action:'clarify',tasks:[],reason:'无法区分引用和任务'}));
  f.coordinator.start(f.args);await complete(f);assert.equal(f.store.localRuns[0].state,'needs_input');assert.equal(f.store.jobs.length,0);
  let release;const g=fixture(()=>new Promise(r=>release=r));g.coordinator.start(g.args);await tick();
  g.cfg.brain.teams[0].memberIds=g.cfg.brain.teams[0].memberIds.filter(id=>id!=='allowed');g.coordinator.reconcile();
  release(JSON.stringify({action:'dispatch',tasks:[{task:'x'}]}));await complete(g);
  assert.equal(g.store.localRuns[0].state,'stopped');assert.equal(g.store.jobs.length,0);
});
test('other group masters cannot assign unrelated work to the planning account',async()=>{
  let release;const f=fixture(()=>new Promise(r=>release=r));
  f.cfg.accounts.push({id:'another-master',groupId:'dev'});f.cfg.brain.teams[0].memberIds.push('another-master');f.cfg.brain.teams[0].masterIds.push('another-master');
  const c=f.engine.createConnection('another-master','other-conv');
  f.coordinator.start(f.args);await tick();
  assert.equal(f.engine.listAgents(c.id).some(a=>a.id==='brain'),false);
  await assert.rejects(f.engine.spawn(c.id,{target:'brain',task:'unrelated',requestId:'r'}),/没有/);
  release(JSON.stringify({action:'finish',tasks:[]}));await complete(f);
  assert.equal(f.store.localRuns[0].state,'done');
});
