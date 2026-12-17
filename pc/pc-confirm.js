'use strict';
// 电脑 MCP 运行命令、工作区外写入、应用控制输入前的确认通道：只监听 127.0.0.1 的随机端口，凭每次启动随机生成的令牌访问。
// hark_mcp.py 通过环境变量 HARKMCP_CONFIRM_URL / HARKMCP_CONFIRM_TOKEN 拿到地址和令牌。
// 一次只弹一个确认框；排队过多、超时、HarkTabs 关闭或出错都按「拒绝」处理。
// 同一端口、同一令牌另有 POST /github：本地连接「GitHub 账号」工具（github-tools.js）。接受 / 拒绝邀请的确认框走同一个排队。
// 以及 POST /dispatch：本地统筹中心的 hub_* 工具（hub-tools.js）。worktree 创建 / 删除、网关提交的确认框也走同一个排队。
// 以及 POST /relay：本地连接「Agent 传话」工具（agent-relay.js）。
const http = require('node:http');
const { randomBytes, timingSafeEqual, createHash } = require('node:crypto');

const digest = s => createHash('sha256').update(String(s)).digest();
function createConfirmServer({ ask, github = null, dispatch = null, relay = null, timeoutMs = 120000, maxPending = 2, log = () => {} } = {}) {
  if (typeof ask !== 'function') throw Error('ask is required');
  const token = randomBytes(32).toString('base64url');
  let server = null, port = 0, chain = Promise.resolve(), pending = 0;
  const reply = (res, status, body) => {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': data.length });
    res.end(data);
  };
  // gone()：调用方已断开（等太久超时了），轮到它时不再弹框；弹框期间断开则关掉对话框
  function decide(request, gone) {
    const run = chain.then(async () => {
      if (gone.value) return false;
      const controller = new AbortController();
      gone.abort = () => controller.abort();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      // 超时或调用方断开后，无论对话框返回什么都按拒绝处理
      try { const ok = (await ask(request, controller.signal)) === true; return ok && !controller.signal.aborted && !gone.value; }
      catch (error) { log('WARN', '确认框出错：' + (error?.message || error)); return false; }
      finally { clearTimeout(timer); }
    });
    chain = run.catch(() => {});
    return run;
  }
  function handle(req, res) {
    const auth = String(req.headers.authorization || '');
    const host = String(req.headers.host || '');
    if (req.method === 'POST' && req.url === '/github' && typeof github === 'function') return handleGithub(req, res);
    if (req.method === 'POST' && req.url === '/dispatch' && typeof dispatch === 'function') return handleDispatch(req, res);
    if (req.method === 'POST' && req.url === '/relay' && typeof relay === 'function') return handleRelay(req, res);
    if (req.method !== 'POST' || req.url !== '/confirm') return reply(res, 404, { approved: false });
    if (host !== `127.0.0.1:${port}` || req.headers.origin) return reply(res, 403, { approved: false });
    if (!auth.startsWith('Bearer ') || !timingSafeEqual(digest(auth.slice(7)), digest(token))) return reply(res, 401, { approved: false });
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 32768) { reply(res, 413, { approved: false }); req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(res, 400, { approved: false }); }
      if (!body || typeof body !== 'object' || typeof body.command !== 'string' || typeof body.cwd !== 'string') return reply(res, 400, { approved: false });
      if (pending >= maxPending) return reply(res, 429, { approved: false, reason: 'Too many requests are waiting for approval on the PC. Nothing was run.' });
      pending++;
      const gone = { value: false, abort: null };
      res.on('close', () => { if (!res.writableEnded) { gone.value = true; gone.abort?.(); } });
      const request = { kind: String(body.kind || 'run_command'), key: String(body.key || ''), name: body.name ? String(body.name) : '',
        command: body.command, cwd: body.cwd, shell: body.shell ? String(body.shell) : '', timeout: Number(body.timeout) || 0,
        workspace: typeof body.workspace === 'string' ? body.workspace : '', service: typeof body.service === 'string' ? body.service : '',
        // 发起请求的访问密钥 id：HarkTabs 据此找到密钥绑定的 Hark 账号，把批准卡片显示在那个账号的窗口里
        keyId: typeof body.key_id === 'string' ? body.key_id.slice(0, 200) : '',
        // 工作区外写入（file_write）、应用控制授权（app_access）和输入（app_input）的附加信息，只用于显示和「允许并加入工作区」
        op: typeof body.op === 'string' ? body.op.slice(0, 40) : '',
        paths: Array.isArray(body.paths) ? body.paths.filter(x => typeof x === 'string').slice(0, 4) : [],
        preview: typeof body.preview === 'string' ? body.preview.slice(0, 1000) : '',
        title: typeof body.title === 'string' ? body.title.slice(0, 300) : '', exe: typeof body.exe === 'string' ? body.exe.slice(0, 100) : '',
        terminal: body.terminal === true,
        sensitive: Array.isArray(body.sensitive) ? body.sensitive.filter(x => typeof x === 'string').slice(0, 30).map(x => x.slice(0, 60)) : [] };
      try {
        const approved = await decide(request, gone);
        if (gone.value) return;
        log('INFO', `电脑 MCP：${approved ? '已允许' : '已拒绝'}${request.kind}（${request.key}）`);
        reply(res, 200, approved ? { approved: true } : { approved: false, reason: 'The PC user declined (or did not answer in time). Nothing was run.' });
      } finally { pending--; }
    });
  }
  // 读请求体（和 /confirm 一样的来源和令牌检查）
  // max：/dispatch 要带 Claude 提示（最多 20000 字，UTF-8 可到 60KB），放宽到 96KB；其余仍是 32KB
  function readBody(req, res, fail, done, max = 32768) {
    const auth = String(req.headers.authorization || '');
    if (String(req.headers.host || '') !== `127.0.0.1:${port}` || req.headers.origin) return reply(res, 403, fail);
    if (!auth.startsWith('Bearer ') || !timingSafeEqual(digest(auth.slice(7)), digest(token))) return reply(res, 401, fail);
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { reply(res, 413, fail); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (res.writableEnded) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(res, 400, fail); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(res, 400, fail);
      done(body);
    });
  }
  const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
  // GitHub 账号工具：只转交白名单字段；需要确认时 confirm(dialog) 进入同一个确认排队（超时 / 断开 = 拒绝）
  function handleGithub(req, res) {
    const fail = { ok: false, error: 'Request rejected.' };
    readBody(req, res, fail, async body => {
      const request = { action: str(body.action, 40), key: str(body.key, 200), keyId: str(body.key_id, 200), service: str(body.service, 200),
        account: str(body.account, 100), url: str(body.url, 2100), target: str(body.target, 300), op: str(body.op, 20),
        maxChars: Number(body.max_chars) || 0, check: Array.isArray(body.check) ? body.check.filter(x => typeof x === 'string').slice(0, 10).map(x => x.slice(0, 300)) : [] };
      const gone = { value: false, abort: null };
      res.on('close', () => { if (!res.writableEnded) { gone.value = true; gone.abort?.(); } });
      const confirm = async dialog => {
        if (pending >= maxPending) return false;
        pending++;
        try { return await decide({ kind: 'github_invite', key: request.key, keyId: request.keyId, service: request.service, dialog, command: '', cwd: '' }, gone); }
        finally { pending--; }
      };
      try {
        const result = await github(request, { confirm });
        if (!gone.value) reply(res, 200, { ok: true, text: String(result?.text ?? '') });
      } catch (error) {
        if (!gone.value) reply(res, 200, { ok: false, error: String(error?.message || error).slice(0, 1000) });
      }
    });
  }
  // 本地统筹中心：只转交白名单字段；args 原样交给 hub-tools.js（那里逐项校验）。
  // confirm(dialog, { trust, kind })：trust=false 时信任期不自动放行（删除不干净或未合入 main 的 worktree）
  function handleDispatch(req, res) {
    const fail = { ok: false, error: 'Request rejected.' };
    readBody(req, res, fail, async body => {
      const request = { action: str(body.action, 40), key: str(body.key, 200), keyId: str(body.key_id, 200), service: str(body.service, 200),
        args: body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {} };
      const gone = { value: false, abort: null };
      res.on('close', () => { if (!res.writableEnded) { gone.value = true; gone.abort?.(); } });
      const confirm = async (dialog, { trust = false, kind = 'hub' } = {}) => {
        if (pending >= maxPending) return false;
        pending++;
        try { return await decide({ kind: String(kind).slice(0, 40), key: request.key, keyId: request.keyId, service: request.service, dialog, trust: trust === true, command: '', cwd: '' }, gone); }
        finally { pending--; }
      };
      try {
        const result = await dispatch(request, { confirm });
        if (!gone.value) reply(res, 200, { ok: true, text: String(result ?? '') });
      } catch (error) {
        if (!gone.value) reply(res, 200, { ok: false, error: String(error?.message || error).slice(0, 1000) });
      }
    }, 98304);
  }
  // Agent 传话：只转交白名单字段（消息最多 20000 字，UTF-8 可到 60KB，用 96KB 上限）；不弹确认框
  function handleRelay(req, res) {
    const fail = { ok: false, error: 'Request rejected.' };
    readBody(req, res, fail, async body => {
      const request = { action: str(body.action, 40), agent: str(body.agent, 20), key: str(body.key, 200), keyId: str(body.key_id, 200), service: str(body.service, 200),
        sessionId: str(body.session_id, 200), text: str(body.text, 20001), waitSec: Number(body.wait_sec) || 0 };
      const gone = { value: false };
      res.on('close', () => { if (!res.writableEnded) gone.value = true; });
      try {
        const result = await relay(request);
        const images = Array.isArray(result?.images) ? result.images.filter(x => typeof x === 'string').slice(0, 4).map(x => x.slice(0, 2000)) : [];
        if (!gone.value) reply(res, 200, { ok: true, text: String(result?.text ?? ''), done: result?.done !== false, images });
      } catch (error) {
        if (!gone.value) reply(res, 200, { ok: false, error: String(error?.message || error).slice(0, 1000) });
      }
    }, 98304);
  }
  return {
    token,
    get url() { return port ? `http://127.0.0.1:${port}/confirm` : ''; },
    get pending() { return pending; },
    start() {
      if (server) return Promise.resolve(this.url);
      server = http.createServer(handle);
      server.requestTimeout = timeoutMs * (maxPending + 1) + 10000;
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(this.url); });
      });
    },
    close() { if (server) { server.close(); server.closeAllConnections?.(); server = null; port = 0; } }
  };
}

module.exports = { createConfirmServer };
