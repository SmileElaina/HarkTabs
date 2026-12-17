'use strict';
// Hark 页面跟随主题时的「看不清的字」兜底（纯逻辑有单测：test/hark-ink.test.js）
//
// 现象：换肤只改写 Hark 自己的设计变量，Hark 里有些字用的是写死的颜色或我们没覆盖到的变量：
//  - 夜主题下深色字落在深色卡片上（首页卡片标题、项目页按钮），几乎看不见
//  - 部分昼主题下白字落在浅色药丸上（项目卡片上的「工作中」）
// 做法：注进页面一小段脚本，只看「自己直接带文字」的元素，算它的字色和最近一层实底背景的对比度，
// 太低（< MIN_CONTRAST）就标 data-ht-ink="light" / "dark"，由换肤样式（harkSkinCss）给出实色字。
// 撤掉换肤时样式一起撤掉，标记就不起作用；换主题时先清掉所有标记再重新算。
// 性能：只在新增节点 / 文字变化后、浏览器空闲时成批检查，每个元素只查一次（class / style 变了才重查），不轮询。
//
// Hark 自带的背景层（铺满整页的 <video> / <canvas>）也在这里认：标 data-ht-bg，换肤样式只藏这些，
// 不再把页面里所有画布 / 视频都藏掉（以前会把授权卡片、浏览器实时画面一起藏没）。

const MIN_CONTRAST = 2.2;   // 低于这个才改（WCAG 正文要求 4.5，这里只救「几乎看不见」的）
const BG_COVER = 0.8;       // 画布 / 视频宽高都占视口 80% 以上、且不接收点击，才算背景层

function parseColor(s) {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i.exec(String(s || ''));
  if (m) {
    let a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    if (!(a >= 0)) a = 1;
    return [+m[1], +m[2], +m[3], a];
  }
  const h = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(s || '').trim());
  if (!h) return null;
  const x = h[1].length === 3 ? h[1].split('').map(c => c + c).join('') : h[1];
  const n = parseInt(x, 16);
  return [n >> 16 & 255, n >> 8 & 255, n & 255, 1];
}
function luminance(c) {
  const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
// 半透明字叠在背景上的实际颜色
function over(fg, bg) {
  const a = fg[3] == null ? 1 : fg[3];
  return [0, 1, 2].map(i => fg[i] * a + bg[i] * (1 - a)).concat(1);
}
// 该不该改、改成哪种：返回 'light' / 'dark' / ''
function pickInk(fg, bg, min = MIN_CONTRAST) {
  if (!fg || !bg) return '';
  if (fg[3] != null && fg[3] < 0.05) return ''; // 透明字（彩字渐变）不管
  const real = over(fg, bg);
  if (contrast(real, bg) >= min) return '';
  return luminance(bg) > 0.4 ? 'dark' : 'light';
}
// 背景层：铺满视口，并且不接收点击 / aria-hidden / 静音循环播放（装饰视频）的画布 / 视频
function isBgLayer(rect, vw, vh, opt = {}) {
  if (!rect || !(vw > 0) || !(vh > 0)) return false;
  if (opt.controls) return false;
  const big = rect.width >= vw * BG_COVER && rect.height >= vh * BG_COVER;
  return !!(big && (opt.pointerNone || opt.hidden || opt.deco)); // 不按 fixed 认：浏览器实时画面放大后也是 fixed 铺满
}

// 注进页面的脚本：bg 是主题底色（壁纸底下没有实底时拿它当背景）。重复注入只会刷新配置并重算
function inkScript(bg) {
  const fns = [parseColor, luminance, contrast, over, pickInk, isBgLayer].map(f => f.toString()).join('\n');
  return `(()=>{try{
const MIN_CONTRAST=${MIN_CONTRAST},BG_COVER=${BG_COVER};
${fns}
const BG=parseColor(${JSON.stringify(bg)})||[255,255,255,1];
if(window.__htInk){window.__htInk.reset(BG);return;}
let pageBg=BG,seen=new WeakSet(),queue=new Set(),busy=false;
const idle=window.requestIdleCallback||(f=>setTimeout(()=>f({timeRemaining:()=>8}),60));
function hasOwnText(el){for(const n of el.childNodes)if(n.nodeType===3&&n.nodeValue.trim())return true;return false;}
function bgOf(el){
  for(let e=el;e&&e.nodeType===1;e=e.parentElement){
    const cs=getComputedStyle(e);
    if(cs.backgroundImage&&cs.backgroundImage!=='none'&&e!==document.documentElement&&e!==document.body)return null;
    const c=parseColor(cs.backgroundColor);if(c&&c[3]>=0.5)return over(c,pageBg);
  }
  return pageBg;
}
function check(el){
  if(!el.isConnected||seen.has(el))return;seen.add(el);
  const tag=el.tagName;
  if(tag==='VIDEO'||tag==='CANVAS'){const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
    if(el.id!=='fx-live'&&isBgLayer(r,innerWidth,innerHeight,{controls:el.hasAttribute('controls'),pointerNone:cs.pointerEvents==='none',hidden:el.closest('[aria-hidden="true"]')!=null,deco:tag==='VIDEO'&&el.muted&&el.loop}))el.setAttribute('data-ht-bg','');
    else if(r.width===0&&r.height===0)seen.delete(el);
    return;}
  if(tag==='SCRIPT'||tag==='STYLE'||el instanceof SVGElement||tag==='CODE'||tag==='PRE'||!hasOwnText(el))return;
  el.removeAttribute('data-ht-ink');
  const cs=getComputedStyle(el);
  const fill=parseColor(cs.webkitTextFillColor);if(fill&&fill[3]<0.05)return;
  const ink=pickInk(fill||parseColor(cs.color),bgOf(el));
  if(ink)el.setAttribute('data-ht-ink',ink);
}
function add(root){if(!root||root.nodeType!==1)return;queue.add(root);for(const e of root.querySelectorAll('*'))queue.add(e);}
function run(d){busy=false;const it=queue.values();
  for(let n=0;;n++){if(n%40===0&&d.timeRemaining()<2&&queue.size){busy=true;idle(run);return;}const x=it.next();if(x.done)break;queue.delete(x.value);try{check(x.value);}catch(e){}}}
function kick(){if(!busy&&queue.size){busy=true;idle(run);}}
const mo=new MutationObserver(ms=>{for(const m of ms){
  if(m.type==='childList'){for(const n of m.addedNodes){if(n.nodeType===1)add(n);else if(n.parentElement){seen.delete(n.parentElement);queue.add(n.parentElement);}}}
  else if(m.type==='characterData'){const p=m.target.parentElement;if(p){seen.delete(p);queue.add(p);}}
  else if(m.type==='attributes'&&m.target.nodeType===1){seen.delete(m.target);queue.add(m.target);}
}kick();});
let rt=0;addEventListener('resize',()=>{clearTimeout(rt);rt=setTimeout(()=>{for(const e of document.querySelectorAll('video,canvas')){seen.delete(e);queue.add(e);}kick();},300);});
const OBS={childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','style']};
function stop(){mo.disconnect();queue.clear();}
function reset(b){pageBg=b||pageBg;seen=new WeakSet();queue.clear();mo.disconnect();mo.observe(document.documentElement,OBS);
  for(const e of document.querySelectorAll('[data-ht-ink]'))e.removeAttribute('data-ht-ink');
  requestAnimationFrame(()=>{add(document.body);kick();});}
window.__htInk={reset,stop};reset(BG);
}catch(e){}})()`;
}

module.exports = { MIN_CONTRAST, BG_COVER, parseColor, luminance, contrast, over, pickInk, isBgLayer, inkScript };
