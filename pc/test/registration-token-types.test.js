'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTemplate, publicTemplate, githubTokenType, githubTokenRequest, DEFAULT_REQUEST, RegistrationStore } = require('../registration-core');

const template = () => ({ name: '令牌测试', emailPattern: 'hark{seq}@example.com', nicknamePattern: '测试{seq}', nextSeq: 1,
  birthday: '1995-03-20', password: 'QA-private-password', githubMcpEnabled: true, githubMcpToken: 'github_pat_QA_PRIVATE',
  mailProvider: 'gmail', mailUser: 'inbox@gmail.com', mailPassword: 'QA-private-mail', avatar: 'data:image/png;base64,QA' });

test('new templates default to fine-grained and token type remains an explicit choice', () => {
  assert.equal(githubTokenType(), 'fine-grained');
  assert.equal(validateTemplate({ ...template(), githubMcpToken: 'legacy-QA-private' }, { avatar: template().avatar }).githubTokenType, 'fine-grained');
  const fine = validateTemplate({ githubTokenType: 'fine-grained', githubMcpToken: 'ghp_QA_PRIVATE' }, template());
  const classic = validateTemplate({ githubTokenType: 'classic', githubMcpToken: 'github_pat_QA_PRIVATE' }, template());
  assert.equal(fine.githubTokenType, 'fine-grained'); assert.equal(classic.githubTokenType, 'classic');
  assert.equal(fine.githubMcpToken, 'ghp_QA_PRIVATE'); assert.equal(classic.githubMcpToken, 'github_pat_QA_PRIVATE');
  assert.throws(() => validateTemplate({ githubTokenType: 'oauth' }, template()), /令牌类型/);
});

test('legacy templates infer token type without replacing the saved token', () => {
  for (const [value, expected] of [['github_pat_QA_PRIVATE', 'fine-grained'], ['ghp_QA_PRIVATE', 'classic'], ['legacy-QA-private', 'classic']]) {
    const previous = { ...template(), githubMcpToken: value };
    const result = validateTemplate({}, previous);
    assert.equal(result.githubTokenType, expected); assert.equal(result.githubMcpToken, value);
    assert.equal(publicTemplate('legacy', previous).githubTokenType, expected);
  }
});

test('short requests describe only the selected token, replacing old MCP protocol instructions', () => {
  assert.equal(DEFAULT_REQUEST, '请用安全表单帮我保存一个 GitHub token。');
  for (const type of ['fine-grained', 'classic']) {
    const previous = { ...template(), secureRequest: '请调用 request_secret，以 Bearer 认证，再 mcp_servers add 连接 https://api.githubcopilot.com/mcp/' };
    const result = validateTemplate({ githubTokenType: type }, previous);
    const expected = githubTokenRequest({ githubTokenType: type });
    assert.equal(result.secureRequest, expected); if (type === 'classic') assert.ok(expected.length < 90);
    else assert.ok(expected.includes('api.github.com') && expected.includes('github-pat') && expected.includes('/user'));
    assert.ok(expected.includes(type)); assert.ok(!/request_secret|Bearer|mcp_servers|api\.githubcopilot/.test(expected));
    assert.equal(publicTemplate('old', { ...previous, githubTokenType: type }).secureRequest, expected);
  }
});

test('editing only token type preserves encrypted credentials and an existing run snapshot', () => {
  const files = {};
  const store = new RegistrationStore({ read: (k, d) => files[k] ? structuredClone(files[k]) : d,
    write: (k, v) => { files[k] = structuredClone(v); }, encryptionAvailable: () => true,
    encrypt: s => Buffer.from(s).toString('base64'), decrypt: s => Buffer.from(s, 'base64').toString() });
  const id = store.saveTemplate({ ...template(), githubTokenType: 'fine-grained' }, template().avatar);
  const run = store.reserve(id, 'qa-account');
  store.saveTemplate({ id, githubTokenType: 'classic', githubMcpToken: '' });
  const saved = store.open('template:' + id), snapshot = store.open('run:' + run.id);
  assert.equal(saved.githubTokenType, 'classic'); assert.equal(saved.githubMcpToken, template().githubMcpToken);
  assert.equal(snapshot.githubTokenType, 'fine-grained'); assert.equal(snapshot.githubMcpToken, template().githubMcpToken);
  assert.equal(snapshot.password, saved.password); assert.equal(saved.nextSeq, 2);
  const view = JSON.stringify(store.templates());
  for (const secret of [template().githubMcpToken, template().password, template().mailPassword]) assert.ok(!view.includes(secret));
});

test('credentials are rejected in custom requests even though requests are normalized before saving', () => {
  for (const secret of [template().githubMcpToken, template().password, 'ghp_OTHER_PRIVATE']) {
    assert.throws(() => validateTemplate({ secureRequest: '请保存 ' + secret }, template()), /不能包含/);
  }
});

test('注册页预览和实际发送的 fine-grained 请求一字不差', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'registration.html'), 'utf8');
  const { githubTokenRequest } = require('../registration-core');
  assert.ok(html.includes(JSON.stringify(githubTokenRequest({ githubTokenType: 'fine-grained' }))));
});
