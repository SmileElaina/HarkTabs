'use strict';
// Real IPC/windows/storage with an isolated profile and a deterministic Hark double.
// Never starts the installed HarkTabs or uses an existing account/session.
const { app, webContents, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const targetMain = process.env.HARKTABS_QA_APP || '../main';
const { HarkTransport } = require(process.env.HARKTABS_QA_APP ? path.join(path.dirname(targetMain), 'brain-hark.js') : '../brain-hark');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-handoff-ipc-'));
const output = path.resolve(__dirname, '../qa-output');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const quota = { a1: 10, a2: 10 };
const conversations = new Map();
let sent = 0;
HarkTransport.prototype.status = () => ({ ready: true, reason: '测试连接已就绪' });
HarkTransport.prototype.restoreSession = async () => {};
HarkTransport.prototype.inspectConversation = async function (id, conv) {
  const turn = conversations.get(id + ':' + conv);
  return { conversationId: conv, history: { messages: turn ? [{ id: turn.replyId, role: 'assistant', content: turn.text }] : [] },
    replyId: turn?.replyId, text: turn?.text || '', status: 'idle', statusKnown: true, settled: true };
};
HarkTransport.prototype.stopConversation = async () => ({ supported: true, sent: true, accepted: true });
HarkTransport.prototype.run = async function (job, options) {
  const conv = job.resumeConversationId || randomUUID(), previous = conversations.get(job.workerId + ':' + conv);
  await options.onBeforeSend?.({ conversationId: conv, previousReplyText: previous?.text || '', previousReplyId: previous?.replyId || null });
  await options.onSendAccepted?.({ conversationId: conv });
  options.onStarted(conv); sent++;
  if (options.signal.aborted) throw Error('测试已停止');
  const text = job.prompt.includes('交接资料请求') ? JSON.stringify({ ready: true, summary: '保留项目目标、派工关系与用户约束，继续下一步', projects: [], children: [], pendingOperations: [] }) : '已处理：' + job.prompt.slice(0, 80);
  conversations.set(job.workerId + ':' + conv, { text, replyId: randomUUID() });
  return text;
};
const server = http.createServer((request, response) => {
  const account = /account=(a[12])/.exec(request.headers.cookie || '')?.[1] || 'a1';
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ harkTokens: { dailyLimit: 100, dailyUsed: quota[account], dailyResetsAt: Date.now() + 86400000,
    poolLimit: 1000, poolUsed: 100 } }));
});
const reportFile = path.join(output, 'handoff-integration-result.json');
const watchdog = setTimeout(() => finish({ ok: false, error: 'integration timeout' }), 45000);
function finish(report) {
  clearTimeout(watchdog);
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  server.close();
  app.exit(report.ok ? 0 : 1);
}
server.listen(0, '127.0.0.1', () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ startUrl: origin, quotaUrl: origin + '/quota',
    accounts: [{ id: 'a1', name: '测试账号一' }, { id: 'a2', name: '测试账号二' }], notifyTasks: false, quotaEveryMin: 60 }));
  fs.writeFileSync(path.join(profile, 'data.json'), JSON.stringify({ quota: Object.fromEntries(['a1', 'a2'].map(id => [id, {
    dailyLimit: 100, dailyUsed: 10, poolLimit: 1000, poolUsed: 100, at: Date.now()
  }])), history: {} }));
  require(targetMain);
  app.whenReady().then(async () => {
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function waitFor(check, label) {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) { if (await check()) return; await delay(40); }
      throw Error('等待超时：' + label);
    }
    const readStore = () => JSON.parse(fs.readFileSync(path.join(profile, 'handoff.json'), 'utf8'));
    try {
      for (const id of ['a1', 'a2']) await session.fromPartition('persist:' + id).cookies.set({ url: origin, name: 'account', value: id });
      let page;
      await waitFor(async () => {
        page = webContents.getAllWebContents().find(w => w.getURL().endsWith('/handoff.html'));
        return page && !page.isLoading() && await page.executeJavaScript('!!window.api');
      }, '交接组页面');
      const invoke = input => page.executeJavaScript('api.invoke("handoff",' + JSON.stringify(input) + ')');
      const group = await invoke({ action: 'group-save', name: '并行交接验证', memberIds: ['a1', 'a2'], reservePct: 20, enabled: true });
      if (!group.ok) throw Error(group.msg);
      const first = await invoke({ action: 'window-create', groupId: group.id, accountId: 'a1', title: '开发任务' });
      const second = await invoke({ action: 'window-create', groupId: group.id, accountId: 'a1', title: '资料任务' });
      if (!first.ok || !second.ok || !first.projectId || !second.projectId) throw Error('多窗口默认项目创建失败');
      const child = await invoke({ action: 'project-add', windowId: first.windowId, title: '并行子项目' });
      if (!child.ok) throw Error(child.msg);
      for (const [windowId, projectId] of [[first.windowId, first.projectId], [first.windowId, child.projectId], [second.windowId, second.projectId]]) {
        const result = await invoke({ action: 'send', windowId, projectId, text: '继续本项目，保留原生派工能力' });
        if (!result.ok) throw Error(result.msg);
      }
      await waitFor(() => readStore().windows.every(w => w.projects.every(p => p.messages.some(m => m.role === 'assistant'))), '同账号三个项目执行');
      const before = readStore();
      if (new Set(before.windows.flatMap(w => w.projects.map(p => p.conversationId))).size !== 3) throw Error('项目会话串线');
      for (const windowId of [first.windowId, second.windowId]) {
        const result = await invoke({ action: 'window-open', windowId });
        if (!result.ok) throw Error(result.msg);
      }
      await waitFor(() => webContents.getAllWebContents().filter(w => w.getURL().includes('/handoff.html?windowId=')).length === 2, '两个独立窗口');
      const isolated = webContents.getAllWebContents().find(w => w.getURL().includes('windowId=' + first.windowId));
      await waitFor(() => !isolated.isLoading(), '独立窗口加载');
      const denied = await isolated.executeJavaScript('api.invoke("handoff",' + JSON.stringify({ action: 'send', windowId: second.windowId, projectId: second.projectId, text: '不允许跨窗口操作' }) + ')');
      if (denied.ok) throw Error('独立窗口越权管理其他任务');
      quota.a1 = 81;
      await page.executeJavaScript('api.invoke("refresh-quota","a1")');
      await waitFor(() => readStore().windows.every(w => w.accountId === 'a2' && w.handoffs.length === 1 && w.state === 'running'), '低于20%后的两个窗口整体交接');
      const after = readStore();
      for (const task of after.windows) {
        if (!fs.existsSync(path.join(task.bundlePath, 'handoff.json'))) throw Error('交接资料没有落盘');
        if (!task.projects.every(p => p.sessions.some(s => s.accountId === 'a1') && p.sessions.some(s => s.accountId === 'a2'))) throw Error('跨账号项目历史丢失');
        if (!task.projects.every(p => p.messages.some(m => m.role === 'user' && (m.text || m.content).includes('原生派工')))) throw Error('用户对话历史丢失');
      }
      finish({ ok: true, windows: after.windows.length, projects: after.windows.reduce((n, w) => n + w.projects.length, 0), sent,
        checks: ['actual IPC', 'same-account concurrency', 'detached windows', 'window authorization', '20% automatic handoff', 'durable bundles', 'continuous transcript'] });
    } catch (error) { finish({ ok: false, error: error.stack || error.message }); }
  });
});
