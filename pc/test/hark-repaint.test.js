'use strict';
// Hark 页面只剩主题壁纸、内容不显示：「修复页面错位」在开着跟随主题时也要修好，切换 / 窗口变化后自动轻量重画
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path');
const { repaintSteps, shouldAutoRepaint, LIVE_OFF_JS, REPAINT_WAIT_MS, AUTO_REPAINT_GAP_MS } = require('../hark-repaint');

test('手动修复 + 开着跟随主题：先撤主题、重画、再套回（和用户手动关跟随主题再修复一样）', () => {
  assert.deepEqual(repaintSteps({ hark: true, skin: true, live: true, manual: true }), ['unskin', 'settle', 'reskin']);
  assert.deepEqual(repaintSteps({ hark: true, skin: true, live: false, manual: true }), ['unskin', 'settle', 'reskin']);
  assert.ok(REPAINT_WAIT_MS >= 100 && REPAINT_WAIT_MS <= 500, '撤掉主题的时间要够页面画两三帧，又不能久到明显闪');
});

test('手动修复 + 没套主题：照旧只排版重绘', () => {
  assert.deepEqual(repaintSteps({ hark: true, skin: false, live: false, manual: true }), ['settle']);
  assert.deepEqual(repaintSteps({ hark: false, skin: true, live: true, manual: true }), ['settle']);
});

test('自动重画：只在套着主题时做，不闪（不撤主题）', () => {
  assert.deepEqual(repaintSteps({ hark: true, skin: true, live: true }), ['restyle', 'restart-live']);
  assert.deepEqual(repaintSteps({ hark: true, skin: true, live: false }), ['restyle']);
  assert.deepEqual(repaintSteps({ hark: true, skin: false, live: false }), []);
  assert.deepEqual(repaintSteps({ hark: false, skin: true, live: true }), []);
  for (const live of [true, false]) assert.ok(!repaintSteps({ hark: true, skin: true, live }).includes('unskin'));
});

test('自动重画：只给当前显示的同一个页面做，并且有间隔', () => {
  const now = 100000;
  assert.equal(shouldAutoRepaint({ isCurrent: true, sameView: true, lastAt: 0, now }), true);
  assert.equal(shouldAutoRepaint({ isCurrent: false, sameView: true, lastAt: 0, now }), false);
  assert.equal(shouldAutoRepaint({ isCurrent: true, sameView: false, lastAt: 0, now }), false);
  assert.equal(shouldAutoRepaint({ isCurrent: true, sameView: true, lastAt: now - 10, now }), false);
  assert.equal(shouldAutoRepaint({ isCurrent: true, sameView: true, lastAt: now - AUTO_REPAINT_GAP_MS, now }), true);
});

test('拿下动态壁纸画布用的是 FxLive.set(false)', () => {
  assert.match(LIVE_OFF_JS, /FxLive\.set\(false\)/);
});

// main.js 接线：修复页面错位走手动重画；切到 Hark 账号和窗口变化后走自动重画；撤主题期间 skinFor 必须是 false
test('main.js 接线', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const fn = name => { const i = src.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i)); };
  assert.match(fn('fixLayout'), /repaintHark\(id, e\.view, true\)/);
  assert.match(fn('show'), /repaintHark\(target, v\)/);
  assert.match(fn('relayoutSoon'), /repaintHark\(current, v\)/);
  assert.match(src, /const skinFor = wc => !harkUnskinned\.has\(wc\) && /);
  const rp = fn('repaintHark');
  assert.match(rp, /harkUnskinned\.add\(wc\)/);
  assert.match(rp, /harkUnskinned\.delete\(wc\)/);
  assert.match(rp, /applyHarkCSS\(wc, true, id\)/);
});
