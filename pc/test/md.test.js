'use strict';
// 本地 agent 页的 Markdown 渲染：排版正确，并且原文里的 HTML 一律被转义
const test = require('node:test');
const assert = require('node:assert');
const { render } = require('../md.js');

test('标题、列表、任务框、引用、表格、分隔线', () => {
  const h = render('# 标题\n\n- 一\n- 二\n  - 子项\n\n1. a\n2. b\n\n- [x] 完成\n- [ ] 待办\n\n> 引用\n\n| A | B |\n|---|--:|\n| 1 | 2 |\n\n---');
  assert.match(h, /<h1>标题<\/h1>/);
  assert.match(h, /<ul><li>一<\/li><li>二<ul><li>子项<\/li><\/ul><\/li><\/ul>/);
  assert.match(h, /<ol><li>a<\/li><li>b<\/li><\/ol>/);
  assert.match(h, /class="task done"/);
  assert.match(h, /<blockquote><p>引用<\/p><\/blockquote>/);
  assert.match(h, /<th>A<\/th><th style="text-align:right">B<\/th>/);
  assert.match(h, /<hr>/);
});
test('代码块：语言标签、复制按钮、diff 着色；没闭合（流式）也能显示', () => {
  const h = render('```js\nconst a = 1;\n```\n\n```diff\n-old\n+new\n```\n\n```python\ndef f():');
  assert.match(h, /<span>js<\/span><button class="cb-copy"/);
  assert.match(h, /class="dl d-del">-old/);
  assert.match(h, /class="dl d-add">\+new/);
  assert.match(h, /<span class="tk-k">def<\/span> f\(\):/);
});
test('行内：粗体、斜体、行内代码、链接、文件引用；下划线变量名不变斜体', () => {
  const h = render('**粗** *斜* `a<b` [站](https://x.com) [main.js](E:\\a\\main.js:12) snake_case_name');
  assert.match(h, /<b>粗<\/b> <i>斜<\/i> <code>a&lt;b<\/code>/);
  assert.match(h, /<a href="https:\/\/x.com"/);
  assert.match(h, /<span class="fref" title="E:\\a\\main.js:12"[^>]*>main.js<\/span>/);
  assert.match(h, /snake_case_name/);
});
test('安全：HTML 和危险链接都不会生效', () => {
  const h = render('<img src=x onerror=alert(1)> [x](javascript:alert(1)) "引号"\n\n```html\n<script>alert(1)</script>\n```');
  assert.ok(!/<img|<script|href="javascript/i.test(h));
  assert.match(h, /&lt;img src=x/);
});

test('图片 ![说明](路径) 画成占位，等页面读图替换', () => {
  const h = render('看 ![雨夜便利店](C:\\a\\b.png)');
  assert.match(h, /<span class="mdimg" data-img="C:\\a\\b.png"[^>]*>雨夜便利店<\/span>/);
  assert.doesNotMatch(h, /!<span/);
});
