'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../hub-claude');

const cfg = (over = {}) => ({
  executors: {
    claude: {
      ...C.defaults(),
      enabled: true,
      host: '172.20.0.10',
      hostInfoFile: '\\\\HOST\\VM-Exchange\\vm-ssh-info.txt',
      user: 'vmuser',
      command: 'C:\\HarkTabsVM\\bin\\claude.cmd',
      ...over
    }
  }
});
const decodeRemote = cmd => {
  const m = /^powershell -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(cmd);
  assert.ok(m, '远端命令是 powershell -EncodedCommand，不带外层引号：' + cmd.slice(0, 80));
  return Buffer.from(m[1], 'base64').toString('utf16le');
};

test('配置检查：只能经 SSH 在 VM 里运行；地址、用户、参数里不许有危险字符', () => {
  assert.equal(C.settings(cfg()).host, '172.20.0.10');
  assert.throws(() => C.settings(cfg({ transport: 'local' })), /绝不在宿主机本地运行/);
  assert.throws(() => C.settings(cfg({ host: 'a b' })), /host/);
  assert.throws(() => C.settings(cfg({ user: 'x;rm' })), /user/);
  assert.throws(() => C.settings(cfg({ extraArgs: ['--x&calc'] })), /不允许的字符/);
  assert.throws(() => C.settings(cfg({ disallowedTools: ['Bash(%PATH%)'] })), /不允许的字符/);
  assert.throws(() => C.settings(cfg({ vmRunRoot: 'C:\\Program Files\\x' })), /vmRunRoot/);
  assert.throws(() => C.settings(cfg({ command: 'claude & calc' })), /command/);
  assert.throws(() => C.settings(cfg({ proxyEnv: 'x;y' })), /proxyEnv/);
});

test('VM 地址：配置优先；留空时从 vm-ssh-info.txt 取第一个可用 IPv4', () => {
  assert.equal(C.parseHostInfo('Host: DESKTOP\nIP 127.0.0.1\nIPv4 169.254.1.2\nIPv4 172.20.0.10\n'), '172.20.0.10');
  assert.equal(C.parseHostInfo('nothing'), '');
  const r = C.createClaudeRunner({ readFile: () => 'ip=172.30.1.5' });
  assert.equal(r.resolveHost(cfg({ host: '' })), '172.30.1.5');
  assert.equal(r.resolveHost(cfg()), '172.20.0.10');
  assert.throws(() => C.createClaudeRunner({ readFile: () => { throw Error('no'); } }).resolveHost(cfg({ host: '' })), /不知道 VM 地址/);
});

test('run.cmd：cd 到 W:\\<任务>，call claude -p stream-json --verbose，提示从文件进标准输入；续跑带 --resume', () => {
  const c = C.settings(cfg());
  const dir = 'C:\\HarkTabsVM\\hub-runs\\HT-20261120-01-r1-x';
  const cmd = C.buildRunCmd(c, { slug: 'balance-v1', dir, resumeSessionId: '0b1c2d3e-aaaa-bbbb-cccc-123456789012' });
  assert.match(cmd, /cd \/d W:\\balance-v1 \|\| exit \/b 90/);
  assert.match(cmd, /call C:\\HarkTabsVM\\bin\\claude\.cmd -p --output-format stream-json --verbose --resume 0b1c2d3e-aaaa-bbbb-cccc-123456789012 /);
  assert.match(C.buildRunCmd(C.settings(cfg({ command: 'claude' })), { slug: 'balance-v1', dir }), /call claude -p /, '也可以写 claude（在 PATH 里时）');
  assert.match(cmd, /--permission-mode acceptEdits --disallowedTools "Bash\(git add:\*\)" "Bash\(git commit:\*\)" "Bash\(git push:\*\)" "Bash\(git checkout:\*\)"/);
  for (const g of ['add', 'commit', 'push', 'checkout', 'switch', 'reset', 'stash', 'merge', 'rebase', 'branch', 'worktree', 'tag', 'clean']) assert.ok(cmd.includes(`"Bash(git ${g}:*)"`), g);
  assert.match(cmd, /< "C:\\HarkTabsVM\\hub-runs\\HT-20261120-01-r1-x\\prompt\.txt" > ".*\\out\.jsonl" 2> ".*\\err\.txt"/);
  assert.ok(/^[\x20-\x7e\r\n]*$/.test(cmd), 'run.cmd 只有 ASCII');
  assert.throws(() => C.buildRunCmd(c, { slug: 'x', dir, resumeSessionId: 'bad id' }), /会话 ID/);
  assert.throws(() => C.buildRunCmd(c, { slug: '../main', dir }), /短名/);
  const ps1 = C.buildRunPs1(c, { slug: 'balance-v1', dir });
  assert.match(ps1, /W:\\balance-v1\\\.git/);
  assert.match(ps1, /E_NO_WORKTREE/);
  assert.match(C.startScript(c, { runId: 'r1', dir }), /LogonType Interactive/);
  assert.match(C.startScript(c, { runId: 'r1', dir }), /Start-ScheduledTask/);
  assert.match(C.startScript(c, { runId: 'r1', dir }), /-WindowStyle Hidden/);
});

test('代理检查：远端只回答在不在，不输出值', () => {
  const s = C.proxyScript(C.settings(cfg()));
  assert.match(s, /\$j\.env\.HTTPS_PROXY/);
  assert.doesNotMatch(s, /Write-Output \$v|'\s*\+\s*\$v/);
  assert.match(s, /HUB-PROXY ok/);
});

test('stream-json：逐行解析，半行等下次；system init 取会话，result 取用量 / 费用 / 是否出错', () => {
  const p = C.emptyParse();
  const lines = [
    { type: 'system', subtype: 'init', session_id: '11111111-2222-3333-4444-555555555555', model: 'claude-sonnet-4-5' },
    { type: 'assistant', message: { id: 'msg_1', content: [] }, session_id: '11111111-2222-3333-4444-555555555555' },
    { type: 'result', subtype: 'success', is_error: false, result: '完成，已停写', total_cost_usd: 0.12, num_turns: 3, duration_ms: 5000,
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 }, session_id: '11111111-2222-3333-4444-555555555555' }
  ].map(x => JSON.stringify(x));
  const all = Buffer.from(lines.join('\n') + '\n', 'utf8');
  const cut = all.length - 20;
  const seen = [];
  const used1 = C.consume(p, all.subarray(0, cut), { onLine: l => seen.push(l) });
  assert.ok(used1 < cut && used1 > 0);
  assert.equal(p.result, null, '最后一行还没写完');
  const used2 = C.consume(p, all.subarray(used1), { onLine: l => seen.push(l) });
  assert.equal(used1 + used2, all.length);
  assert.equal(seen.length, 3);
  assert.equal(p.sessionId, '11111111-2222-3333-4444-555555555555');
  assert.equal(p.model, 'claude-sonnet-4-5');
  assert.equal(p.lastMessageId, 'msg_1');
  assert.deepEqual(p.result.usage, { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30 });
  assert.equal(p.result.costUsd, 0.12);
  assert.equal(C.consume(p, Buffer.from('not json\n')), 9);
  assert.equal(p.badLines, 1);
  assert.equal(C.outcomeOf({ parse: p, exit: '0' }).kind, 'ok');
});

test('限额识别：rate_limit_event、旧格式时间戳、「resets 3pm (时区)」、都没有时按估计等待', () => {
  const now = Date.UTC(2026, 10, 20, 13, 0); // 美东 08:00
  const p = C.emptyParse();
  C.applyEvent(p, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(now / 1000) + 7200, rateLimitType: 'five_hour' } });
  C.applyEvent(p, { type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm" });
  let r = C.detectLimit({ parse: p, now });
  assert.equal(r.limited, true); assert.equal(r.resetAt, now + 7200000); assert.equal(r.estimated, false);
  const old = C.emptyParse(); C.applyEvent(old, { type: 'result', is_error: true, result: `Claude AI usage limit reached|${now / 1000 + 3600}` });
  assert.equal(C.detectLimit({ parse: old, now }).resetAt, now + 3600000);
  const clock = C.emptyParse(); C.applyEvent(clock, { type: 'result', is_error: true, result: '5-hour limit reached ∙ resets 3pm (America/New_York)' });
  r = C.detectLimit({ parse: clock, now, timeZone: 'UTC' });
  assert.equal(r.resetAt, Date.UTC(2026, 10, 20, 20, 0), '美东 15:00 = UTC 20:00（11 月为 EST）');
  const vmZone = C.emptyParse(); C.applyEvent(vmZone, { type: 'result', is_error: true, result: "You've hit your limit · resets 7am" });
  assert.equal(C.detectLimit({ parse: vmZone, now, timeZone: 'America/New_York' }).resetAt, Date.UTC(2026, 10, 21, 12, 0), '已过 7am → 明天 7am 美东');
  const vague = C.emptyParse(); C.applyEvent(vague, { type: 'result', is_error: true, result: 'API Error: 429 rate_limit_error' });
  r = C.detectLimit({ parse: vague, now, fallbackWaitMin: 60 });
  assert.equal(r.limited, true); assert.equal(r.estimated, true); assert.equal(r.resetAt, now + 3600000);
  const fine = C.emptyParse(); C.applyEvent(fine, { type: 'result', is_error: false, result: '讨论了 rate limit 的实现' });
  assert.equal(C.detectLimit({ parse: fine, now }).limited, false, '成功的回合里提到 rate limit 不算');
  assert.equal(C.outcomeOf({ parse: clock, exit: '1', now }).kind, 'limited');
});

test('回合结果：出错、看不到 worktree、续不上会话', () => {
  const err = C.emptyParse(); C.applyEvent(err, { type: 'result', is_error: true, subtype: 'error_during_execution', result: 'boom' });
  assert.deepEqual(C.outcomeOf({ parse: err, exit: '1' }).kind, 'error');
  assert.match(C.outcomeOf({ parse: C.emptyParse(), exit: 'E_NO_WORKTREE' }).reason, /W:/);
  const gone = C.outcomeOf({ parse: C.emptyParse(), exit: '1', stderr: 'Error: No conversation found with session ID: abc' });
  assert.equal(gone.kind, 'error'); assert.equal(gone.resumeGone, true);
  assert.equal(C.outcomeOf({ parse: C.emptyParse(), exit: 'E_CANCELLED' }).kind, 'cancelled');
});

// 假 ssh：按远端脚本里的标记回答
function fakeSsh(handler) {
  const calls = [];
  const exec = async (file, args, opts = {}) => {
    const script = decodeRemote(args.at(-1));
    calls.push({ file, args, script, input: opts.input });
    return handler(script, opts, calls);
  };
  return { exec, calls };
}

const egressOut = obs => ({ code: 0, stdout: 'HUB-EGRESS ' + JSON.stringify({ r: 'ok', ip: '', country: '', ms: 1500, code: '0', ...obs }) + '\r\n', stderr: '' });
test('执行器：先查代理，缺了就拒绝运行；ssh 参数用密钥、BatchMode、专用 known_hosts、严格主机校验', async () => {
  const { exec, calls } = fakeSsh(script => /HUB-EGRESS/.test(script) ? egressOut({ r: 'missing-env' }) : { code: 0, stdout: '', stderr: '' });
  const r = C.createClaudeRunner({ exec, env: { USERPROFILE: 'C:\\Users\\me' } });
  await assert.rejects(r.start(cfg(), { task: { slug: 'a' }, runId: 'HT-20261120-01-r1-x', prompt: 'hi' }), /HTTPS_PROXY.*拒绝运行/);
  assert.equal(calls.length, 1);
  const a = calls[0].args;
  assert.equal(calls[0].file, 'ssh.exe');
  assert.deepEqual(a.slice(0, 2), ['-i', 'C:\\Users\\me\\.ssh\\harktabs_vm']);
  assert.ok(a.includes('UserKnownHostsFile=C:\\Users\\me\\.ssh\\known_hosts_harktabs_vm'));
  assert.ok(a.includes('BatchMode=yes')); assert.ok(a.includes('StrictHostKeyChecking=yes'));
  assert.ok(a.includes('vmuser@172.20.0.10'));
  await assert.rejects(C.createClaudeRunner({ exec }).start(cfg({ enabled: false }), { task: { slug: 'a' }, runId: 'r1', prompt: 'x' }), /没有启用/);
  const down = C.createClaudeRunner({ exec: async () => ({ code: 255, stdout: '', stderr: 'ssh: connect to host 172.20.0.10 port 22: Connection timed out' }) });
  await assert.rejects(down.start(cfg(), { task: { slug: 'a' }, runId: 'r1', prompt: 'x' }), /连不上 VM.*timed out.*拒绝运行/);
  // 关掉出口 IP 检查时仍按老办法只查代理变量在不在
  const old = fakeSsh(script => ({ code: 0, stdout: /HUB-PROXY/.test(script) ? 'HUB-PROXY missing-env\r\n' : '', stderr: '' }));
  await assert.rejects(C.createClaudeRunner({ exec: old.exec }).start(cfg({ egressCheck: false }), { task: { slug: 'a' }, runId: 'r1', prompt: 'x' }), /HTTPS_PROXY.*拒绝运行/);
});

test('执行器：标准输入传文件并触发计划任务；标准输入没传到时改为分块上传', async () => {
  let stdinWorks = true;
  const { exec, calls } = fakeSsh((script, opts) => {
    if (/HUB-EGRESS/.test(script)) return egressOut({ ip: '203.0.113.7', country: 'US' });
    if (/HUB-UP/.test(script)) return { code: 0, stdout: 'HUB-UP ok\n', stderr: '' };
    if (/ReadToEnd/.test(script)) return { code: 0, stdout: stdinWorks && opts.input ? 'HUB-START ok\n' : 'HUB-START no-input\n', stderr: '' };
    if (/HUB-START/.test(script)) return { code: 0, stdout: 'HUB-START ok\n', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  });
  const r = C.createClaudeRunner({ exec, now: () => 1000 });
  const ok = cfg({ expectedEgressIps: ['203.0.113.7'] });
  const run = await r.start(ok, { task: { slug: 'feat-a' }, runId: 'HT-20261120-01-r1-x', prompt: '实现功能改动' });
  assert.equal(run.status, 'starting'); assert.equal(run.via, 'stdin');
  assert.equal(run.vmDir, 'C:\\HarkTabsVM\\hub-runs\\HT-20261120-01-r1-x');
  const body = JSON.parse(calls[1].input);
  const prompt = Buffer.from(body['prompt.txt'], 'base64').toString('utf8');
  assert.match(prompt, /^实现功能改动/); assert.match(prompt, /不要运行 git commit/);
  assert.match(Buffer.from(body['run.cmd'], 'base64').toString('ascii'), /cd \/d W:\\feat-a/);
  stdinWorks = false; calls.length = 0;
  const big = 'x'.repeat(15000);
  const run2 = await r.start(ok, { task: { slug: 'feat-a' }, runId: 'HT-20261120-01-r2-x', prompt: big });
  assert.equal(run2.via, 'chunks');
  const ups = calls.filter(c => /HUB-UP/.test(c.script));
  assert.ok(ups.length >= 4, '提示分成多块，另有 run.ps1 / run.cmd');
  for (const u of ups) assert.ok(u.args.at(-1).length < 32000, '每条命令都在 Windows 命令行长度以内');
  assert.match(calls.at(-1).script, /HUB-START missing-file/);
  await assert.rejects(r.start(ok, { task: { slug: 'feat-a' }, runId: 'r3', prompt: 'y'.repeat(C.MAX_PROMPT + 1) }), /太长/);
});

test('执行器：按偏移增量读取，读完且有 exit.txt 才算结束；计划任务迟迟不启动按出错处理', async () => {
  const out = Buffer.from([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { output_tokens: 5 } })].join('\n') + '\n');
  let exit = null, started = true;
  const { exec } = fakeSsh(script => {
    const o = Number(/\$o = \[long\](\d+)/.exec(script)[1]), max = Number(/\$max = (\d+)/.exec(script)[1]);
    const data = out.subarray(o, o + max);
    return { code: 0, stdout: 'HUB-POLL ' + JSON.stringify({ started, exit, size: out.length, data: data.toString('base64'), err: '', task: 'Running' }) + '\n', stderr: '' };
  });
  let clock = 0;
  const r = C.createClaudeRunner({ exec, now: () => clock });
  let run = { runId: 'HT-20261120-01-r1-x', vmDir: 'C:\\HarkTabsVM\\hub-runs\\HT-20261120-01-r1-x', status: 'starting', startedAt: 0, offset: 0 };
  const lines = [];
  let p = await r.poll(cfg(), run, { onLine: l => lines.push(l), maxBytes: 120 });
  assert.equal(p.outcome, undefined); assert.equal(p.run.status, 'running');
  assert.ok(p.more, '还有没读完的');
  run = p.run;
  for (let i = 0; i < 20 && run.offset < out.length; i++) { p = await r.poll(cfg(), run, { onLine: l => lines.push(l), maxBytes: 120 }); run = p.run; }
  assert.equal(run.offset, out.length);
  assert.equal(p.outcome, undefined, '没有 exit.txt 还不算结束');
  exit = '0';
  p = await r.poll(cfg(), run, { onLine: l => lines.push(l) });
  assert.equal(p.outcome.kind, 'ok'); assert.equal(p.run.status, 'done');
  assert.equal(p.run.parse.sessionId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(lines.length, 2);
  // 一整块没有换行：跳过记坏行，偏移照样前进
  const huge = C.createClaudeRunner({ exec: fakeSsh(() => ({ code: 0, stdout: 'HUB-POLL ' + JSON.stringify({ started: true, exit: null, size: 500, data: Buffer.alloc(100, 97).toString('base64') }) + '\n' })).exec });
  const h = await huge.poll(cfg(), { ...run, offset: 0 }, { maxBytes: 100 });
  assert.equal(h.run.offset, 100); assert.equal(h.run.parse.badLines, 1);
  started = false; exit = null; clock = 10 * 60000;
  const stuck = await r.poll(cfg(), { ...run, status: 'starting', offset: out.length, startedAt: 0 });
  assert.equal(stuck.outcome.kind, 'error'); assert.match(stuck.outcome.reason, /保持登录/);
  const bad = C.createClaudeRunner({ exec: async () => ({ code: 255, stdout: '', stderr: 'timeout' }), now: () => 5 });
  const kept = await bad.poll(cfg(), run);
  assert.equal(kept.outcome, undefined); assert.match(kept.run.lastError, /连不上 VM/);
});

test('限额识别按 Claude Code 文档校准：rejected 但 overage 接上了不算；allowed_warning 只是提醒；合成 assistant 的 error=rate_limit；带日期的「resets Sep 18, 7pm (时区)」；回合成功不算', () => {
  const now = Date.UTC(2026, 10, 20, 13, 0);
  const sec = Math.floor(now / 1000) + 7200;
  const over = C.emptyParse();
  C.applyEvent(over, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: sec, rateLimitType: 'five_hour', overageStatus: 'allowed', isUsingOverage: true } });
  assert.equal(over.rateLimitBlock, null, 'overage 接上了：不算被挡');
  C.applyEvent(over, { type: 'result', is_error: true, result: 'boom' });
  assert.equal(C.detectLimit({ parse: over, now }).limited, false);
  const warn = C.emptyParse();
  C.applyEvent(warn, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', resetsAt: sec, rateLimitType: 'five_hour', utilization: 0.94 } });
  assert.equal(warn.rateLimitBlock, null); assert.deepEqual(warn.window5h, { utilization: 0.94, resetAt: sec * 1000 });
  const uni = C.emptyParse();
  C.applyEvent(uni, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', unifiedWindows: { five_hour: { utilization: 0.3, resetsAt: sec }, seven_day: { utilization: 0.8, resetsAt: sec + 1 } } } });
  assert.deepEqual(uni.window5h, { utilization: 0.3, resetAt: sec * 1000 }, 'unifiedWindows.five_hour 优先');
  // 被挡住后又成功（例如之后的调用没再被挡）：回合成功就不算撞限额
  const ok = C.emptyParse();
  C.applyEvent(ok, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: sec, overageStatus: 'rejected', isUsingOverage: false } });
  assert.ok(ok.rateLimitBlock);
  C.applyEvent(ok, { type: 'result', subtype: 'success', is_error: false, result: 'done' });
  assert.equal(C.detectLimit({ parse: ok, now }).limited, false);
  // 合成 assistant（model <synthetic>，error 类别 rate_limit）+ result is_error
  const syn = C.emptyParse();
  C.applyEvent(syn, { type: 'assistant', error: 'rate_limit', message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets Nov 22, 7pm (Asia/Taipei)" }] } });
  C.applyEvent(syn, { type: 'result', subtype: 'success', is_error: true, result: '' });
  const r = C.detectLimit({ parse: syn, now });
  assert.equal(r.limited, true); assert.equal(r.estimated, false);
  assert.equal(r.resetAt, Date.UTC(2026, 10, 22, 11, 0), '台北 11/22 19:00 = UTC 11:00');
  // result.errors[] 里的文字也算
  const errs = C.emptyParse();
  C.applyEvent(errs, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic] x', '5-hour limit reached ∙ resets 3pm (America/New_York)'] });
  assert.equal(C.detectLimit({ parse: errs, now }).resetAt, Date.UTC(2026, 10, 20, 20, 0));
  assert.equal(C.parseResetClock('resets Foo 3, 7pm', { now }), 0);
  assert.equal(C.parseResetClock('resets Sep 18, 7pm (Asia/Taipei)', { now }), Date.UTC(2027, 8, 18, 11, 0), '已过的日期按明年');
});

test('出口 IP 检查：远端经 settings.json 的代理请求回显服务，只回传 IP / 国家；不输出代理值；关掉代理要求时直连', () => {
  const s = C.egressScript(C.settings(cfg()));
  assert.match(s, /\$j\.env\.HTTPS_PROXY/);
  assert.match(s, /@\('-x', \$px\.Trim\(\)\)/);
  assert.match(s, /'https:\/\/ipinfo\.io\/json'/);
  assert.match(s, /-m 6 --connect-timeout 5/);
  assert.doesNotMatch(s, /'HUB-EGRESS ' \+ \$px|\$r\.\w+ = \$px/, '代理值不进回传');
  assert.doesNotMatch(s, /--noproxy/, '要求代理时绝不直连');
  const d = C.egressScript(C.settings(cfg({ requireProxy: false, egressCheckUrl: 'https://api.ipify.org', egressTimeoutSec: 99 })));
  assert.match(d, /--noproxy/); assert.doesNotMatch(d, /settings\.json/);
  assert.match(d, /'https:\/\/api\.ipify\.org'/); assert.match(d, /-m 20 /, '超时上限 20 秒');
  assert.throws(() => C.settings(cfg({ egressCheckUrl: 'http://ipinfo.io/json' })), /egressCheckUrl/);
  assert.throws(() => C.settings(cfg({ egressCheckUrl: "https://x.io/'; calc" })), /egressCheckUrl/);
  assert.throws(() => C.settings(cfg({ expectedEgressIps: ['1.2.3'] })), /expectedEgressIps/);
  assert.throws(() => C.settings(cfg({ expectedEgressIps: '1.2.3.4' })), /expectedEgressIps/);
  assert.deepEqual(C.settings(cfg({ expectedEgressIps: [' 2001:DB8::1 ', '1.2.3.4'] })).expectedEgressIps, ['2001:db8::1', '1.2.3.4']);
});

test('出口 IP 判定：在列表才放行；不在列表 / 列表为空 / 代理不通 / 回答里没有 IP 都不运行', () => {
  const c = C.settings(cfg({ expectedEgressIps: ['203.0.113.7'] }));
  assert.equal(C.egressVerdict(c, { r: 'ok', ip: '203.0.113.7', country: 'US' }).status, 'allowed');
  const un = C.egressVerdict(c, { r: 'ok', ip: '198.51.100.9', country: 'CN' });
  assert.equal(un.status, 'unlisted'); assert.match(un.reason, /198\.51\.100\.9（CN）.*拒绝运行/);
  const empty = C.egressVerdict(C.settings(cfg()), { r: 'ok', ip: '203.0.113.7', country: 'US' });
  assert.equal(empty.status, 'empty'); assert.match(empty.reason, /空的.*203\.0\.113\.7.*不运行/);
  const down = C.egressVerdict(c, { r: 'fetch-failed', code: '7' });
  assert.equal(down.status, 'failed'); assert.match(down.reason, /代理.*退出码 7.*不回落直连/);
  assert.match(C.egressVerdict(c, { r: 'missing-file' }).reason, /settings\.json/);
  assert.equal(C.egressVerdict(c, { r: 'ok', ip: '<script>' }).status, 'failed');
  assert.equal(C.egressVerdict(c, { r: 'ok', ip: '203.0.113.7', country: '<b>US</b>' }).country, 'bUSb', '国家只留安全字符');
});

test('执行器：出口 IP 不在列表 / 列表为空 / 代理不通都不启动；确认前查过且 2 分钟内不再查', async () => {
  let obs = { ip: '198.51.100.9', country: 'CN' };
  const { exec, calls } = fakeSsh(script => {
    if (/HUB-EGRESS/.test(script)) return egressOut(obs);
    if (/HUB-START/.test(script)) return { code: 0, stdout: 'HUB-START ok\n', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  });
  let clock = 1_000_000;
  const r = C.createClaudeRunner({ exec, now: () => clock });
  const ok = cfg({ expectedEgressIps: ['203.0.113.7'] });
  const task = { slug: 'feat-a' };
  await assert.rejects(r.start(ok, { task, runId: 'r1', prompt: 'x' }), /198\.51\.100\.9.*不在允许列表/);
  await assert.rejects(r.start(cfg(), { task, runId: 'r1', prompt: 'x' }), /空的/);
  obs = { r: 'fetch-failed', code: '7' };
  await assert.rejects(r.start(ok, { task, runId: 'r1', prompt: 'x' }), /不回落直连/);
  assert.equal(calls.filter(c => /HUB-START/.test(c.script)).length, 0, '一次都没有启动');
  const e = await r.checkEgress(ok);
  assert.equal(e.status, 'failed');
  obs = { ip: '203.0.113.7', country: 'US' };
  const pre = await r.checkEgress(ok);
  assert.equal(pre.status, 'allowed'); assert.equal(pre.ip, '203.0.113.7'); assert.equal(pre.country, 'US');
  calls.length = 0;
  await r.start(ok, { task, runId: 'r2', prompt: 'x', egress: pre });
  assert.deepEqual(calls.map(c => /HUB-EGRESS/.test(c.script) ? 'egress' : 'start'), ['start'], '刚查过就不再查');
  clock += 3 * 60000; calls.length = 0;
  await r.start(ok, { task, runId: 'r3', prompt: 'x', egress: pre });
  assert.deepEqual(calls.map(c => /HUB-EGRESS/.test(c.script) ? 'egress' : 'start'), ['egress', 'start'], '超过 2 分钟再查一次');
  // 查过之后允许列表改了：按现在的列表重新判
  await assert.rejects(r.start(cfg({ expectedEgressIps: ['192.0.2.1'] }), { task, runId: 'r4', prompt: 'x', egress: { ...pre, at: clock } }), /不在允许列表/);
  const off = await r.checkEgress(cfg({ egressCheck: false }));
  assert.equal(off.status, 'off');
});
