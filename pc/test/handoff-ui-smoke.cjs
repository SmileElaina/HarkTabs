// Hidden Electron renderer with mock IPC only: no real accounts, business windows, network, or dispatch.
'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-handoff-ui-'));
const output = path.resolve(__dirname, '../qa-output');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const preload = path.join(profile, 'preload.cjs');
fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('api',{send:(ch,value)=>ipcRenderer.send('qa-send',{ch,value}),invoke:(ch,value)=>ipcRenderer.invoke('qa-invoke',{ch,value}),on:(ch,cb)=>ipcRenderer.on(ch,(_e,state)=>cb(state))});`);
const malicious = '<img src=x onerror="globalThis.unexpectedScript=true">';
const fixture = {
  accounts: [{ id: 'a1', name: '主账号' }, { id: 'a2', name: '接班账号' }, { id: 'a3', name: '未登录账号' }],
  handoff: {
    accounts: [
      { id: 'a1', name: '主账号', ready: true, quota: { remainingPct: 54 }, conversations: [{ id: 'native-one', title: '已有项目会话' }] },
      { id: 'a2', name: '接班账号', ready: true, quota: { remainingPct: 88 }, conversations: [] },
      { id: 'a3', name: '未登录账号', ready: false, reason: '请先登录', conversations: [] }
    ],
    groups: [{ id: 'g1', name: '开发交接', memberIds: ['a1', 'a2', 'a3'], reservePct: 20, enabled: true }],
    windows: [
      { id: 'w1', title: '插件开发', groupId: 'g1', accountId: 'a1', state: 'running', projects: [
        { id: 'p1', title: '后端项目', conversationId: 'backend-chat', messages: Array.from({ length: 22 }, (_, n) => ({ role: n % 2 ? 'assistant' : 'user', text: n === 3 ? malicious : '保留的聊天记录 '+n+'\n细节与下一步任务', at: '2026-11-08T10:00:00Z' })) },
        { id: 'p2', title: '前端项目', conversationId: 'frontend-chat', messages: [{ role: 'assistant', content: '前端的独立聊天记录' }, { role: 'assistant', kind: 'summary', text: JSON.stringify({ready:true,summary:'前端已整理的交接说明',pendingOperations:[]}) }] }
      ], events: [{ type: 'checkpoint', at: '2026-11-08T10:00:00Z', message: '代码与待办已保存' }], handoffs: [{ at: '2026-11-08T09:00:00Z', fromAccountId: 'a2', toAccountId: 'a1', summary: '已验证后端基础流程' }] },
      { id: 'w2', title: '资料整理', groupId: 'g1', accountId: 'a1', state: 'running', projects: [{ id: 'p3', title: '资料项目', messages: [] }], events: [], handoffs: [] }
    ]
  }
};
const calls = [], errors = [], navigations = [];
let page, fixedPage, nextId = 0;
const copy = value => JSON.parse(JSON.stringify(value));
function broadcast() { for (const w of [page, fixedPage]) if (w && !w.isDestroyed()) w.webContents.send('state', copy(fixture)); }
ipcMain.on('qa-send', (event, request) => { if (request.ch === 'ready') event.sender.send('state', copy(fixture)); else navigations.push(copy(request)); });
ipcMain.handle('qa-invoke', (_event, request) => {
  assert.equal(request.ch, 'handoff');
  const p = request.value; calls.push(copy(p));
  const w = fixture.handoff.windows.find(w => w.id === p.windowId);
  let result = { ok: true };
  if (p.action === 'group-save') {
    const old = fixture.handoff.groups.find(g => g.id === p.id);
    if (old) Object.assign(old, p);
    else { const g = { ...p, id: 'g-new-'+(++nextId) }; fixture.handoff.groups.push(g); result.id = g.id; }
  } else if (p.action === 'group-delete') fixture.handoff.groups = fixture.handoff.groups.filter(g => g.id !== p.id);
  else if (p.action === 'window-create') {
    const id = 'w-new-'+(++nextId);
    fixture.handoff.windows.push({ ...p, id, state: 'running', projects: [{ id: 'default-'+id, title: '默认项目', messages: [] }], events: [], handoffs: [] });
    result.windowId = id;
  } else if (p.action === 'project-add') {
    const id = 'p-new-'+(++nextId); w.projects.push({ ...p, id, messages: [] }); result.projectId = id;
  } else if (p.action === 'send') w.projects.find(x => x.id === p.projectId).messages.push({ role: 'user', text: p.text, state: w.state === 'running' ? 'sent' : 'queued' });
  else if (p.action === 'handoff') w.state = 'summarizing';
  else if (p.action === 'pause') w.state = 'paused';
  else if (p.action === 'resume') w.state = 'running';
  broadcast();
  return result;
});
const resultFile = path.join(output, 'handoff-ui-result.json');
const timeout = setTimeout(() => finish({ ok: false, error: 'Handoff UI test timed out' }), 45000);
function finish(result) { clearTimeout(timeout); fs.writeFileSync(resultFile, JSON.stringify({ ...result, profile }, null, 2)); app.exit(result.ok ? 0 : 1); }
app.whenReady().then(async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label) { const end = Date.now()+4000; while (Date.now()<end) { if (await check()) return; await delay(30); } throw Error('Timed out: '+label); }
  try {
    page = new BrowserWindow({ show: false, width: 1280, height: 1000, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, offscreen: true } });
    page.webContents.on('console-message', (_e, level, text) => { if (level === 3 && !/ERR_FILE_NOT_FOUND/.test(text)) errors.push(text); });
    await page.loadFile(path.resolve(__dirname, '../handoff.html'));
    const run = code => page.webContents.executeJavaScript(code);
    await until(() => run(`document.querySelectorAll('[data-window-select]').length===2`), 'two windows sharing one account');
    assert.equal(await run(`document.querySelector('#windows').textContent.includes('主账号')`), true);
    await run(`document.querySelector('#tab-groups').click();document.querySelector('#new-group').click()`);
    assert.equal(await run(`document.querySelector('#reserve-pct').value`), '20');
    await run(`document.querySelector('#group-name').value='单个成员';document.querySelector('[name=member][value=a1]').checked=true;document.querySelector('#group-form').dispatchEvent(new Event('submit',{cancelable:true}))`);
    assert.equal(calls.filter(c => c.action === 'group-save').length, 0, 'reject a group with no successor');
    assert.equal(await run(`document.querySelector('#group-error').textContent.includes('至少两个')`), true);
    await run(`document.querySelector('#group-name').value=${JSON.stringify(malicious)};document.querySelector('[name=member][value=a2]').checked=true;document.querySelector('#group-form').requestSubmit()`);
    await until(() => run(`!document.querySelector('#group-dialog').open`), 'group save');
    const saved = calls.find(c => c.action === 'group-save');
    assert.deepEqual(saved.memberIds, ['a1', 'a2']); assert.equal(saved.reservePct, 20); assert.equal(saved.enabled, true);
    assert.equal(await run(`document.querySelector('#groups').textContent.includes(${JSON.stringify(malicious)})&&!document.querySelector('#groups img')&&!globalThis.unexpectedScript`), true, 'escape stored group names');
    await run(`document.querySelector('#tab-windows').click();document.querySelector('[data-window-select=w1]').click()`);
    assert.equal(await run(`document.querySelectorAll('#projects button').length`), 2);
    assert.equal(await run(`document.querySelector('#messages').textContent.includes(${JSON.stringify(malicious)})&&!document.querySelector('#messages img')`), true, 'chat text is plain and cannot execute markup');
    await run(`const composer=document.querySelector('#chat-text');composer.value='后端草稿';composer.dispatchEvent(new Event('input'));composer.focus();composer.setSelectionRange(2,4);document.querySelector('#messages').scrollTop=30;`);
    const scroll = await run(`document.querySelector('#messages').scrollTop`);
    fixture.handoff.windows[0].projects[0].messages.push({ role: 'assistant', text: '后台新增进度' }); broadcast();
    await until(() => run(`document.querySelector('#messages').textContent.includes('后台新增进度')`), 'live chat update');
    assert.deepEqual(await run(`({text:document.querySelector('#chat-text').value,focus:document.activeElement.id,start:document.querySelector('#chat-text').selectionStart,scroll:document.querySelector('#messages').scrollTop})`), { text: '后端草稿', focus: 'chat-text', start: 2, scroll }, 'polling preserves draft, selection, focus and reading position');
    await run(`document.querySelector('[data-project-select=p2]').click();document.querySelector('#chat-text').value='前端草稿';document.querySelector('#chat-text').dispatchEvent(new Event('input'));document.querySelector('[data-project-select=p1]').click()`);
    assert.equal(await run(`document.querySelector('#chat-text').value`), '后端草稿', 'project drafts stay separate');
    await run(`document.querySelector('[data-project-select=p2]').click()`);
    assert.equal(await run(`document.querySelector('#messages').textContent.includes('前端已整理的交接说明')&&!document.querySelector('#messages').textContent.includes('pendingOperations')`),true,'internal summary JSON stays out of the main chat');
    await run(`document.querySelector('[data-project-select=p1]').click()`);
    assert.equal(await run(`document.querySelector('#history').textContent.includes('代码与待办已保存')&&document.querySelector('#history').textContent.includes('已验证后端基础流程')`), true);
    await run(`document.querySelector('#chat-form').requestSubmit()`);
    await until(() => run(`document.querySelector('#chat-text').value===''`), 'sent draft clears');
    assert.equal(calls.find(c => c.action === 'send').projectId, 'p1');
    await run(`document.querySelector('#handoff-now').click()`);
    await until(() => run(`document.querySelector('#window-status').textContent==='正在整理交接'`), 'handoff state');
    assert.equal(await run(`!document.querySelector('#chat-text').disabled&&!document.querySelector('#send-message').disabled`), true, 'accept follow-up messages during handoff');
    await run(`document.querySelector('#chat-text').value='交接补充要求';document.querySelector('#chat-form').requestSubmit()`);
    await until(() => run(`document.querySelector('#message').textContent.includes('已排队')`), 'queued handoff message');
    assert.equal(fixture.handoff.windows[0].projects[0].messages.at(-1).state, 'queued');
    await run(`document.querySelector('#pause-window').click()`);
    await until(() => run(`!document.querySelector('#resume-window').hidden`), 'pause');
    assert.equal(await run(`document.querySelector('#send-message').disabled&&!document.querySelector('#chat-text').disabled`), true, 'keep paused drafts editable');
    await run(`document.querySelector('#resume-window').click()`);
    await until(() => run(`document.querySelector('#window-status').textContent==='进行中'`), 'resume');
    await run(`document.querySelector('#add-project').click();document.querySelector('#project-mode').value='existing';document.querySelector('#project-mode').dispatchEvent(new Event('change'));document.querySelector('#project-conversation').value='native-one';document.querySelector('#project-conversation').dispatchEvent(new Event('change'));document.querySelector('#project-form').requestSubmit()`);
    await until(() => run(`!document.querySelector('#project-dialog').open`), 'bind existing conversation');
    const bound = calls.find(c => c.action === 'project-add');
    assert.equal(bound.conversationId, 'native-one'); assert.equal(bound.accountId, 'a1');
    assert.equal(await run(`document.querySelector('#project-title').textContent`), '已有项目会话');
    for (const [button, action] of [['open-native','native-open'],['open-window','window-open'],['open-bundle','bundle-open']]) {
      await run(`document.querySelector('#${button}').click()`); await until(() => calls.some(c => c.action === action), action); await until(() => run(`!document.querySelector('#${button}').disabled`), 'finished '+action);
      assert.equal(calls.find(c => c.action === action).windowId, 'w1');
    }
    await run(`document.querySelector('#back-overview').click();document.querySelector('#new-window').click()`);
    assert.equal(await run(`[...document.querySelector('#window-account').options].find(o=>o.value==='a1').disabled`), false, 'an account in two windows is still selectable');
    assert.equal(await run(`[...document.querySelector('#window-account').options].find(o=>o.value==='a3').disabled`), true);
    await run(`document.querySelector('#new-window-title').value='第三个独立任务';document.querySelector('#window-account').value='a1';document.querySelector('#window-form').requestSubmit()`);
    await until(() => run(`document.querySelector('#window-title').textContent==='第三个独立任务'`), 'create another task on the same account');
    assert.equal(fixture.handoff.windows.filter(w => w.accountId === 'a1').length, 3);
    fixedPage = new BrowserWindow({ show: false, width: 1100, height: 900, webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, offscreen: true } });
    await fixedPage.loadFile(path.resolve(__dirname, '../handoff.html'), { query: { windowId: 'w2' } });
    await until(() => fixedPage.webContents.executeJavaScript(`document.querySelector('#window-title').textContent==='资料整理'&&!document.querySelector('#detail').hidden`), 'dedicated window binds to requested task');
    assert.equal(await fixedPage.webContents.executeJavaScript(`document.querySelector('#overview').hidden`), true);
    assert.equal(await fixedPage.webContents.executeJavaScript(`document.querySelector('#tab-windows').parentElement.hidden&&document.querySelector('#new-window').hidden&&document.querySelector('#new-group').hidden&&document.querySelector('#open-window').hidden`),true,'dedicated task window hides global management and creation controls');
    await fixedPage.webContents.executeJavaScript(`document.querySelector('#back-overview').click()`);
    await until(()=>navigations.some(n=>n.ch==='show'&&n.value==='handoff'),'dedicated task returns to the main overview');
    assert.equal(await fixedPage.webContents.executeJavaScript(`!document.querySelector('#detail').hidden&&document.querySelector('#overview').hidden`),true,'dedicated task retains its own scoped view');
    await run(`document.querySelector('#back-overview').click();document.querySelector('[data-window-select=w1]').click();document.querySelector('[data-project-select=p1]').click()`);
    await delay(250);
    fs.writeFileSync(path.join(output, 'handoff.png'), (await page.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
    assert.deepEqual(errors, [], 'no renderer errors');
    finish({ ok: true, checks: ['default reserve and group validation', 'independent windows with shared account', 'separate projects and drafts', 'safe chat and names', 'live updates preserve focus and scroll', 'handoff follow-ups queue', 'pause and resume', 'bind native conversation', 'native and folder actions', 'dedicated task window'], calls: calls.length });
  } catch (error) { finish({ ok: false, error: error.stack || String(error), rendererErrors: errors }); }
});
