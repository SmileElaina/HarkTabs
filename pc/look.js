// 把主进程发来的配色和字体应用到页面上
// 特效风格（极光 / 液态玻璃 / 魔女手账 / 星尘 / 霓虹）：在 <html> 上标 data-fx / data-mode，
// 打开「壁纸」时把底色调成半透明，让 fx.css 里的壁纸透出来。效果只由主题自己的开关控制，和「精简动效」无关。
const FX_ALPHA = { // 各底色保留多少不透明度
  star:   { side: .5,  bg: 0,   card: .62, hover: .55, active: .6,  inset: .5, btn: .6 },
  witch:  { side: .86, bg: .3,  card: .9,  hover: .8,  active: .85, inset: .7, btn: .85 },
  glass:  { side: .38, bg: 0,   card: .5,  hover: .45, active: .5,  inset: .4, btn: .5 },
  aurora: { side: .62, bg: 0,   card: .74, hover: .68, active: .72, inset: .6, btn: .72 },
  fubuki: { side: .74, bg: 0,   card: .84, hover: .78, active: .82, inset: .7, btn: .82 },
  neon:   { side: .88, bg: 0,   card: .92, hover: .9,  active: .9,  inset: .85, btn: .9 },
  meteor: { side: .55, bg: 0,   card: .66, hover: .6,  active: .64, inset: .55, btn: .66 },
  rain:   { side: .58, bg: 0,   card: .7,  hover: .64, active: .68, inset: .58, btn: .7 },
  abyss:  { side: .62, bg: 0,   card: .72, hover: .66, active: .72, inset: .6,  btn: .72 },
  pixel:  { side: .7,  bg: 0,   card: .8,  hover: .74, active: .8,  inset: .7,  btn: .8 }
};
// 壁纸按整个窗口铺：geo = 这个视图在窗口里的位置和窗口大小 {x, y, w, h}（main.js 发 'wall-geo'）
const LIVE_FX = new Set(['meteor', 'rain']); // ★ 高级主题：带动态壁纸（fx-live.js）
const WALL_RATIO = 1312 / 816; // 壁纸图都是这个比例（星尘 / 魔女 1600×994，差不到 0.2%）
function wallGeo(g) {
  if (!g || !(g.w > 0) || !(g.h > 0)) return;
  window.__wallGeo = g;
  const iw = Math.max(g.w, g.h * WALL_RATIO), ih = iw / WALL_RATIO, r = document.documentElement.style;
  r.setProperty('--wall-size', `${iw.toFixed(1)}px ${ih.toFixed(1)}px`);
  r.setProperty('--wall-pos', `${((g.w - iw) / 2 - g.x).toFixed(1)}px ${((g.h - ih) / 2 - g.y).toFixed(1)}px`);
  if (window.FxLive && window.FxLive.geo) window.FxLive.geo(g);
}
if (window.api && window.api.on) window.api.on('wall-geo', wallGeo);
// 动态壁纸的鼠标视差：main.js 按整个窗口算好鼠标位置发给每个视图，侧栏、标题栏和页面一起动、拼缝不错开
if (window.api && window.api.on) window.api.on('wall-mouse', m => { if (m && window.FxLive && window.FxLive.mouse) window.FxLive.mouse(m[0], m[1]); });
function applyLook(s) {
  if (!s || !s.palette) return;
  const p = s.palette, html = document.documentElement, r = html.style;
  const fx = p.fx || '', wall = !!(fx && p.fxWall) && !html.hasAttribute('data-nowall'); // 标题栏（data-nowall）不铺壁纸，用实色
  for (const [k, v] of Object.entries(p)) if (typeof v === 'string' && v[0] === '#') {
    const a = wall && FX_ALPHA[fx] ? FX_ALPHA[fx][k] : undefined;
    r.setProperty('--' + k, a === undefined ? v : a === 0 ? 'transparent' : `color-mix(in srgb, ${v} ${Math.round(a * 100)}%, transparent)`);
    r.setProperty('--' + k + '-solid', v); // 不透明原色：壁纸下需要实底的地方用（比如本地 Agent 的对话底板）
  }
  r.setProperty('--font', fx === 'witch' ? '"HT WenKai",' + s.fontv.font : s.fontv.font);
  r.setProperty('--fonthead', fx === 'witch' ? '"HT WenKai",' + s.fontv.fonthead : s.fontv.fonthead);
  r.colorScheme = p.dark ? 'dark' : 'light';
  if (fx) { html.dataset.fx = fx; html.dataset.mode = p.dark ? 'night' : 'day'; } else { delete html.dataset.fx; delete html.dataset.mode; }
  html.toggleAttribute('data-wall', wall);
  html.toggleAttribute('data-motion', !!(fx && p.fxMotion));
  html.toggleAttribute('data-text', !!(fx && p.fxText));
  html.dataset.agentbg = p.agentBg || 'fade'; // 本地 Agent 对话区衬底：solid / frost / fade
  // ★ 流星雨的动态壁纸：用到时才加载 fx-live.js（「动态壁纸」开关关掉就只铺 fx.css 里的静态星空）
  const live = LIVE_FX.has(fx) && wall && p.fxLive !== false, opts = live ? { scene: fx, src: `fx/${fx}-night.jpg` } : undefined;
  window.__fxLiveOpts = opts;
  if (window.FxLive) window.FxLive.set(live, opts);
  else if (live && !document.getElementById('fx-live-js')) {
    const sc = document.createElement('script'); sc.id = 'fx-live-js'; sc.src = 'fx-live.js';
    sc.onload = () => { if (!window.FxLive) return; if (window.__wallGeo && window.FxLive.geo) window.FxLive.geo(window.__wallGeo); window.FxLive.set(window.__fxLiveWant === true, window.__fxLiveOpts); };
    document.head.appendChild(sc);
  }
  window.__fxLiveWant = live;
}
