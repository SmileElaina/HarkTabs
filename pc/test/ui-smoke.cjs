// Runs the real Electron app against an isolated temporary profile. No real Hark messages.
const { app, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-brain-qa-'));
const output = path.resolve(__dirname, '..', 'qa-output');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ accounts: [
  { id:'a1',name:'项目主控',groupId:'gdev' },
  { id:'a2',name:'前端工作',groupId:'gother' },
  { id:'a3',name:'代码审阅',groupId:'gdev' },
  { id:'a4',name:'资料检索',groupId:'gother' },
  { id:'a5',name:'独立空间' }
], groups:[{id:'gdev',name:'常用'},{id:'gother',name:'其他'}], brain:{schemaVersion:3,enabled:false,teams:[{id:'tdev',name:'开发协作',enabled:true,memberIds:['a1','a2','a3'],masterIds:['a1']},{id:'tarchive',name:'资料协作',enabled:false,memberIds:['a4'],masterIds:['a4']}]}, notifyTasks:false, quotaEveryMin:60 }));
require(process.env.HARKTABS_QA_APP || '../main');
let failed = false;
const timer = setTimeout(() => { fs.writeFileSync(path.join(output,'ui-result.json'),JSON.stringify({ok:false,error:'timeout'})); app.exit(1); },60000);
app.whenReady().then(async () => {
  const delay = ms => new Promise(r=>setTimeout(r,ms));
  async function waitFor(check, label) {
    // A fresh Windows runner may need more than five seconds to paint and
    // deliver the initial account state. Keep the actual UI assertions intact.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(50);
    }
    throw Error('Timed out waiting for ' + label);
  }
  async function waitPage(matches, condition, label) {
    let page;
    await waitFor(async () => {
      page = webContents.getAllWebContents().find(w => matches(w.getURL()));
      return page && !page.isLoading() && await page.executeJavaScript(condition);
    }, label);
    return page;
  }
  const persistedConfig = () => JSON.parse(fs.readFileSync(path.join(profile, 'config.json'), 'utf8'));
  try {
    const dashboard = await waitPage(url => url.endsWith('/dashboard.html'), `document.querySelectorAll('.acc').length===5&&document.querySelector('#group-filter')?.options.length===4`, 'dashboard account rows and group filter');
    const run = code => dashboard.executeJavaScript(code);
    const baseline=await run(`({rows:document.querySelectorAll('.acc').length,groups:document.querySelector('#group-filter').options.length,labels:[...document.querySelectorAll('.assignment')].map(x=>x.textContent),hasOldRoles:!!document.querySelector('#role-filter,#default-role,#batch-role')})`);
    if(baseline.rows!==5||baseline.groups!==4||baseline.hasOldRoles||baseline.labels.filter(x=>x==='主控').length!==1||baseline.labels.filter(x=>x==='工作').length!==2||baseline.labels.filter(x=>x==='独立').length!==2)throw Error('Group assignment rendering failed: '+JSON.stringify(baseline));
    await run(`document.querySelector('#group-filter').value='gdev';document.querySelector('#group-filter').dispatchEvent(new Event('change'));document.querySelector('#selall').click();`);
    const filtered=await run(`({rows:document.querySelectorAll('.acc').length,selected:document.querySelectorAll('.sel[data-s]:checked').length})`);
    if(filtered.rows!==2||filtered.selected!==2)throw Error('Group filter/select-all failed');
    await run(`document.querySelector('[data-b="pin"]').click();`);
    await waitFor(() => persistedConfig().accounts.filter(a=>a.pinned).length===2, 'batch pin settings to save');
    if(JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8')).accounts.filter(a=>a.pinned).length!==2)throw Error('Normal account batch actions failed');
    await run(`document.querySelector('#group-filter').value='gother';document.querySelector('#group-filter').dispatchEvent(new Event('change'));document.querySelector('#selall').click();document.querySelector('#batch-group').value='';document.querySelector('[data-b="group-move"]').click();`);
    await waitFor(async () => !persistedConfig().accounts.find(a=>a.id==='a2').groupId&&!persistedConfig().accounts.find(a=>a.id==='a4').groupId&&await run(`document.querySelectorAll('.acc').length===0`), 'batch group move to save and refresh');
    const afterMove=persistedConfig();
    if(afterMove.accounts.find(a=>a.id==='a2').groupId||afterMove.accounts.find(a=>a.id==='a4').groupId)throw Error('Batch move to ungrouped failed');
    if(!afterMove.brain.teams.find(t=>t.id==='tdev').memberIds.includes('a2')||!require('../brain-policy').canCall({...afterMove,brain:{...afterMove.brain,enabled:true}},'a1','a2'))throw Error('Moving display groups changed collaboration membership or permission');
    await run(`document.querySelector('#group-filter').value='';document.querySelector('#group-filter').dispatchEvent(new Event('change'));document.querySelector('#assignment-filter').value='master';document.querySelector('#assignment-filter').dispatchEvent(new Event('change'));`);
    if(await run(`document.querySelectorAll('.acc').length`)!==1)throw Error('Master account filter failed');
    await run(`document.querySelector('#assignment-filter').value='';document.querySelector('#assignment-filter').dispatchEvent(new Event('change'));`);
    await run(`api.send('show','brain')`);
    if(!await run(`document.querySelector('#acc-a2 .assignment')?.textContent==='工作'`))throw Error('Moved account lost its independent collaboration assignment');
    const brain = await waitPage(url => url.endsWith('/brain.html'), `!document.hidden&&document.querySelectorAll('#readiness .account').length===3&&document.querySelector('#health')?.textContent.includes('已关闭')`, 'collaboration page account readiness');
    const status=await brain.executeJavaScript(`({text:document.querySelector('#health').textContent,accounts:document.querySelectorAll('#readiness .account').length,hasManualTaskForm:!!document.querySelector('textarea'),hasDuplicateConnectionForm:!!document.querySelector('#public,#account,#create'),mcpLink:document.querySelector('#mcp-manage').textContent})`);
    if(!status.text.includes('已关闭')||status.accounts!==3||status.hasManualTaskForm||status.hasDuplicateConnectionForm||!status.mcpLink.includes('多代理协作'))throw Error('Collaboration task page did not isolate accounts or centralize connection setup');
    const rejected=await brain.executeJavaScript(`api.invoke('brain-connect',{accountId:'a5',conversationId:'x'})`);
    if(rejected.ok)throw Error('Independent account received a collaboration credential');
    const connected=await brain.executeJavaScript(`api.invoke('brain-connect',{accountId:'a1',conversationId:'source'})`);
    if(!connected.ok)throw Error('Credential creation failed');
    const revoked=await brain.executeJavaScript(`api.invoke('brain-revoke',${JSON.stringify(connected.id)})`);
    if(!revoked.ok)throw Error('Credential revocation failed');
    await brain.executeJavaScript(`document.querySelector('#timeout').value='25';document.querySelector('#timeout').dispatchEvent(new Event('input'));document.querySelector('#save').click();document.querySelector('#help').click();`);
    await waitFor(async () => persistedConfig().brain.timeoutMin===25&&await brain.executeJavaScript(`document.querySelector('#guide')?.open&&document.querySelector('#timeout')?.value==='25'`), 'collaboration task settings to save and help to open');
    if(!await brain.executeJavaScript(`document.querySelector('#guide').open&&document.querySelector('#timeout').value==='25'`))throw Error('Collaboration task settings/help unavailable');
    if(JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8')).brain.timeoutMin!==25)throw Error('Collaboration task settings did not persist');
    await brain.executeJavaScript(`document.querySelector('#guide-close').click()`);
    await brain.executeJavaScript(`api.send('show','dashboard')`);
    await waitFor(() => dashboard.executeJavaScript(`!document.hidden`), 'dashboard to become visible');
    fs.writeFileSync(path.join(output,'dashboard.png'),(await dashboard.capturePage()).toPNG());
    await brain.executeJavaScript(`api.send('show','brain')`);
    await waitFor(() => brain.executeJavaScript(`!document.hidden`), 'collaboration page to become visible');
    fs.writeFileSync(path.join(output,'brain.png'),(await brain.capturePage()).toPNG());
    const config=JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8'));
    if(config.brain.teams.find(t=>t.id==='tdev').masterIds.join(',')!=='a1')throw Error('Collaboration team master settings changed unexpectedly');
    await brain.executeJavaScript(`api.send('add')`);
    await waitFor(() => persistedConfig().accounts.length===6, 'new independent account to save');
    const added=JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8')).accounts.at(-1);
    if(persistedConfig().brain.teams.some(t=>t.memberIds.includes(added.id)))throw Error('New account joined a collaboration team automatically');
    await brain.executeJavaScript(`api.send('show','local')`);
    const local = await waitPage(url => url.endsWith('/local.html'), `!document.hidden&&document.querySelector('#protocol')?.options.length===3&&[...document.querySelector('#master').options].some(o=>o.value==='a1')`, 'local dispatch configuration and master account');
    const localUi=await local.executeJavaScript(`({protocols:[...document.querySelector('#protocol').options].map(o=>o.value),selectedTargets:document.querySelector('#targets').selectedOptions.length})`);
    if(localUi.protocols.length!==3||localUi.selectedTargets!==0)throw Error('Local protocol/scope controls invalid');
    const saved=await local.executeJavaScript(`api.invoke('local-profile-save',{name:'QA Cheap',protocol:'anthropic-messages',baseUrl:'https://proxy.example.test/v1',model:'qa-cheap',apiKey:'qa-secret-never-echo',maxOutputTokens:512,retries:0,timeoutSec:30})`);
    if(!saved.ok)throw Error('Encrypted model profile save failed: '+saved.msg);
    const persisted=JSON.parse(fs.readFileSync(path.join(profile,'config.json'),'utf8'));
    if(JSON.stringify(persisted).includes('qa-secret-never-echo'))throw Error('API key leaked into config');
    const keyStore=fs.readFileSync(path.join(profile,'model-secrets.json'),'utf8');
    if(keyStore.includes('qa-secret-never-echo'))throw Error('API key persisted in plaintext');
    const badOrigin=await local.executeJavaScript(`api.invoke('local-profile-save',{id:${JSON.stringify(saved.id)},protocol:'anthropic-messages',baseUrl:'https://other.example.test/v1',model:'qa-cheap'})`);
    if(badOrigin.ok)throw Error('Old key silently reused for different endpoint');
    await waitFor(() => local.executeJavaScript(`[...document.querySelector('#profiles').options].some(o=>o.value===${JSON.stringify(saved.id)})`), 'saved model profile to appear');
    fs.writeFileSync(path.join(output,'local.png'),(await local.capturePage()).toPNG());
    await local.executeJavaScript(`document.querySelector('.help').click()`);
    if(!await local.executeJavaScript(`document.querySelector('#guide').open`))throw Error('Control help missing');
    await local.executeJavaScript(`document.querySelector('#guide').close();api.send('show','agent')`);
    // 「本地 Agent」现在是 sessions.html（直接接 Codex / Antigravity / ZCode）；CI 上没有这三家，只验页面能打开、控件齐全、读不到时有提示
    const sessionsPage = await waitPage(url => url.endsWith('/sessions.html'), `!document.hidden&&!!document.querySelector('#tabs')&&!!document.querySelector('#gear')&&!!document.querySelector('#input')`, 'local Agent sessions page');
    await waitFor(() => sessionsPage.executeJavaScript(`!!document.querySelector('#list .hint')`), 'sessions list to show a status');
    fs.writeFileSync(path.join(output,'sessions.png'),(await sessionsPage.capturePage()).toPNG());
    // 项目树等交互在「本地调度」页（agent.html?mode=control）上验
    await sessionsPage.executeJavaScript(`api.send('show','dispatch')`);
    const agentPage = await waitPage(url => url.includes('/agent.html?mode=control'), `!document.hidden&&!!document.querySelector('#project-add')`, 'local dispatch page');
    const sidebarPage=webContents.getAllWebContents().find(w=>w.getURL().endsWith('/sidebar.html'));
    if(!await sidebarPage.executeJavaScript(`!!document.querySelector('#nav-mcp svg')&&!document.querySelector('#more-list #nav-mcp')&&!document.querySelector('#more-list #nav-agent')&&document.querySelector('#nav-mcp').nextElementSibling?.id==='nav-agent'&&!!document.querySelector('#more-list #nav-dispatch')&&!document.querySelector('#nav-brain')`))throw Error('MCP/local dispatch navigation misplaced');
    // 原「本地 Agent · 预览」里的项目内对话、重载恢复等用例随预览页一起下线（预览页不再有入口）；这里只验调度页的项目增删折叠
    await agentPage.executeJavaScript(`document.querySelector('#project-add').click();document.querySelector('#project-name').value='UI 验证项目';document.querySelector('#project-form').requestSubmit();`);
    if(!await agentPage.executeJavaScript(`document.querySelectorAll('.project').length===1`))throw Error('Project was not added');
    fs.writeFileSync(path.join(output,'project-tree.png'),(await agentPage.capturePage()).toPNG());
    await agentPage.executeJavaScript(`for(let i=0;i<5;i++){document.querySelector('#project-add').click();document.querySelector('#project-name').value='其他项目 '+i;document.querySelector('#project-form').requestSubmit();}document.querySelector('#projects-more').click();`);
    if(!await agentPage.executeJavaScript(`document.querySelectorAll('.project').length===5&&!document.querySelector('#projects-more').hidden`))throw Error('Project show-more limit failed');
    await agentPage.executeJavaScript(`document.querySelector('#projects-more').click();`);
    const dispatchPage = agentPage;
    await waitFor(() => dispatchPage.executeJavaScript(`document.querySelectorAll('.project').length===6&&document.querySelector('#workspace-label')?.textContent==='本地调度'`), 'dispatch page with six projects');
    const controlUi=await dispatchPage.executeJavaScript(`({title:document.querySelector('#title').textContent,projects:document.querySelectorAll('.project').length,workspace:document.querySelector('#workspace-label').textContent,hasModeSwitch:!!document.querySelector('#mode')})`);
    if(controlUi.workspace!=='本地调度'||controlUi.projects!==6||controlUi.hasModeSwitch)throw Error('Independent dispatch workspace failed: '+JSON.stringify(controlUi));
    fs.writeFileSync(path.join(output,'agent-control.png'),(await dispatchPage.capturePage()).toPNG());
    await dispatchPage.executeJavaScript(`document.querySelector('#cfg').click()`);
    await waitFor(() => local.executeJavaScript(`!document.hidden`), 'dispatch configuration page to become visible');
    if(!await local.executeJavaScript(`!document.hidden`))throw Error('Dispatch configuration did not open');
    fs.writeFileSync(path.join(output,'ui-result.json'),JSON.stringify({ok:true,baseline,filtered,status,controlUi,profile},null,2));
  } catch(e) { failed=true;fs.writeFileSync(path.join(output,'ui-result.json'),JSON.stringify({ok:false,error:e.stack,profile},null,2)); }
  clearTimeout(timer);app.exit(failed?1:0);
});
