'use strict';
// 找出占用本机端口的进程（Windows：netstat -ano），用于 MCP 服务「端口被占用」时结束残留的旧进程。
// 典型情况：HarkTabs 更新或被强制结束时，它启动的 hark_mcp.py 没有一起退出，仍然占着 8765。

// netstat -ano 的输出 → 在这个端口上监听的 PID 列表（IPv4 / IPv6 都算）
function parseNetstat(text, port) {
  const want = String(Number(port));
  const pids = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 5 || !/^TCP$/i.test(p[0])) continue;
    const local = p[1], foreign = p[2], pid = Number(p[p.length - 1]);
    if (local.slice(local.lastIndexOf(':') + 1) !== want) continue;
    // 状态列通常是 LISTENING；兼容本地化的系统：对端是 0.0.0.0:0 / [::]:0 / *:* 也当作监听
    const listening = /LISTEN/i.test(p[3] || '') || /^(0\.0\.0\.0:0|\[::\]:0|\*:\*)$/.test(foreign);
    if (listening && Number.isInteger(pid) && pid > 4) pids.add(pid);
  }
  return [...pids];
}

// PowerShell 的 ConvertTo-Json 输出 → { pid, name, cmd }
function parseProcessJson(text) {
  try {
    const o = JSON.parse(String(text || '').trim());
    const x = Array.isArray(o) ? o[0] : o;
    if (!x) return null;
    return { pid: Number(x.ProcessId) || 0, name: String(x.Name || ''), cmd: String(x.CommandLine || '') };
  } catch { return null; }
}

// 是不是 HarkTabs 自带 / 用户配置的那种本机 MCP 服务（命令行里有 hark_mcp.py）
const isHarkMcpProcess = info => /hark_mcp\.py/i.test(info?.cmd || '');

module.exports = { parseNetstat, parseProcessJson, isHarkMcpProcess };
