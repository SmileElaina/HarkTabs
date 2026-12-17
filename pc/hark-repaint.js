'use strict';
// Hark 页面「只剩主题壁纸、内容不显示」的重画（纯逻辑，有单测：test/hark-repaint.test.js）
//
// 现象：开着「Hark 页面跟随主题」（尤其 ★ 高级主题的动态壁纸）时，切换账号 / 窗口还原后，Hark 页面偶尔只画出壁纸，
// 页面内容不出来。右键「修复页面错位」只重设尺寸、重绘，不动主题，所以不管用；
// 用户手动「关掉跟随主题 → 修复页面错位 → 再打开」能恢复——说明要让页面在没有主题样式 / 动态壁纸画布的状态下重新画一遍。
//
// 两种做法：
//  - 手动（右键「修复页面错位」）：照用户的办法自动做一遍——先撤掉主题样式和动态壁纸，排版 + 重绘，稍等再套回去（会闪一下，换来一定修好）
//  - 自动（切到 Hark 账号、窗口最大化 / 还原 / 改 DPI 等之后）：不闪的轻量版——重新插一份主题样式（先插新再撤旧，整页重算样式），
//    动态壁纸画布拿下来再放回去（重建画布图层）
const REPAINT_WAIT_MS = 180;   // 手动修复：撤掉主题后等多久再套回（给页面两三帧不带主题地画一遍）
const AUTO_REPAINT_GAP_MS = 1500; // 自动重画：同一个页面两次之间至少隔这么久，免得连续触发（窗口拖动时）

// 返回要做的步骤：
//  'unskin'       先撤掉主题样式和动态壁纸
//  'settle'       重新排版、少 1 像素再恢复、重绘
//  'reskin'       （等 REPAINT_WAIT_MS 后）把主题样式和动态壁纸套回去
//  'restyle'      重新插一份当前样式（先插新再撤旧，不闪）
//  'restart-live' 动态壁纸画布拿下来再放回去
function repaintSteps({ hark, skin, live, manual } = {}) {
  if (!hark) return manual ? ['settle'] : [];
  if (manual) return skin ? ['unskin', 'settle', 'reskin'] : ['settle'];
  if (!skin) return [];
  return live ? ['restyle', 'restart-live'] : ['restyle'];
}

// 自动重画要不要做：只给当前显示着的同一个 Hark 页面做，并且离上一次够久
function shouldAutoRepaint({ isCurrent, sameView, lastAt = 0, now = Date.now() } = {}) {
  if (!isCurrent || !sameView) return false;
  return !lastAt || now - lastAt >= AUTO_REPAINT_GAP_MS;
}

// 把动态壁纸画布拿下来（FxLive.set(false) 会移除画布，之后 applyHarkLive 再放回去）
const LIVE_OFF_JS = 'window.FxLive&&window.FxLive.set(false)';

module.exports = { repaintSteps, shouldAutoRepaint, LIVE_OFF_JS, REPAINT_WAIT_MS, AUTO_REPAINT_GAP_MS };
