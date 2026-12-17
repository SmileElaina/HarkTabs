'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../storage-clean');
const W = path.win32;

const UD = 'C:\\Users\\me\\AppData\\Roaming\\HarkTabs';
const HOME = 'C:\\Users\\me';
const ENV = { APPDATA: 'C:\\Users\\me\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' };
const deny = S.denyDirs({ home: HOME, env: ENV, p: W });
const opts = { roots: [UD, 'C:\\Users\\me\\AppData\\Local\\hark-tabs-updater'], deny, p: W };

test('normId：分区目录名不分大小写、解码转义、去掉 persist:', () => {
  assert.equal(S.normId('GitHub-2'), 'github-2');
  assert.equal(S.normId('persist%3Amail-1'), 'mail-1');
  assert.equal(S.normId('%E8%B4%A6'), '账');
});

test('isInside：严格在里面才算，大小写不敏感（Windows）', () => {
  assert.ok(S.isInside(UD + '\\Cache', UD, W));
  assert.ok(S.isInside(UD.toUpperCase() + '\\cache', UD, W));
  assert.ok(!S.isInside(UD, UD, W));
  assert.ok(!S.isInside(UD + '-Preview\\Cache', UD, W));
  assert.ok(!S.isInside(UD + '\\..\\Antigravity', UD, W));
});

test('checkTarget：只放行 userData 里的路径', () => {
  assert.ok(S.checkTarget(UD + '\\Partitions\\a1\\Cache', opts).ok);
  assert.ok(S.checkTarget('C:\\Users\\me\\AppData\\Local\\hark-tabs-updater\\pending', opts).ok);
  assert.ok(!S.checkTarget(UD, opts).ok, '根目录本身不能删');
  assert.ok(!S.checkTarget('relative\\Cache', opts).ok);
  assert.ok(!S.checkTarget(UD + '\\*', opts).ok);
  assert.ok(!S.checkTarget('C:\\Windows\\Temp\\x', opts).ok);
  assert.ok(!S.checkTarget(UD + '\\..\\..\\..\\.codex', opts).ok);
});

test('checkTarget：其它程序的目录（.codex/.gemini/Antigravity/ZCode）和它们的上级一律拒绝', () => {
  for (const d of ['C:\\Users\\me\\.codex\\sessions', 'C:\\Users\\me\\.gemini', 'C:\\Users\\me\\AppData\\Roaming\\Antigravity\\x',
    'C:\\Users\\me\\AppData\\Local\\Programs\\ZCode', 'C:\\Users\\me\\AppData\\Local\\ZCode\\cache']) {
    const r = S.checkTarget(d, { ...opts, roots: [HOME] });
    assert.equal(r.ok, false, d); assert.match(r.reason, /其它程序/);
  }
  // 根目录放得再宽，也不能删到它们的上级
  assert.equal(S.checkTarget('C:\\Users\\me\\AppData', { ...opts, roots: [HOME] }).ok, false);
  // 即使有人把 deny 目录放进了白名单根目录里
  assert.equal(S.checkTarget(UD + '\\.codex', { ...opts, deny: [UD + '\\.codex'] }).ok, false);
});

test('looksLikeAppData：只认 HarkTabs 的数据目录名', () => {
  assert.ok(S.looksLikeAppData(UD, W));
  assert.ok(S.looksLikeAppData('C:\\x\\hark-tabs', W));
  assert.ok(S.looksLikeAppData('C:\\x\\HarkTabs-Preview', W));
  assert.ok(!S.looksLikeAppData('C:\\Users\\me\\AppData\\Roaming', W));
  assert.ok(!S.looksLikeAppData('C:\\', W));
});

test('orphanPartitions：已删除账号的分区，在用的和刚建的不算', () => {
  const now = 1e12;
  const entries = [
    { name: 'a1', isDir: true, mtimeMs: now - 864e5 }, { name: 'GitHub', isDir: true, mtimeMs: 0 },
    { name: 'gone', isDir: true, mtimeMs: now - 864e5 }, { name: 'reg-new', isDir: true, mtimeMs: now - 1000 },
    { name: 'busy', isDir: true, mtimeMs: 0 }, { name: 'file.txt', isDir: false, mtimeMs: 0 }
  ];
  const r = S.orphanPartitions(entries, { keep: ['a1', 'github', 'chatgpt'], inUse: ['BUSY'], now });
  assert.deepEqual(r.map(e => e.name), ['gone']);
});

test('oldLogs：只挑超过 N 天的，正在写的日志永远保留', () => {
  const now = Date.UTC(2026, 10, 19);
  const day = 864e5;
  const files = [
    { name: 'harktabs.log', mtimeMs: now - 30 * day }, { name: 'harktabs.log.old', mtimeMs: now - 8 * day },
    { name: 'mcp-2026-11-18.log', mtimeMs: now - 1 * day }, { name: 'chatgpt-nav.json', mtimeMs: now - 99 * day },
    { name: 'mcp-2026-10-01.log', mtimeMs: now - 49 * day }
  ];
  assert.deepEqual(S.oldLogs(files, { now, keepDays: 7 }).map(f => f.name), ['harktabs.log.old', 'mcp-2026-10-01.log']);
  assert.deepEqual(S.oldLogs(files, { now, keepDays: 60 }).map(f => f.name), []);
  assert.equal(S.oldLogs(files, { now, keepDays: 0 }).length, 3);
});

test('oldInstaller：只认 HarkTabs 自己的旧版安装包', () => {
  assert.ok(S.oldInstaller('HarkTabs-Setup-0.14.12.exe', '0.14.13'));
  assert.ok(S.oldInstaller('HarkTabs-0.9.1-portable.zip', '0.14.13'));
  assert.ok(S.oldInstaller('HarkTabs-Setup-0.14.12 (1).exe', '0.14.13'));
  assert.ok(!S.oldInstaller('HarkTabs-Setup-0.14.13.exe', '0.14.13'), '当前版本不删');
  assert.ok(!S.oldInstaller('HarkTabs-Setup-1.0.0.exe', '0.14.13'), '更新的不删');
  assert.ok(!S.oldInstaller('Antigravity-Setup-0.1.0.exe', '0.14.13'));
  assert.ok(!S.oldInstaller('HarkTabs-Setup-0.14.12.exe.txt', '0.14.13'));
  assert.ok(!S.oldInstaller('我的HarkTabs-Setup-0.1.0.exe', '0.14.13'));
  assert.equal(S.cmpVer('0.14.9', '0.14.13'), -1);
});

test('strayTemp：写到一半的 .tmp / .new 超过 1 小时才算', () => {
  const now = 1e12;
  const r = S.strayTemp([{ name: 'brain.json.tmp', mtimeMs: now - 7200e3 }, { name: 'reg.json.new', mtimeMs: now - 60e3 }, { name: 'config.json', mtimeMs: 0 }], { now });
  assert.deepEqual(r.map(f => f.name), ['brain.json.tmp']);
});

test('fmtSize / planText', () => {
  assert.equal(S.fmtSize(512), '512 B');
  assert.equal(S.fmtSize(1536), '1.5 KB');
  assert.equal(S.fmtSize(300 * 1048576), '300 MB');
  assert.equal(S.fmtSize(2.5 * 1073741824), '2.50 GB');
  const p = S.planText([{ name: '缓存', bytes: 2048, count: 3 }, { name: '日志', bytes: 0, count: 0 }]);
  assert.equal(p.total, 2048); assert.deepEqual(p.lines, ['· 缓存：2.0 KB（3 项）']);
});

test('dirSize / removeTree：统计、删除，不跟随符号链接，删不掉的跳过', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-storage-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'Cache', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Cache', 'a'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(root, 'Cache', 'sub', 'b'), Buffer.alloc(24));
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
    fs.symlinkSync(outside, path.join(root, 'Cache', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(await S.dirSize(path.join(root, 'Cache')), 1024);
    const r = await S.removeTree(path.join(root, 'Cache'));
    assert.equal(r.freed, 1024); assert.equal(r.files, 2);
    assert.ok(r.skipped.some(s => s.code === 'SYMLINK'));
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), '链接指向的目录不能被删');
    // 模拟被占用：unlink 抛 EBUSY，不中断
    fs.writeFileSync(path.join(root, 'x1'), 'a'); fs.writeFileSync(path.join(root, 'x2'), 'b');
    fs.mkdirSync(path.join(root, 'd')); fs.renameSync(path.join(root, 'x1'), path.join(root, 'd', 'x1')); fs.renameSync(path.join(root, 'x2'), path.join(root, 'd', 'x2'));
    const fsp = { ...fs.promises, unlink: async p => { if (p.endsWith('x1')) { const e = Error('busy'); e.code = 'EBUSY'; throw e; } return fs.promises.unlink(p); } };
    const r2 = await S.removeTree(path.join(root, 'd'), fsp);
    assert.deepEqual(r2.skipped.map(s => [path.basename(s.path), s.code]), [['x1', 'EBUSY']]);
    assert.ok(!fs.existsSync(path.join(root, 'd', 'x2')));
    assert.ok(fs.existsSync(path.join(root, 'd', 'x1')));
    assert.deepEqual(await S.removeTree(path.join(root, 'nope')), { freed: 0, files: 0, skipped: [] });
    const l = await S.list(root);
    assert.deepEqual(l.map(e => e.name).sort(), ['Cache', 'd']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});
