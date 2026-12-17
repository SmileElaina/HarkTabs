'use strict';
// Runs the real main/IPC/renderers against a local status server and disposable
// profile. Notification.show is replaced before main loads; no Hark task is sent.
const electron = require('electron');
const { app, webContents, session, ipcMain } = electron;
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-task-notification-'));
const output = path.resolve(__dirname, '../qa-output');
const reportFile = path.join(output, 'task-notification-integration-result.json');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const notifications = [], overlays = [], phases = [];
class MockNotification extends EventEmitter {
  constructor(options) { super(); this.options = options; }
  static isSupported() { return true; }
  show() { notifications.push({ title: this.options.title, body: this.options.body }); }
  close() {}
}
const descriptor = Object.getOwnPropertyDescriptor(electron, 'Notification');
let notificationsMocked = false, notificationMockMode = 'disabled';
try {
  if (descriptor?.configurable) Object.defineProperty(electron, 'Notification', { configurable: true, value: MockNotification });
  else if (descriptor?.writable) electron.Notification = MockNotification;
  notificationsMocked = electron.Notification === MockNotification;
  if (notificationsMocked) notificationMockMode = 'export';
} catch {}
// Electron 33 exposes Notification through a nonconfigurable getter. Its native
// prototype can still have show() replaced, so construction remains real while
// the only operation that displays a system card is intercepted.
let showDescriptor, supportedDescriptor;
if (!notificationsMocked) {
  try {
    const Notification = electron.Notification;
    showDescriptor = Object.getOwnPropertyDescriptor(Notification.prototype, 'show');
    supportedDescriptor = Object.getOwnPropertyDescriptor(Notification, 'isSupported');
    const show = function () { notifications.push({ title: this.title, body: this.body }); };
    if (showDescriptor?.configurable) Object.defineProperty(Notification.prototype, 'show', { configurable: true, value: show });
    else if (showDescriptor?.writable) Notification.prototype.show = show;
    if (supportedDescriptor?.configurable) Object.defineProperty(Notification, 'isSupported', { configurable: true, value: () => true });
    else if (supportedDescriptor?.writable) Notification.isSupported = () => true;
    notificationsMocked = Notification.prototype.show === show && Notification.isSupported();
    if (notificationsMocked) notificationMockMode = 'native-show';
  } catch {}
}
// Observe the actual renderer IPC, including clearing its Windows taskbar badge.
ipcMain.on('taskbar-overlay', (_event, value) => overlays.push({ key: value?.key || '', desc: value?.desc || '' }));

const accountId = 'a1';
const controlledIds = ['explicit-controlled', 'legacy-controlled', 'handoff-summary', 'handoff-activation', 'handoff-continuation'];
const initialIds = [...controlledIds, 'direct', 'error-controlled', 'unknown', 'handoff-message'];
let statuses = Object.fromEntries(initialIds.map(id => [id, 'running']));
let statusRequests = 0, kicks = 0, finished = false, phase = 'startup', heldNativeResponse = null;
const server = http.createServer((request, response) => {
  const route = new URL(request.url, 'http://fixture.invalid').pathname;
  if (route === '/api/conversations/status') {
    statusRequests++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ statuses }));
  } else if (route === '/api/messages/send') {
    kicks++;
    response.setHeader('content-type', 'application/json');
    if (request.headers['x-harktabs-qa-hold'] === '1') {
      heldNativeResponse = response; request.resume(); return;
    }
    response.end(JSON.stringify({ ok: true }));
  } else if (route === '/quota') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ harkTokens: { dailyLimit: 100, dailyUsed: 10, poolLimit: 1000, poolUsed: 100,
      dailyResetsAt: Date.now() + 86400000, poolResetsAt: Date.now() + 86400000 } }));
  } else {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<!doctype html><html><head><title>Local task status fixture</title></head><body>Local task status fixture</body></html>');
  }
});
const watchdog = setTimeout(() => finish({ ok: false, error: 'Task notification integration timeout' }), 65000);
function finish(report) {
  if (finished) return;
  finished = true; clearTimeout(watchdog);
  fs.writeFileSync(reportFile, JSON.stringify({ ...report, phase, profile, notificationsMocked, notificationMockMode,
    notificationDescriptor: { configurable: descriptor?.configurable, writable: descriptor?.writable, getter: !!descriptor?.get },
    showDescriptor: { configurable: showDescriptor?.configurable, writable: showDescriptor?.writable },
    notifications, overlays, phases, statusRequests, kicks }, null, 2));
  server.close(); app.exit(report.ok ? 0 : 1);
}

server.listen(0, '127.0.0.1', () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const taskOrigins = Object.fromEntries(controlledIds.map((id, index) => [id, { source: 'controlled', order: index + 1 }]));
  // Omit the old job/summary from the new ledger to exercise persisted fallbacks.
  delete taskOrigins['legacy-controlled'];
  delete taskOrigins['handoff-summary'];
  taskOrigins.direct = { source: 'direct', order: 20 };
  taskOrigins['error-controlled'] = { source: 'controlled', order: 21 };
  const legacyJob = { id: 'retained-legacy-job', workerId: accountId, conversationId: 'legacy-controlled', state: 'done',
    result: 'retained collaboration result', requestId: 'retained-request' };
  const handoff = { groups: [{ id: 'old-handoff-group', name: 'Retained group', memberIds: [accountId, 'a2'], reservePct: 20, enabled: false }],
    windows: [{ id: 'retained-window', title: 'Retained handoff', groupId: 'old-handoff-group', accountId, state: 'paused', paused: true,
      projects: [{ id: 'retained-project', title: 'Retained project', conversationId: 'handoff-message', state: 'idle', sessions: [],
        lastOperation: { accountId, conversationId: 'handoff-message', kind: 'message', state: 'done' },
        messages: [{ id: 'retained-user', role: 'user', text: 'retained user instruction', state: 'done' }] },
      { id: 'retained-summary', title: 'Retained summary', conversationId: 'handoff-summary', state: 'idle', sessions: [], messages: [],
        lastOperation: { accountId, conversationId: 'handoff-summary', kind: 'summary', state: 'done', result: 'retained handoff summary' } }],
      events: [], handoffs: [{ id: 'retained-bundle', path: 'retained-bundle-path' }] }] };
  fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ startUrl: origin, quotaUrl: origin + '/quota',
    accounts: [{ id: accountId, name: '通知验证账号' }, { id: 'a2', name: '保留账号' }],
    notifyTasks: notificationsMocked, notifySound: false, quotaEveryMin: 60, brain: { enabled: false } }));
  fs.writeFileSync(path.join(profile, 'brain.json'), JSON.stringify({ jobs: [legacyJob], connections: [], transport: { taskOrigins: { [accountId]: taskOrigins } } }));
  fs.writeFileSync(path.join(profile, 'handoff.json'), JSON.stringify(handoff));
  require(process.env.HARKTABS_QA_APP || '../main');
  app.whenReady().then(async () => {
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    async function until(check, label, milliseconds = 10000) {
      const deadline = Date.now() + milliseconds;
      while (Date.now() < deadline) { if (await check()) return; await delay(40); }
      throw Error('Timed out waiting for ' + label);
    }
    let dashboard, sidebar;
    const accountState = page => page.executeJavaScript(`globalThis.__taskQaState?.accounts.find(account=>account.id==='a1')?.task`);
    const badge = () => sidebar.executeJavaScript(`document.querySelector('[data-id="a1"] .ts')?.dataset.b ?? null`);
    const readBrain = () => JSON.parse(fs.readFileSync(path.join(profile, 'brain.json'), 'utf8'));
    const readHandoff = () => JSON.parse(fs.readFileSync(path.join(profile, 'handoff.json'), 'utf8'));
    async function kick() {
      const response = await session.fromPartition('persist:' + accountId).fetch(origin + '/api/messages/send', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
      });
      assert.equal(response.ok, true); await response.arrayBuffer();
    }
    async function transition(label, next, expected, expectedBadge, expectedNotifications, expectedOverlay) {
      phase = label; statuses = next; const before = statusRequests;
      await kick();
      await until(async () => {
        const task = await accountState(dashboard);
        return statusRequests > before && task && Object.entries(expected).every(([key, value]) => task[key] === value);
      }, label + ' main state');
      const task = await accountState(dashboard);
      await until(async () => JSON.stringify(await accountState(sidebar)) === JSON.stringify(task) && await badge() === expectedBadge, label + ' sidebar state/badge');
      await until(() => (overlays.at(-1)?.key || '') === expectedOverlay, label + ' taskbar overlay');
      if (notificationsMocked) assert.equal(notifications.length, expectedNotifications, label + ' notification count');
      phases.push({ label, task, badge: await badge(), notifications: notifications.length, overlay: overlays.at(-1)?.key || '' });
    }
    try {
      await session.fromPartition('persist:' + accountId).cookies.set({ url: origin, name: 'qa-account', value: accountId });
      await until(() => {
        dashboard = webContents.getAllWebContents().find(page => page.getURL().endsWith('/dashboard.html'));
        sidebar = webContents.getAllWebContents().find(page => page.getURL().endsWith('/sidebar.html'));
        return dashboard && sidebar && !dashboard.isLoading() && !sidebar.isLoading();
      }, 'dashboard/sidebar');
      for (const page of [dashboard, sidebar]) await page.executeJavaScript(`api.on('state',state=>{globalThis.__taskQaState=state});api.send('ready')`);
      await dashboard.executeJavaScript(`api.send('show','a1')`);
      await until(() => webContents.getAllWebContents().some(page => page.getURL().startsWith(origin) && !page.isLoading()), 'account view and real hookKick registration');
      await sidebar.executeJavaScript(`api.send('show','dashboard')`);
      await until(() => dashboard.executeJavaScript(`globalThis.__taskQaState?.current==='dashboard'`), 'dashboard current');
      phase = 'baseline running';
      await kick();
      await until(async () => (await accountState(dashboard))?.running === initialIds.length, 'running baseline');
      assert.equal(await badge(), 'run');
      if (notificationsMocked) assert.equal(notifications.length, 0);
      await transition('controlled completion and input stay out of attention', {
        'explicit-controlled': 'unread', 'legacy-controlled': 'needs_input', 'handoff-summary': 'unread',
        'handoff-activation': 'needs_input', 'handoff-continuation': 'unread'
      }, { running: 0, done: 0, input: 0, badge: null, dot: null }, '', 0, '');
      await transition('controlled running remains visible', { 'explicit-controlled': 'running', 'legacy-controlled': 'unread' },
        { running: 1, done: 0, input: 0, badge: 'run' }, 'run', 0, '');
      await transition('direct completion and controlled error remain visible', {
        'explicit-controlled': 'unread', direct: 'unread', 'error-controlled': 'error'
      }, { running: 0, done: 1, input: 0, badge: 'error', dot: 'error' }, 'error', 2, 'done1');
      assert.match((await accountState(dashboard)).text, /任务异常 1/);
      await transition('same-account direct input remains visible', {
        'explicit-controlled': 'needs_input', direct: 'needs_input', 'error-controlled': 'running'
      }, { running: 1, done: 0, input: 1, badge: 'input', dot: 'input' }, 'input', 3, 'input');
      await transition('unknown and handoff user work retain direct attention', {
        'explicit-controlled': 'unread', direct: 'running', unknown: 'needs_input', 'handoff-message': 'unread'
      }, { running: 1, done: 1, input: 1, badge: 'input', dot: 'input' }, 'input', 5, 'input');
      await transition('clearing remote status clears badges', {}, { running: 0, done: 0, input: 0, badge: null, dot: null }, '', 5, '');
      await transition('old direct completion before a native turn', { direct: 'unread' },
        { running: 0, done: 1, input: 0, badge: 'done', dot: 'done' }, 'done', 6, 'done1');
      phase = 'pending native send keeps the old unread suppressed';
      const previousOrigin = readBrain().transport.taskOrigins[accountId].direct.order;
      const notificationCountBeforeSend = notifications.length;
      const nativePage = webContents.getAllWebContents().find(page => page.getURL().startsWith(origin) && !page.isLoading());
      assert.ok(nativePage, 'the local account page remains available for a native CDP-observed send');
      await nativePage.executeJavaScript(`void fetch('/api/messages/send',{method:'POST',headers:{'content-type':'application/json','x-harktabs-qa-hold':'1'},body:JSON.stringify({conversationId:'direct',message:'new native direct turn'})}).then(response=>response.json()).then(()=>{globalThis.__qaNativeAccepted=true},error=>{globalThis.__qaNativeError=String(error)})`);
      await until(() => heldNativeResponse && readBrain().transport.taskOrigins[accountId].direct.order > previousOrigin,
        'native request observed and its new source persisted before HTTP acceptance');
      await until(async () => (await accountState(dashboard))?.done === 0 && await badge() === '', 'new native origin clears the previous completion');
      const beforePendingPoll = statusRequests;
      await kick();
      await until(() => statusRequests > beforePendingPoll, 'poll while native HTTP response remains pending');
      await delay(150);
      const pendingTask = await accountState(dashboard);
      assert.equal(pendingTask.done, 0, 'the old unread must not return before native send acceptance');
      assert.equal(pendingTask.input, 0); assert.equal(await badge(), '');
      assert.equal(overlays.at(-1)?.key || '', '');
      if (notificationsMocked) assert.equal(notifications.length, notificationCountBeforeSend, 'pending native POST must not repeat the old completion toast');
      phases.push({ label: phase, task: pendingTask, badge: await badge(), notifications: notifications.length,
        overlay: overlays.at(-1)?.key || '', origin: readBrain().transport.taskOrigins[accountId].direct });
      statuses = { direct: 'running' };
      const held = heldNativeResponse; heldNativeResponse = null; held.end(JSON.stringify({ conversationId: 'direct' }));
      await until(() => nativePage.executeJavaScript('globalThis.__qaNativeAccepted===true'), 'native response acceptance');
      await transition('accepted native turn exposes running', { direct: 'running' },
        { running: 1, done: 0, input: 0, badge: 'run' }, 'run', 6, '');
      await transition('new native completion notifies once', { direct: 'unread' },
        { running: 0, done: 1, input: 0, badge: 'done', dot: 'done' }, 'done', 7, 'done1');
      await transition('repeated native completion poll does not duplicate its notification', { direct: 'unread' },
        { running: 0, done: 1, input: 0, badge: 'done', dot: 'done' }, 'done', 7, 'done1');
      await delay(150);
      if (notificationsMocked) assert.equal(notifications.length, 7, 'a new native completion notifies exactly once');
      assert.deepEqual(readBrain().jobs.find(job => job.id === legacyJob.id), legacyJob, 'notification filtering must retain collaboration results');
      const persistedWindow = readHandoff().windows.find(window => window.id === 'retained-window');
      assert.deepEqual(persistedWindow.projects, handoff.windows[0].projects, 'notification filtering must retain handoff transcript and summary');
      assert.deepEqual(persistedWindow.handoffs, handoff.windows[0].handoffs, 'notification filtering must retain handoff documents');
      finish({ ok: true, checks: ['real main/status polling', 'same-account conversation filtering', 'legacy collaboration fallback',
        'controlled running and error retained', 'direct completion/input retained', 'sidebar avatar and taskbar badges',
        'real native CDP pending-send race and single completion notification',
        notificationsMocked ? 'mocked system notifications' : 'notifications disabled because Electron export is immutable', 'durable result and handoff retention'] });
    } catch (error) { finish({ ok: false, error: error.stack || error.message }); }
  });
});
