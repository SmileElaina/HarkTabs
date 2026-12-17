'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fp = require('../file-preview');
const mv = require('../media-viewer');

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('resolveLocalFile & previewFile：支持相对路径、纯文件名深度查找、行号锚点与图片/代码预览', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-fp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sub = path.join(root, 'artifacts');
  fs.mkdirSync(sub, { recursive: true });
  const imgPath = path.join(sub, 'preview-compare-r5-dark.png');
  const pyPath = path.join(root, 'build_r5.py');
  fs.writeFileSync(imgPath, TINY_PNG);
  fs.writeFileSync(pyPath, 'import os\nprint("r5")\n', 'utf8');

  const img = await fp.previewFile('preview-compare-r5-dark.png', { cwd: root });
  assert.equal(img.ok, true);
  assert.equal(img.result.kind, 'image');
  assert.equal(img.result.mime, 'image/png');
  assert.match(img.result.dataUrl, /^data:image\/png;base64,/);

  const txt = await fp.previewFile('build_r5.py#L2', { roots: [root] });
  assert.equal(txt.ok, true);
  assert.equal(txt.result.kind, 'text');
  assert.equal(txt.result.line, 2);
  assert.match(txt.result.text, /print\("r5"\)/);

  const fileUri = 'file:///' + pyPath.replace(/\\/g, '/') + ':1:5';
  const viaUri = await fp.previewFile(fileUri, { roots: [root] });
  assert.equal(viaUri.ok, true);
  assert.equal(viaUri.result.line, 1);
});

test('安全边界：拒绝 UNC 网络路径、工作区外文件、符号链接越界、.env/.ssh/HarkMCP 敏感文件', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-fp-sec-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-fp-out-'));
  t.after(() => [root, outside].forEach(d => fs.rmSync(d, { recursive: true, force: true })));

  fs.writeFileSync(path.join(outside, 'secret.py'), 'SECRET = 1\n');
  fs.writeFileSync(path.join(root, '.env'), 'API_KEY=xyz\n');
  fs.writeFileSync(path.join(root, 'cert.pem'), 'PRIVATE\n');
  fs.mkdirSync(path.join(root, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(root, '.ssh', 'config'), 'Host *\n');

  assert.equal(fp.cleanInputPath('\\\\evil\\share\\a.png', { platform: 'win32' }), null);
  assert.equal(fp.cleanInputPath('file://evil/share/a.png', { platform: 'win32' }), null);
  assert.equal(fp.cleanInputPath('C:\\proj\\a.txt:hidden', { platform: 'win32' }), null);

  assert.equal((await fp.previewFile(path.join(outside, 'secret.py'), { roots: [root] })).ok, false);
  assert.equal((await fp.previewFile('.env', { roots: [root] })).ok, false);
  assert.equal((await fp.previewFile('cert.pem', { roots: [root] })).ok, false);
  assert.equal((await fp.previewFile('.ssh/config', { roots: [root] })).ok, false);

  const linkDir = path.join(root, 'linked');
  fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await fp.previewFile(path.join(linkDir, 'secret.py'), { roots: [root] })).ok, false);
});

test('extractFileRefs 与 looksLikeFileToken：准确提取回复中的本地图片和脚本文件名', () => {
  const msg = [
    '暗底对照图：`preview-compare-r5-dark.png`',
    '明底对照图：`preview-compare-r5-light.png`',
    '源脚本：[build_r5.py](file:///e:/proj/build_r5.py#L18)',
    '普通命令：`npm run test`、网址：[文档](https://hark.com/a.png)'
  ].join('\n');
  const refs = fp.extractFileRefs(msg);
  assert.deepEqual(refs, ['e:/proj/build_r5.py', 'preview-compare-r5-dark.png', 'preview-compare-r5-light.png']);
  assert.equal(mv.looksLikeFileToken('preview-compare-r5-dark.png'), true);
  assert.equal(mv.looksLikeFileToken('src/main.kt:42'), true);
  assert.equal(mv.looksLikeFileToken('https://hark.com/a.png'), false);
  assert.equal(mv.looksLikeFileToken('npm run test'), false);
});
