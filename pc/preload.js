const { contextBridge, ipcRenderer } = require('electron');
const SEND = ['split-drag', 'ready', 'show', 'add', 'rename', 'menu', 'toggle-sidebar', 'toggle-lite', 'avatar', 'mcp-del', 'mcp-start', 'mcp-stop', 'copy', 'open-logs', 'settings', 'log', 'reorder', 'toggle-theme', 'gh-menu', 'set', 'install-font', 'gear-menu', 'chat-menu', 'dl-open', 'dl-folder', 'dl-cancel', 'dl-dismiss', 'open-downloads', 'gh-switch', 'prompt-done', 'taskbar-overlay', 'clip-open', 'clip-ignore', 'mail-menu', 'mail-switch', 'group', 'group-menu', 'list-menu', 'approval-answer', 'approval-height', 'approval-untrust', 'box-size', 'box-done', 'menu-ready', 'menu-pick', 'menu-close', 'gh-add', 'gh-reorder'];
const INVOKE = ['perf', 'refresh-quota', 'mcp-save', 'mcp-port-free', 'mcp-log', 'pick-dir', 'cleanup', 'restart', 'test-notify', 'notify-shortcut', 'export-config', 'import-config', 'prompt-init', 'dash-batch', 'brain-settings', 'brain-connect', 'brain-revoke', 'brain-release', 'local-profile-save', 'local-profile-delete', 'local-profile-test', 'local-preferences', 'local-start', 'local-stop', 'local-release-source', 'box-init', 'menu-init'];
INVOKE.push(...['get','save','delete','avatar','discard-avatar','test-mail','start','resume','stop','abandon','release','batch-resume','batch-pause'].map(n => 'registration-' + n));
// 主题化消息框（dialog.html）和弹出菜单（menu.html）用的通道：box-* / menu-*
const ON = ['wall-geo', 'wall-mouse', 'state', 'edit', 'edit-group', 'approvals', 'menu-open', 'local-agent-event'];
INVOKE.push('storage', 'gh-console', 'local-agent', 'mcp-access', 'mcp-probe', 'pc-link', 'phone-sync', 'collaboration-setup', 'mcp-onboard', 'brain-group', 'handoff', 'hub', 'file-preview', 'file-open', 'preview-window-init');
contextBridge.exposeInMainWorld('api', {
  send: (c, a) => SEND.includes(c) && ipcRenderer.send(c, a),
  invoke: (c, a) => INVOKE.includes(c) ? ipcRenderer.invoke(c, a) : Promise.resolve(null),
  on: (c, cb) => ON.includes(c) && ipcRenderer.on(c, (_e, x) => cb(x))
});
