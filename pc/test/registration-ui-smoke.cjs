// Real Electron + IPC + encrypted storage + deterministic HTTPS Hark fixtures.
// Does not connect to a real inbox, submit a real signup, or use real credentials.
const { app, webContents, BrowserWindow, session, dialog, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { HarkRegistrationAdapter } = require(process.env.HARKTABS_QA_APP ? path.join(path.dirname(process.env.HARKTABS_QA_APP), 'registration-browser') : '../registration-browser');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-registration-qa-'));
const output = path.resolve(__dirname, '../qa-output'); fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ accounts: [{ id: 'qa1', name: 'QA', flag: 'disabled' }], notifyTasks: false, quotaEveryMin: 60 }));
const avatarFile = path.join(profile, 'avatar.png');
fs.copyFileSync(path.join(__dirname, '../icon.png'), avatarFile);
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [avatarFile] });
require(process.env.HARKTABS_QA_APP || '../main');
const delay = ms => new Promise(r => setTimeout(r, ms));
const timeout = setTimeout(() => { fs.writeFileSync(path.join(output, 'registration-ui-result.json'), JSON.stringify({ ok: false, error: 'timeout' })); app.exit(1); }, 80000);
app.whenReady().then(async () => {
  let browser;
  try {
    let page;
    for (let i = 0; i < 300; i++) { page = webContents.getAllWebContents().find(w => w.getURL().endsWith('/registration.html')); if (page && !page.isLoading()) break; await delay(100); }
    assert.ok(page, 'Registration UI loaded'); await delay(250);
    const run = code => page.executeJavaScript(code);
    await run(`api.send('show','registration')`); await delay(150);
    assert.equal(await run(`document.querySelector('#mailProvider').options.length`), 4);
    assert.equal(await run(`document.querySelector('#mailMode').options.length`), 2);
    assert.equal(await run(`document.querySelector('#batchCount').value`), '1');
    assert.equal(await run(`document.querySelector('#githubMcpEnabled').checked`), false, 'GitHub MCP is optional by default');
    await run(`document.querySelector('#githubMcpEnabled').checked=true;document.querySelector('#githubMcpEnabled').dispatchEvent(new Event('change'));`);
    assert.equal(await run(`document.querySelector('#github-mcp-settings').hidden`), false);
    assert.equal(await run(`document.querySelector('#githubTokenType').options.length`), 2);
    assert.equal(await run(`document.querySelector('#githubTokenType').value`), 'fine-grained');
    assert.match(await run(`document.querySelector('#github-request-preview').textContent`), /fine-grained/);
    const foreign = webContents.getAllWebContents().find(w => w.getURL().endsWith('/dashboard.html'));
    const denied = await foreign.executeJavaScript(`api.invoke('registration-get').then(()=>false,()=>true)`); assert.equal(denied, true, 'IPC rejects unrelated local pages');
    await run(`document.querySelector('#pick-avatar').click()`); await delay(150);
    await run(`for(const [id,value] of Object.entries({name:'测试模板',emailPattern:'hark{seq}@example.com',birthday:'1995-03-20',nicknamePattern:'测试昵称{seq}',password:'QA-private-password',githubMcpToken:'github_pat_QA_PRIVATE',mailUser:'inbox@gmail.com',mailPassword:'QA-private-mail'}))document.getElementById(id).value=value;document.querySelector('#template-form').requestSubmit();`);
    await delay(300);
    const state = await run(`api.invoke('registration-get')`);
    assert.equal(state.state.templates[0].githubTokenType, 'fine-grained');
    assert.equal(state.ok, true); assert.equal(state.state.templates.length, 1, 'Template saved with real Windows encryption: ' + await run(`document.querySelector('#msg').textContent`));
    assert.equal(await run(`document.querySelector('#password').value`), '', 'Secret input cleared');
    assert.equal(await run(`document.querySelector('#githubMcpToken').value`), '', 'Token input cleared');
    assert.equal(await run(`document.querySelector('#use-template').disabled`), false, 'Saved template has a separate use button');
    await run(`document.querySelector('#githubTokenType').value='classic';document.querySelector('#githubTokenType').dispatchEvent(new Event('change'));`);
    assert.match(await run(`document.querySelector('#github-request-preview').textContent`), /classic/);
    await run(`document.querySelector('#template-form').requestSubmit()`); await delay(250);
    const classicState = await run(`api.invoke('registration-get')`);
    assert.equal(classicState.state.templates[0].githubTokenType, 'classic');
    assert.equal(classicState.state.templates[0].githubMcpTokenSet, true, 'Changing token type preserves the encrypted credential');
    assert.equal(await run(`document.querySelector('#githubTokenType').value`), 'classic');
    await run(`document.querySelector('#mailMode').value='webmail';document.querySelector('#mailMode').dispatchEvent(new Event('change'));`);
    assert.equal(await run(`document.querySelector('#webmail-settings').hidden`), false);
    assert.equal(await run(`document.querySelector('#mailUser').required`), false);
    await run(`document.querySelector('#mailMode').value='imap';document.querySelector('#mailMode').dispatchEvent(new Event('change'));`);
    const config = fs.readFileSync(path.join(profile, 'config.json'), 'utf8');
    const secretFile = fs.readFileSync(path.join(profile, 'registration-secrets.json'), 'utf8');
    for (const secret of ['QA-private-password', 'github_pat_QA_PRIVATE', 'QA-private-mail']) {
      assert.ok(!config.includes(secret)); assert.ok(!secretFile.includes(secret)); assert.ok(!JSON.stringify(state).includes(secret));
    }
    await run(`document.querySelector('#mailProvider').value='163';document.querySelector('#mailProvider').dispatchEvent(new Event('change'));`);
    assert.equal(await run(`document.querySelector('#mailHost').value`), 'imap.163.com');
    await run(`document.querySelector('#mailProvider').value='gmail';document.querySelector('#mailProvider').dispatchEvent(new Event('change'));`);
    fs.writeFileSync(path.join(output, 'registration.png'), (await page.capturePage()).toPNG());

    const isolated = session.fromPartition('registration-native-fixture');
    let magicLinkVisits = 0;
    let loggedIn = false, image = '', nickname = '', submittedToken = '', passwordSet = false, avatarPuts = 0, freshSessionReads = 0, tokenPosts = 0, messagePosts = 0;
    let requestPresent = false, manualRecovery = false;
    let openAttempts = 0, trustedOpens = 0;
    const prompts = [];
    let tokenConfig = { type: 'fine-grained', scope: 'github.com', title: 'GitHub fine-grained personal access token', field: 'Personal access token', placeholder: 'PAT', primary: 'Save' };
    const binding = () => ({ dispatchId: 'secret-dispatch-qa', requestId: 'secret-request-qa', askId: 'secure-ask', messageId: 'request', type: 'api_key', scope: tokenConfig.scope, title: tokenConfig.title,
      fields: [{ label: tokenConfig.field, placeholder: tokenConfig.placeholder, inputType: 'text' }], primaryLabel: tokenConfig.primary });
    const screen = () => ({ header: { title: tokenConfig.title }, secret: { type: 'api_key', ...(tokenConfig.scope ? { scope: tokenConfig.scope } : {}) },
      components: [{ id: 'token', type: 'text_input', label: tokenConfig.field, placeholder: tokenConfig.placeholder, input_type: 'text' }], primary_action: { label: tokenConfig.primary } });
    const history = () => requestPresent ? {
      log: [{ kind: 'message', id: 'request' }, { kind: 'ask', id: 'secure-ask' }],
      messages: { request: { role: 'assistant', toolCalls: [{ toolName: 'request_secret', input: {}, dispatchId: 'secret-dispatch-qa', status: submittedToken ? 'completed' : 'running',
        userInputRequest: { requestId: 'secret-request-qa', screen: screen() } }] } },
      asks: { 'secure-ask': { id: 'secure-ask', dispatchId: 'secret-dispatch-qa', status: submittedToken ? 'completed' : 'pending', ...(submittedToken ? { resolution: { displayHint: 'secure_screen', outcome: 'answered', requestId: 'secret-request-qa',
        secretForm: { type: 'api_key', ...(tokenConfig.scope ? { scope: tokenConfig.scope } : {}), title: tokenConfig.title } } } : {}) } }
    } : { messages: {} };
    const shell = (body, script = '') => `<!doctype html><meta charset="utf-8"><body>${body}<script>${script}</script>`;
    const ageBody = '<form data-testid="confirm-age"><select data-testid="confirm-age-year"><option value="1995">1995</option></select><select data-testid="confirm-age-month"><option value="3">Mar</option></select><select data-testid="confirm-age-day"><option value="20">20</option></select><button data-testid="confirm-age-continue" type="submit">Continue</button></form>';
    const login = shell(`<form><input data-testid="entry-input"><button data-testid="entry-continue" type="submit">Continue</button></form>`,
      `document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.innerHTML=${JSON.stringify(ageBody)};document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.innerHTML='<div data-testid="confirmation-sent">Sent</div>'}};`);
    const password = shell('<form data-testid="set-password"><input data-testid="new-password" type="password"><button type="submit">Set password</button></form>',
      `document.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/fixture/password',{method:'POST'});location.href='/chat'}`);
    // The actual native title is outside the input body, and its primary label
    // comes from request_secret.screen rather than a hard-coded Save string.
    const nativeSecretForm = () => `<div class="_1ew7c311"><header class="_1ew7c312"><h2>${tokenConfig.title}</h2></header><div class="_1ew7c318"><label>${tokenConfig.field}<input name="token" placeholder="${tokenConfig.placeholder}" type="text"></label></div><button id="save-secret" class="_1ew7c311e" type="button">${tokenConfig.primary}</button></div>`;
    // Hark renders the closed request as a separate ask-entry pill. Neither
    // the expanded form class nor its primary Save label exists at this point.
    const nativeSecretCard = (askId = 'secure-ask', id = 'open-secret', disabled = false) => `<div data-entry-kind="ask" data-message-id="${askId}"><div class="_2dh2kq0"><div class="_151xtfxa"><button id="${id}" class="_145ao0g1" type="button" aria-label="保存${tokenConfig.title}" ${disabled ? 'disabled' : ''}><span class="_145ao0g0"><span class="_145ao0g2">保存${tokenConfig.title}</span></span></button></div></div></div>`;
    const chat = () => shell('<section><h2>Profile avatar</h2><input type="file" accept="image/png"></section><textarea data-testid="chat-input" aria-label="消息输入"></textarea><button id="send" aria-label="Send message">Send</button><div id="modal"></div>',
      `document.querySelector('input').onchange=async()=>{await fetch('/fixture/avatar',{method:'POST'})};globalThis.sendAttempts=0;globalThis.openAttempts=0;globalThis.trustedOpens=0;globalThis.showSecretCard=()=>{document.querySelector('#modal').innerHTML=${JSON.stringify(nativeSecretCard())};document.querySelector('#open-secret').onclick=e=>{globalThis.openAttempts++;if(!e.isTrusted)return;globalThis.trustedOpens++;document.querySelector('#modal').innerHTML=${JSON.stringify(nativeSecretForm())};document.querySelector('#save-secret').onclick=async e=>{e.preventDefault();await fetch('/api/secrets',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'api_key',scope:${JSON.stringify(tokenConfig.scope)},label:${JSON.stringify(tokenConfig.title)},fields:{token:document.querySelector('[name=token]').value},conversationId:'qa-conversation'})});document.querySelector('#modal').innerHTML='Saved'}}};document.querySelector('#send').onclick=()=>{if(++globalThis.sendAttempts===1)return;fetch('/api/messages/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:document.querySelector('textarea').value,conversationId:'qa-conversation'})});document.querySelector('textarea').value='';globalThis.showSecretCard()};`);
    isolated.protocol.handle('https', async request => {
      const u = new URL(request.url); assert.ok(['https://hark.com','https://auth.hark.com'].includes(u.origin));
      if (u.pathname === '/api/auth/get-session') { if (u.searchParams.get('disableCookieCache') === 'true') freshSessionReads++; return Response.json(loggedIn ? { user: { email: 'hark1@example.com', image } } : {}); }
      if (u.pathname === '/api/account/photo') {
        assert.equal(request.method, 'PUT'); assert.equal(request.headers.get('content-type'), 'image/webp');
        assert.ok((await request.arrayBuffer()).byteLength > 0); avatarPuts++;
        image = 'https://hark.com/avatar-fixture.png'; return Response.json({ image });
      }
      if (u.pathname === '/api/messages/send') {
        assert.equal(manualRecovery, false, 'An already answered native form must never trigger another chat request');
        const body = await request.json();
        assert.equal(body.conversationId, 'qa-conversation'); assert.ok(body.message.length < 600, 'Use one token-storage request (user-specified multi-line text)');
        assert.ok(!/mcp_servers|request_secret|Bearer|streamable_http|host_suffixes/.test(body.message), 'Do not prescribe tools, host scopes or connection protocols');
        assert.ok(!body.message.includes('QA-native-token') && !body.message.includes('ghp_QA_CLASSIC'), 'Token never enters chat');
        prompts.push(body.message); messagePosts++; requestPresent = true; return Response.json({ ok: true });
      }
      if (u.pathname === '/api/conversations/main') return Response.json({ conversationId: 'qa-conversation' });
      if (u.pathname === '/api/messages/history') return Response.json(history());
      if (u.pathname === '/api/secrets' && request.method === 'GET') return Response.json(submittedToken ? [{ id: 'secret-qa', type: 'api_key', label: tokenConfig.title, scope: tokenConfig.scope }] : []);
      if (u.pathname === '/api/profile') { if (request.method === 'PATCH') nickname = (await request.json()).updates.nickname; return Response.json({ profile: { nickname } }); }
      if (u.pathname === '/api/auth/magic-link/verify') { magicLinkVisits++; loggedIn = true; return new Response(null, { status: 302, headers: { location: 'https://hark.com/set-password' } }); }
      if (u.pathname === '/fixture/password') { passwordSet = true; return Response.json({ success: true }); }
      if (u.pathname === '/fixture/avatar') { image = 'https://hark.com/avatar-fixture.png'; return Response.json({ success: true }); }
      if (u.pathname === '/api/secrets' && request.method === 'POST') {
        const body = await request.json(); assert.equal(body.type, 'api_key'); assert.equal(body.scope, tokenConfig.scope); assert.equal(body.conversationId, 'qa-conversation');
        tokenPosts++; submittedToken = body.fields.token; return Response.json({ id: 'secret-qa' });
      }
      return new Response(u.pathname === '/login' ? login : u.pathname === '/set-password' ? password : chat(), { headers: { 'content-type': 'text/html' } });
    });
    browser = new BrowserWindow({ show: false, webPreferences: { session: isolated, sandbox: true, contextIsolation: true } });
    await browser.loadURL('https://hark.com/login');
    const checks = {}, checkpoint = (k, v = true) => { checks[k] = v; };
    const makeAdapter = () => new HarkRegistrationAdapter({ run: { email: 'hark1@example.com' }, signal: new AbortController().signal,
      getContents: () => browser.webContents, openAccount() {}, mirror() {} });
    const adapter = makeAdapter();
    assert.equal(await adapter.register({ birthday: '1995-03-20' }, { checks, checkpoint }), 'link');
    await adapter.verify({ kind: 'link', url: 'https://auth.hark.com/api/auth/magic-link/verify?token=qa' });
    await adapter.verify({ kind: 'link', url: 'https://auth.hark.com/api/auth/magic-link/verify?token=already-consumed' });
    assert.equal(magicLinkVisits, 1, 'An authenticated account never consumes the email link a second time');
    await adapter.password('QA-native-password', { checks, checkpoint }); assert.equal(passwordSet, true);
    await adapter.nickname('原生资料昵称'); assert.equal(nickname, '原生资料昵称');
    // The chat attachment uploader must never be mistaken for the avatar input.
    const original = await browser.webContents.executeJavaScript(`document.querySelector('section').outerHTML`);
    await browser.webContents.executeJavaScript(`document.querySelector('section').outerHTML='<input type="file" accept="image/png">'`);
    assert.equal(await adapter.js('avatar-input'), false);
    await browser.webContents.executeJavaScript(`document.querySelector('input[type=file]').outerHTML=${JSON.stringify(original)};document.querySelector('input').onchange=async()=>{await fetch('/fixture/avatar',{method:'POST'})};void 0`);
    await adapter.avatar(nativeImage.createFromPath(avatarFile).toDataURL(), { checks, checkpoint }); assert.ok(image);
    assert.equal(avatarPuts, 1); assert.ok(freshSessionReads > 0);
    assert.equal(browser.webContents.getBackgroundThrottling(), false);
    await adapter.avatar(nativeImage.createFromPath(avatarFile).toDataURL(), { checks, checkpoint });
    assert.equal(avatarPuts, 1, 'A confirmed upload is not repeated when resuming');
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML='<form><label>Password<input type="password"></label><button>Save</button></form>'`);
    assert.equal(await adapter.js('secure-fill', { token: 'must-not-fill', binding: binding() }), false);
    assert.equal(await browser.webContents.executeJavaScript(`document.querySelector('input[type=password]').value`), '');
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML='<section><h2>${tokenConfig.title}</h2><label>Personal access token<input name="token" placeholder="PAT"></label><button>Save</button></section>'`);
    assert.equal(await adapter.js('secure-fill', { token: 'must-not-fill', binding: binding() }), false, 'Untrusted generated content cannot receive the token');
    assert.equal(await browser.webContents.executeJavaScript(`document.querySelector('[name=token]').value`), '');
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML=${JSON.stringify(nativeSecretForm())};document.querySelector('[name=token]').value='manually-entered-token'`);
    assert.equal(await adapter.js('secure-present', { binding: binding() }), true, 'Recognize the actual native form header');
    assert.equal(await adapter.js('secure-fill', { token: 'must-not-overwrite', binding: binding() }), false, 'Preserve a token the user has already entered');
    assert.equal(await browser.webContents.executeJavaScript(`document.querySelector('[name=token]').value`), 'manually-entered-token');
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML=${JSON.stringify(nativeSecretForm() + nativeSecretForm())}`);
    assert.equal(await adapter.js('secure-fill', { token: 'must-not-fill', binding: binding() }), false, 'Multiple eligible forms require a user choice');
    assert.deepEqual(await browser.webContents.executeJavaScript(`[...document.querySelectorAll('[name=token]')].map(i=>i.value)`), ['', '']);
    const setModal = html => browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML=${JSON.stringify(html)};void 0`);
    const openerTarget = (value = binding()) => adapter.js('secure-open-target', { binding: value });
    await setModal(nativeSecretCard('unrelated-ask'));
    assert.equal(await openerTarget(), false, 'A same-title pill in a different ask is not the current request');
    await setModal(`<div data-entry-kind="message" data-message-id="wrong-message"><button class="_145ao0g1" aria-label="保存${tokenConfig.title}">保存${tokenConfig.title}</button></div>`);
    assert.equal(await openerTarget({ ...binding(), askId: '' }), false, 'Message fallback must match the recorded message ID');
    await setModal(nativeSecretCard('secure-ask', 'open-secret', true));
    assert.equal(await openerTarget(), false, 'A disabled native opener cannot be clicked');
    await setModal(`<div data-entry-kind="ask" data-message-id="secure-ask"><span class="_145ao0g1 _145ao0g3 _145ao0g4" role="status" aria-label="已保存 ${tokenConfig.title}">已保存 ${tokenConfig.title}</span></div>`);
    assert.equal(await openerTarget(), false, 'The settled status pill is not an input opener');
    await setModal(`<section><button class="_145ao0g1" aria-label="保存${tokenConfig.title}">保存${tokenConfig.title}</button></section>`);
    assert.equal(await openerTarget(), false, 'Generated or unscoped same-title content cannot become a trusted opener');
    await setModal(nativeSecretCard() + '<div id="cover" style="position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.01)"></div>');
    assert.equal(await openerTarget(), false, 'An occluded opener must not send a click into an overlay');
    await setModal(nativeSecretCard('old-ask', 'old-secret') + nativeSecretCard());
    const currentTarget = await openerTarget(); assert.ok(currentTarget, 'Find the bound ask despite an older identical pill');
    assert.equal(await browser.webContents.executeJavaScript(`document.elementFromPoint(${currentTarget.x},${currentTarget.y}).closest('button').id`), 'open-secret');
    await setModal(`<div data-entry-kind="message" data-message-id="request"><button id="message-opener" class="_145ao0g1" aria-label="保存${tokenConfig.title}">保存${tokenConfig.title}</button></div>`);
    assert.ok(await openerTarget({ ...binding(), askId: '' }), 'A message-only native request supports its recorded message fallback');
    await browser.webContents.executeJavaScript(`showSecretCard();document.querySelector('#open-secret').click();void 0`);
    assert.equal(await browser.webContents.executeJavaScript('openAttempts'), 1);
    assert.equal(await browser.webContents.executeJavaScript('trustedOpens'), 0, 'The fixture deliberately ignores DOM click()');
    assert.equal(await browser.webContents.executeJavaScript(`document.querySelectorAll('._1ew7c311').length`), 0, 'A synthetic click must leave the request completely collapsed');
    await browser.webContents.executeJavaScript(`globalThis.openAttempts=0;globalThis.trustedOpens=0;void 0`);
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML=''`);
    // 用当前版本真正会发的请求文字（610126a 换成了多行版本）
    const finePrompt = require(process.env.HARKTABS_QA_APP ? path.join(path.dirname(process.env.HARKTABS_QA_APP), 'registration-core') : '../registration-core').githubTokenRequest({ githubTokenType: 'fine-grained' });
    await adapter.js('composer-fill', { message: finePrompt });
    checks.secureRequested = true; // Old version left this exact draft unsent.
    await adapter.saveGithubToken({ githubTokenType: 'fine-grained', githubMcpToken: 'QA-native-token' }, { checks, checkpoint });
    assert.equal(submittedToken, 'QA-native-token');
    assert.equal(await browser.webContents.executeJavaScript('sendAttempts'), 2, 'Retry an ignored click only while the same unsent draft remains');
    assert.equal(checks.secureDispatchConfirmed, true); assert.equal(checks.tokenSaveConfirmed, true);
    assert.equal(checks.githubMcpConnected, undefined, 'No MCP add is needed for token storage completion');
    assert.equal(tokenPosts, 1); assert.equal(messagePosts, 1); assert.match(prompts[0], /fine-grained/);
    assert.equal(await browser.webContents.executeJavaScript('openAttempts'), 1, 'Open the actual collapsed fine-grained entry exactly once');
    assert.equal(await browser.webContents.executeJavaScript('trustedOpens'), 1, 'Use Chromium input rather than a DOM click');
    openAttempts += await browser.webContents.executeJavaScript('openAttempts');
    trustedOpens += await browser.webContents.executeJavaScript('trustedOpens');
    await adapter.saveGithubToken({ githubTokenType: 'fine-grained', githubMcpToken: 'must-not-resubmit' }, { checks, checkpoint });
    assert.equal(tokenPosts, 1); assert.equal(messagePosts, 1, 'A confirmed token save never repeats the request');
    await adapter.dispose(); assert.equal(browser.webContents.getBackgroundThrottling(), true);

    // Classic follows the actual target form scope/labels too; no official-MCP
    // hostname or predetermined API Key field is required.
    tokenConfig = { type: 'classic', scope: 'api.github.com', title: 'GitHub personal access token (classic)', field: 'Classic PAT', placeholder: 'ghp_…', primary: '确认保存令牌' };
    requestPresent = false; submittedToken = '';
    await browser.loadURL('https://hark.com/chat');
    const classicChecks = {}, classicCheckpoint = (key, value = true) => { classicChecks[key] = value; };
    const classicAdapter = makeAdapter();
    await classicAdapter.saveGithubToken({ githubTokenType: 'classic', githubMcpToken: 'ghp_QA_CLASSIC' }, { checks: classicChecks, checkpoint: classicCheckpoint });
    assert.equal(submittedToken, 'ghp_QA_CLASSIC'); assert.equal(classicChecks.tokenSaveConfirmed, true);
    assert.equal(tokenPosts, 2); assert.equal(messagePosts, 2); assert.match(prompts[1], /classic/);
    assert.equal(classicChecks.githubMcpConnected, undefined);
    assert.equal(await browser.webContents.executeJavaScript('openAttempts'), 1, 'Open the actual collapsed classic entry exactly once');
    assert.equal(await browser.webContents.executeJavaScript('trustedOpens'), 1);
    openAttempts += await browser.webContents.executeJavaScript('openAttempts');
    trustedOpens += await browser.webContents.executeJavaScript('trustedOpens');
    await classicAdapter.dispose(); assert.equal(browser.webContents.getBackgroundThrottling(), true);

    // Manual save has no tool result and can reuse the same secret ID. An
    // answered native ask is sufficient; absolutely no followup chat is sent.
    manualRecovery = true;
    tokenConfig = { type: 'fine-grained', scope: '', title: 'GitHub fine-grained personal access token', field: 'PAT', placeholder: 'PAT', primary: '保存' };
    requestPresent = true; submittedToken = 'manually-saved-qa-token';
    await browser.loadURL('https://hark.com/chat');
    await browser.webContents.executeJavaScript(`document.querySelector('#modal').innerHTML='Saved';void 0`);
    const recoveryChecks = { secureRequested: true, secureDispatchConfirmed: true, secureConversationId: 'qa-conversation', secureConversationUrl: 'https://hark.com/chat', tokenBeforeIds: ['secret-qa'] };
    const recoveryCheckpoint = (key, value = true) => { recoveryChecks[key] = value; };
    const recoveryAdapter = makeAdapter();
    await recoveryAdapter.saveGithubToken({ githubTokenType: 'fine-grained', githubMcpToken: 'must-not-resubmit' }, { checks: recoveryChecks, checkpoint: recoveryCheckpoint });
    assert.equal(recoveryChecks.tokenSaveConfirmed, true); assert.equal(recoveryChecks.githubMcpConnected, undefined);
    assert.equal(tokenPosts, 2); assert.equal(messagePosts, 2, 'Manual save completes without any MCP followup or repeated token submission');
    assert.equal(await browser.webContents.executeJavaScript('openAttempts'), 0, 'Manual-save recovery never clicks another opener');
    assert.equal(await browser.webContents.executeJavaScript('trustedOpens'), 0);
    await recoveryAdapter.saveGithubToken({ githubTokenType: 'fine-grained', githubMcpToken: 'must-not-resubmit' }, { checks: recoveryChecks, checkpoint: recoveryCheckpoint });
    assert.equal(tokenPosts, 2); assert.equal(messagePosts, 2);
    await recoveryAdapter.dispose(); assert.equal(browser.webContents.getBackgroundThrottling(), true);
    browser.destroy(); browser = null;
    fs.writeFileSync(path.join(output, 'registration-ui-result.json'), JSON.stringify({ ok: true, profile, checks, classicChecks, recoveryChecks, avatarPuts, freshSessionReads, tokenPosts, messagePosts, openAttempts, trustedOpens,
      backgroundRestored: true, nativeFixture: 'entry → birthday → email link → password → profile → trusted ask-pill opening → fine-grained save → classic save → manual save recovery (no MCP add)' }, null, 2));
    clearTimeout(timeout); app.exit(0);
  } catch (e) {
    browser?.destroy(); fs.writeFileSync(path.join(output, 'registration-ui-result.json'), JSON.stringify({ ok: false, error: e.stack, profile }, null, 2));
    clearTimeout(timeout); app.exit(1);
  }
});
