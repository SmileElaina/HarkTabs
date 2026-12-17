'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const { HarkTransport, assistantText }=require('../brain-hark');
function fixture(fetch){
  const cfg={startUrl:'https://hark.com'},store={};
  const transport=new HarkTransport({config:()=>cfg,store,sessionFor:()=>({fetch}),quota:()=>null,save(){},changed(){},pollIntervalMs:1});
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations/chat-1/messages',method:'GET'});
  return {transport,store};
}
test('observed creation protocol produces a fresh conversation and returns assistant result',async()=>{
  const calls=[],started=[];
  const {transport,store}=fixture(async(url,opts)=>{
    calls.push({url,body:opts.body&&JSON.parse(opts.body)});
    if(url.endsWith('/api/conversations'))return Response.json({id:'fresh-chat'});
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'fresh-chat'});
    if(url.endsWith('/status'))return Response.json({statuses:{'fresh-chat':'unread'}});
    return Response.json({messages:[{role:'user',content:'ignore'},{role:'assistant',content:'交付完成'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations',method:'POST',postData:JSON.stringify({title:'private-title',id:'old-id'})});
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',postData:JSON.stringify({conversationId:'old-chat',message:'original-private-text',messageId:'old-message'}),headers:{authorization:'secret',cookie:'private-cookie'}});
  assert.equal(transport.status('worker').ready,true);
  const output=await transport.run({workerId:'worker',prompt:'执行新任务'},{signal:new AbortController().signal,onStarted:id=>started.push(id)});
  assert.equal(output,'交付完成');assert.deepEqual(started,['fresh-chat']);
  assert.equal(calls[1].body.conversationId,'fresh-chat');assert.equal(calls[1].body.message,'执行新任务');
  assert.notEqual(calls[0].body.id,'old-id');assert.notEqual(calls[1].body.messageId,'old-message');
  assert.ok(!JSON.stringify(store).includes('original-private-text'));assert.ok(!JSON.stringify(store).includes('private-title'));
  assert.equal(calls.length,4);
});
test('SSE response is fully consumed, rather than aborting the remote generation after finding its ID',async()=>{
  let consumed=false,canceledEarly=false;
  const {transport}=fixture(async(url)=>{
    if(url.endsWith('/api/messages/send')){
      let n=0;const bytes=new TextEncoder();
      return new Response(new ReadableStream({pull(ctrl){
        if(n++===0)ctrl.enqueue(bytes.encode('data: {"conversationId":"stream-chat"}\n\n'));
        else{consumed=true;ctrl.enqueue(bytes.encode('data: [DONE]\n\n'));ctrl.close();}
      },cancel(){if(!consumed)canceledEarly=true;}}),{headers:{'content-type':'text/event-stream'}});
    }
    assert.equal(consumed,true);
    if(url.endsWith('/status'))return Response.json({statuses:{'stream-chat':'unread'}});
    return Response.json({messages:[{role:'assistant',content:'流式任务完成'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:null,message:'new chat'})});
  const output=await transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){}});
  assert.equal(output,'流式任务完成');assert.equal(canceledEarly,false);
});
test('unknown send response never guesses conversation or replays send',async()=>{
  let calls=0;const {transport}=fixture(async()=>{calls++;return Response.json({unrelated:'not a conversation'});});
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:null,message:'new chat'})});
  await assert.rejects(transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){throw Error('should not run');}}),/不会猜测/);
  assert.equal(calls,1);
});
test('fixed-brain request uses only the captured conversation and refuses mismatched replies',async()=>{
  const calls=[];const {transport,store}=fixture(async(url,opts)=>{
    calls.push({url,body:opts.body&&JSON.parse(opts.body)});
    if(opts.method==='POST')return Response.json({conversationId:'wrong-conversation'});
    return Response.json({messages:[{role:'assistant',content:'old reply'}]});
  });
  transport.observeRequest('brain',{url:'https://hark.com/api/conversations/fixed/messages',method:'GET'});
  transport.observeRequest('brain',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:'fixed',message:'normal chat'})});
  assert.equal(transport.canAsk('brain','fixed'),true);assert.equal(transport.canAsk('brain','unseen'),false);
  await assert.rejects(transport.ask('brain','fixed','new goal',{signal:new AbortController().signal}),/其他会话/);
  assert.equal(calls[1].body.conversationId,'fixed');assert.equal(calls[1].body.message,'new goal');
  assert.equal(store.sourceUncertain.brain,true);assert.equal(transport.canAsk('brain','fixed'),false);
});

function readyWorker(transport) {
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:null,message:'new chat'})});
}

test('a viewed conversation completes after running becomes idle without unread',async()=>{
  let polls=0;
  const {transport}=fixture(async url=>{
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'viewed'});
    if(url.endsWith('/status'))return Response.json({statuses:++polls===1?{viewed:'running'}:{}});
    return Response.json({messages:[{role:'assistant',content:'已在查看中的会话完成'}]});
  });
  readyWorker(transport);
  assert.equal(await transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){}}),'已在查看中的会话完成');
  assert.equal(polls,2);
});

test('initially missing status and partial text are not completion; explicit completion works without unread',async()=>{
  let polls=0,reads=0;
  const {transport}=fixture(async url=>{
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'quick'});
    if(url.endsWith('/status')){polls++;return Response.json({statuses:{}});}
    reads++;
    return Response.json({messages:[{role:'assistant',content:reads===1?'正在处理':'最终结果',status:reads===1?'streaming':'completed'}]});
  });
  readyWorker(transport);
  assert.equal(await transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){}}),'最终结果');
  assert.equal(polls,2);
});

test('needs_input keeps waiting and reports progress once until the task resumes',async()=>{
  const states=['needs_input','needs_input','running','unread'],progress=[];
  const {transport}=fixture(async url=>{
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'approval'});
    if(url.endsWith('/status'))return Response.json({statuses:{approval:states.shift()}});
    return Response.json({messages:[{role:'assistant',content:'确认后完成'}]});
  });
  readyWorker(transport);
  assert.equal(await transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){},onProgress:p=>progress.push(p.state)}),'确认后完成');
  assert.deepEqual(progress,['needs_input','running']);
});

test('cancellation exits while waiting for input instead of producing a result',async()=>{
  const controller=new AbortController();
  let sends=0;
  const {transport}=fixture(async url=>{
    if(url.endsWith('/api/messages/send')){sends++;return Response.json({conversationId:'waiting'});}
    return Response.json({statuses:{waiting:'needs_input'}});
  });
  readyWorker(transport);
  await assert.rejects(transport.run({workerId:'worker',prompt:'task'},{signal:controller.signal,onStarted(){},onProgress:()=>controller.abort()}),/停止等待/);
  assert.equal(sends,1);
});

test('explicit completed send status permits result retrieval after unread has already cleared',async()=>{
  const {transport}=fixture(async url=>{
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'instant',status:'completed'});
    if(url.endsWith('/status'))return Response.json({statuses:{}});
    return Response.json({messages:[{role:'assistant',content:'快速完成'}]});
  });
  readyWorker(transport);
  assert.equal(await transport.run({workerId:'worker',prompt:'task'},{signal:new AbortController().signal,onStarted(){}}),'快速完成');
});

test('follow-up reuses the exact completed conversation and captures a fresh result baseline',async()=>{
  const sent=[];
  const {transport,store}=fixture(async(url,opts)=>{
    if(url.endsWith('/api/messages/send')){
      sent.push(JSON.parse(opts.body));
      return Response.json({conversationId:'owned-chat'});
    }
    if(url.endsWith('/status'))return Response.json({statuses:{'owned-chat':'unread'}});
    return Response.json({messages:[{role:'assistant',content:sent.length===1?'第一轮交付':'继续后的交付'}]});
  });
  readyWorker(transport);
  const options={signal:new AbortController().signal,onStarted(){}};
  assert.equal(await transport.run({workerId:'worker',prompt:'第一项任务'},options),'第一轮交付');
  assert.equal(store.conversationTemplates.worker['owned-chat'].conversationKey,'conversationId');
  assert.equal(store.conversationTemplates.worker['owned-chat'].body.message,'');
  assert.equal(await transport.run({workerId:'worker',prompt:'继续补充',resumeConversationId:'owned-chat'},options),'继续后的交付');
  assert.equal(sent.length,2);
  assert.equal(sent[0].conversationId,null);
  assert.equal(sent[1].conversationId,'owned-chat');
  assert.equal(sent[1].message,'继续补充');
});

test('follow-up without an observed conversation field fails before sending',async()=>{
  let calls=0;
  const {transport}=fixture(async()=>{calls++;throw Error('must not fetch');});
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({message:'no conversation field'})});
  await assert.rejects(transport.run({workerId:'worker',prompt:'continue',resumeConversationId:'unknown-chat'},{signal:new AbortController().signal,onStarted(){}}),/继续发送的协议/);
  assert.equal(calls,0);
});

test('each send refreshes observed idempotency and response IDs while preserving the account identity',async()=>{
  const sent=[];
  const {transport}=fixture(async(url,opts)=>{
    if(url.endsWith('/api/messages/send')){sent.push(JSON.parse(opts.body));return Response.json({conversationId:'uuid-chat'});}
    if(url.endsWith('/status'))return Response.json({statuses:{'uuid-chat':'unread'}});
    return Response.json({messages:[{role:'assistant',content:'交付 '+sent.length}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:null,message:'hello',idempotencyKey:'old-idempotency',responseMessageId:'old-response',expectedUserId:'account-owned-id',timezone:'Asia/Tokyo'})});
  const opts={signal:new AbortController().signal,onStarted(){}};
  await transport.run({workerId:'worker',prompt:'first'},opts);
  await transport.run({workerId:'worker',prompt:'followup',resumeConversationId:'uuid-chat'},opts);
  for(const body of sent){
    assert.notEqual(body.idempotencyKey,'old-idempotency');assert.notEqual(body.responseMessageId,'old-response');
    assert.equal(body.expectedUserId,'account-owned-id');assert.equal(body.timezone,'Asia/Tokyo');
    assert.match(body.idempotencyKey,/^[0-9a-f-]{36}$/);assert.match(body.responseMessageId,/^[0-9a-f-]{36}$/);
  }
  assert.notEqual(sent[0].idempotencyKey,sent[1].idempotencyKey);
  assert.notEqual(sent[0].responseMessageId,sent[1].responseMessageId);
});

test('current Hark send shape creates a server conversation without manually observing creation',async()=>{
  const calls=[];
  const {transport}=fixture(async(url,opts)=>{
    calls.push({url,body:opts.body&&JSON.parse(opts.body)});
    if(url.endsWith('/api/conversations'))return Response.json({conversationId:'server-created'});
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'server-created'});
    if(url.endsWith('/status'))return Response.json({statuses:{'server-created':'unread'}});
    return Response.json({log:[{kind:'message',id:'new-assistant'}],messages:{'new-assistant':{role:'assistant',content:'真实结构交付',isStreaming:false}}});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({timezone:'Asia/Tokyo',conversationId:'old-user-chat',message:'normal message',idempotencyKey:'old-key',responseMessageId:'old-response',expectedUserId:'worker-user-id'})});
  assert.equal(transport.status('worker').ready,true);
  assert.equal(await transport.run({workerId:'worker',prompt:'new task'},{signal:new AbortController().signal,onStarted(){}}),'真实结构交付');
  assert.deepEqual(calls[0].body,{title:'HarkTabs subagent',timezone:'Asia/Tokyo',autoTitle:true});
  assert.equal(calls[1].body.conversationId,'server-created');
  assert.equal(calls[1].body.expectedUserId,'worker-user-id');
  assert.notEqual(calls[1].body.idempotencyKey,'old-key');
  assert.equal(calls[3].url,'https://hark.com/api/messages/history?conversationId=server-created&v=2');
});

test('restart restores the current Hark shape and a same-account GET restores headers',()=>{
  const {transport,store}=fixture(async()=>{});
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{authorization:'worker-header'},postData:JSON.stringify({timezone:'Asia/Tokyo',conversationId:'saved-chat',message:'old private message',idempotencyKey:'old-key',responseMessageId:'old-response',expectedUserId:'worker-user'})});
  delete store.templates.worker;
  const restored=new HarkTransport({config:()=>({startUrl:'https://hark.com'}),store,sessionFor:()=>({}),quota:()=>null,save(){},changed(){}});
  assert.equal(restored.status('worker').ready,false);
  assert.match(restored.status('worker').reason,/打开账号以恢复连接/);
  restored.observeRequest('other',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{authorization:'other-header'}});
  assert.equal(restored.status('worker').ready,false);
  restored.observeRequest('worker',{url:'https://other.example/api/conversations/status',method:'GET',headers:{authorization:'wrong-origin'}});
  assert.equal(restored.status('worker').ready,false);
  restored.observeRequest('worker',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{authorization:'worker-header',cookie:'not-copied'}});
  assert.equal(restored.status('worker').ready,true);
  assert.deepEqual(restored.headers.get('worker').values,{authorization:'worker-header'});
  assert.equal(store.templates.worker.body.message,'');
});

test('current record snapshots respect log order when reading assistant text',()=>{
  const snapshot={log:[{kind:'message',id:'first'},{kind:'message',id:'user'},{kind:'message',id:'last'}],messages:{last:{role:'assistant',content:'last result'},first:{role:'assistant',content:'first result'},user:{role:'user',content:'user text'}}};
  assert.equal(assistantText(snapshot),'last result');
});

test('follow-up accepts identical text from a new assistant message ID',async()=>{
  let sends=0;
  const {transport}=fixture(async(url,opts)=>{
    if(url.endsWith('/api/messages/send')){sends++;return Response.json({conversationId:'same-answer'});}
    if(url.endsWith('/status'))return Response.json({statuses:{'same-answer':'unread'}});
    return Response.json({messages:[{id:'answer-'+sends,role:'assistant',content:'完成'}]});
  });
  readyWorker(transport);
  const opts={signal:new AbortController().signal,onStarted(){}};
  assert.equal(await transport.run({workerId:'worker',prompt:'first'},opts),'完成');
  assert.equal(await transport.run({workerId:'worker',prompt:'again',resumeConversationId:'same-answer'},opts),'完成');
  assert.equal(sends,2);
});

test('empty Hark status records after a reply do not hide the completed answer',()=>{
 const snapshot={log:[{kind:'message',id:'answer'},{kind:'message',id:'status'}],messages:{answer:{role:'assistant',content:'协作连接测试成功',isStreaming:false},status:{role:'assistant',content:'',isStreaming:false}}};
 assert.equal(assistantText(snapshot),'协作连接测试成功');
});

test('handoff inspection uses the observed status and never treats old completed text as a stopped turn',async()=>{
  const states=[undefined,'future-state','running','needs_input','idle',{status:'completed'},'cancelled'];
  const calls=[];
  const {transport}=fixture(async url=>{
    calls.push(url);
    if(url.endsWith('/status')){
      const state=states.shift();
      return Response.json({statuses:state===undefined?{}:{'target-chat':state,'other-chat':'idle'}});
    }
    return Response.json({conversationId:'target-chat',messages:[{role:'assistant',content:'previous completed turn',status:'completed'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{}});
  const snapshots=[];
  for(let n=0;n<7;n++)snapshots.push(await transport.inspectConversation('worker','target-chat'));
  assert.deepEqual(snapshots.map(s=>s.settled),[false,false,false,false,true,true,true]);
  assert.deepEqual(snapshots.map(s=>s.statusKnown),[false,false,true,true,true,true,true]);
  assert.equal(snapshots[3].needsInput,true);assert.equal(snapshots[4].idle,true);assert.equal(snapshots[5].completed,true);
  assert.deepEqual(snapshots[5].rawStatus,{status:'completed'});assert.equal(snapshots[0].text,'previous completed turn');
  assert.equal(snapshots[0].history.conversationId,'target-chat');
  for(let n=0;n<calls.length;n+=2){assert.ok(calls[n].includes('/target-chat/messages'));assert.ok(calls[n+1].endsWith('/status'));}
});

test('inspection does not guess a status route or accept another conversation snapshot',async()=>{
  const calls=[];let wrong=false;
  const {transport}=fixture(async url=>{
    calls.push(url);
    return Response.json({conversationId:wrong?'other-chat':'target-chat',messages:[{role:'assistant',content:'answer',isStreaming:false}]});
  });
  const snapshot=await transport.inspectConversation('worker','target-chat');
  assert.equal(snapshot.settled,false);assert.equal(snapshot.statusKnown,false);assert.equal(calls.length,1);
  wrong=true;
  await assert.rejects(transport.inspectConversation('worker','target-chat'),/其他会话/);
  await assert.rejects(transport.inspectConversation('unobserved','target-chat'),/读取协议/);
  assert.equal(calls.length,2);
});

test('stop is unsupported without an observed safe protocol and rejects run-bound or conflicting templates',async()=>{
  let calls=0;
  const {transport,store}=fixture(async()=>{calls++;throw Error('must not fetch');});
  const observations=[
    {url:'https://other.example/api/messages/stop',method:'POST',postData:'{"conversationId":"chat"}'},
    {url:'https://hark.com/api/conversations/chat/stop',method:'DELETE'},
    {url:'https://hark.com/api/messages/stop',method:'POST',postData:'{"conversationId":"chat","runId":"old-run"}'},
    {url:'https://hark.com/api/conversations/chat/stop',method:'POST',postData:'{"conversationId":"different"}'},
    {url:'https://hark.com/api/messages/stop?conversationId=chat&messageId=old',method:'POST'},
    {url:'https://hark.com/api/messages/stop',method:'POST',postData:'{"conversationId":"chat","threadId":"chat"}'},
    {url:'https://hark.com/api/settings/stop',method:'POST',postData:'{"conversationId":"chat"}'}
  ];
  for(const request of observations)transport.observeRequest('worker',request);
  const result=await transport.stopConversation('worker','target');
  assert.deepEqual({...result,reason:undefined},{supported:false,sent:false,accepted:false,reason:undefined});
  assert.equal(calls,0);assert.deepEqual(store.stopTemplates,{});
});

test('observed conversation-only stop safely rebinds to the requested chat and does not claim stopped',async()=>{
  const calls=[];
  const {transport,store}=fixture(async(url,options)=>{
    calls.push({url,options});return Response.json({ok:true});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/stop',method:'POST',headers:{authorization:'same-account-header',cookie:'never-store'},postData:'{"conversationId":"observed-chat","expectedUserId":"worker"}'});
  const result=await transport.stopConversation('worker','target-chat');
  assert.equal(result.supported,true);assert.equal(result.sent,true);assert.equal(result.accepted,true);
  assert.equal(Object.hasOwn(result,'settled'),false);assert.equal(Object.hasOwn(result,'stopped'),false);
  assert.equal(calls.length,1);assert.equal(calls[0].url,'https://hark.com/api/messages/stop');
  assert.deepEqual(JSON.parse(calls[0].options.body),{conversationId:'target-chat',expectedUserId:'worker'});
  assert.equal(calls[0].options.headers.authorization,'same-account-header');assert.equal(calls[0].options.headers.cookie,undefined);
  assert.ok(!JSON.stringify(store).includes('same-account-header'));assert.ok(!JSON.stringify(store).includes('never-store'));
  assert.equal((await transport.stopConversation('other-account','target-chat')).supported,false);assert.equal(calls.length,1);
});

test('stop path and query bind only the requested conversation and reject HTTP failure without retry',async()=>{
  const calls=[];
  const {transport}=fixture(async(url,options)=>{calls.push({url,options});return new Response('',{status:409});});
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations/conversations/cancel?conversationId=conversations',method:'POST',headers:{}});
  const result=await transport.stopConversation('worker','new/chat?x=1');
  assert.deepEqual(result,{supported:true,sent:true,accepted:false,httpStatus:409});
  assert.equal(calls.length,1);
  const url=new URL(calls[0].url);
  assert.equal(url.pathname,'/api/conversations/new%2Fchat%3Fx%3D1/cancel');
  assert.equal(url.searchParams.get('conversationId'),'new/chat?x=1');assert.equal(calls[0].options.body,undefined);
});

test('captured stop protocol persists across restart but still requires that account session',async()=>{
  const {transport,store}=fixture(async()=>{});
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations/old/abort',method:'POST',postData:'{}',headers:{}});
  let calls=0;
  const restored=new HarkTransport({config:()=>({startUrl:'https://hark.com'}),store:structuredClone(store),quota:()=>null,save(){},changed(){},sessionFor:()=>({fetch:async()=>{calls++;return Response.json({});}})});
  assert.equal((await restored.stopConversation('worker','next')).supported,false);
  restored.observeRequest('other',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{}});
  assert.equal((await restored.stopConversation('worker','next')).supported,false);
  restored.observeRequest('worker',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{}});
  assert.equal((await restored.stopConversation('worker','next')).accepted,true);assert.equal(calls,1);
});

test('same-account conversations can ask concurrently without releasing another conversation uncertainty',async()=>{
  let release;const bothSent=new Promise(resolve=>release=resolve),sent=new Set();
  const {transport,store}=fixture(async(url,options)=>{
    if(url.endsWith('/api/messages/send')){
      const body=JSON.parse(options.body);sent.add(body.conversationId);
      if(sent.size===2)release();
      await bothSent;
      return Response.json({conversationId:body.conversationId});
    }
    if(url.endsWith('/status'))return Response.json({statuses:{first:'unread',second:'unread'}});
    const conv=url.includes('/first/')?'first':'second';
    return Response.json({messages:[{id:sent.has(conv)?'new':'old',role:'assistant',content:conv+(sent.has(conv)?' done':' baseline')}]});
  });
  for(const conv of ['first','second'])transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:conv,message:'normal'})});
  const first=transport.ask('worker','first','task one');
  assert.equal(transport.canAsk('worker','first'),false);assert.equal(transport.canAsk('worker','second'),true);
  assert.equal(transport.status('worker').busy,false);
  const second=transport.ask('worker','second','task two');
  assert.deepEqual(await Promise.all([first,second]),['first done','second done']);
  assert.equal(store.sourceUncertain.worker,false);
  assert.deepEqual(store.conversationUncertain.worker,{first:false,second:false});
});

test('a failed conversation does not block a different same-account conversation or get cleared by its success',async()=>{
  const sent=new Set();
  const {transport,store}=fixture(async(url,options)=>{
    if(url.endsWith('/api/messages/send')){
      const body=JSON.parse(options.body);sent.add(body.conversationId);
      if(body.conversationId==='failed')throw Error('remote acceptance unknown');
      return Response.json({conversationId:body.conversationId});
    }
    if(url.endsWith('/status'))return Response.json({statuses:{healthy:'unread'}});
    return Response.json({messages:[{id:sent.has('healthy')?'new':'old',role:'assistant',content:sent.has('healthy')?'healthy done':'baseline'}]});
  });
  for(const conv of ['failed','healthy'])transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:conv,message:'normal'})});
  await assert.rejects(transport.ask('worker','failed','first'),/unknown/);
  assert.equal(transport.canAsk('worker','failed'),false);assert.equal(transport.canAsk('worker','healthy'),true);
  assert.equal(await transport.ask('worker','healthy','second'),'healthy done');
  assert.equal(store.sourceUncertain.worker,true);assert.deepEqual(transport.status('worker').uncertainConversationIds,['failed']);
});

test('fresh tasks discard unrelated project templates and preserve only explicit or source-bound projects',async()=>{
  const creations=[],sent=[];
  const {transport,store}=fixture(async(url,options)=>{
    if(url.endsWith('/api/conversations')){const body=JSON.parse(options.body);creations.push(body);return Response.json({conversationId:'created-'+creations.length});}
    if(url.endsWith('/api/messages/send')){const body=JSON.parse(options.body);sent.push(body);return Response.json({conversationId:body.conversationId});}
    if(url.endsWith('/status'))return Response.json({statuses:{['created-'+creations.length]:'unread'}});
    return Response.json({messages:[{role:'assistant',content:'done'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/conversations',method:'POST',postData:JSON.stringify({title:'old',projectId:'unrelated-project'})});
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({conversationId:'source-chat',projectId:'source-project',message:'normal'})});
  await transport.run({workerId:'worker',prompt:'independent'});
  await transport.run({workerId:'worker',prompt:'explicit',projectId:'selected-project'});
  await transport.run({workerId:'worker',prompt:'source',sourceConversationId:'source-chat'});
  await transport.run({workerId:'worker',prompt:'foreign source',sourceConversationId:'other-account-chat'});
  assert.deepEqual(creations.map(c=>c.projectId),[undefined,'selected-project','source-project',undefined]);
  assert.deepEqual(sent.map(c=>c.projectId),[undefined,'selected-project','source-project',undefined]);
  assert.equal(store.conversationProjects.worker['created-2'],'selected-project');
  assert.equal(store.conversationProjects.worker['created-3'],'source-project');
});

test('turn baseline is persisted before sending and acceptance is reported only after HTTP success',async()=>{
  const events=[];let sent=false;
  const {transport}=fixture(async(url,options)=>{
    if(url.endsWith('/api/messages/send')){events.push('post');sent=true;return Response.json({conversationId:'existing'});}
    if(url.endsWith('/status'))return Response.json({statuses:{existing:'unread'}});
    return Response.json({messages:[{id:sent?'new-reply':'old-reply',role:'assistant',content:sent?'new answer':'previous answer'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:'{"conversationId":"existing","message":"normal"}'});
  const result=await transport.run({workerId:'worker',prompt:'new turn',resumeConversationId:'existing'},{
    onBeforeSend:async baseline=>{events.push('before');assert.deepEqual(baseline,{conversationId:'existing',previousReplyText:'previous answer',previousReplyId:'old-reply'});await new Promise(resolve=>setImmediate(resolve));events.push('saved');},
    onSendAccepted:accepted=>{events.push('accepted');assert.deepEqual(accepted,{conversationId:'existing'});}
  });
  assert.equal(result,'new answer');assert.deepEqual(events,['before','saved','post','accepted']);
});

test('failed baseline persistence prevents POST and never reports acceptance',async()=>{
  let sends=0,accepted=0;
  const {transport}=fixture(async(url,options)=>{
    if(options.method==='POST'){sends++;throw Error('must not send');}
    return Response.json({messages:[{id:'old',role:'assistant',content:'old answer'}]});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:'{"conversationId":"existing","message":"normal"}'});
  for(const onBeforeSend of [()=>{throw Error('disk failure');},async()=>{throw Error('async disk failure');}]){
    await assert.rejects(transport.run({workerId:'worker',prompt:'new',resumeConversationId:'existing'},{onBeforeSend,onSendAccepted(){accepted++;}}),/disk failure/);
  }
  assert.equal(sends,0);assert.equal(accepted,0);
});

test('new conversation callback receives the created ID before POST and failed HTTP is not accepted',async()=>{
  const events=[];
  const {transport}=fixture(async(url)=>{
    if(url.endsWith('/api/conversations')){events.push('created');return Response.json({conversationId:'fresh-created'});}
    events.push('post');return new Response('',{status:429});
  });
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:JSON.stringify({timezone:'Asia/Tokyo',conversationId:'old',message:'normal',idempotencyKey:'old-key',responseMessageId:'old-response',expectedUserId:'worker'})});
  await assert.rejects(transport.run({workerId:'worker',prompt:'new'},{onBeforeSend:baseline=>{events.push('before');assert.deepEqual(baseline,{conversationId:'fresh-created',previousReplyText:'',previousReplyId:null});},onSendAccepted(){events.push('accepted');}}),/HTTP 429/);
  assert.deepEqual(events,['created','before','post']);
});

test('actual session restoration registers its successfully read status route',async()=>{
  const {transport,store}=fixture(async()=>Response.json({statuses:{}}));
  readyWorker(transport);
  assert.equal(store.statusEndpoints.worker,undefined);
  await transport.restoreSession('worker');
  assert.deepEqual(store.statusEndpoints.worker,{origin:'https://hark.com',path:'/api/conversations/status'});
});

test('active-only status inspection accepts only an unchanged durably completed turn',async()=>{
  let polls=0,current={messages:[{id:'complete-reply',role:'assistant',content:'done',isStreaming:false}],log:[{kind:'message',id:'complete-reply'}]};
  const fetch=async url=>{
    if(url.endsWith('/api/messages/send'))return Response.json({conversationId:'active-only'});
    if(url.endsWith('/status'))return Response.json({statuses:++polls===1?{'active-only':'running'}:{}});
    return Response.json(current);
  };
  const {transport,store}=fixture(fetch);readyWorker(transport);
  assert.equal(await transport.run({workerId:'worker',prompt:'task'}),'done');
  const settled=await transport.inspectConversation('worker','active-only');
  assert.equal(settled.status,null);assert.equal(settled.statusKnown,false);assert.equal(settled.settled,true);assert.equal(settled.completedFromCheckpoint,true);
  const restored=new HarkTransport({config:()=>({startUrl:'https://hark.com'}),store:structuredClone(store),sessionFor:()=>({fetch}),quota:()=>null,save(){},changed(){}});
  restored.observeRequest('worker',{url:'https://hark.com/api/conversations/status',method:'GET',headers:{}});
  assert.equal((await restored.inspectConversation('worker','active-only')).settled,true);
  for(const role of ['user','tool']){
    current={messages:[{id:'complete-reply',role:'assistant',content:'done',isStreaming:false},{id:'new-'+role,role,content:'new work'}],log:[{kind:'message',id:'complete-reply'},{kind:'message',id:'new-'+role}]};
    assert.equal((await restored.inspectConversation('worker','active-only')).settled,false);
  }
});

test('observing or attempting a new turn invalidates its prior completed-history checkpoint',async()=>{
  let sent=false;
  const history={messages:[{id:'reply',role:'assistant',content:'done',isStreaming:false}]};
  const {transport,store}=fixture(async(url,options)=>{
    if(url.endsWith('/api/messages/send')){if(sent)throw Error('network lost');sent=true;return Response.json({conversationId:'checkpoint-chat',status:'completed'});}
    if(url.endsWith('/status'))return Response.json({statuses:{}});
    return Response.json(history);
  });readyWorker(transport);
  await transport.run({workerId:'worker',prompt:'task'});
  assert.equal((await transport.inspectConversation('worker','checkpoint-chat')).settled,true);
  await assert.rejects(transport.run({workerId:'worker',prompt:'again',resumeConversationId:'checkpoint-chat'}),/network lost/);
  assert.equal(store.completedTurns.worker['checkpoint-chat'],undefined);
  assert.equal((await transport.inspectConversation('worker','checkpoint-chat')).settled,false);
  sent=false;await transport.run({workerId:'worker',prompt:'new chat'});
  assert.ok(store.completedTurns.worker['checkpoint-chat']);
  transport.observeRequest('worker',{url:'https://hark.com/api/messages/send',method:'POST',headers:{},postData:'{"conversationId":"checkpoint-chat","message":"native new turn"}'});
  assert.equal(store.completedTurns.worker['checkpoint-chat'],undefined);
});
