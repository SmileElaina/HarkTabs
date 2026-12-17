'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { connectionPrompt } = require('../pc-link');

test('统筹中心连接指引：只保存连接并列出 hub_ 工具，不写多账号派工的说法', () => {
  const t = connectionPrompt({ url: 'https://mcp.example.com/mcp', hub: true });
  assert.match(t, /hub_/);
  assert.match(t, /不要自动修改文件或运行命令/);
  assert.doesNotMatch(t, /执行者|派工|派发|协调者|额度|任务板/);
  assert.match(t, /request_secret/);
  assert.doesNotMatch(t, /list_projects/);
});
test('普通连接指引不变', () => {
  const t = connectionPrompt({ url: 'https://mcp.example.com/mcp' });
  assert.match(t, /list_projects/);
  assert.doesNotMatch(t, /统筹中心/);
});
test('协作连接不受 hub 影响', () => {
  const t = connectionPrompt({ url: 'https://mcp.example.com/collaboration/mcp', collaboration: true, hub: true });
  assert.match(t, /list_agents/);
  assert.doesNotMatch(t, /hub_board/);
});
