// 安卓的动态壁纸用同一份 fx-live.js（android/app/src/main/assets/fx-live.js），改了电脑版要同步复制过去
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
test('安卓 assets 里的 fx-live.js 和电脑版一致', () => {
  const pc = fs.readFileSync(path.join(__dirname, '..', 'fx-live.js'), 'utf8');
  const an = fs.readFileSync(path.join(__dirname, '..', '..', 'android', 'app', 'src', 'main', 'assets', 'fx-live.js'), 'utf8');
  assert.strictEqual(an, pc);
});
