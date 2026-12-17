'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const electron = require('electron');
const output = path.resolve(__dirname, '../qa-output');
fs.mkdirSync(output, { recursive: true });
for (const [script, result] of [
  ['ui-smoke.cjs', 'ui-result.json'],
  ['mcp-ui-smoke.cjs', 'mcp-ui-result.json'],
  ['handoff-ui-smoke.cjs', 'handoff-ui-result.json'],
  ['handoff-integration.cjs', 'handoff-integration-result.json'],
  ['task-notification-integration.cjs', 'task-notification-integration-result.json'],
  ['registration-ui-smoke.cjs', 'registration-ui-result.json'],
  ['webmail-ui-smoke.cjs', 'webmail-ui-result.json']
]) {
  const file = path.join(output, result);
  fs.rmSync(file, { force: true });
  const child = spawnSync(electron, [path.join(__dirname, script)], {
    stdio: 'inherit', windowsHide: true, timeout: 90000
  });
  let report;
  try { report = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const passed = report?.ok === true;
  if (child.error || child.status !== 0 || !passed) {
    console.error(`${script}: failed (see qa-output/${result})`);
    if (report?.error) console.error(report.error);
    if (child.error) console.error(child.error.stack || child.error.message);
    console.error(`Exit status: ${child.status}${child.signal ? ', signal: ' + child.signal : ''}`);
    process.exit(1);
  }
  console.log(`${script}: passed`);
}
