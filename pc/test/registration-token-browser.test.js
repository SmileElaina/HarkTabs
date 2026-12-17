'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HarkRegistrationAdapter, githubSecretRequest, githubSecretReceipt } = require('../registration-browser');
const { githubTokenRequest } = require('../registration-core');

function secretHistory({ scope = 'github.com', title = 'GitHub fine-grained token', answered = false, id = 'one', type = 'api_key' } = {}) {
  const screen = { header: { title }, secret: { type, ...(scope ? { scope } : {}) },
    components: [{ id: 'key', type: 'text_input', label: 'Personal access token', placeholder: 'PAT', input_type: 'password', value: 'ghp_NEVER_COPY_INPUT_VALUES' }],
    primary_action: { label: '存入保管库' } };
  return { log: [{ kind: 'message', id }], messages: { [id]: { role: 'assistant', toolCalls: [{ toolName: 'request_secret', dispatchId: 'dispatch-' + id,
    status: answered ? 'completed' : 'waiting_for_input', userInputRequest: { requestId: 'request-' + id, screen }, input: {} }] } },
  asks: answered ? { ['ask-' + id]: { dispatchId: 'dispatch-' + id, status: 'completed', resolution: { displayHint: 'secure_screen', outcome: 'answered', requestId: 'request-' + id,
    secretForm: { title, type, ...(scope ? { scope } : {}) } } } } : {} };
}
function adapterFixture(extra = {}) {
  const checks = { secureRequested: true, secureDispatchConfirmed: true, secureConversationId: 'original-chat', ...extra };
  const checkpoint = (key, value = true) => { checks[key] = value; };
  const wc = { id: 1, isDestroyed: () => false, getURL: () => 'https://hark.com/chat', debugger: new EventEmitter() };
  wc.debugger.isAttached = () => true; wc.debugger.sendCommand = async () => ({});
  const adapter = new HarkRegistrationAdapter({ run: { email: 'hark1@example.com' }, signal: new AbortController().signal, getContents: () => wc });
  adapter.assertIdentity = async () => {};
  adapter.observeSecure = () => {};
  adapter.githubSecretIds = async () => [];
  adapter.wait = async predicate => { for (let i = 0; i < 10; i++) { const result = await predicate(); if (result) return result; } throw Error('fixture wait expired'); };
  return { adapter, checks, checkpoint, wc };
}
test('pending native screen supplies safe GitHub field hints across supported scopes and both token names', () => {
  for (const scope of ['github.com', 'api.github.com', 'api.githubcopilot.com', '']) {
    for (const title of ['GitHub fine-grained token', 'GitHub classic PAT']) {
      const result = githubSecretRequest(secretHistory({ scope, title }));
      assert.equal(result.title, title); assert.equal(result.scope, scope); assert.equal(result.answered, false);
      assert.equal(result.primaryLabel, '存入保管库'); assert.equal(result.fields[0].placeholder, 'PAT');
      assert.ok(!JSON.stringify(result).includes('NEVER_COPY')); assert.ok(!JSON.stringify(result).includes('"value"'));
    }
  }
});

test('native opener binding retains the actual transcript ask and message IDs even when stored only as map keys', () => {
  const history = secretHistory();
  history.asks = { 'actual-ask': { dispatchId: 'dispatch-one', status: 'pending' } };
  const result = githubSecretRequest(history);
  assert.equal(result.messageId, 'one'); assert.equal(result.askId, 'actual-ask');
  assert.equal(result.requestId, 'request-one'); assert.equal(result.dispatchId, 'dispatch-one');
});

function openerFixture() {
  const f = adapterFixture();
  f.wc.mainFrame = { url: 'https://hark.com/chat' };
  const binding = githubSecretRequest(secretHistory()); f.adapter.secretBinding = binding;
  const mouse = [];
  f.wc.debugger.sendCommand = async (method, event) => { assert.equal(method, 'Input.dispatchMouseEvent'); mouse.push(event); };
  return { ...f, binding, mouse };
}
test('the native entry opens through Chromium input after a fresh target and identity check, not a DOM click', async () => {
  const f = openerFixture(); let identities = 0, targets = 0;
  f.adapter.assertIdentity = async () => { identities++; };
  f.adapter.js = async (op, data, frame) => {
    assert.equal(op, 'secure-open-target'); assert.equal(data.binding.requestId, f.binding.requestId); assert.equal(frame, f.wc.mainFrame);
    targets++; return { x: 40, y: 50 };
  };
  assert.equal(await f.adapter.openSecureForm(f.binding), true);
  assert.equal(identities, 1); assert.equal(targets, 2);
  assert.deepEqual(f.mouse.map(e => e.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.ok(f.mouse.every(e => e.x === 40 && e.y === 50));
});
test('missing, duplicate or occluded native openers never receive an automatic click', async () => {
  const f = openerFixture(); f.adapter.js = async () => false;
  assert.equal(await f.adapter.openSecureForm(f.binding), false); assert.equal(f.mouse.length, 0);
  const popup = { ...f.wc, id: 2, mainFrame: { url: 'https://hark.com/chat' } };
  f.adapter.otherContents = () => [popup]; f.adapter.js = async () => ({ x: 10, y: 10 });
  assert.equal(await f.adapter.openSecureForm(f.binding), false); assert.equal(f.mouse.length, 0);
  f.adapter.otherContents = () => []; let reads = 0;
  f.adapter.js = async () => ++reads === 1 ? { x: 10, y: 10 } : false;
  assert.equal(await f.adapter.openSecureForm(f.binding), false); assert.equal(f.mouse.length, 0);
});
test('a changed request or failed account verification stops the native opener before any click', async () => {
  const f = openerFixture(); f.adapter.js = async () => ({ x: 10, y: 10 });
  f.adapter.assertIdentity = async () => { f.adapter.secretBinding = { ...f.binding, requestId: 'a-different-request' }; };
  assert.equal(await f.adapter.openSecureForm(f.binding), false); assert.equal(f.mouse.length, 0);
  f.adapter.secretBinding = f.binding;
  f.adapter.assertIdentity = async () => { throw Error('identity mismatch'); };
  await assert.rejects(f.adapter.openSecureForm(f.binding), /identity mismatch/); assert.equal(f.mouse.length, 0);
});
test('opener coordinates are dispatched only to the matching account popup main frame and never an untrusted document', async () => {
  const f = openerFixture(); const popupMouse = [];
  const popup = { ...f.wc, id: 2, mainFrame: { url: 'https://hark.com/chat' }, debugger: { sendCommand: async (_method, event) => popupMouse.push(event.type) } };
  const foreign = { ...popup, id: 3, mainFrame: { url: 'https://other.test/' } };
  f.adapter.otherContents = () => [popup, foreign, popup];
  f.adapter.js = async (_op, _data, frame) => { assert.notEqual(frame, foreign.mainFrame); return frame === popup.mainFrame ? { x: 10, y: 10 } : false; };
  assert.equal(await f.adapter.openSecureForm(f.binding), true);
  assert.equal(f.mouse.length, 0); assert.deepEqual(popupMouse, ['mouseMoved', 'mousePressed', 'mouseReleased']);
});
test('answered native GitHub token ask confirms saving without any MCP tool call or result text', () => {
  for (const scope of ['github.com', 'api.github.com', 'api.githubcopilot.com', '']) {
    const snapshot = secretHistory({ scope, answered: true });
    for (const history of [snapshot, { data: snapshot }, { conversation: snapshot }]) {
      assert.deepEqual(githubSecretReceipt(history), { ok: true, dispatchId: 'dispatch-one', requestId: 'request-one' });
    }
  }
});
test('wrong provider, mismatched requests, unlinked asks and unsafe types cannot prove a GitHub save', () => {
  assert.equal(githubSecretRequest(secretHistory({ scope: 'github.com.attacker.test' })), null);
  assert.equal(githubSecretRequest(secretHistory({ scope: 'openai.com', title: 'GitHub token' })), null);
  assert.equal(githubSecretRequest(secretHistory({ scope: '', title: 'OpenAI token' })), null);
  assert.equal(githubSecretRequest(secretHistory({ type: 'password' })), null);
  const history = secretHistory({ answered: true });
  history.asks['ask-one'].resolution.requestId = 'other-request';
  assert.equal(githubSecretReceipt(history), null);
  history.asks['ask-one'].resolution.requestId = 'request-one'; history.asks['ask-one'].dispatchId = 'other-dispatch';
  assert.equal(githubSecretReceipt(history), null);
});
test('the answered native form must still match the pending GitHub request type and scope', () => {
  for (const form of [
    { title: 'OpenAI API key', type: 'api_key', scope: 'openai.com' },
    { title: 'GitHub password', type: 'password', scope: 'github.com' },
    { title: 'GitHub classic token', type: 'api_key', scope: 'api.github.com' }
  ]) {
    const history = secretHistory({ answered: true });
    history.asks['ask-one'].resolution.secretForm = form;
    assert.equal(githubSecretReceipt(history), null);
  }
  const malformed = secretHistory(); malformed.messages.one.toolCalls[0].userInputRequest.screen.secret.scope = {};
  assert.equal(githubSecretRequest(malformed), null);
});
test('a newer pending GitHub screen supersedes an older successful save, even without an ask entry yet', () => {
  const old = secretHistory({ answered: true, id: 'old' }), pending = secretHistory({ id: 'new', scope: 'api.github.com', title: 'GitHub classic PAT' });
  const history = { log: [...old.log, ...pending.log], messages: { ...pending.messages, ...old.messages }, asks: old.asks };
  assert.equal(githubSecretRequest(history).requestId, 'request-new'); assert.equal(githubSecretReceipt(history), null);
  assert.equal(githubSecretReceipt(old, { dispatchId: 'dispatch-new', requestId: 'request-new' }), null);
});
test('resuming an already confirmed token still verifies identity and never requests, fills or submits again', async () => {
  const f = adapterFixture({ tokenSaveConfirmed: true }); let identities = 0;
  f.adapter.assertIdentity = async () => { identities++; };
  f.adapter.secretHistory = async () => { assert.fail('Confirmed save must not inspect another form'); };
  f.adapter.js = async () => { assert.fail('Confirmed save must not touch the page'); };
  await f.adapter.saveGithubToken({ githubMcpToken: 'unused' }, f); assert.equal(identities, 1);
});
test('manual save recovery finishes directly, including a previous uncertain submission using the same secret ID', async () => {
  const f = adapterFixture({ tokenSubmitted: true, tokenBeforeIds: ['existing'] });
  f.adapter.secretHistory = async () => secretHistory({ answered: true, scope: 'api.github.com', title: 'GitHub classic PAT' });
  f.adapter.js = async () => { assert.fail('Do not search for an already consumed form or send an MCP request'); };
  await f.adapter.saveGithubToken({ githubMcpToken: 'unused' }, f);
  assert.equal(f.checks.tokenSaveConfirmed, true); assert.equal(f.checks.githubMcpConnected, undefined);
});
test('manual save while waiting for a native form completes without an extra token submission', async () => {
  const f = adapterFixture(); let reads = 0;
  f.adapter.secretHistory = async () => secretHistory({ answered: ++reads >= 2 });
  f.adapter.secureFrame = async () => { assert.fail('The manual save was already recognized'); };
  f.adapter.js = async () => { assert.fail('Do not reopen or fill the consumed form'); };
  await f.adapter.saveGithubToken({ githubMcpToken: 'unused' }, f); assert.equal(f.checks.tokenSaveConfirmed, true);
});
test('automatic token save follows the actual native request and finishes without MCP installation', async () => {
  const f = adapterFixture(); let submitted = false, fills = 0, submits = 0;
  f.adapter.secretHistory = async () => secretHistory({ scope: '', title: 'GitHub fine-grained PAT', answered: submitted });
  f.adapter.secureFrame = async binding => { assert.equal(binding.scope, ''); return { fixture: true }; };
  f.adapter.js = async (op, data) => {
    assert.equal(data.binding.title, 'GitHub fine-grained PAT');
    if (op === 'secure-fill') { fills++; assert.equal(data.token, 'private-fixture-token'); return true; }
    assert.equal(op, 'secure-submit'); submits++; submitted = true; return true;
  };
  await f.adapter.saveGithubToken({ githubMcpToken: 'private-fixture-token', githubTokenType: 'fine-grained' }, f);
  assert.equal(fills, 1); assert.equal(submits, 1); assert.equal(f.checks.tokenSaveConfirmed, true); assert.equal(f.checks.githubMcpConnected, undefined);
});
test('an uncertain submission without a matching save proof or bound metadata is never resent', async () => {
  const f = adapterFixture({ tokenSubmitted: true, tokenBeforeIds: [], tokenBaselineRequestId: 'unrelated-request' });
  f.adapter.secretHistory = async () => secretHistory();
  f.adapter.githubSecretIds = async () => { assert.fail('Do not use an unrelated baseline'); };
  f.adapter.js = async () => { assert.fail('Do not resubmit an uncertain token'); };
  await assert.rejects(f.adapter.saveGithubToken({ githubMcpToken: 'unused' }, f), error => error.code === 'token_uncertain');
});
test('metadata recovery is limited to a new exact type, scope and title in the bound native request', async () => {
  const f = adapterFixture({ tokenSubmitted: true, tokenBeforeIds: ['old'], tokenBaselineRequestId: 'request-one', tokenBaselineDispatchId: 'dispatch-one' });
  f.adapter.secretHistory = async () => secretHistory();
  f.adapter.githubSecretIds = async binding => { assert.equal(binding.requestId, 'request-one'); return ['old', 'new']; };
  await f.adapter.saveGithubToken({ githubMcpToken: 'unused' }, f); assert.equal(f.checks.tokenSaveConfirmed, true);
  const real = new HarkRegistrationAdapter({ run: {}, signal: new AbortController().signal, getContents() {} });
  real.api = async () => [
    { id: 'correct', type: 'api_key', scope: 'github.com', label: 'GitHub fine-grained token' },
    { id: 'wrong-scope', type: 'api_key', scope: 'api.github.com', label: 'GitHub fine-grained token' },
    { id: 'wrong-label', type: 'api_key', scope: 'github.com', label: 'Other token' },
    { id: 'wrong-type', type: 'password', scope: 'github.com', label: 'GitHub fine-grained token' }
  ];
  assert.deepEqual(await real.githubSecretIds(githubSecretRequest(secretHistory())), ['correct']);
});
test('a matching unsent legacy long prompt is replaced with the short type request before its first send', async () => {
  const f = adapterFixture({ secureDispatchConfirmed: false });
  const p = { githubMcpToken: 'private-fixture-token', githubTokenType: 'fine-grained', secureRequest: '请添加 GitHub MCP 并设置工具参数，旧版冗长请求。' };
  const expected = githubTokenRequest(p); let draft = p.secureRequest, sent = false, submitted = false, replacements = 0;
  f.adapter.secretHistory = async () => sent ? secretHistory({ answered: submitted }) : null;
  f.adapter.secureFrame = async () => ({});
  f.wc.debugger.sendCommand = async (_method, arg) => { if (arg.type === 'mouseReleased') { sent = true; draft = ''; f.adapter.requestDispatched = true; } };
  f.adapter.js = async (op, data) => {
    if (op === 'composer-state') return { empty: !draft, matching: draft === data.message, sent: sent && data.message === expected };
    if (op === 'composer-replace') { assert.equal(data.from, p.secureRequest); assert.equal(data.message, expected); draft = data.message; replacements++; return true; }
    if (op === 'composer-fill') return draft === expected;
    if (op === 'composer-send-target') return { x: 1, y: 1 };
    if (op === 'secure-fill') return true;
    if (op === 'secure-submit') { submitted = true; return true; }
    assert.fail('Unexpected operation ' + op);
  };
  await f.adapter.saveGithubToken(p, f);
  assert.equal(replacements, 1); assert.equal(f.checks.secureDispatchConfirmed, true); assert.equal(f.checks.tokenSaveConfirmed, true);
});
test('an absent legacy draft with unknown dispatch is preserved as uncertain instead of sending another request', async () => {
  const f = adapterFixture({ secureDispatchConfirmed: false });
  f.adapter.secretHistory = async () => null;
  f.adapter.js = async op => { assert.equal(op, 'composer-state'); return { empty: true, matching: false, sent: false }; };
  await assert.rejects(f.adapter.saveGithubToken({ githubMcpToken: 'unused', secureRequest: '旧 GitHub token 请求' }, f), error => error.code === 'secure_request_unknown');
});

test('automatic save responses must match the bound form, scope and conversation', async () => {
  const f = adapterFixture(); delete f.adapter.observeSecure;
  const binding = githubSecretRequest(secretHistory()); f.adapter.secretBinding = binding;
  f.adapter.submittingToken = true; f.adapter.submissionBinding = { ...binding, conversationId: 'original-chat' }; let confirmed = 0;
  f.adapter.confirmToken = () => { confirmed++; };
  f.wc.debugger.sendCommand = async method => method === 'Network.getResponseBody' ? { body: '{"id":"saved"}' } : {};
  f.adapter.observeSecure(f.wc);
  async function post(id, body) {
    f.wc.debugger.emit('message', {}, 'Network.requestWillBeSent', { requestId: id, request: { url: 'https://hark.com/api/secrets', method: 'POST', postData: JSON.stringify(body) } });
    f.wc.debugger.emit('message', {}, 'Network.responseReceived', { requestId: id, response: { status: 200 } });
    f.wc.debugger.emit('message', {}, 'Network.loadingFinished', { requestId: id });
    await new Promise(resolve => setImmediate(resolve));
  }
  const body = { type: 'api_key', scope: 'github.com', label: binding.title, conversationId: 'original-chat' };
  await post('wrong-scope', { ...body, scope: 'api.github.com' });
  await post('wrong-conversation', { ...body, conversationId: 'other-chat' });
  await post('wrong-label', { ...body, label: 'Other token' });
  assert.equal(confirmed, 0);
  await post('correct', body); assert.equal(confirmed, 1); assert.equal(f.adapter.secureSaved, true);
  await f.adapter.dispose();
});
