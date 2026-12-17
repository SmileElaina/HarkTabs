'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {profile,endpoint,ModelClient}=require('../brain-model');
test('three wire protocols carry the configured model and budget and normalize text/usage',async()=>{
  for(const protocol of ['chat-completions','responses','anthropic-messages']){
    const p=profile({protocol,baseUrl:'https://proxy.example/v1',model:'user-cheap-model',maxOutputTokens:256});let request;
    const client=new ModelClient({fetch:async(url,opts)=>{request={url,...opts};return Response.json(
      protocol==='chat-completions'?{choices:[{message:{content:'OK'}}],usage:{prompt_tokens:3,completion_tokens:2}}:
      protocol==='responses'?{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'OK'}]}],usage:{input_tokens:3,output_tokens:2}}:
      {content:[{type:'text',text:'OK'}],usage:{input_tokens:3,output_tokens:2}});}});
    const result=await client.generate(p,'private-api-key',{system:'system',text:'input'});
    assert.equal(result.text,'OK');assert.deepEqual(result.usage,{inputTokens:3,outputTokens:2});
    assert.equal(JSON.parse(request.body).model,'user-cheap-model');assert.ok(!request.body.includes('private-api-key'));
    if(protocol==='anthropic-messages')assert.equal(request.headers['x-api-key'],'private-api-key');
    else assert.equal(request.headers.authorization,'Bearer private-api-key');
    assert.equal(endpoint({...p,baseUrl:request.url}),request.url);
  }
});
test('URLs with secrets or external HTTP are rejected',()=>{
  for(const baseUrl of ['http://public.example/v1','https://user:key@proxy.example/v1','https://proxy.example/v1?key=secret'])assert.throws(()=>profile({protocol:'responses',baseUrl,model:'cheap'}));
  assert.ok(profile({protocol:'responses',baseUrl:'http://127.0.0.1:8888/v1',model:'cheap'}));
});
test('retry limits count all requests; provider error bodies never leak',async()=>{
  let calls=0,attempts=0;const p=profile({protocol:'responses',baseUrl:'https://proxy.example/v1',model:'cheap',retries:1});
  const client=new ModelClient({fetch:async()=>{calls++;return new Response('echo secret-key',{status:500});}});
  await assert.rejects(client.generate(p,'secret-key',{system:'s',text:'t',onAttempt:()=>{attempts++;}}),e=>!e.message.includes('secret-key')&&e.message.includes('500'));
  assert.equal(calls,2);assert.equal(attempts,2);
});
test('truncated structured output is rejected before it can reach dispatch',async()=>{
  const p=profile({protocol:'chat-completions',baseUrl:'https://proxy.example/v1',model:'cheap'});
  const c=new ModelClient({fetch:async()=>Response.json({choices:[{finish_reason:'length',message:{content:'{"action":'}}]})});
  await assert.rejects(c.generate(p,'key',{system:'s',text:'t'}),/截断/);
});
