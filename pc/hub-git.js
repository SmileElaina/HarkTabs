'use strict';
// 本地统筹中心 · 宿主机上的 Git / 脚本操作。命令都用参数数组（execFile，不经 shell），由调用方注入 exec 便于测试。
//  worktree 创建：git fetch（可关）→ git worktree add -b <执行者>/<任务> <worktrees>\<任务> <baseRef>，记下 baseSha
//  worktree 删除：只 git worktree remove（不加 --force，不删分支）；先查是否干净、是否已合入 main（含 squash 合并：按文件内容判定）
//  网关提交：只在宿主机本地调 %APPDATA%\HarkTabs\bin\ 下的已配置网关脚本 -Cmd commit（只提交不推送）
//  邮箱 pump：调 %APPDATA%\HarkTabs\bin\ 下的已配置邮箱脚本（处理 VM 交换区 handoff\requests → results）
// 宿主机脚本只从 HarkTabs 数据目录的 bin\ 运行，不从交换区或别的位置运行。
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { slugOf } = require('./hub-store');

const GIT_SAFE = ['-c', 'core.fsmonitor=false'];
function defaultExec(file, args, { cwd, timeout = 120000 } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || error?.message || '') });
    });
  });
}
const pathKey = (p, platform) => { const r = path.resolve(String(p)); return platform === 'win32' ? r.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : r.replace(/\/+$/, ''); };
const sameDir = (a, b, platform) => pathKey(a, platform) === pathKey(b, platform);
const inside = (c, p, platform) => { const sep = platform === 'win32' ? '\\' : '/'; return pathKey(c, platform).startsWith(pathKey(p, platform) + sep); };
const firstLine = s => String(s || '').split(/\r?\n/).find(l => l.trim()) || '';
// 已存在的目录取真实路径再比较：Windows 上 8.3 短名（C:\Users\RUNNER~1\…）和 git 列出的长路径要当成同一个目录
const realDir = p => { try { return fs.realpathSync.native(String(p)); } catch { return String(p); } };

function createHubGit({ exec = defaultExec, platform = process.platform, binDir, exists = fs.existsSync } = {}) {
  const git = (cwd, args, opts = {}) => exec('git', [...GIT_SAFE, ...args], { cwd, ...opts });
  const must = async (cwd, args, what, opts) => {
    const r = await git(cwd, args, opts);
    if (r.code !== 0) throw Error(`${what}失败：${firstLine(r.stderr) || firstLine(r.stdout) || 'exit ' + r.code}`);
    return r.stdout.trim();
  };
  function repoOf(config, name) {
    const repo = config?.repos?.[name];
    if (!repo?.main || !repo?.worktrees) throw Error('统筹中心配置里没有这个仓库的 main / worktrees 位置：' + name);
    if (sameDir(repo.main, repo.worktrees, platform) || inside(repo.worktrees, repo.main, platform)) throw Error('worktrees 目录不能在 main 里面');
    return repo;
  }
  // 只接受 worktrees 容器下一层、名字等于任务短名的目录；拒绝 main/
  function worktreePath(repo, slug) {
    const p = path.join(repo.worktrees, slugOf(slug));
    if (sameDir(p, repo.main, platform) || inside(p, repo.main, platform) || !inside(p, repo.worktrees, platform)) throw Error('worktree 位置不对');
    return p;
  }
  // 创建前的计划（给确认框看），不改任何东西
  async function planCreate(config, task) {
    const repo = repoOf(config, task.repo);
    const p = worktreePath(repo, task.slug);
    if (exists(p)) throw Error('这个位置已经有文件夹：' + p);
    await must(repo.main, ['rev-parse', '--git-dir'], '检查主仓库');
    const branchTaken = (await git(repo.main, ['show-ref', '--verify', '--quiet', 'refs/heads/' + task.branch])).code === 0;
    if (branchTaken) throw Error('分支已存在：' + task.branch + '（续做 / 转交请沿用原 worktree，不新建）');
    return { repo: task.repo, main: repo.main, path: p, name: task.slug, branch: task.branch, baseRef: repo.baseRef || 'origin/main', fetch: repo.fetch !== false };
  }
  async function create(plan) {
    if (plan.fetch) await must(plan.main, ['fetch', '--no-tags', 'origin'], 'git fetch', { timeout: 300000 });
    const baseSha = await must(plan.main, ['rev-parse', '--verify', plan.baseRef + '^{commit}'], '读取 ' + plan.baseRef);
    await must(plan.main, ['worktree', 'add', '-b', plan.branch, plan.path, baseSha], 'git worktree add', { timeout: 300000 });
    return { baseSha, path: plan.path, name: plan.name, branch: plan.branch, createdAt: Date.now() };
  }
  // HEAD 是否已合入 ref：
  //  1. HEAD 是 ref 的祖先（普通合并 / 快进）→ 'ancestor'
  //  2. squash 合并：分支相对分叉点改过的每个文件，在 ref 里的内容都和 HEAD 一样 → 'squash'
  //     （main 之后又改过这些文件时判不出，回落为「未合入」= 每次确认；不会把没合入的判成已合入，除非分支的改动本来就和 main 一致）
  //  判不出（文件太多、命令失败）→ ''（按未合入处理）
  async function mergedInto(cwd, head, ref) {
    const r = await git(cwd, ['merge-base', '--is-ancestor', head, ref]);
    if (r.code === 0) return 'ancestor';
    if (r.code !== 1) return '';
    const base = await git(cwd, ['merge-base', head, ref]);
    if (base.code !== 0 || !base.stdout.trim()) return '';
    const names = await git(cwd, ['diff', '--name-only', '-z', '--no-renames', base.stdout.trim(), head]);
    if (names.code !== 0) return '';
    const files = names.stdout.split('\0').filter(Boolean);
    if (!files.length) return '';
    if (files.length > 1000 || files.reduce((n, f) => n + f.length + 3, 0) > 24000) return ''; // 命令行太长：判不出
    const same = await git(cwd, ['--literal-pathspecs', 'diff', '--quiet', head, ref, '--', ...files]);
    return same.code === 0 ? 'squash' : '';
  }
  // 只读检查：是否登记在主仓库的 worktree 列表里、是否干净、HEAD 是否已合入 main（本地 main 或 origin/main 任一）
  async function inspect(config, task) {
    const repo = repoOf(config, task.repo);
    const p = task.worktree?.path || worktreePath(repo, task.slug);
    if (!sameDir(p, worktreePath(repo, task.slug), platform)) throw Error('任务记录里的 worktree 位置和任务短名不符');
    const listing = await must(repo.main, ['--no-optional-locks', 'worktree', 'list', '--porcelain'], '读取 worktree 列表');
    const want = realDir(p);
    const registered = listing.split(/\r?\n/).some(l => l.startsWith('worktree ') && (sameDir(l.slice(9), p, platform) || sameDir(realDir(l.slice(9)), want, platform)));
    if (!registered) return { path: p, registered: false, clean: false, merged: false, head: '' };
    const status = await git(p, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']);
    const head = (await git(p, ['rev-parse', 'HEAD'])).stdout.trim();
    let merged = false, mergedBy = '';
    for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) {
      const how = await mergedInto(repo.main, head || 'HEAD', ref);
      if (how) { merged = true; mergedBy = how; break; }
    }
    return { path: p, registered: true, clean: status.code === 0 && !status.stdout.trim(), dirtyCount: status.stdout.trim() ? status.stdout.trim().split(/\r?\n/).length : 0,
      merged, mergedBy, head, main: repo.main, name: task.slug, branch: task.branch };
  }
  async function remove(info) {
    if (!info.registered) throw Error('这个目录不是主仓库登记的 worktree，不删除');
    // 不加 --force：有未提交改动时 git 自己会拒绝。分支保留
    await must(info.main, ['worktree', 'remove', info.path], 'git worktree remove', { timeout: 120000 });
    return { removed: info.path, branchKept: info.branch };
  }
  function script(file, what) {
    if (!binDir) throw Error('没有配置 HarkTabs 的 bin 目录');
    if (platform !== 'win32') throw Error(`${what}只在 Windows 宿主机上运行`);
    if (!file || !inside(file, binDir, platform) || !/\.ps1$/i.test(file)) throw Error(`${what}脚本只能放在 ${binDir} 里`);
    if (!exists(file)) throw Error(`找不到${what}脚本：${file}`);
    return file;
  }
  const ps = (file, args, timeout) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { cwd: binDir, timeout });
  // 网关代提交：只提交不推送；网关自己拒绝 main / master / 分离 HEAD，提交期间加锁
  async function commit(config, task, messageFile) {
    const file = script(config?.gateway?.script, '网关');
    const r = await ps(file, ['-Cmd', 'commit', '-Name', slugOf(task.slug), '-InputFile', messageFile], 180000);
    return { code: r.code, output: (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim().slice(-4000) };
  }
  async function pump(config) {
    const p = config?.pump || {};
    const file = script(p.script, '邮箱 pump ');
    const args = (Array.isArray(p.args) ? p.args : []).filter(a => typeof a === 'string' && /^[-\w.:\\/]{1,200}$/.test(a)).slice(0, 10);
    const r = await ps(file, args, 120000);
    return { code: r.code, output: (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim().slice(-4000), at: Date.now() };
  }
  return { planCreate, create, inspect, remove, commit, pump, worktreePath };
}

module.exports = { createHubGit, defaultExec };
