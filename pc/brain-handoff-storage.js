'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function atomicJson(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const contents = JSON.stringify(value, null, 2);
  try {
    fs.writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx' });
    if (fs.existsSync(filename)) fs.copyFileSync(filename, filename + '.bak');
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function readStore(filename) {
  for (const candidate of [filename, filename + '.bak']) {
    try {
      const store = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (store && Array.isArray(store.groups) && Array.isArray(store.windows)) return store;
    } catch {}
  }
  return { groups: [], windows: [] };
}

// Only generated IDs enter paths. Project titles and model output remain content.
function containedPath(root, ...parts) {
  const absolute = path.resolve(root), target = path.resolve(absolute, ...parts);
  const relative = path.relative(absolute, target);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw Error('交接资料路径无效');
  return target;
}

function writeBundle(root, bundle, window) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(window.id)) throw Error('任务窗口 ID 无效');
  const folder = containedPath(root, window.id, randomUUID());
  fs.mkdirSync(folder, { recursive: true });
  atomicJson(path.join(folder, 'handoff.json'), bundle);
  const projects = bundle.projects || [];
  const text = [
    '# ' + (window.title || '任务交接'), '',
    '工作目录：' + (window.workspaceRoot || '未指定'), '',
    '完整任务、会话与派工关系见同目录 handoff.json。账号登录及连接密钥不随资料迁移。', '',
    ...projects.flatMap(project => [
      '## ' + (project.title || project.id || '项目'), '',
      typeof project.report?.summary === 'string' ? project.report.summary : typeof project.summary === 'string' ? project.summary : JSON.stringify(project.summary || project.handoff || project, null, 2), ''
    ])
  ].join('\n');
  fs.writeFileSync(path.join(folder, '交接说明.md'), text, 'utf8');
  return { path: folder };
}

function historyMessages(history) {
  const snapshot = history?.conversation || history?.data || history;
  let messages = Array.isArray(snapshot) ? snapshot : snapshot?.messages;
  if (messages && !Array.isArray(messages) && Array.isArray(snapshot?.log)) {
    messages = snapshot.log.filter(entry => entry.kind === 'message').map(entry => messages[entry.id]).filter(Boolean);
  }
  if (!Array.isArray(messages)) return [];
  return messages.flatMap(message => {
    const role = message.role || message.author?.role || message.sender;
    if (!['user', 'assistant'].includes(role)) return [];
    const body = message.content ?? message.text;
    const content = typeof body === 'string' ? body : Array.isArray(body) ? body.filter(part => part.type === 'text').map(part => part.text || '').join('\n') : '';
    return content.trim() ? [{ id: message.id || randomUUID(), role, content, at: message.createdAt || Date.now(), imported: true }] : [];
  });
}

module.exports = { atomicJson, readStore, writeBundle, containedPath, historyMessages };
