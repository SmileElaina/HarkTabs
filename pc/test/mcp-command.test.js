'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveCommand } = require('../mcp-command');
const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\user\\AppData\\Local' };

test('bare cloudflared resolves installed executable while preserving arguments', () => {
  const executable = 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe';
  const options = { platform: 'win32', env, exists: file => file === executable };
  assert.equal(resolveCommand('cloudflared tunnel run --url localhost:8765 hark-mcp', options), `"${executable}" tunnel run --url localhost:8765 hark-mcp`);
  assert.equal(resolveCommand('  CLOUDFLARED.EXE tunnel run name', options), `  "${executable}" tunnel run name`);
});

test('falls back to Program Files and WinGet locations', () => {
  for (const executable of ['C:\\Program Files\\cloudflared\\cloudflared.exe', 'C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\cloudflared.exe']) {
    assert.equal(resolveCommand('cloudflared version', { platform: 'win32', env, exists: file => file === executable }), `"${executable}" version`);
  }
});

test('leaves explicit paths, unrelated commands and unavailable binaries unchanged', () => {
  const unchanged = ['"C:\\Program Files\\cloudflared\\cloudflared.exe" tunnel run name', 'C:\\bin\\cloudflared.exe tunnel run name', 'echo cloudflared tunnel', 'py hark_mcp.py', 'cloudflared-other version'];
  for (const command of unchanged) assert.equal(resolveCommand(command, { platform: 'win32', env, exists: () => true }), command);
  assert.equal(resolveCommand('cloudflared version', { platform: 'linux', env, exists: () => true }), 'cloudflared version');
  assert.equal(resolveCommand('cloudflared version', { platform: 'win32', env, exists: () => false }), 'cloudflared version');
});
