// HarkTabs 配色：每套只写几种基础色，其余颜色自动推算
const T = {
  violet:  { name: '夜幕紫', dark: true,  bg: '#11131a', side: '#0d0f15', card: '#161922', acc: '#8b7cff', txt: '#e8e9f0' },
  ocean:   { name: '深海蓝', dark: true,  bg: '#0c1328', side: '#08101f', card: '#111a33', acc: '#5aa2ff', txt: '#e4ecff' },
  forest:  { name: '森林墨绿', dark: true, bg: '#0f1613', side: '#0b110e', card: '#141d19', acc: '#4fc38a', txt: '#e3efe8' },
  mocha:   { name: '摩卡咖啡', dark: true, bg: '#17120f', side: '#120e0b', card: '#1e1814', acc: '#e0975a', txt: '#f1e7de' },
  sakuraN: { name: '樱之夜', dark: true,  bg: '#171017', side: '#120c12', card: '#1f1520', acc: '#ff7eb6', txt: '#f6e7f0' },
  graphite:{ name: '石墨灰', dark: true,  bg: '#141414', side: '#0e0e0e', card: '#1b1b1b', acc: '#7aa2ff', txt: '#e9e9e9' },
  cream:   { name: '暖米白', dark: false, bg: '#faf9f5', side: '#f0eee6', card: '#ffffff', acc: '#7b68ee', txt: '#2b2a27' },
  mint:    { name: '薄荷', dark: false,    bg: '#f4f9f6', side: '#e7f1ec', card: '#ffffff', acc: '#2f9e74', txt: '#1f2b26' },
  sakura:  { name: '樱花', dark: false,    bg: '#fdf6f8', side: '#f6e8ee', card: '#ffffff', acc: '#e05a92', txt: '#33242b' },
  sky:     { name: '晴空', dark: false,    bg: '#f3f8fd', side: '#e4eef8', card: '#ffffff', acc: '#2f7fd8', txt: '#1c2a3a' },
  milktea: { name: '奶茶', dark: false,    bg: '#f8f3ec', side: '#efe6da', card: '#fffdf9', acc: '#b07842', txt: '#3a2c20' },
  lavender:{ name: '薰衣草', dark: false,  bg: '#f7f5fc', side: '#ece8f7', card: '#ffffff', acc: '#8a63d2', txt: '#2a2340' },
  paper:   { name: '宣纸', dark: false,    bg: '#f7f5ef', side: '#ece8dc', card: '#fcfbf7', acc: '#b5493a', txt: '#2a2724' },
  peach:   { name: '蜜桃', dark: false,    bg: '#fff6f2', side: '#fbe8e0', card: '#ffffff', acc: '#d9653f', txt: '#3a2621' },
  celadon: { name: '青瓷', dark: false,    bg: '#f2f7f6', side: '#e2eeec', card: '#ffffff', acc: '#3b8f87', txt: '#1f2e2c' },
  // 新补的另一半（让每个风格都有昼、夜两版）
  cloud:   { name: '云灰', dark: false,     bg: '#f5f5f4', side: '#eaeae8', card: '#ffffff', acc: '#4f7be0', txt: '#222222' },
  creamN:  { name: '暖米白·夜', dark: true, bg: '#1e1d1a', side: '#181714', card: '#262521', acc: '#9a8af2', txt: '#efebe3' },
  celadonN:{ name: '青瓷·夜', dark: true,   bg: '#0f1817', side: '#0b1312', card: '#14201f', acc: '#56b3a9', txt: '#e2efed' },
  paperN:  { name: '宣纸·夜', dark: true,   bg: '#171512', side: '#12100e', card: '#1e1b17', acc: '#d8705f', txt: '#efe9dd' },
  peachN:  { name: '蜜桃·夜', dark: true,   bg: '#1a1311', side: '#140e0c', card: '#221916', acc: '#f08a62', txt: '#f6e8e2' },
  // 特效风格（fx：外观效果在 fx.css 里，配色照常推算）
  auroraD: { name: '极光·昼', dark: false,   bg: '#eef4f6', side: '#e3edf1', card: '#ffffff', acc: '#11a07a', txt: '#1b2a33', fx: 'aurora' },
  auroraN: { name: '极光·夜', dark: true,    bg: '#07101a', side: '#050b13', card: '#0e1a26', acc: '#3fe6a6', txt: '#e2f4ee', fx: 'aurora' },
  glassD:  { name: '液态玻璃·昼', dark: false, bg: '#eef1fb', side: '#e3e8f7', card: '#ffffff', acc: '#4b7bff', txt: '#1d2233', fx: 'glass' },
  glassN:  { name: '液态玻璃·夜', dark: true,  bg: '#10131f', side: '#0c0f19', card: '#171b2a', acc: '#7aa0ff', txt: '#e8ecf7', fx: 'glass' },
  witchD:  { name: '魔女手账·昼', dark: false, bg: '#f3e7cf', side: '#efe0c2', card: '#fbf3e2', acc: '#7a3b2e', txt: '#3b2a1c', fx: 'witch' },
  witchN:  { name: '魔女手账·夜', dark: true,  bg: '#211912', side: '#1a130d', card: '#2b2118', acc: '#e0a95a', txt: '#f0e2c6', fx: 'witch' },
  starD:   { name: '星尘·昼', dark: false,   bg: '#f8eefa', side: '#f3e6f6', card: '#ffffff', acc: '#b4689f', txt: '#2e2440', fx: 'star' },
  starN:   { name: '星尘·夜', dark: true,    bg: '#0a0f24', side: '#070b1b', card: '#141b3a', acc: '#9fb4ff', txt: '#e6e9ff', fx: 'star' },
  meteorN: { name: '流星雨·夜', dark: true,  bg: '#0b0d24', side: '#080a1c', card: '#131736', acc: '#a9b8ff', txt: '#e8ecff', fx: 'meteor' },
  rainN:   { name: '雨夜都市·夜', dark: true, bg: '#080b1a', side: '#060814', card: '#111528', acc: '#ff6fc8', txt: '#e9ecff', fx: 'rain' },
  neonD:   { name: '霓虹·昼', dark: false,   bg: '#f7f7fb', side: '#ffffff', card: '#ffffff', acc: '#ff2e93', txt: '#1b1730', fx: 'neon' },
  neonN:   { name: '霓虹·夜', dark: true,    bg: '#08070f', side: '#06050c', card: '#100e1c', acc: '#ff3ea5', txt: '#e9e6ff', fx: 'neon' },
  fubukiD: { name: '樱吹雪·昼', dark: false, bg: '#fbf5ec', side: '#f4eadb', card: '#fffbf5', acc: '#d6487e', txt: '#3a2730', fx: 'fubuki' },
  fubukiN: { name: '樱吹雪·夜', dark: true,  bg: '#11142d', side: '#0c0f24', card: '#191c3b', acc: '#ff8fb8', txt: '#f4e9f1', fx: 'fubuki' },
  abyssD:  { name: '深海·昼', dark: false,   bg: '#eaf8f2', side: '#dcf2ea', card: '#fffdf8', acc: '#e0603a', txt: '#14343a', fx: 'abyss' },
  abyssN:  { name: '深海·夜', dark: true,    bg: '#04121c', side: '#030d15', card: '#0a1e2c', acc: '#4ff0e0', txt: '#dff6f7', fx: 'abyss' },
  pixelD:  { name: '像素·昼', dark: false,   bg: '#e4f1df', side: '#d6e9cc', card: '#f7fbf2', acc: '#3d7a2c', txt: '#1f3318', fx: 'pixel' },
  pixelN:  { name: '像素·夜', dark: true,    bg: '#10172a', side: '#0c1222', card: '#18213a', acc: '#ffc861', txt: '#eaf0fc', fx: 'pixel' }
};

// 风格：同一个风格有「昼」「夜」两版配色（以后的特效主题也挂在风格上）
const STYLES = {
  lavender: { name: '薰衣草 · 夜幕紫', day: 'lavender', night: 'violet' },
  sky:      { name: '晴空 · 深海蓝',   day: 'sky',      night: 'ocean' },
  mint:     { name: '薄荷 · 森林墨绿', day: 'mint',     night: 'forest' },
  milktea:  { name: '奶茶 · 摩卡咖啡', day: 'milktea',  night: 'mocha' },
  sakura:   { name: '樱花 · 樱之夜',   day: 'sakura',   night: 'sakuraN' },
  cloud:    { name: '云灰 · 石墨灰',   day: 'cloud',    night: 'graphite' },
  cream:    { name: '暖米白',          day: 'cream',    night: 'creamN' },
  celadon:  { name: '青瓷',            day: 'celadon',  night: 'celadonN' },
  paper:    { name: '宣纸',            day: 'paper',    night: 'paperN' },
  peach:    { name: '蜜桃',            day: 'peach',    night: 'peachN' },
  aurora:   { name: '✦ 极光',          day: 'auroraD',  night: 'auroraN', fx: 'aurora' },
  glass:    { name: '✦ 液态玻璃',      day: 'glassD',   night: 'glassN',  fx: 'glass' },
  witch:    { name: '✦ 魔女手账',      day: 'witchD',   night: 'witchN',  fx: 'witch' },
  star:     { name: '✦ 星尘',          day: 'starD',    night: 'starN',   fx: 'star' },
  meteor:   { name: '★ 流星雨', day: 'meteorN', night: 'meteorN', fx: 'meteor', only: 'night', tier: 'premium' }, // 高级主题（动态）；只有夜版：昼和夜都用它
  neon:     { name: '✦ 霓虹',          day: 'neonD',    night: 'neonN',   fx: 'neon' },
  fubuki:   { name: '✦ 樱吹雪',        day: 'fubukiD',  night: 'fubukiN', fx: 'fubuki' },
  abyss:    { name: '✦ 深海',          day: 'abyssD',   night: 'abyssN',  fx: 'abyss' },
  pixel:    { name: '✦ 像素',          day: 'pixelD',   night: 'pixelN',  fx: 'pixel' },
  rain:     { name: '★ 雨夜都市', day: 'rainN', night: 'rainN', fx: 'rain', only: 'night', tier: 'premium' }
};
// 配色 id → 所属风格 id
const styleOf = id => Object.keys(STYLES).find(k => STYLES[k].day === id || STYLES[k].night === id) || 'lavender';
// 同一风格里取昼版或夜版
const half = (id, dark) => STYLES[styleOf(id)][dark ? 'night' : 'day'];

const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => '#' + hex(a).map((x, i) => Math.round(x + (hex(b)[i] - x) * t).toString(16).padStart(2, '0')).join('');

// WCAG 对比度
const lum = h => { const c = hex(h).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

function vars(id) {
  const p = T[id] || T.violet, d = p.dark, { bg, side, card, acc, txt } = p;
  return {
    id, name: p.name, dark: d, fx: p.fx || '',
    side, bg, card, acc, txt,
    title: d ? mix(side, '#000000', 0.45) : mix(side, txt, 0.13),   // 标题栏：和下面明显区分
    hover: mix(card, txt, d ? 0.06 : 0.04), active: mix(card, acc, d ? 0.16 : 0.12), inset: d ? mix(bg, '#000000', 0.3) : mix(bg, txt, 0.03),
    btn: d ? mix(card, txt, 0.07) : card, btnh: mix(card, txt, d ? 0.12 : 0.06), btnline: mix(card, txt, d ? 0.13 : 0.14),
    line: mix(card, txt, d ? 0.09 : 0.1), dash: mix(card, txt, 0.22), track: mix(card, txt, d ? 0.1 : 0.09), scroll: mix(card, txt, 0.16),
    txt2: mix(txt, bg, 0.15), sub: mix(txt, bg, 0.42), dim: mix(txt, bg, 0.62), off: mix(txt, bg, 0.76),
    avfrom: mix(acc, bg, d ? 0.55 : 0.72), avto: mix(acc, d ? '#2a3a66' : '#c8d8ff', 0.6), avtxt: d ? mix(acc, '#ffffff', 0.6) : mix(acc, '#000000', 0.35),
    acctxt: d ? mix(acc, '#ffffff', 0.45) : mix(acc, '#000000', 0.2),
    ok: d ? '#3fd68a' : '#1fa866', warn: d ? '#f0a43a' : '#d48a1a', bad: d ? '#ef5a5a' : '#d94a4a',
    oktxt: d ? '#86e4b4' : '#178a53', badtxt: d ? '#ff8a8a' : '#c43c3c',
    onacc: contrast(acc, '#ffffff') >= 3 ? '#ffffff' : (d ? bg : txt) // 强调色按钮上的文字
  };
}

const FONTS = {
  wenkai:   { name: '霞鹜文楷',   desc: '圆润手写感，可爱又耐看', body: '"HT WenKai"', head: '"HT WenKai"', hark: '"LXGW WenKai Screen"', needsInstall: true },
  smiley:   { name: '得意黑 + 文楷', desc: '标题用得意黑，活泼一点', body: '"HT WenKai"', head: '"HT Smiley"', hark: '"LXGW WenKai Screen"', needsInstall: true },
  yahei:    { name: '微软雅黑',   desc: '清晰端正，系统自带', body: '"Microsoft YaHei UI","Microsoft YaHei"', head: '"Microsoft YaHei UI","Microsoft YaHei"', hark: '"Microsoft YaHei UI","Microsoft YaHei"' },
  dengxian: { name: '等线',       desc: '细一点、更现代', body: 'DengXian,"等线"', head: 'DengXian,"等线"', hark: 'DengXian,"等线"' },
  kaiti:    { name: '楷体',       desc: '传统书卷气', body: 'KaiTi,"楷体",STKaiti', head: 'KaiTi,"楷体",STKaiti', hark: 'KaiTi,"楷体",STKaiti' },
  system:   { name: '系统默认',   desc: 'Segoe UI', body: '"Segoe UI Variable Text","Segoe UI"', head: '"Segoe UI Variable Display","Segoe UI"', hark: '"Segoe UI"' }
};
const FALLBACK = ',"Segoe UI","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif';
function fontVars(id) {
  const f = FONTS[id] || FONTS.wenkai;
  return { font: f.body + FALLBACK, fonthead: f.head + FALLBACK };
}

// ---------- Hark 页面什么时候套 HarkTabs 主题 ----------
// 没确认这个分区已登录 Hark 账号之前一律不套（含动态壁纸）；确认已登录后才看总开关（设置里的「Hark 页面跟随主题」）。
// 登录 / 注册 / 验证 / 设密码这类路径：就算有会话也当作还没登录完（一键注册在 /set-password 时已有会话但还没设好密码）
const HARK_AUTH_PATH = /^\/(api\/auth|login|logout|signin|sign-in|signup|sign-up|register|auth|verify[\w-]*|verification|magic-link|reset-password|forgot-password|set-password|sso|oauth2?|callback)(\/|$)/i;
// 页面地址本身允不允许套主题：必须是 https 的 Hark 本站（www 前缀算同一站；auth.hark.com 等其他子域不算），且不在上面那些路径上
function harkPageMaySkin(url, origin = 'https://hark.com') {
  let u, o;
  try { u = new URL(url); o = new URL(origin); } catch { return false; }
  const bare = h => h.toLowerCase().replace(/^www\./, '');
  if (u.protocol !== 'https:' || u.protocol !== o.protocol || u.port !== o.port || bare(u.hostname) !== bare(o.hostname)) return false; // hark.com 和 www.hark.com 算同一站
  return !HARK_AUTH_PATH.test(u.pathname);
}
// /api/auth/get-session 的返回里有没有登录用户（和 registration-browser.js 的 ownSession 一样：user 或 data.user）
function sessionUser(j) {
  const u = j && typeof j === 'object' ? (j.user || (j.data && j.data.user)) : null;
  return u && typeof u === 'object' && (u.id || u.email) ? u : null;
}
// 这个页面是不是「已确认登录」：地址允许 + 会话里有用户；拿不准一律 false
const harkSignedIn = (url, session, origin) => harkPageMaySkin(url, origin) && !!sessionUser(session);
// 最终：总开关开着，且已确认登录（必须是 true，undefined / null 都不算）
const harkSkinOn = (globalOn, signedIn) => !!globalOn && signedIn === true;

module.exports = { THEMES: T, STYLES, styleOf, half, vars, FONTS, fontVars, FALLBACK, contrast, mix, harkSkinOn, harkPageMaySkin, sessionUser, harkSignedIn };
