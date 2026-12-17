// Real Electron IPC/UI with temporary profiles and an inactive fixture MCP service.
// No real Hark accounts, tunnel changes, Python server, or message dispatches.
'use strict';
const { app, BaseWindow, webContents, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-mcp-qa-'));
const serviceDirectory = path.join(profile, 'computer-service');
const serviceHome = path.join(profile, 'HarkMCP');
const output = path.resolve(__dirname, '../qa-output');
const resultFile = path.join(output, 'mcp-ui-result.json');
fs.mkdirSync(serviceDirectory, { recursive: true });
fs.mkdirSync(serviceHome, { recursive: true });
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
fs.writeFileSync(path.join(serviceDirectory, 'hark_mcp.py'), '# Original inactive test fixture\n');
fs.writeFileSync(path.join(serviceHome, 'config.json'), JSON.stringify({
  roots: [serviceDirectory], port: 48761, public_hostname: 'mcp.example.test',
  keys: { original: 'fixture-legacy-key-not-for-real-use', oldhash: { name: '旧版仅散列密钥', accountId: 'worker', permission: 'read', enabled: true, hash: createHash('sha256').update('fixture-old-hash').digest('hex') } }
}));
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
  startUrl: 'https://hark.example.test',
  accounts: [
    { id: 'master', name: '组内主控', groupId: 'gteam' },
    { id: 'worker', name: '组内工作账号', groupId: 'gworkers' },
    { id: 'solo', name: '组外账号' }
  ],
  groups: [{ id: 'gteam', name: '主账号显示分组' }, { id: 'gworkers', name: '工作账号显示分组' }],
  mcp: [{ id: 'computer', name: '电脑 MCP', cmd: 'py -u hark_mcp.py', cwd: serviceDirectory, port: 48761, auto: false }],
  pcLink: { url: 'https://mcp.example.test/mcp' },
  brain: { schemaVersion:3, enabled:false, teams:[{id:'team-dev',name:'开发协作',enabled:true,memberIds:['master','worker'],masterIds:['master']}] },
  notifyTasks: false, notifySound: false, quotaEveryMin: 60
}));
// 升级提示「文件访问范围已改为沙箱模式」选「保持」，其他对话框选第二个按钮
dialog.showMessageBox=async(w,o)=>({response:/文件访问范围/.test((o||w)?.message||'')?0:1});
// 主题化消息框（dialog.html，askBox）：同样的规则，直接点页面里的按钮
const answerBoxes = setInterval(() => { for (const w of webContents.getAllWebContents()) {
  if (w.isDestroyed() || w.isLoading() || !w.getURL().endsWith('/dialog.html')) continue;
  w.executeJavaScript(`(()=>{const m=document.getElementById('msg').textContent,b=document.querySelectorAll('#btns button');if(!b.length)return false;b[/文件访问范围/.test(m)?0:Math.min(1,b.length-1)].click();return true})()`).catch(()=>{});
} }, 60);
const hideWindows = () => BaseWindow.getAllWindows().forEach(w => { if (!w.isDestroyed() && w.isVisible()) w.hide(); });
const hideTimer = setInterval(hideWindows, 25);
const finish = result => {
  clearInterval(hideTimer); clearInterval(answerBoxes); clearTimeout(timeout);
  fs.writeFileSync(resultFile, JSON.stringify({ ...result, profile }, null, 2));
  app.exit(result.ok ? 0 : 1);
};
const timeout = setTimeout(() => finish({ ok: false, error: 'MCP UI test timed out' }), 45000);
require(process.env.HARKTABS_QA_APP || '../main');
app.whenReady().then(async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const readService = () => JSON.parse(fs.readFileSync(path.join(serviceHome, 'config.json'), 'utf8'));
  const readBrain = () => JSON.parse(fs.readFileSync(path.join(profile, 'brain.json'), 'utf8'));
  const hash = token => createHash('sha256').update(token).digest('hex');
  try {
    hideWindows();
    const find = async name => {
      for(let n=0;n<100;n++) {
        const p=webContents.getAllWebContents().find(w=>w.getURL().endsWith('/'+name+'.html'));
        if(p&&!p.isLoading()) return p;
        await delay(80);
      }
      throw Error(name+' page did not load');
    };
    const home=await find('mcp'), local=await find('mcp-local'), collab=await find('mcp-collaboration');
    const h=code=>home.executeJavaScript(code), l=code=>local.executeJavaScript(code), c=code=>collab.executeJavaScript(code);
    await h(`api.send('show','mcp')`); await delay(200);
    assert.equal(await h(`document.querySelector('h1').textContent`),'MCP 服务');
    assert.equal(await h(`!!document.querySelector('#open-local') && !!document.querySelector('#open-collaboration') && !!document.querySelector('#open-handoff') && !document.querySelector('#access-dialog')`),true);
    await h(`document.querySelector('#open-local').click()`); await delay(200);
    assert.equal(await l(`document.querySelector('h1').textContent`),'本地连接');
    await l(`loadAccess()`);
    assert.equal(await l(`!document.querySelector('#upgrade').hidden`),true);
    const installed=await l(`act('install')`);
    assert.equal(installed.ok,true,installed.msg);
    assert.ok(fs.readdirSync(serviceDirectory).some(f=>f.startsWith('hark_mcp.py.backup-')));
    assert.equal(readService().keys.original,'fixture-legacy-key-not-for-real-use');
    // 工作区与工具开关：旧 roots 迁移为可读写；保存后写入 HarkMCP 数据目录；HarkTabs 自己的目录不能作为工作区
    await l(`loadAccess()`);
    assert.deepEqual(await l(`accessData.workspaces`),[{path:serviceDirectory,mode:'write'}]);
    const wsDir=path.join(profile,'..',path.basename(profile)+'-workspace');fs.mkdirSync(wsDir,{recursive:true});
    try {
      const savedWs=await l(`act('workspaces',{workspaces:[{path:${JSON.stringify(wsDir)},mode:'read'}]})`);
      assert.equal(savedWs.ok,true,savedWs.msg);
      assert.deepEqual(readService().workspaces,[{path:wsDir,mode:'read'}]);
      assert.deepEqual(readService().roots,[wsDir]);
      assert.equal(await l(`document.querySelectorAll('#workspaces .ws-row').length`),1);
      assert.equal(await l(`document.querySelector('#workspaces select').value`),'read');
      const protectedWs=await l(`act('workspaces',{workspaces:[{path:${JSON.stringify(serviceHome)},mode:'write'}]})`);
      assert.equal(protectedWs.ok,false);
      assert.deepEqual(readService().workspaces,[{path:wsDir,mode:'read'}]);
      assert.equal(await l(`document.querySelector('[data-tool="run_command"]').checked`),false,'运行命令默认关闭');
      const toolsSaved=await l(`act('tools',{tools:{run_command:true,read_file:false}})`);
      assert.equal(toolsSaved.ok,true,toolsSaved.msg);
      assert.equal(readService().tools.run_command,true);
      assert.equal(readService().tools.read_file,false);
      assert.equal(await l(`document.querySelector('[data-tool="run_command"]').checked && !document.querySelector('[data-tool="read_file"]').checked`),true);
      const collabTools=await c(`api.invoke('mcp-access',{id:'computer',action:'tools',tools:{run_command:false}})`);
      assert.equal(collabTools.ok,false,'协作页面不能修改本地连接的工具');
      assert.equal(readService().tools.run_command,true);
      await l(`act('tools',{tools:{run_command:false,read_file:true}})`);
      // 运行命令的授权：缺省为每次确认；规则保存到 HarkMCP 配置；含连接符的规则被拒绝；协作页面不能修改
      assert.deepEqual(await l(`accessData.commands`),{approval:'ask',rules:[]});
      assert.equal(await l(`!document.querySelector('#command-auth').hidden && document.querySelector('#approval-mode').value`),'ask');
      const rulesSaved=await l(`act('commands',{commands:{approval:'rules',rules:[{command:'Git.exe status',workspace:'*'}]}})`);
      assert.equal(rulesSaved.ok,true,rulesSaved.msg);
      assert.deepEqual(readService().commands,{approval:'rules',rules:[{program:process.platform==='win32'?'git':'Git.exe',args:['status'],workspace:'*'}]});
      assert.equal(await l(`document.querySelectorAll('#rules .rule-row').length`),1);
      assert.equal(await l(`document.querySelector('[data-tool="run_command"]').parentElement.textContent.includes('按规则放行')`),true);
      const chained=await l(`act('commands',{commands:{rules:[{command:'git status && del x',workspace:'*'}]}})`);
      assert.equal(chained.ok,false,'含 && 的规则不能保存');
      const shellRule=await l(`act('commands',{commands:{rules:[{command:'powershell -c x',workspace:'*'}]}})`);
      assert.equal(shellRule.ok,false,'shell 不能作为规则');
      const collabCommands=await c(`api.invoke('mcp-access',{id:'computer',action:'commands',commands:{approval:'all'}})`);
      assert.equal(collabCommands.ok,false,'协作页面不能修改运行命令授权');
      assert.equal(readService().commands.approval,'rules');
      await l(`document.querySelector('#rules [data-action="remove-rule"]').click()`); await delay(150);
      assert.deepEqual(readService().commands.rules,[]);
      await l(`act('commands',{commands:{approval:'ask'}})`);
      assert.equal(readService().commands.approval,'ask');
      // 文件访问范围：旧配置升级时迁移为沙箱模式；可改回受限；协作页面不能修改
      assert.equal(readService().file_access,'sandbox','upgrade migrates existing config to 沙箱模式');
      await l(`loadAccess()`);
      assert.equal(await l(`document.querySelector('input[name="file-access"]:checked').value`),'sandbox');
      const restricted=await l(`act('file-access',{fileAccess:'restricted'})`);
      assert.equal(restricted.ok,true,restricted.msg);
      assert.equal(readService().file_access,'restricted');
      assert.equal(await l(`document.querySelector('input[name="file-access"]:checked').value`),'restricted');
      assert.equal((await l(`act('file-access',{fileAccess:'root'})`)).ok,false);
      assert.equal((await c(`api.invoke('mcp-access',{id:'computer',action:'file-access',fileAccess:'full'})`)).ok,false,'协作页面不能修改文件访问范围');
      await l(`act('file-access',{fileAccess:'sandbox'})`);
      assert.equal(readService().file_access,'sandbox');
      // 应用控制：工具默认关；名单保存为程序文件名；HarkTabs / 终端不能加入；窗口选择器可用
      assert.equal(await l(`['list_windows','type_text','send_keys','screenshot_window'].some(n=>document.querySelector('[data-tool="'+n+'"]').checked)`),false,'应用控制默认关闭');
      assert.equal(await l(`!document.querySelector('#app-card').hidden`),true);
      const apps=await l(`act('app-control',{appControl:{apps:['Antigravity']}})`);
      assert.equal(apps.ok,true,apps.msg);
      assert.deepEqual(readService().app_control,{apps:['antigravity.exe'],confirm_input:false,ask:true,sensitive_keys:[]});
      await l(`document.querySelector('#apps [data-action="trust-keys"]').click()`); await delay(150);
      assert.deepEqual(readService().app_control.sensitive_keys,['antigravity.exe'],'勾选信任敏感按键');
      await l(`document.querySelector('#apps [data-action="trust-keys"]').click()`); await delay(150);
      assert.deepEqual(readService().app_control.sensitive_keys,[]);
      assert.equal(await l(`document.querySelectorAll('#apps .rule-row').length`),1);
      assert.equal((await l(`act('app-control',{appControl:{apps:['Antigravity','HarkTabs.exe']}})`)).ok,false);
      assert.equal((await l(`act('app-control',{appControl:{apps:['cmd']}})`)).ok,false);
      assert.equal((await c(`api.invoke('mcp-access',{id:'computer',action:'app-control',appControl:{apps:['notepad']}})`)).ok,false,'协作页面不能修改应用控制');
      const windowsList=await l(`api.invoke('mcp-access',{id:serviceId,action:'app-windows'})`);
      assert.equal(windowsList.ok,true,windowsList.msg); assert.ok(Array.isArray(windowsList.appWindows));
      await l(`document.querySelector('#apps [data-action="remove-app"]').click()`); await delay(150);
      assert.deepEqual(readService().app_control.apps,[]);
    } finally { fs.rmSync(wsDir,{recursive:true,force:true}); }
    const legacyResponse=await l(`act('connect',{keyId:'oldhash',kind:'computer'})`);
    assert.equal(legacyResponse.needsReplacement,true,'Hash-only legacy key should offer one explicit replacement');

    const computer=await l(`act('create',{accountId:'master',label:'主控本地连接',access:'write',collaboration:false})`);
    assert.equal(computer.ok,true,computer.msg);
    assert.equal(computer.keys.find(k=>k.id===computer.keyId).canReconnect,true);
    assert.equal(readService().keys[computer.keyId].hash,hash(computer.token));
    assert.equal(await l(`!document.querySelector('#new-key').hidden && document.querySelector('#manual-token').value.length>0`),true);
    await l(`api.send('show','mcp-collaboration')`); await delay(180); await c(`loadAccess()`);
    assert.equal(await c(`document.querySelector('h1').textContent`),'多代理协作');
    assert.equal(await c(`isMaster(last.accounts.find(a=>a.id==='master'))`),true);
    assert.equal(await c(`isMaster(last.accounts.find(a=>a.id==='worker'))`),false);
    const collaboration=await c(`act('create',{accountId:'master',label:'主控协作连接',access:'none',collaboration:true})`);
    assert.equal(collaboration.ok,true,collaboration.msg);
    assert.equal(collaboration.keys.find(k=>k.id===collaboration.keyId).canReconnect,true);
    assert.equal(readService().keys[collaboration.keyId].permission,'none');
    const collaborationConnectionId=readService().keys[collaboration.keyId].collaboration.connectionId;
    await c(`api.send('group',{op:'move',accountId:'worker',groupId:''});api.send('group',{op:'delete',id:'gteam'})`);
    // 删分组要先过主题化确认框（dialog.html），建窗口+加载在 CI 上可能超过 150ms：轮询到删掉为止，最多 5 秒
    for(let i=0;i<50;i++){await delay(100);await c(`loadAccess()`);if(!await c(`last.groups.some(g=>g.id==='gteam')`))break;}
    assert.equal(await c(`last.accounts.find(a=>a.id==='worker').groupId||''`),'');
    assert.equal(await c(`last.groups.some(g=>g.id==='gteam')`),false);
    assert.equal(await c(`isMaster(last.accounts.find(a=>a.id==='master'))`),true,'Deleting a sidebar group must not change collaboration masters');
    const retained=await c(`act('update',{keyId:${JSON.stringify(collaboration.keyId)},enabled:true})`);
    assert.equal(retained.ok,true,retained.msg);
    assert.equal(readService().keys[collaboration.keyId].collaboration.connectionId,collaborationConnectionId,'Moving sidebar groups must not replace collaboration authorization');
    assert.equal(collaboration.keys.some(k=>k.id===computer.keyId),false,'Collaboration management returns only its own keys');
    const localStatus=await l(`api.invoke('mcp-access',{id:'computer',action:'status'})`);
    assert.equal(localStatus.keys.some(k=>k.id===collaboration.keyId),false,'Local management returns only its own keys');
    const cross=await l(`api.invoke('mcp-access',{id:'computer',action:'revoke',keyId:${JSON.stringify(collaboration.keyId)}})`);
    assert.equal(cross.ok,false);
    assert.ok(readService().keys[collaboration.keyId]);
    assert.equal(readService().keys[collaboration.keyId].accountId,readService().keys[computer.keyId].accountId,'Same account can use both functions');
    assert.equal(await c(`Array.from(document.querySelectorAll('#keys [data-key]')).some(x=>x.dataset.key===${JSON.stringify(computer.keyId)})`),false);
    const originalHash=readService().keys[collaboration.keyId].hash;
    await c(`api.send('show','mcp')`); await delay(100);
    await h(`api.send('show','mcp-collaboration')`); await delay(120); await c(`loadAccess()`);
    assert.equal(readService().keys[collaboration.keyId].hash,originalHash,'Returning to page must not rotate keys');
    assert.equal(await c(`!!document.querySelector('[data-key="${collaboration.keyId}"] [data-action="connect"]')`),true,'Reconnect remains available after navigation');
    const status=await c(`api.invoke('mcp-access',{id:'computer',action:'status'})`);
    assert.equal(JSON.stringify(status).includes(collaboration.token),false);
    assert.equal(JSON.stringify(status).includes(readService().keys[collaboration.keyId].collaboration.token),false);

    const denied=await c(`api.invoke('mcp-access',{id:'computer',action:'create',accountId:'worker',label:'工作账号不派任务',access:'none',collaboration:true})`);
    assert.equal(denied.ok,false);
    const shared=await h(`api.invoke('mcp-access',{id:'computer',action:'create',accountId:'master',label:'旧版共用连接',access:'read',collaboration:true})`);
    assert.equal(shared.ok,true,shared.msg);
    const sharedId=shared.keyId,sharedHash=readService().keys[sharedId].hash;
    await c(`api.send('show','mcp-local')`); await delay(100); await l(`loadAccess()`);
    assert.equal(await l(`!!document.querySelector('[data-key="${sharedId}"] [data-action="separate"]')&&!document.querySelector('[data-key="${sharedId}"] [data-action="rotate"]')`),true);
    const isolated=await l(`act('create',{accountId:'master',label:'独立本地密钥',access:'read',collaboration:false})`);
    assert.equal(isolated.ok,true,isolated.msg);
    assert.ok(!readService().keys[isolated.keyId].collaboration);
    assert.equal(readService().keys[sharedId].hash,sharedHash,'Creating a separate local key keeps the old connection');
    const beforeCollaborationHash=readService().keys[collaboration.keyId].hash;
    await l(`act('rotate',{keyId:${JSON.stringify(isolated.keyId)}})`);
    assert.equal(readService().keys[collaboration.keyId].hash,beforeCollaborationHash,'Rotating a local key does not rotate the collaboration key');
    const localRemoved=await l(`act('update',{keyId:${JSON.stringify(sharedId)},access:'none'})`);
    assert.equal(localRemoved.ok,true,localRemoved.msg);
    assert.equal(readService().keys[sharedId].permission,'none');
    assert.ok(readService().keys[sharedId].collaboration,'Removing local permission must retain collaboration');
    assert.equal(readService().keys[sharedId].hash,sharedHash);
    await h(`api.invoke('mcp-access',{id:'computer',action:'update',keyId:${JSON.stringify(sharedId)},access:'read'})`);
    await l(`api.send('show','mcp-collaboration')`); await delay(100); await c(`loadAccess()`);
    const connectionId=readService().keys[sharedId].collaboration.connectionId;
    const collaborationRemoved=await c(`act('update',{keyId:${JSON.stringify(sharedId)},collaboration:false})`);
    assert.equal(collaborationRemoved.ok,true,collaborationRemoved.msg);
    assert.equal(readService().keys[sharedId].permission,'read','Removing collaboration must retain local permission');
    assert.equal(readService().keys[sharedId].collaboration,null);
    assert.equal(readService().keys[sharedId].hash,sharedHash);
    assert.equal(readBrain().connections.find(x=>x.id===connectionId).revoked,true);
    const disabled=await c(`act('update',{keyId:${JSON.stringify(collaboration.keyId)},enabled:false})`);
    assert.equal(disabled.ok,true,disabled.msg);
    const reenabled=await c(`act('update',{keyId:${JSON.stringify(collaboration.keyId)},enabled:true})`);
    assert.equal(reenabled.ok,true,reenabled.msg);
    const rotated=await c(`act('rotate',{keyId:${JSON.stringify(collaboration.keyId)}})`);
    assert.equal(rotated.ok,true,rotated.msg);
    assert.notEqual(hash(rotated.token),originalHash);
    assert.equal(rotated.keys.find(k=>k.id===collaboration.keyId).canReconnect,true);
    await c(`document.querySelector('#help').click()`);
    assert.equal(await c(`document.querySelector('#guide').open`),true);
    await c(`document.querySelector('#guide-close').click()`);
    finish({ok:true,checks:['separate-full-pages','legacy-upgrade','workspaces-and-tool-switches','command-authorization','legacy-replacement-explained','encrypted-reconnect','same-account-both-functions','navigation-does-not-rotate','collaboration-independent-of-sidebar-groups','group-master-only','shared-key-preserves-other-function','disable-restore','explicit-rotation','help']});
  } catch(error){finish({ok:false,error:error.stack});}
});
