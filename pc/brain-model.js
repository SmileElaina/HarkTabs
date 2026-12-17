'use strict';
const { randomUUID } = require('node:crypto');
const PROTOCOLS = ['chat-completions', 'responses', 'anthropic-messages'];
function profile(input) {
  if (!input || !PROTOCOLS.includes(input.protocol)) throw Error('请选择 Chat Completions、Responses 或 Anthropic Messages 协议');
  const url = new URL(input.baseUrl);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw Error('接口地址须为 HTTPS；本机接口可用 HTTP。不要在 URL 内填写密钥');
  if (typeof input.model !== 'string' || !input.model.trim() || input.model.length > 200) throw Error('请填写实际模型 ID');
  const number = (key, fallback, low, high) => {
    const n = input[key] === undefined ? fallback : Number(input[key]);
    if (!Number.isInteger(n) || n < low || n > high) throw Error(`${key} 数值超出范围`);
    return n;
  };
  return { id: typeof input.id === 'string' && /^[\w-]{1,80}$/.test(input.id) ? input.id : randomUUID(),
    name: String(input.name || input.model).slice(0,60), protocol:input.protocol, baseUrl:url.href.replace(/\/$/,''), model:input.model.trim(),
    maxOutputTokens:number('maxOutputTokens',1024,128,8192), timeoutSec:number('timeoutSec',60,5,180), retries:number('retries',0,0,2) };
}
function endpoint(p) {
  const suffix = {'chat-completions':'/chat/completions', responses:'/responses', 'anthropic-messages':'/messages'}[p.protocol];
  return p.baseUrl.endsWith(suffix) ? p.baseUrl : p.baseUrl + suffix;
}
function requestBody(p, system, text) {
  if (p.protocol === 'responses') return { model:p.model, instructions:system, input:text, max_output_tokens:p.maxOutputTokens, store:false };
  const messages = [{role:'user',content:text}];
  if (p.protocol === 'anthropic-messages') return {model:p.model,system,messages,max_tokens:p.maxOutputTokens};
  return {model:p.model,messages:[{role:'system',content:system},...messages],max_tokens:p.maxOutputTokens,stream:false};
}
function extract(p, json) {
  let text, truncated = false;
  if (p.protocol === 'chat-completions') {
    text = json.choices?.[0]?.message?.content; truncated = json.choices?.[0]?.finish_reason === 'length';
  } else if (p.protocol === 'responses') {
    text = (json.output || []).filter(o=>o.type==='message' && o.role==='assistant').flatMap(o=>o.content||[]).filter(c=>c.type==='output_text').map(c=>c.text).join('\n');
    truncated = json.status === 'incomplete';
  } else {
    text = (json.content || []).filter(c=>c.type==='text').map(c=>c.text).join('\n'); truncated = json.stop_reason === 'max_tokens';
  }
  if (truncated) throw Error('模型输出被截断，未执行任何新派遣；请调整输出上限');
  if (typeof text !== 'string' || !text.trim()) throw Error('接口没有返回可用正文，请核对协议和模型 ID');
  const u=json.usage||{};
  return {text,usage:{inputTokens:u.prompt_tokens??u.input_tokens??0,outputTokens:u.completion_tokens??u.output_tokens??0}};
}
class ModelClient {
  constructor({fetch}) { this.fetch=fetch; }
  async generate(p, key, {system,text,signal,onAttempt=()=>{}}) {
    for(let attempt=0;attempt<=p.retries;attempt++) {
      if(signal?.aborted)throw Error('已停止');
      onAttempt();
      const ctrl=new AbortController(), abort=()=>ctrl.abort();
      signal?.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(abort,p.timeoutSec*1000);
      try {
        const headers={'content-type':'application/json'};
        if(p.protocol==='anthropic-messages'){headers['x-api-key']=key;headers['anthropic-version']='2023-06-01';}
        else headers.authorization='Bearer '+key;
        const r=await this.fetch(endpoint(p),{method:'POST',redirect:'error',signal:ctrl.signal,headers,body:JSON.stringify(requestBody(p,system,text))});
        // Do not copy provider bodies into logs/UI: some proxies echo API keys.
        if(!r.ok) {
          if((r.status===429||r.status>=500)&&attempt<p.retries)continue;
          throw Error(`模型接口返回 HTTP ${r.status}，请核对协议、地址、密钥、模型 ID 或额度`);
        }
        return extract(p,await r.json());
      } catch(e) {
        if(ctrl.signal.aborted)throw Error(signal?.aborted?'已停止':'模型请求超时；请求可能已经计费，不自动重发');
        if(e.message?.startsWith('模型')||e.message?.startsWith('接口'))throw e;
        throw Error('模型连接或响应解析失败；未自动重发，请检查网络与接口协议');
      } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    }
    throw Error('模型请求失败');
  }
}
module.exports={PROTOCOLS,profile,endpoint,requestBody,extract,ModelClient};
