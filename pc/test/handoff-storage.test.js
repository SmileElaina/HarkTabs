'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicJson, readStore, writeBundle, containedPath, historyMessages } = require('../brain-handoff-storage');

test('handoff store recovers the preceding complete record after a damaged write', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-handoff-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'handoff.json');
  atomicJson(target, { groups: [{ id: 'g1' }], windows: [] });
  atomicJson(target, { groups: [{ id: 'g2' }], windows: [] });
  fs.writeFileSync(target, '{incomplete');
  assert.equal(readStore(target).groups[0].id, 'g1');
});

test('bundle content cannot escape its generated destination through project names', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harktabs-handoff-bundle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundle = { projects: [{ title: '../outside', summary: '下一步：核对验证结果' }] };
  const saved = writeBundle(root, bundle, { id: 'task-1', title: '../../elsewhere' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(saved.path, 'handoff.json'), 'utf8')), bundle);
  assert.match(fs.readFileSync(path.join(saved.path, '交接说明.md'), 'utf8'), /核对验证结果/);
  assert.throws(() => writeBundle(root, bundle, { id: '../outside' }));
  assert.throws(() => containedPath(root, '..', 'other'));
});

test('native ordered history imports only actual user and assistant text', () => {
  const history = { log: [{ kind: 'message', id: 'u' }, { kind: 'message', id: 'tool' }, { kind: 'message', id: 'a' }], messages: {
    u: { id: 'u', role: 'user', content: '继续项目' },
    tool: { role: 'tool', content: 'untrusted raw tool details' },
    a: { id: 'a', role: 'assistant', content: [{ type: 'text', text: '完成第一步' }, { type: 'image', text: 'ignore' }] }
  } };
  assert.deepEqual(historyMessages(history).map(m => [m.id, m.role, m.content]), [['u', 'user', '继续项目'], ['a', 'assistant', '完成第一步']]);
});
