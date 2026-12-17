'use strict';
const fs = require('node:fs');
const path = require('node:path');

// 裸写的 cloudflared：换成安装位置的完整路径。HarkTabs 先于 winget 安装启动时，进程 PATH 里没有它，
// 所以除了常见安装目录，还看 WinGet 的 Packages 目录，最后用（刷新过 PATH 的）where.exe 找。
function resolveCommand(command, { platform = process.platform, env = process.env, exists = fs.existsSync, readdir = fs.readdirSync, where } = {}) {
  if (platform !== 'win32' || !/^\s*cloudflared(?:\.exe)?(?=\s|$)/i.test(command)) return command;
  const candidates = [
    [env['ProgramFiles(x86)'], 'cloudflared', 'cloudflared.exe'],
    [env.ProgramFiles, 'cloudflared', 'cloudflared.exe'],
    [env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe']
  ].filter(parts => parts[0]).map(parts => path.win32.join(...parts));
  if (env.LOCALAPPDATA) {
    const packages = path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    try { for (const d of readdir(packages)) if (/^Cloudflare\.cloudflared/i.test(d)) candidates.push(path.win32.join(packages, d, 'cloudflared.exe')); } catch {}
  }
  let executable = candidates.find(f => { try { return exists(f); } catch { return false; } });
  if (!executable && typeof where === 'function') {
    try { executable = String(where('cloudflared') || '').split(/\r?\n/).map(s => s.trim()).find(s => /\.exe$/i.test(s)) || ''; } catch { executable = ''; }
  }
  return executable ? command.replace(/^(\s*)cloudflared(?:\.exe)?/i, (_, whitespace) => `${whitespace}"${executable}"`) : command;
}

module.exports = { resolveCommand };
