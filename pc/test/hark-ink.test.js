'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../hark-ink');

test('parseColor：rgb / rgba / 斜杠写法 / 十六进制', () => {
  assert.deepEqual(h.parseColor('rgb(10, 20, 30)'), [10, 20, 30, 1]);
  assert.deepEqual(h.parseColor('rgba(10,20,30,0.5)'), [10, 20, 30, 0.5]);
  assert.deepEqual(h.parseColor('rgb(10 20 30 / 50%)'), [10, 20, 30, 0.5]);
  assert.deepEqual(h.parseColor('#fff'), [255, 255, 255, 1]);
  assert.equal(h.parseColor('transparent'), null);
});

test('pickInk：夜主题深字落深底 → 改浅字；昼主题白字落浅药丸 → 改深字；对比度够就不动', () => {
  const navy = [20, 24, 48, 1];
  assert.equal(h.pickInk([30, 34, 60, 1], navy), 'light');
  assert.equal(h.pickInk([255, 255, 255, 1], [240, 232, 245, 1]), 'dark');
  assert.equal(h.pickInk([232, 233, 240, 1], navy), '');
  assert.equal(h.pickInk([20, 20, 20, 1], [255, 255, 255, 1]), '');
});

test('pickInk：透明字（彩字渐变）和缺值不管', () => {
  assert.equal(h.pickInk([0, 0, 0, 0], [0, 0, 0, 1]), '');
  assert.equal(h.pickInk(null, [0, 0, 0, 1]), '');
  assert.equal(h.pickInk([0, 0, 0, 1], null), '');
});

test('isBgLayer：只认铺满视口且不接收点击的画布 / 视频，卡片里的画面不算', () => {
  assert.equal(h.isBgLayer({ width: 1280, height: 800 }, 1280, 800, { pointerNone: true }), true);
  assert.equal(h.isBgLayer({ width: 1280, height: 800 }, 1280, 800, { deco: true }), true);
  assert.equal(h.isBgLayer({ width: 1280, height: 800 }, 1280, 800, { fixed: true }), false); // 放大的实时画面
  assert.equal(h.isBgLayer({ width: 510, height: 380 }, 1280, 800, { pointerNone: true }), false); // 授权 / 浏览器实时画面卡片
  assert.equal(h.isBgLayer({ width: 1280, height: 800 }, 1280, 800, {}), false);                 // 大但能点：不藏
  assert.equal(h.isBgLayer({ width: 1280, height: 800 }, 1280, 800, { pointerNone: true, controls: true }), false);
});

test('inkScript：生成的页面脚本能被解析，重复注入走 reset', () => {
  const src = h.inkScript('#11131a');
  assert.doesNotThrow(() => new Function(src));
  assert.match(src, /window\.__htInk\.reset/);
  assert.match(src, /data-ht-ink/);
  assert.match(src, /data-ht-bg/);
});
