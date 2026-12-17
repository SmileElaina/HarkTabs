// HarkTabs 电脑版：侧边栏 + 额度总览 + MCP 服务 + 任务通知，每个账号独立登录，手动切换
const { app, BaseWindow, BrowserWindow, WebContentsView, ipcMain, session, Menu, dialog, nativeImage, clipboard, nativeTheme, shell, Notification, net, protocol, screen, powerSaveBlocker } = require('electron');
const { spawn, execFile } = require('child_process');
const { THEMES, STYLES, half: themeHalf, vars: themeVars, FONTS, fontVars, FALLBACK, mix, harkSkinOn, harkPageMaySkin, harkSignedIn } = require('./themes');
const path = require('path');
const fs = require('fs');
const brainPolicy = require('./brain-policy');
const { BrainEngine, active: brainActive } = require('./brain-engine');
const { HarkTransport } = require('./brain-hark');
const { HandoffCoordinator } = require('./brain-handoff');
const { TaskNotificationPolicy } = require('./brain-task-notifications');
const handoffStorage = require('./brain-handoff-storage');
const { createMcpServer } = require('./brain-mcp');
const mcpAccess = require('./mcp-access');
const { McpCredentials } = require('./mcp-credentials');
const { resolveCommand } = require('./mcp-command');
const pcLinkLib = require('./pc-link');
const pcWorkspaces = require('./pc-workspaces');
const { createConfirmServer } = require('./pc-confirm');
const githubTools = require('./github-tools');
const hubStoreLib = require('./hub-store'); // 本地统筹中心：调控库（%APPDATA%\HarkTabs\dispatch）、任务记录、租约锁、审计
const { createHubGit } = require('./hub-git');
const { createHubRunner } = require('./hub-tools');
const { createClaudeRunner } = require('./hub-claude'); // Claude Code 执行器：宿主机经 SSH → VM 计划任务里运行 claude（绝不在宿主机本地运行）
const portOwnerLib = require('./port-owner');
const accountGroups = require('./account-groups');
const phoneSyncLib = require('./phone-sync');
const { ApprovalHub, TRUST_MINUTES } = require('./approvals');
const { CodexBridge } = require('./codex-bridge');
const { AgyBridge, readAgyProjects } = require('./agy-bridge');
const { createAgentRelay } = require('./agent-relay');
const { resolveLocalFile, previewFile } = require('./file-preview');
const { ZcodeBridge } = require('./zcode-bridge');
const { createLocalAgents } = require('./local-agents');
// v0.10.3：HarkMCP 随程序发布（打包后是 安装目录\resources\HarkMCP，开发时是 pc\HarkMCP）；密钥和日志在 %APPDATA%\HarkTabs\HarkMCP
const HARKMCP_DIR = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'HarkMCP');
pcLinkLib.setBundledDir(HARKMCP_DIR);
const { safeStorage } = require('electron');
const { ModelClient, profile: modelProfile } = require('./brain-model');
const { LocalCoordinator } = require('./brain-local');
const { installRegistration } = require('./registration-ipc');
const { verificationUrl } = require('./registration-mail');
const ghc = require('./gh-console'); // GitHub 控制台：标签栏 / 导航决策 / 摘要解析和缓存（纯逻辑，有单测）
const harkInk = require('./hark-ink'); // Hark 页面换肤后看不清的字兜底、认出背景层（纯逻辑，有单测）
const harkRepaint = require('./hark-repaint'); // Hark 页面只剩主题壁纸、内容不显示时的重画（纯逻辑，有单测）
let registration;
let registrationPowerId = null;
function syncRegistrationPower() {
  const running = !!registration?.runner.active && !registration.runner.active.controller.signal.aborted;
  if (running && registrationPowerId === null) registrationPowerId = powerSaveBlocker.start('prevent-app-suspension');
  if (!running && registrationPowerId !== null) { powerSaveBlocker.stop(registrationPowerId); registrationPowerId = null; }
}

const SIDEBAR_W = 264, SIDEBAR_MINI = 68, TITLE_H = 34, GH_TABS_H = 40; // GH_TABS_H：GitHub 区域顶部的标签栏（按界面缩放）
const DEFAULT_CFG = {
  startUrl: 'https://hark.com',
  quotaUrl: '',            // 自动识别，不用手填
  liteMode: true,          // 精简动效：关掉动画、过渡和毛玻璃
  menuPrewarm: false,      // 右键菜单预热：常备一个隐藏的菜单窗口，右键秒开，多占一点内存（性能页可开）
  maxAlive: 3,             // 最多同时保持几个账号页面在内存里（含当前）
  discardAfterMin: 15,     // 后台闲置多少分钟后休眠
  pinnedIdleMin: 0,        // 常驻账号闲置多少分钟后休眠（0 = 从不）
  quotaEveryMin: 5,        // 多久后台刷新一次各账号额度
  sidebarCollapsed: false,
  accounts: [{ id: 'a1', name: '账号1' }],
  groups: [],              // 账号分组：{ id, name, collapsed, pinned, order }；账号上记 groupId，没有就是「未分组」
  hideUnavailable: false,  // 侧边栏隐藏标记为「不可用」的账号（正在看的那个除外）
  mcp: [],                 // 本地 MCP 服务：{ id, name, cmd, cwd, port, auto }
  phoneSync: { ...phoneSyncLib.DEFAULTS }, // 手机同步：端口、随程序启动、远程地址（隧道公共主机名）、是否带设置；配对密钥单独存在 phone-sync.json（加密）
  pcLink: { ...pcLinkLib.DEFAULTS }, // 本地连接：总开关（期望状态）、哪条是电脑 MCP / 隧道、HarkMCP 文件夹、Python 启动器、公网地址；账号上只记密钥名 pcKey
  theme: 'violet',         // 配色 id（见 themes.js）
  themeMode: 'fixed',      // fixed：就用 theme 这一版；system：按系统深浅自动用同一风格的昼版 / 夜版
  themeRotate: 'off',      // off / dark / light / all：每天自动换一套配色（只换深色 / 只换浅色 / 全部）
  fxWall: true,            // 特效风格的壁纸 / 背景
  fxMotion: true,          // 特效风格的动效（极光光环转动）；和「精简动效」无关
  agentBg: 'fade',         // 本地 Agent 对话区在壁纸上的衬底：solid 实底 / frost 半透明磨砂 / fade 两侧渐隐
  fxLive: true,            // ★ 流星雨的动态壁纸（画布动画，看不见时自动暂停）；关掉就是静态星空
  fxText: true,            // 特效风格的彩字
  font: 'wenkai',          // 字体 id（见 themes.js）
  uiScale: 1,              // 本程序界面缩放
  harkZoom: 1,             // Hark 页面缩放
  nativeTitleBar: false,   // 用系统自带标题栏（需要重启）
  fontInHark: false,       // Hark 页面也换成这个字体（需要先安装字体）
  simpleSkin: false,       // 简洁对话皮肤（实验）
  githubUrl: 'https://github.com/pulls',
  ghAccounts: [{ id: 'github', name: 'GitHub 1' }], // GitHub 账号：第 1 个沿用原来的 persist:github，之后是 persist:github-2、-3…
  ghCurrent: 'github',     // 上次用的 GitHub 账号
  ghExpanded: [],          // GitHub 控制台里手动展开的折叠账号（前两个总是完整卡片）
  mailAccounts: [],        // 邮箱：{ id:'mail-1', provider:'163'|'qq'|'gmail', name }，每个一个分区 persist:mail-<n>
  mailCurrent: '',         // 上次用的邮箱
  chatgptUrl: 'https://chatgpt.com/',
  showChatGPT: true,       // 侧边栏显示 ChatGPT 页面
  chatgptSafeMode: false,  // ChatGPT 安全模式：不切换浏览器标识、不改请求头（Cloudflare 验证出问题时用）
  chatLongConv: true,      // ChatGPT 加速：长对话里看不见的旧消息先不渲染（content-visibility），最后几条和正在生成的不动
  chatBlockTelemetry: true,// ChatGPT 加速：拦截纯统计 / 埋点脚本（Datadog、Sentry、Google Analytics 等），登录 / 验证 / chatgpt.com 接口一律不拦
  chatSkin: false,         // ChatGPT 美化：配色和字体跟随 HarkTabs 主题（不碰任何动画）
  sleepMin: { chatgpt: 0 },// 单个页面的自动休眠（分钟）：ChatGPT / 各 GitHub 账号；0 = 永不休眠（不占名额），没有 = 跟随全局 discardAfterMin
  externalLinks: true,     // 离开本站的链接和弹窗用系统浏览器打开（登录弹窗除外）
  notifyTasks: true,       // 任务完成 / 需要输入 / 异常时弹系统通知
  notifySound: true,       // 通知带提示音
  importedExtra: {},       // 从安卓备份导入的、电脑版没有的设置，导出时原样带回
  lastDark: 'violet', lastLight: 'cream'
};
// 打包后程序文件在 app.asar 里，系统字体安装器打不开 asar 里的文件，所以字体解包到 app.asar.unpacked
const FONT_FILE = path.join(__dirname, 'fonts', 'LXGWWenKaiScreen-subset.ttf').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const HARK_FONT_CSS = () => `body,body *:not(pre):not(code):not(kbd):not(samp):not(pre *):not(code *):not([class*="icon"]):not([class*="Icon"]):not(svg *)
{font-family:${(FONTS[cfg.font] || FONTS.wenkai).hark}${FALLBACK}!important}`;
// Hark 页面跟随主题（v2）：不再一刀切地去掉所有阴影 / 渐变 / 图标底图（旧版因此显得粗糙），
// 而是改写 Hark 自己的设计变量（--text-* / --bubble-* / --composer-bg / --regular-bg …），卡片、圆角、层次都保留。
// 特效风格再叠一层：壁纸铺在 html 上、各表面半透明透出来；彩字只给 Agent 回复正文。
// 性能：没有任何动画和脚本；Hark 自带的 blur(50px) 毛玻璃统一降到 0（液态玻璃风格 14px），比原页面更省。
const rgba = (h, a) => { const n = parseInt(h.slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
const HARK_ROOTS = ':root,html *:not(svg):not(svg *)'; // Hark 在若干包裹层上重新声明变量，所以每层都要盖住
function harkSkinCss(p, opt = {}) {
  const d = p.dark, fx = p.fx || '', wall = !!(fx && opt.wall), glass = fx === 'glass';
  const premium = fx === 'meteor' || fx === 'rain'; // ★ 高级主题（和安卓 Scripts.kt skinCss 对齐）
  const a = wall ? (glass ? 0.58 : premium ? 0.52 : 0.8) : 1; // 有壁纸时表面半透明；★ 高级主题气泡更透，让壁纸透出来
  const surf = (c, k = 1) => rgba(c, Math.min(1, a * k));
  const blur = glass && !opt.lite ? 'blur(14px)' : 'none';
  // 「…-on」一族（深色玻璃药丸上的白字，如项目卡片上的「工作中」）保留 Hark 原值：
  // 以前把药丸底改成半透明白、字也是白，叠在一起几乎看不见（和安卓版一致，不再覆盖）
  const v = {
    '--text': p.txt, '--text-primary': p.txt, '--text-secondary': p.sub, '--text-tertiary': p.dim,
    '--text-primary-on': p.onacc,
    '--fill-primary': p.acc, '--fill-primary-on': p.onacc, '--fill-secondary': rgba(p.txt, 0.5), '--fill-tertiary': rgba(p.txt, 0.06),
    '--transparent-primary': rgba(p.txt, 0.3), '--stroke-primary': p.line, '--stroke-secondary': rgba(p.line, 0.6),
    '--stroke-composer': p.btnline,
    '--hover-wash': rgba(p.txt, d ? 0.06 : 0.05),
    '--accent-fill-veil': rgba(p.acc, 0.55), '--accent-fill-paper': rgba(p.acc, 0.16), '--accent-glass-bg': surf(p.active, 0.9),
    '--bubble-user-bg': surf(mix(p.card, p.acc, d ? 0.26 : 0.14)), '--bubble-agent-bg': surf(p.card),
    '--composer-bg': surf(p.card), '--thin-bg': surf(p.side, 0.92), '--thin-glass-bg': surf(p.card, 0.8),
    '--regular-bg': surf(p.card, 1.1), '--regular-solid-bg': p.card, '--regular-opaque-bg': p.card,
    '--overlay-surface': rgba(p.card, glass ? 0.82 : 0.97), '--surface-secondary': p.hover, '--cell-bg': rgba(p.txt, 0.05),
    '--connector-cell-bg': rgba(p.txt, 0.04), '--panel-skeleton-fill': rgba(p.txt, 0.06), '--light-sweep': rgba(p.acc, 0.14),
    '--color-info': p.acctxt, '--color-success': p.oktxt, '--system-green': p.ok, '--system-red': p.bad,
    '--continuous-backdrop': blur, '--bg': wall ? 'transparent' : p.bg
  };
  const decl = Object.entries(v).map(([k, x]) => `${k}:${x}!important`).join(';');
  const out = [
    `${HARK_ROOTS}{${decl}}`,
    // 只换掉 Hark 自己的背景层（视频 / 画布 / 渐变），不碰卡片和图标
    // 只藏 Hark 自己铺满整页的背景视频 / 画布（hark-ink.js 认出来标 data-ht-bg）；卡片里的画布 / 视频（授权、浏览器实时画面）照常显示
    `[data-ht-bg]{display:none!important}`,
    // 看不清的字兜底：hark-ink.js 发现字色和底色对比度太低时标 data-ht-ink，这里给实色字
    `[data-ht-ink=light]{color:${d ? p.txt : '#f7f6fb'}!important;-webkit-text-fill-color:${d ? p.txt : '#f7f6fb'}!important}`,
    `[data-ht-ink=dark]{color:${d ? '#16141f' : p.txt}!important;-webkit-text-fill-color:${d ? '#16141f' : p.txt}!important}`,
    `html{background:${p.bg}!important}`,
    `body,#root,#app{background:transparent!important;background-image:none!important;color:${p.txt}}`,
    `pre,code{font-family:"Cascadia Mono",Consolas,monospace!important}`,
    // 彩字是「透明字 + 渐变背景」，选中时 Chromium 只剩发光阴影，糊成一片；选中时改回实色字、去阴影
    `::selection{background-color:${mix(p.acc, p.bg, 0.55)};color:${p.txt};-webkit-text-fill-color:${p.txt};text-shadow:none}`,
    `::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:${p.scroll};border-radius:4px}`,
    `a{color:${p.acctxt}}`
  ];
  if (wall) {
    let img = '';
    if (FX_IMG.has(fx)) { const u = fxWallFor(fx, d); if (u) img = `url("${u}") var(--wall-pos,center)/var(--wall-size,cover) fixed`; }
    else if (FX_GRAD[fx]) img = FX_GRAD[fx](d) + ' fixed';
    const veil = FX_VEIL[fx] ? FX_VEIL[fx][d ? 1 : 0] : 'transparent';
    if (img) out.push(`html{background:linear-gradient(${veil},${veil}) fixed,${img},${p.bg}!important}`);
    if (premium) out.push(`[data-bubble-id]{text-shadow:0 1px 2px rgba(0,0,10,.85),0 0 8px rgba(0,0,10,.5)}`);
    else if (fx === 'star' || fx === 'aurora' || fx === 'fubuki' || fx === 'abyss' || fx === 'pixel') out.push(d ? `[data-bubble-id]{text-shadow:0 1px 3px rgba(0,0,12,.5)}` : `[data-bubble-id]{text-shadow:0 0 6px rgba(255,255,255,.7)}`);
  }
  // 风格的小装饰：都是静态描边 / 阴影，不加动画
  if (fx === 'aurora') out.push(d ? `form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 1.5px rgba(63,230,166,.5),0 -6px 22px rgba(63,230,166,.16),0 6px 22px rgba(150,110,255,.14)!important}`
    : `form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 1.5px rgba(17,160,122,.4),0 6px 22px rgba(60,200,180,.14)!important}`);
  if (fx === 'fubuki') out.push(`form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 1.5px ${rgba(p.acc, 0.45)},0 6px 20px ${rgba(p.acc, d ? 0.2 : 0.12)}!important}`,
    `[data-testid$="-card"]{border-top:2px solid ${rgba(p.acc, 0.45)}!important}`);
  if (fx === 'neon') out.push(...(d ? [ // 夜：霓虹灯管描边 + 发光标题
      `form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 1px #ff3ea5,0 0 12px rgba(255,62,165,.55),inset 0 0 10px rgba(255,62,165,.12)!important}`,
      `[data-testid$="-card"]{box-shadow:inset 0 0 0 1px rgba(46,242,255,.45),0 0 12px rgba(46,242,255,.18)!important}`,
      `[data-bubble-id]{box-shadow:0 0 0 1px rgba(255,62,165,.6),0 0 10px rgba(255,62,165,.35)}`,
      `hr{border-color:#2ef2ff!important;box-shadow:0 0 6px #2ef2ff}`
    ] : [ // 昼：波普粗描边 + 错位色块阴影
      `form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 2px #1b1730,4px 4px 0 #ff2e93!important}`,
      `[data-testid$="-card"]{box-shadow:inset 0 0 0 2px #1b1730,5px 5px 0 #00c2d6!important}`,
      `[data-bubble-id]{box-shadow:0 0 0 2px #1b1730,3px 3px 0 #00c2d6}`
    ]));
  if (fx === 'neon' && !opt.text) out.push(d ? `:is(h1,h2,h3){color:#ff3ea5!important;text-shadow:0 0 6px #ff3ea5,0 0 16px rgba(255,62,165,.55)}` // 彩字开着时标题已是渐变，不再叠发光
    : `:is(h1,h2,h3){color:#ff2e93!important;text-shadow:2px 2px 0 rgba(0,194,214,.55)}`);
  if (fx === 'abyss') out.push(`form:has(textarea),[data-testid*="composer" i]{box-shadow:0 0 0 1.5px ${rgba(p.acc, 0.45)},0 0 22px ${rgba(p.acc, d ? 0.22 : 0.14)}!important;border-radius:20px!important}`,
    `[data-testid$="-card"]{box-shadow:inset 0 1px 0 ${rgba(p.acc, 0.35)}!important}`);
  // 注意：[data-bubble-id] 是整行消息的外层（和页面一样宽），不是气泡本身，像素风格不给它描边，否则每条消息外面都框出一个大方框
  if (fx === 'pixel') out.push(...(d ? [ // 夜：琥珀 CRT，细描边 + 微光
      `form:has(textarea),[data-testid*="composer" i]{border-radius:2px!important;box-shadow:0 0 0 1px #ffc861,0 0 12px rgba(255,200,97,.35)!important}`,
      `[data-testid$="-card"]{border-radius:2px!important;box-shadow:inset 0 0 0 1px rgba(255,200,97,.4)!important}`,
      `body{text-shadow:0 0 3px rgba(255,200,97,.3)}`
    ] : [ // 昼：掌机绿屏，粗描边 + 错位像素阴影
      `form:has(textarea),[data-testid*="composer" i]{border-radius:2px!important;box-shadow:0 0 0 2px #2f5a24,3px 3px 0 rgba(47,90,36,.3)!important}`,
      `[data-testid$="-card"]{border-radius:2px!important;box-shadow:inset 0 0 0 1px rgba(47,90,36,.35),3px 3px 0 rgba(47,90,36,.2)!important}`
    ]));
  if (fx === 'witch') out.push(`[data-testid$="-card"]{border:1px dashed ${p.dash}!important}`);
  if (fx === 'glass') out.push(`[data-testid$="-card"],form:has(textarea){box-shadow:inset 0 1px 0 ${rgba('#ffffff', d ? 0.2 : 0.8)},0 6px 22px ${rgba('#000000', d ? 0.3 : 0.08)}!important}`);
  // 彩字：只给 Agent 的回复正文（用户气泡、代码、链接、表格不变色）
  const rain = { star: d ? 'linear-gradient(100deg,#5ff0ff,#c09bff 35%,#ff8ad8 70%,#ffd36b)' : 'linear-gradient(100deg,#0a1670,#3d0a86 35%,#7a0848 70%,#5a2203)',
    aurora: d ? 'linear-gradient(100deg,#c8ffe6,#5ff2b4 35%,#5fd8f0 65%,#c3a6ff)' : 'linear-gradient(100deg,#0b4f3e,#0e8a6a 40%,#127a8f 70%,#5b3fb0)',
    fubuki: d ? 'linear-gradient(100deg,#ffe3ee,#ffaccb 45%,#ffd2a1)' : 'linear-gradient(100deg,#4a1f33,#b02e63 55%,#8a4a1e)',
    glass: d ? 'linear-gradient(100deg,#e8ecf7,#a9c1ff 55%,#d9b8ff)' : 'linear-gradient(100deg,#1d2233,#3b4fb8 50%,#7a3fa8)',
    witch: d ? 'linear-gradient(100deg,#f0e2c6,#f3c983 55%,#e6a46a)' : 'linear-gradient(100deg,#3b2a1c,#7a3b2e 55%,#9a6a1e)',
    neon: d ? 'linear-gradient(100deg,#e9e6ff,#7ff6ff 50%,#ff8ad0)' : 'linear-gradient(100deg,#1b1730,#c2177a 60%,#007f8c)',
    abyss: d ? 'linear-gradient(100deg,#e9fffc,#4ff0e0 50%,#9ab8ff)' : 'linear-gradient(100deg,#14343a,#e0603a 55%,#0f8f86)',
    pixel: d ? 'linear-gradient(100deg,#ffe2a6,#ffc94a 55%,#ff9a3c)' : 'linear-gradient(100deg,#1f3318,#3d7a2c 55%,#8a4a1e)',
    meteor: 'linear-gradient(100deg,#f4f2ff,#94faff 50%,#ffa3dc)', // ★ 高级主题气泡很透，彩字调亮一点（和安卓一致）
    rain: 'linear-gradient(100deg,#f4f2ff,#94faff 50%,#ffa3dc)' }[fx];
  if (rain && opt.text) {
    // Hark 里用户消息的条目是 data-entry-kind="ask"（Agent 回复是 "message"），不是 user
    const agent = ':is([data-entry-kind]:not([data-entry-kind="ask" i]):not([data-entry-kind*="user" i]) [data-bubble-id],[data-bubble-id][data-role="assistant"])';
    out.push(`${agent} :is(p,li,h1,h2,h3,h4,blockquote){background-image:${rain};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}`,
      `${agent} :is(code,pre,a,table,img,svg,button) ,${agent} :is(p,li) :is(code,a){-webkit-text-fill-color:currentColor}`);
    // 用户自己的气泡也上彩字（同一组颜色，气泡底色本来就是浅浅的强调色，对比度够）
    // 用户文字不在 <p> 里，直接落在气泡内的 div/span 上：只给「里面只有文字」的最内层元素上色，不碰气泡本身的底色
    const user = ':is([data-entry-kind="ask" i] [data-bubble-id],[data-entry-kind*="user" i] [data-bubble-id],[data-bubble-id][data-role="user"])';
    out.push(`${user} :is(p,li,h1,h2,h3,h4,blockquote,div,span:not([class*="icon" i])):not(:has(p,li,div,span,img,svg,button,pre,code,a)){background-image:${rain};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}`,
      `${user} :is(code,pre,a,img,svg,button),${user} :is(p,li) :is(code,a){-webkit-text-fill-color:currentColor}`);
    // 彩字是「透明字 + 渐变底色」，text-shadow 会透进字里把彩字蒙灰；★ 高级主题改用 drop-shadow，只挂最里层（和安卓一致）
    if (premium) {
      const sh = 'text-shadow:none!important;filter:drop-shadow(0 1px 1.2px rgba(0,0,12,.9)) drop-shadow(0 0 3px rgba(0,0,12,.45))';
      out.push(`${agent} :is(p,li,h1,h2,h3,h4,blockquote):not(:has(p,li,blockquote)){${sh}}`,
        `${user} :is(p,li,h1,h2,h3,h4,blockquote,div,span:not([class*="icon" i])):not(:has(p,li,div,span,img,svg,button,pre,code,a)){${sh}}`);
    }
  }
  return out.join('\n');
}
const SKIN_CSS = p => harkSkinCss(p, { wall: cfg.fxWall !== false, text: cfg.fxText !== false, lite: !!cfg.liteMode });
const LITE_CSS_FULL = `
*,*::before,*::after{animation-duration:.001ms!important;animation-delay:0s!important;animation-iteration-count:1!important;
transition-duration:.001ms!important;transition-delay:0s!important;scroll-behavior:auto!important}
*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important;text-shadow:none!important}
[class*="blur"],[class*="glow"],[class*="Blur"],[class*="Glow"]{filter:none!important}
html,body{scroll-behavior:auto!important}`;
// 开了「Hark 页面跟随主题」时保留静态阴影（阴影不耗性能，去掉才显得粗糙），只关动画和毛玻璃
const LITE_CSS_MOTION = LITE_CSS_FULL.replace(/box-shadow:none!important;text-shadow:none!important/, '');

// Set the preview profile before config reads, session creation, or the instance lock.
const REGISTRATION_TEST = process.argv.includes('--registration-test') || (app.isPackaged && /HarkTabs-Registration-Test/i.test(path.basename(process.execPath)));
const COLLABORATION_PREVIEW = process.argv.includes('--collaboration-preview') || (app.isPackaged && /Collaboration-Preview/i.test(path.basename(process.execPath)));
const PREVIEW = !REGISTRATION_TEST && (COLLABORATION_PREVIEW || process.argv.includes('--preview') || (app.isPackaged && (/-/.test(app.getVersion()) || /Preview/i.test(app.getName()) || /Preview/i.test(path.basename(process.execPath)))));
const APP_LABEL = REGISTRATION_TEST ? 'HarkTabs 注册试制版' : COLLABORATION_PREVIEW ? 'HarkTabs 协作试制版' : PREVIEW ? 'HarkTabs 预览版' : 'HarkTabs';
const APP_ID = REGISTRATION_TEST ? 'com.smile.harktabs.registrationtest' : COLLABORATION_PREVIEW ? 'com.smile.harktabs.collaborationpreview' : PREVIEW ? 'com.smile.harktabs.preview' : (app.isPackaged ? 'com.smile.harktabs.pc' : 'local.smile.harktabs');
app.setName(REGISTRATION_TEST ? 'HarkTabs-Registration-Test' : COLLABORATION_PREVIEW ? 'HarkTabs-Collaboration-Preview' : PREVIEW ? 'HarkTabs-Preview' : 'HarkTabs');
if (PREVIEW || REGISTRATION_TEST) {
  const previewData = path.join(app.getPath('appData'), REGISTRATION_TEST ? 'HarkTabs-Registration-Test' : COLLABORATION_PREVIEW ? 'HarkTabs-Collaboration-Preview' : 'HarkTabs-Preview');
  fs.mkdirSync(previewData, { recursive: true });
  app.setPath('userData', previewData);
  app.setPath('sessionData', previewData);
}
// 安装版要和安装器写进快捷方式的 AppUserModelID（= appId）一致，否则固定到任务栏后会出现两个图标
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
// v0.7.1：不再强开 GPU（去掉 ignore-gpu-blocklist / enable-zero-copy）。Cloudflare 人机验证（Turnstile）会探测显卡，
// 驱动不稳时 GPU 进程连崩几次，Chromium 会直接结束整个程序（"GPU process isn't usable. Goodbye."，JS 拦不住）。
// 所以：关掉 WebGPU、取消 GPU 进程重启次数上限（崩了就重启 GPU 进程，不走到"放弃"那一步）、崩过的网站也不禁用 WebGL
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,MediaRouter,CalculateNativeWinOcclusion,WebGPU');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
try { app.disableDomainBlockingFor3DAPIs(); } catch {}
// ChatGPT 美化用的内置字体：harkfont://fonts/wenkai.ttf（绕过页面 CSP，只给 ChatGPT 分区提供这一个文件）
try { protocol.registerSchemesAsPrivileged([{ scheme: 'harkfont', privileges: { standard: true, secure: true, bypassCSP: true, corsEnabled: true, supportFetchAPI: true } }]); } catch {}
try { // 精简模式下关掉平滑滚动，滚动更跟手（需要重启程序生效）
  const early = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
  if (early.liteMode !== false) app.commandLine.appendSwitch('disable-smooth-scrolling');
} catch { app.commandLine.appendSwitch('disable-smooth-scrolling'); }
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => { if (win) { win.show(); if (win.isMinimized()) win.restore(); win.focus(); } });

const VERSION = app.getVersion();
// ---------- 日志：%APPDATA%\\HarkTabs\\logs\\harktabs.log，超过 2MB 自动轮换 ----------
let logFile = null;
function log(level, ...args) {
  try {
    if (!logFile) { const d = path.join(app.getPath('userData'), 'logs'); fs.mkdirSync(d, { recursive: true }); logFile = path.join(d, 'harktabs.log'); }
    const line = `${new Date().toISOString()} [${level}] ` + args.map(a => a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n';
    try { if (fs.statSync(logFile).size > 2e6) fs.renameSync(logFile, logFile + '.old'); } catch {}
    fs.appendFileSync(logFile, line);
  } catch {}
}
// 主进程里任何没接住的异常 / Promise 拒绝：只记日志（带调用栈），绝不退出程序
process.on('uncaughtException', e => { try { log('ERROR', 'uncaughtException（已拦下，程序继续运行）', e instanceof Error ? e : String(e)); } catch {} });
process.on('unhandledRejection', e => { try { log('ERROR', 'unhandledRejection（已拦下）', e instanceof Error ? e : String(e)); } catch {} });
// ---------- 诊断：ChatGPT 页面最近的跳转（只记 域名+路径，不记参数 / Cookie），程序被系统强退后下次启动也能看到 ----------
const NAV_MAX = 30;
const navLog = [];
function navStr(u) {
  try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.host + x.pathname.slice(0, 120) : x.protocol.replace(':', ''); } catch { return ''; }
}
function noteNav(where, kind, url) {
  const s = navStr(url);
  if (!s) return;
  navLog.push({ t: new Date().toISOString(), where, kind, url: s });
  if (navLog.length > NAV_MAX) navLog.shift();
  log('INFO', `ChatGPT 导航 ${where} ${kind} ${s}`);
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'logs', 'chatgpt-nav.json'), JSON.stringify(navLog)); } catch {}
}
const navText = () => navLog.map(n => `${n.t} ${n.where} ${n.kind} ${n.url}`).join('\n');
function hookNavLog(wc, where) {
  wc.on('did-start-navigation', (e, url, inPlace, isMain) => {
    const main = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMain;
    const same = e && typeof e.isSameDocument === 'boolean' ? e.isSameDocument : inPlace;
    if (main !== false && !same) noteNav(where, 'start', (e && e.url) || url);
  });
  wc.on('did-redirect-navigation', (e, url, inPlace, isMain) => {
    const main = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMain;
    if (main !== false) noteNav(where, 'redirect', (e && e.url) || url);
  });
  wc.on('did-navigate', (_e, url, code) => noteNav(where, 'done ' + (code || ''), url));
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain && code !== -3) noteNav(where, `fail ${code} ${desc}`, url); });
}
const wcUrl = wc => { try { return wc && !wc.isDestroyed() ? wc.getURL() : ''; } catch { return ''; } };
// ---------- 页面进程崩溃：在这个页面里显示「页面崩溃了，点击重新加载」，不影响主窗口和其他页面 ----------
const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function crashHtml(url, d) {
  const target = /^https?:/.test(url || '') ? url : '';
  return `<body style="background:#16161a;color:#ccc;font:14px 'Microsoft YaHei',sans-serif;display:grid;place-items:center;height:100vh;margin:0">
    <div style="text-align:center"><div style="font-size:18px;margin-bottom:8px">页面崩溃了</div>
    <div style="color:#888;margin-bottom:16px">${esc((d && d.reason) || 'crashed')}（${esc((d && d.exitCode) ?? '')}）${target ? '<br>' + esc(navStr(target)) : ''}</div>
    <a href="${esc(target || 'about:blank')}" style="display:inline-block;padding:8px 18px;border-radius:8px;background:#7c5cff;color:#fff;text-decoration:none">点击重新加载</a>
    <div style="color:#777;margin-top:14px;font-size:12px">一直崩的话：ChatGPT 可以右键侧边栏打开「安全模式」；日志在 设置 → 打开日志文件夹</div></div></body>`;
}
function showCrashPage(wc, url, d) {
  setTimeout(() => {
    try { if (wc && !wc.isDestroyed()) wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(crashHtml(url, d))).catch(() => {}); }
    catch (e) { log('WARN', '显示崩溃页失败', e); }
  }, 200);
}
function crashInfo(where, wc, d) {
  return `${where} reason=${d?.reason} exitCode=${d?.exitCode} url=${navStr(wcUrl(wc)) || '-'}`;
}

let cfg, data, win, sidebar, titlebar = null, current = 'dashboard';
const PAGES = ['dashboard', 'agent', 'dispatch', 'mcp', 'mcp-local', 'mcp-collaboration', 'handoff', 'hub', 'settings', 'brain', 'local', 'registration', 'gh-console'];
const pages = {}; // 'dashboard' | 'mcp' | 'settings' -> WebContentsView
const PAGE_TITLES = { dashboard: '账号总览', agent: '本地 Agent', dispatch: '本地调度', mcp: 'MCP 服务', 'mcp-local': '本地连接', 'mcp-collaboration': '多代理协作', hub: '本地统筹中心', settings: '设置', github: 'GitHub', mail: '邮箱', chatgpt: 'ChatGPT', brain: '任务记录', local: '本地调度设置', registration: '一键注册' };
PAGE_TITLES.handoff = '交接组';
PAGE_TITLES['gh-console'] = 'GitHub 控制台';
// 不是 Hark 账号的网页视图：各自一个固定分区，没有额度 / 任务状态 / 通知
// GitHub 可以有多个账号：id 'github'（原来的分区，账号 1）、'github-2'、'github-3'…，每个一个分区
const isGh = id => id === 'github' || /^github-\d+$/.test(String(id));
const ghIds = () => cfg.ghAccounts.map(g => g.id);
const ghActive = () => (cfg.ghAccounts.find(g => g.id === cfg.ghCurrent) || cfg.ghAccounts[0]).id;
const ghName = id => cfg.ghAccounts.find(g => g.id === id)?.name || 'GitHub';
const ghArea = id => ghc.inGhArea(id); // GitHub 区域：控制台页 + 各 GitHub 账号页面（顶部显示 GitHub 标签栏）
let ghTabsView = null; // GitHub 标签栏（ghtabs.html）：HarkTabs 自己的界面，不往 github.com 里注入
// 邮箱：每个邮箱一个独立分区 persist:mail-<n>，同一家可以加多个；domains = 这家的登录 / 收件箱域名，一直留在程序里打开
const MAIL_PROVIDERS = {
  '163': { name: '网易163', url: 'https://mail.163.com/', domains: ['163.com', '126.com', 'yeah.net', '188.com', 'netease.com', '126.net', '127.net'] },
  qq: { name: 'QQ邮箱', url: 'https://mail.qq.com/', domains: ['qq.com', 'qqmail.com', 'qcloud.com', 'gtimg.cn', 'gtimg.com', 'qlogo.cn'] },
  gmail: { name: 'Gmail', url: 'https://mail.google.com/', domains: ['google.com', 'gstatic.com', 'googleusercontent.com', 'youtube.com'] }
};
const isMail = id => /^mail-\d+$/.test(String(id));
const mailOf = id => cfg.mailAccounts.find(m => m.id === id);
const mailIds = () => cfg.mailAccounts.map(m => m.id);
const mailActive = () => (mailOf(cfg.mailCurrent) || cfg.mailAccounts[0] || {}).id || '';
const mailName = id => mailOf(id)?.name || '邮箱';
const isGmail = id => isMail(id) && mailOf(id)?.provider === 'gmail';
const mailHome = (id, h) => { const pr = MAIL_PROVIDERS[mailOf(id)?.provider]; return !!pr && (pr.domains.some(d => under(h, d)) || (pr === MAIL_PROVIDERS.gmail && /^accounts\.google\.[a-z.]+$/.test(h))); };
const mailUnread = new Map(); // id -> 未读数（从页面标题读，休眠后清掉）
const isWeb = id => isGh(id) || id === 'chatgpt' || isMail(id);
const isHark = id => !isWeb(id) && !PAGES.includes(id);
const isFlagged = id => !!cfg.accounts.find(a => a.id === id)?.flag;
const homeUrl = id => (isGh(id) ? cfg.githubUrl : id === 'chatgpt' ? cfg.chatgptUrl : isMail(id) ? (MAIL_PROVIDERS[mailOf(id)?.provider]?.url || 'about:blank') : cfg.startUrl);
// 当前生效的配色 id（考虑跟随系统和每日轮换）
function themeId() {
  if (cfg.themeRotate !== 'off') {
    const ids = Object.keys(THEMES).filter(k => cfg.themeRotate === 'all' || (cfg.themeRotate === 'light' ? !THEMES[k].dark : THEMES[k].dark));
    const day = Math.floor((Date.now() + 9 * 3.6e6) / 864e5); // 以东京时间零点换
    return ids[day % ids.length];
  }
  const id = THEMES[cfg.theme] ? cfg.theme : 'violet';
  return cfg.themeMode === 'system' ? themeHalf(id, nativeTheme.shouldUseDarkColors) : id;
}
const views = new Map(); // id -> { view, lastActive }
const auth = new Map();  // id -> { url, headers }；用系统加密（safeStorage）存到 quota-auth.json，重启后后台刷新照样能用
function loadAuth() {
  if (!safeStorage.isEncryptionAvailable()) return;
  try { const o = JSON.parse(safeStorage.decryptString(Buffer.from(fs.readFileSync(file('quota-auth.json'), 'utf8'), 'base64')));
    for (const [id, v] of Object.entries(o || {})) if (v?.url && cfg.accounts.some(a => a.id === id)) auth.set(id, v); } catch {}
}
let authTimer = null;
function saveAuth() {
  clearTimeout(authTimer);
  authTimer = setTimeout(() => {
    if (!safeStorage.isEncryptionAvailable()) return;
    try { fs.writeFileSync(file('quota-auth.json'), safeStorage.encryptString(JSON.stringify(Object.fromEntries(auth))).toString('base64')); } catch {}
  }, 2000);
}

const file = n => path.join(app.getPath('userData'), n);
const readJSON = (n, d) => { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return d; } };
const writeJSON = (n, v) => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.writeFileSync(file(n), JSON.stringify(v, null, 2)); };
const saveCfg = () => writeJSON('config.json', cfg);
let mcpCredentials;
const credentials = () => mcpCredentials ||= new McpCredentials({ read: readJSON, write: writeJSON, safeStorage });
let dataTimer = null;
const saveData = () => { clearTimeout(dataTimer); dataTimer = setTimeout(() => writeJSON('data.json', data), 3000); };

// ---------- 状态推送 ----------
function state() {
  return {
    preview: PREVIEW, registrationTest: REGISTRATION_TEST, appLabel: APP_LABEL,
    current, split: splitOn() ? splitId : null, collapsed: cfg.sidebarCollapsed, lite: cfg.liteMode, hasQuotaUrl: !!cfg.quotaUrl,
    mcp: cfg.mcp.map(m => ({ ...m, ...mcpStatus(m.id) })), pcLink: pcLink.view(), phoneSync: phoneSyncView(),
    palette: lookPal(), fontv: fontVars(cfg.font), theme: cfg.theme, font: cfg.font, ghAlive: ghIds().some(g => !!views.get(g)?.view),
    ghOn: ghArea(current), gh: { current: ghActive(), console: current === ghc.CONSOLE_ID, sleepOpts: SLEEP_OPTS.map(([v, l]) => ({ v, l })), globalSleep: cfg.discardAfterMin,
      accounts: cfg.ghAccounts.map((g, i) => ({ id: g.id, name: g.name, alive: !!views.get(g.id)?.view, sleep: sleepFor(g.id), sleepLabel: sleepLabel(g.id), mode: ghc.cardMode(i, g.id, cfg.ghExpanded) })),
      tabs: ghc.ghTabs({ current, accounts: cfg.ghAccounts.map(g => ({ id: g.id, name: g.name, alive: !!views.get(g.id)?.view })) }) },
    mailOn: isMail(current), mail: { current: mailActive(), accounts: cfg.mailAccounts.map(m => ({ id: m.id, name: m.name, provider: m.provider,
      providerName: MAIL_PROVIDERS[m.provider]?.name || '', alive: !!views.get(m.id)?.view, unread: mailUnread.get(m.id) || 0 })) },
    chatAlive: !!views.get('chatgpt')?.view, showChatGPT: !!cfg.showChatGPT, downloads: dlView(), brain: brainView(), local: localView(), handoff: handoffView(),
    dark: themeVars(themeId()).dark, clip: clipView(), title: isGh(current) ? 'GitHub · ' + ghName(current) : current === ghc.CONSOLE_ID ? 'GitHub · 控制台' : isMail(current) ? '邮箱 · ' + mailName(current) : PAGE_TITLES[current] || cfg.accounts.find(a => a.id === current)?.name || '',
    settings: { theme: cfg.theme, themeMode: cfg.themeMode, themeNow: themeId(), themeRotate: cfg.themeRotate, agentBg: cfg.agentBg || 'fade', font: cfg.font, uiScale: cfg.uiScale, harkZoom: cfg.harkZoom,
      liteMode: cfg.liteMode, menuPrewarm: !!cfg.menuPrewarm, fxWall: cfg.fxWall !== false, fxMotion: cfg.fxMotion !== false, fxLive: cfg.fxLive !== false, fxText: cfg.fxText !== false, simpleSkin: cfg.simpleSkin, fontInHark: cfg.fontInHark, maxAlive: cfg.maxAlive,
      discardAfterMin: cfg.discardAfterMin, pinnedIdleMin: cfg.pinnedIdleMin, nativeTitleBar: cfg.nativeTitleBar, version: VERSION,
      notifyTasks: cfg.notifyTasks, notifySound: cfg.notifySound, notifySupported: notifySupported(), portable: isPortable(),
      packaged: app.isPackaged,
      externalLinks: !!cfg.externalLinks, showChatGPT: !!cfg.showChatGPT, chatgptSafeMode: !!cfg.chatgptSafeMode, downloadsDir: downloadsDir(),
      chatLongConv: !!cfg.chatLongConv, chatBlockTelemetry: !!cfg.chatBlockTelemetry, chatSkin: !!cfg.chatSkin, chatSleep: sleepLabel('chatgpt'),
      themes: Object.fromEntries(Object.keys(THEMES).map(k => [k, themeVars(k)])), styles: STYLES,
      fonts: Object.fromEntries(Object.entries(FONTS).map(([k, f]) => [k, { name: f.name, desc: f.desc, needsInstall: !!f.needsInstall, css: fontVars(k) }])) },
    groups: sortedGroups().map(g => ({ ...g })), hideUnavailable: !!cfg.hideUnavailable,
    accounts: cfg.accounts.map((a, i) => ({
      ...a, index: i,
      collaborationRole: brainPolicy.roleOf(a, cfg),
      alive: !!views.get(a.id)?.view,
      approval: approvalHub.list(a.id).length, // 等你批准的电脑 MCP 请求（批准卡片）
      trustUntil: approvalHub.trustUntil(a.id), // 按账号限时信任的到期时间（0 = 没有信任；只在内存里）
      task: a.flag ? null : taskView(a.id), // 不可用的账号不查、不显示任务状态
      quota: data.quota[a.id] || null,
      hourly: data.hourly[a.id] || {},
      history: Object.entries(data.history[a.id] || {}).sort((x, y) => (x[0] < y[0] ? -1 : 1)).slice(-HISTORY_DAYS).map(([k, v]) => ({ k, v }))
    }))
  };
}
let pushQueued = false;
function push() {
  if (pushQueued) return;
  pushQueued = true;
  setImmediate(() => {
    pushQueued = false;
    const s = state();
    for (const v of [sidebar, titlebar, ghTabsView, ...Object.values(pages)]) if (v && !v.webContents.isDestroyed()) v.webContents.send('state', s);
    if (approvalView && attached.has(approvalView)) sendApprovals(); // 配色 / 账号名变了也跟着变
    for (const [id, taskWindow] of handoffWindows) if (!taskWindow.isDestroyed()) {
      taskWindow.webContents.send('state', { ...s, handoff: { ...s.handoff, windows: s.handoff?.windows.filter(w => w.id === id) || [] } });
      const task = handoffStore?.windows.find(w => w.id === id);
      if (task) taskWindow.setTitle(task.title + ' · 交接组');
    }
  });
}

// ---------- 额度 ----------
const HISTORY_DAYS = 400; // 每个账号保留约 13 个月的每日用量，供总览按时间区间统计
function findMeters(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.harkTokens && typeof o.harkTokens === 'object') return o.harkTokens;
  for (const k in o) { const r = findMeters(o[k]); if (r) return r; }
  return null;
}
function recordQuota(id, m) {
  data.quota[id] = {
    dailyLimit: m.dailyLimit, dailyUsed: m.dailyUsed, dailyResetsAt: m.dailyResetsAt,
    poolLimit: m.poolLimit, poolUsed: m.poolUsed, poolResetsAt: m.poolResetsAt, at: Date.now()
  };
  if (m.dailyResetsAt) { // 以“日额度重置时间”为一天的标记，记下这一天的最高用量
    const h = (data.history[id] ||= {});
    const k = String(m.dailyResetsAt);
    h[k] = Math.max(h[k] || 0, m.dailyUsed || 0);
    const keys = Object.keys(h).sort();
    while (keys.length > HISTORY_DAYS) delete h[keys.shift()];
    // 当天按 2 小时一段记下读到的最高「日额度已用」，总览「今天」画 12 根柱子用；只留最近 2 天
    const start = new Date(m.dailyResetsAt).getTime() - 864e5;
    if (!isNaN(start)) {
      const slot = Math.min(11, Math.max(0, Math.floor((Date.now() - start) / 72e5)));
      const hh = (data.hourly[id] ||= {}), day = (hh[k] ||= {});
      day[slot] = Math.max(day[slot] || 0, m.dailyUsed || 0);
      const hk = Object.keys(hh).sort();
      while (hk.length > 2) delete hh[hk.shift()];
    }
  }
  scheduleBeforeReset(id, m.dailyResetsAt);
  saveData(); push();
  scheduleHandoffTick();
}
// 重置前 3 分钟再读一次，减少「最后一次读到之后到重置之间」漏掉的用量
const resetTimers = new Map();
function scheduleBeforeReset(id, resetsAt) {
  const t = new Date(resetsAt).getTime() - 180e3 - Date.now();
  if (!(t > 0) || t > 864e5) return;
  const old = resetTimers.get(id);
  if (old && old.at === resetsAt) return;
  if (old) clearTimeout(old.timer);
  resetTimers.set(id, { at: resetsAt, timer: setTimeout(() => { resetTimers.delete(id); refreshQuota(id); }, t) });
}

// 用调试协议旁听页面自己的请求，看到含 harkTokens 的响应就记下来
const cssKeys = new WeakMap(); // wc -> 已插入样式的 key，改设置时先撤掉再插，不用刷新页面
// 内容没变就不动；变了也先插新的再撤旧的——以前先撤后插，中间那一帧没有壁纸样式，看起来像背景「重新加载」闪了一下
const cssSig = new WeakMap(); // wc -> 上次注入的样式文本
// 没确认这个分区已登录 Hark 账号之前（登录 / 注册 / 验证页、auth.hark.com、还没查到会话）不套 HarkTabs 主题和动态壁纸。
// 判断依据和一键注册（registration-browser.js 的 ownSession）一样：用这个页面自己的分区请求 /api/auth/get-session，返回里有 user 才算已登录；
// 另外页面地址必须是 Hark 本站、且不在登录 / 注册 / 验证这类路径上。查不到、超时、出错都当作未登录。
const harkLogin = new WeakMap(); // wc -> { on: 已确认登录, seq }
const harkUnskinned = new WeakSet(); // 「修复页面错位」时临时撤掉主题的页面（撤掉 → 重画 → 套回）
const skinFor = wc => !harkUnskinned.has(wc) && harkSkinOn(cfg.simpleSkin, harkLogin.get(wc)?.on === true);
const viewIdOf = wc => { for (const [id, e] of views) if (e.view?.webContents === wc) return id; return ''; };
async function readHarkSession(wc, id) {
  const headers = { accept: 'application/json' };
  for (const [k, v] of Object.entries(auth.get(id)?.headers || {})) if (!NO_STATUS_HEADERS.test(k)) headers[k] = v;
  try {
    const r = await withTimeout(wc.session.fetch(harkOrigin() + '/api/auth/get-session', { cache: 'no-store', credentials: 'include', headers }), 8000);
    if (!r || !r.ok) return null;
    return await r.json().catch(() => null);
  } catch { return null; }
}
// 重新确认登录状态；变了就马上套上 / 撤掉主题（不用刷新页面）
async function refreshHarkLogin(wc, id = '') {
  if (!wc || wc.isDestroyed()) return;
  id = id || viewIdOf(wc);
  const st = harkLogin.get(wc) || { on: false, seq: 0 }; harkLogin.set(wc, st);
  const seq = ++st.seq, url = wc.getURL(), origin = harkOrigin();
  const ses = harkPageMaySkin(url, origin) ? await readHarkSession(wc, id) : null;
  if (wc.isDestroyed() || st.seq !== seq) return; // 期间又查了一次，以新的为准
  const on = harkSignedIn(url, ses, origin);
  if (on === st.on) return;
  st.on = on;
  log('INFO', `Hark 页面登录状态 账号=${id || '-'} -> ${on ? '已登录，套主题' : '未登录，不套主题'}`);
  applyHarkCSS(wc, false, id); applyHarkLive(wc, id);
}
// 页面地址变了：先按地址同步判断（进了登录 / 注册 / 验证页立刻撤主题），再去查会话
function harkLoginNavigated(wc, id) {
  const st = harkLogin.get(wc);
  if (st && st.on && !harkPageMaySkin(wc.getURL(), harkOrigin())) { st.on = false; st.seq++; applyHarkCSS(wc, false, id); applyHarkLive(wc, id); }
  refreshHarkLogin(wc, id);
}
// 登录 / 退出会改 hark.com 的 Cookie：同一分区里的 Hark 页面稍后重新确认一次
const loginWatched = new WeakSet(), loginTimers = new WeakMap();
function watchHarkLogin(ses) {
  if (!ses || loginWatched.has(ses)) return;
  loginWatched.add(ses);
  ses.cookies.on('changed', (_e, c) => {
    if (!c || !isHarkHost(String(c.domain || '').replace(/^\./, ''))) return;
    clearTimeout(loginTimers.get(ses));
    loginTimers.set(ses, setTimeout(() => { for (const [vid, e] of views) { const w = e.view?.webContents; if (w && !w.isDestroyed() && w.session === ses && isHark(vid)) refreshHarkLogin(w, vid); } }, 800));
  });
}
async function applyHarkCSS(wc, force = false, id = '') {
  if (wc.isDestroyed()) return;
  const css = [], skin = skinFor(wc);
  if (cfg.liteMode) css.push(skin ? LITE_CSS_MOTION : LITE_CSS_FULL);
  if (skin) css.push(SKIN_CSS(themeVars(themeId())));
  if (cfg.fontInHark) css.push(HARK_FONT_CSS());
  const sig = css.join('\n/*--*/\n');
  if (!force && cssSig.get(wc) === sig) return;
  cssSig.set(wc, sig);
  const old = cssKeys.get(wc) || [];
  const keys = [];
  for (const c of css) { try { keys.push(await wc.insertCSS(c)); } catch {} }
  if (cssSig.get(wc) !== sig) { for (const k of keys) wc.removeInsertedCSS(k).catch(() => {}); return; } // 期间又换过一次，作废这次
  cssKeys.set(wc, keys);
  for (const k of old) wc.removeInsertedCSS(k).catch(() => {});
}
// ★ 流星雨的动态壁纸也带进 Hark 页面：把 fx-live.js 注进页面，画布垫在最底下（不挡点击），底图用 data: 地址。
// 条件和 HarkTabs 自己的页面一样（换肤 + 壁纸 + 动态壁纸都开着），性能模式下不跑；不满足就停掉并移除画布
let fxLiveSrc = null;
const LIVE_FX = new Set(['meteor', 'rain']); // ★ 高级主题：带动态壁纸
// 精简动效会让 Hark 页面模拟「减少动画」，fx-live.js 一看到就停。只在载入 fx-live.js 那一刻给它一个假的 matchMedia（永远不减少），载完马上还原，
// Hark 自己的页面仍然看到减少动画。这样不用改 fx-live.js（安卓那份不用跟着动）。
const LIVE_NO_REDUCE = "const __mm=window.matchMedia;window.matchMedia=function(q){return /prefers-reduced-motion/.test(q)?{matches:false,media:q,addEventListener(){},removeEventListener(){},addListener(){},removeListener(){}}:__mm.call(window,q)};try{";
const harkLiveWanted = skin => !!(skin && cfg.fxWall !== false && cfg.fxLive !== false && LIVE_FX.has(themeVars(themeId()).fx));
async function applyHarkLive(wc, id = '') {
  applyHarkInk(wc);
  try {
    if (!wc || wc.isDestroyed()) return;
    if (!harkLiveWanted(skinFor(wc))) { await wc.executeJavaScript('window.FxLive&&window.FxLive.set(false)', false).catch(() => {}); return; }
    if (fxLiveSrc === null) { try { fxLiveSrc = fs.readFileSync(path.join(__dirname, 'fx-live.js'), 'utf8'); } catch (e) { fxLiveSrc = ''; log('WARN', '读取 fx-live.js 失败', e && e.message); } }
    const scene = themeVars(themeId()).fx, src = fxWallFor(scene, true);
    if (!fxLiveSrc || !src) return;
    const veil = (FX_VEIL[scene] || FX_VEIL.meteor)[1], mask = fxMaskUrl(scene);
    await wc.executeJavaScript(`(()=>{try{${LIVE_NO_REDUCE}(()=>{${fxLiveSrc}\n})();}finally{window.matchMedia=__mm;}if(window.FxLive&&document.body){window.__wallGeo&&window.FxLive.geo&&window.FxLive.geo(window.__wallGeo);window.FxLive.set(true,${JSON.stringify({ scene, src, veil, mask })});}}catch(e){}})()`, false).catch(() => {});
  } catch (e) { log('WARN', 'Hark 页面动态壁纸注入失败', e && e.message); }
}
let mediaViewerSrc = null;
const harkClickAt = new WeakMap(); // wc -> 最近一次真实鼠标按下时间（主进程记录，网页脚本无法伪造）
async function applyHarkMedia(wc) {
  try {
    if (!wc || wc.isDestroyed()) return;
    if (mediaViewerSrc === null) { try { mediaViewerSrc = fs.readFileSync(path.join(__dirname, 'media-viewer.js'), 'utf8'); } catch { mediaViewerSrc = ''; } }
    if (!mediaViewerSrc) return;
    await wc.executeJavaScript(`(()=>{if(window.__htMediaHooked)return;window.__htMediaHooked=1;${mediaViewerSrc}\nconst v=window.HarkMediaViewer&&window.HarkMediaViewer.install({document});if(!v)return;window.__htViewer=v;const scan=()=>{try{v.markCodeChips(document.body);}catch(e){}};scan();new MutationObserver(()=>scan()).observe(document.documentElement,{childList:true,subtree:true});document.addEventListener('click',e=>{try{const sel=getSelection();if(sel&&!sel.isCollapsed)return;const chip=e.target.closest&&e.target.closest('code.ht-file-chip');if(chip){e.preventDefault();e.stopPropagation();window.open('harktabs-preview://open?p='+encodeURIComponent(chip.textContent.trim()));return;}const img=e.target.closest&&e.target.closest('[data-bubble-id] img, article img, main img');if(!img||img.closest('.ht-mv-ov')||img.closest('button,[role="button"]'))return;const r=img.getBoundingClientRect();if(Math.max(r.width,img.naturalWidth||0)<56||Math.max(r.height,img.naturalHeight||0)<40)return;e.preventDefault();e.stopPropagation();v.openImage({src:img.currentSrc||img.src,title:img.alt||'截图预览'});}catch(x){}},true);})();`, false).catch(() => {});
  } catch (e) { log('WARN', 'Hark 页面媒体查看器注入失败', e && e.message); }
}
// 看不清的字兜底 + 认出 Hark 背景层（hark-ink.js）：换肤时注入，撤肤时样式撤掉、标记自然失效
async function applyHarkInk(wc) {
  try {
    if (!wc || wc.isDestroyed()) return;
    if (!skinFor(wc)) { await wc.executeJavaScript('window.__htInk&&window.__htInk.stop()', false).catch(() => {}); return; }
    await new Promise(r => setTimeout(r, 150)); // 等换肤样式插好再算颜色
    if (wc.isDestroyed() || !skinFor(wc)) return;
    await wc.executeJavaScript(harkInk.inkScript(themeVars(themeId()).bg), false).catch(() => {});
  } catch (e) { log('WARN', 'Hark 页面对比度兜底注入失败', e && e.message); }
}
function restyleHarkViews() { syncWallMouse(); for (const [id, e] of views) if (e.view && isHark(id)) { applyHarkCSS(e.view.webContents, false, id); applyHarkLive(e.view.webContents, id); } }
const SKIP_HEADERS = /^(:|content-length$|host$|connection$|accept-encoding$|cookie$)/i;
// 注意：不能等调试命令返回再加载页面——页面还没开始时命令可能一直不回，会导致白屏
function attachCapture(id, wc) {
  const dbg = wc.debugger;
  try { dbg.attach('1.3'); } catch { return; }
  const reqs = new Map();
  dbg.on('message', (_e, method, p) => {
    if (method === 'Network.requestWillBeSent') {
      const observedRequest = { ...p.request };
      if (p.request.method === 'POST' && new URL(p.request.url).pathname === '/api/messages/send') {
        observedRequest.taskOriginOrder = nextTaskOriginOrder(); observedRequest.taskOriginRequestId = p.requestId;
      }
      brainTransport?.observeRequest(id, observedRequest);
      if (p.request.method === 'POST' && new URL(p.request.url).pathname.startsWith('/api/') && !p.request.postData && p.request.hasPostData)
        dbg.sendCommand('Network.getRequestPostData', { requestId: p.requestId }).then(r => brainTransport?.observeRequest(id, { ...observedRequest, postData: r.postData })).catch(() => {});
      captureHandoffNavigation(id, p);
      if (/api/i.test(p.request.url)) reqs.set(p.requestId, { url: p.request.url, method: p.request.method, headers: p.request.headers, json: false, taskOriginOrder: observedRequest.taskOriginOrder });
    } else if (method === 'Network.responseReceived') {
      const r = reqs.get(p.requestId);
      if (r) { r.json = /json/i.test(p.response.mimeType || ''); r.accepted = p.response.status >= 200 && p.response.status < 300; }
    } else if (method === 'Network.loadingFailed') {
      reqs.delete(p.requestId);
    } else if (method === 'Network.loadingFinished') {
      const r = reqs.get(p.requestId);
      reqs.delete(p.requestId);
      if (r?.taskOriginOrder && r.accepted) acceptNativeTaskRequest(id, p.requestId);
      if (r?.json) grab(id, dbg, p.requestId, r);
    }
  });
  dbg.on('detach', () => reqs.clear());
  const enable = () => {
    dbg.sendCommand('Network.enable', { maxTotalBufferSize: 4e6, maxResourceBufferSize: 1e6 }).catch(() => {});
    if (cfg.liteMode) setReducedMotion(dbg, true);
  };
  enable();
  wc.on('did-start-navigation', (_e, _url, inPage, isMain) => { if (isMain && !inPage) enable(); });
}
const withTimeout = (p, ms = 3000) => Promise.race([p, new Promise(r => setTimeout(r, ms))]);
const setReducedMotion = (dbg, on) => withTimeout(dbg.sendCommand('Emulation.setEmulatedMedia',
  { features: [{ name: 'prefers-reduced-motion', value: on ? 'reduce' : '' }] }).catch(() => {}));

async function grab(id, dbg, requestId, r) {
  try {
    const res = await withTimeout(dbg.sendCommand('Network.getResponseBody', { requestId }));
    if (!res) return;
    const { body, base64Encoded } = res;
    const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
    if (new URL(r.url).pathname === '/api/messages/send') brainTransport?.observeResponse(id, JSON.parse(text));
    if (!text.includes('harkTokens')) return;
    const m = findMeters(JSON.parse(text));
    if (!m) return;
    if (r.method === 'GET') {
      const headers = {};
      for (const [k, v] of Object.entries(r.headers || {})) if (!SKIP_HEADERS.test(k)) headers[k] = v;
      auth.set(id, { url: r.url, headers }); saveAuth();
      if (cfg.quotaUrl !== r.url) { cfg.quotaUrl = r.url; saveCfg(); push(); }
    }
    if (!data.quota[id]) log('INFO', `首次读到额度 账号=${id}`);
    recordQuota(id, m);
  } catch (e) { log('WARN', '解析额度失败', e.message); }
}

const quotaFail = new Map(); // id -> 上次失败原因，只在原因变化时写日志，免得刷屏
function quotaResult(id, why) {
  if ((quotaFail.get(id) || '') === why) return;
  if (why) { quotaFail.set(id, why); log('WARN', `后台读额度失败 账号=${id}：${why}`); }
  else { quotaFail.delete(id); log('INFO', `后台读额度恢复 账号=${id}`); }
}
async function refreshQuota(id) {
  const a = auth.get(id);
  const url = a?.url || cfg.quotaUrl;
  if (!url) return false;
  try {
    const r = await session.fromPartition('persist:' + id).fetch(url, { headers: a?.headers || {}, credentials: 'include', signal: AbortSignal.timeout(10000) });
    if (!r.ok) {
      if ((r.status === 401 || r.status === 403) && a) { auth.delete(id); saveAuth(); }
      quotaResult(id, `HTTP ${r.status}${a ? '' : '（还没有登录信息）'}`); return false;
    }
    const m = findMeters(await r.json());
    if (m) { recordQuota(id, m); quotaResult(id, ''); return true; }
    quotaResult(id, '响应里没有额度');
  } catch (e) { quotaResult(id, e?.message || String(e)); }
  return false;
}
// 没有登录信息的账号：在后台悄悄打开一次 Hark 首页（不显示、不进账号列表），旁听到额度请求后马上关掉
async function probeQuota(id) {
  const view = new WebContentsView({ webPreferences: { session: webSession(id), spellcheck: false, backgroundThrottling: false, contextIsolation: true, sandbox: true } });
  const wc = view.webContents, dbg = wc.debugger;
  try {
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    dbg.attach('1.3');
    const reqs = new Map();
    dbg.on('message', (_e, method, p) => {
      if (method === 'Network.requestWillBeSent' && /api/i.test(p.request.url)) reqs.set(p.requestId, { url: p.request.url, method: p.request.method, headers: p.request.headers });
      else if (method === 'Network.responseReceived') { const r = reqs.get(p.requestId); if (r) r.json = /json/i.test(p.response.mimeType || ''); }
      else if (method === 'Network.loadingFinished') { const r = reqs.get(p.requestId); reqs.delete(p.requestId); if (r?.json) grab(id, dbg, p.requestId, r); }
    });
    await dbg.sendCommand('Network.enable', { maxTotalBufferSize: 4e6, maxResourceBufferSize: 1e6 });
    wc.loadURL(cfg.startUrl).catch(() => {});
    const t0 = Date.now();
    while (!auth.has(id) && Date.now() - t0 < 45000) await new Promise(r => setTimeout(r, 1000));
    if (!auth.has(id)) quotaResult(id, '后台打开页面也没读到（可能没登录）');
  } catch (e) { log('WARN', `后台读额度失败 账号=${id}`, e?.message); }
  finally { try { dbg.detach(); } catch {} try { wc.close(); } catch {} }
}
async function probeMissing() {
  for (const a of cfg.accounts) {
    if (!isHark(a.id) || auth.has(a.id) || views.get(a.id)?.view) continue;
    if (await refreshQuota(a.id)) continue;
    await probeQuota(a.id);
  }
}
async function refreshAll() {
  let ok = 0;
  for (const a of cfg.accounts) if (await refreshQuota(a.id)) ok++;
  return ok;
}

// ---------- 视图 ----------
// 同屏分屏（最多两个）：右半边放一个网页（Hark 账号 / ChatGPT / GitHub 账号 / 邮箱），左边是正常切换的当前页面
const SPLIT_GAP = 6;
let splitId = null, splitBar = null, splitDragging = false;
const splitRatio = () => { const v = Number(cfg.splitRatio); return Number.isFinite(v) ? Math.min(0.8, Math.max(0.2, v)) : 0.5; };
const splitOn = () => !!(splitId && splitId !== current && views.get(splitId)?.view);
function openSplit(id) {
  if (!(isWeb(id) || isHark(id))) return;
  splitId = id;
  if (!views.get(id)?.view) createView(id);
  const e = views.get(id); if (e) e.lastActive = Date.now();
  log('INFO', `分屏：右边 ${id}`);
  show(current === id ? (prevPage && prevPage !== id ? prevPage : 'dashboard') : current); // 要分屏的正是当前页面：左边回到上一个页面
}
function closeSplit() {
  const v = splitId && views.get(splitId)?.view;
  splitId = null;
  if (v) detachView(v);
  show(current);
}
const splitItem = id => splitId === id ? { label: '关闭分屏', click: closeSplit } : { label: '在右侧分屏打开', click: () => openSplit(id) };
function contentRect() {
  const { width, height: full } = win.getContentBounds();
  const top = titlebar ? TITLE_H : 0, height = full - top;
  const sw = Math.round((cfg.sidebarCollapsed ? SIDEBAR_MINI : SIDEBAR_W) * cfg.uiScale);
  let r = { x: sw, y: top, width: Math.max(0, width - sw), height }, right = null;
  // 同屏分屏：左边当前页面，右边 splitId 的网页，中间留一条缝
  let bar = null; const area = r;
  if (splitOn()) { const lw = Math.round((r.width - SPLIT_GAP) * splitRatio()); right = { x: r.x + lw + SPLIT_GAP, y: top, width: Math.max(0, r.width - lw - SPLIT_GAP), height }; bar = { x: r.x + lw, y: top, width: SPLIT_GAP, height }; r = { ...r, width: lw }; }
  // GitHub 区域：内容区让出顶部一条给标签栏
  const th = Math.min(height, Math.round(GH_TABS_H * cfg.uiScale));
  const gh = { x: r.x, y: top + th, width: r.width, height: Math.max(0, height - th) }, tabs = { x: r.x, y: top, width: r.width, height: th };
  return { sw, top, width, height, r, gh, tabs, right, bar, area };
}
// 分隔条：分屏时放在两页中间（拖动时临时铺满内容区），并放到最上层
function placeSplitBar() {
  if (!splitBar || splitBar.webContents.isDestroyed()) return;
  const c = contentRect();
  if (!c.bar) { splitDragging = false; detachView(splitBar); return; }
  attachTop(splitBar); splitBar.setBounds(splitDragging ? c.area : c.bar); splitBar.setVisible(true);
}
// 某个页面 / 网页视图应该占的区域：GitHub 区域在标签栏下面，其余照旧
const rectFor = id => { const c = contentRect(); return c.right && id === splitId ? c.right : ghArea(id) ? c.gh : c.r; };
// 每次都从 win.getContentBounds() 现算，不缓存任何尺寸
function layout() {
  if (!win || win.isDestroyed?.()) return;
  const { sw, top, width, height, r } = contentRect();
  if (titlebar) titlebar.setBounds({ x: 0, y: 0, width, height: TITLE_H });
  sidebar.setBounds({ x: 0, y: top, width: sw, height });
  const c = contentRect();
  for (const [k, p] of Object.entries(pages)) p.setBounds(ghArea(k) ? c.gh : r);
  for (const [k, e] of views) e.view?.setBounds(c.right && k === splitId ? c.right : ghArea(k) ? c.gh : r);
  if (ghTabsView) { try { ghTabsView.setBounds(c.tabs); ghTabsView.setVisible(ghArea(current)); } catch {} }
  placeSplitBar();
  placeApprovalView();
  sendWallGeo();
}
// 壁纸拼接：标题栏、侧栏、页面是几个独立视图，各自铺壁纸会对不上。告诉每个视图它在窗口里的位置和窗口大小，
// 壁纸（和流星雨画布）按整个窗口铺、各自只露出自己那一块（look.js 的 wallGeo / fx-live.js 的 geo）
function wallGeoOf(wc) {
  if (!win || win.isDestroyed?.() || !wc) return null;
  const { width, height: full } = win.getContentBounds(), { sw, top } = contentRect();
  let g;
  if (titlebar && wc === titlebar.webContents) g = { x: 0, y: 0, w: width, h: full };
  else if (wc === sidebar?.webContents) g = { x: 0, y: top, w: width, h: full };
  else g = { x: sw, y: top, w: width, h: full }; // 内容区：各个页面和 Hark / ChatGPT 网页
  // 侧栏 / 页面有界面缩放、Hark 有 Hark 缩放：网页里的 1px ≠ 窗口的 1px，要换算成这个视图自己的 CSS 像素，否则左右对不齐
  let z = 1; try { z = wc.getZoomFactor() || 1; } catch {}
  return z === 1 ? g : { x: g.x / z, y: g.y / z, w: g.w / z, h: g.h / z };
}
const harkGeoJs = g => `(()=>{const r=document.documentElement.style,iw=Math.max(${g.w},${g.h}*1312/816),ih=iw*816/1312;r.setProperty('--wall-size',iw.toFixed(1)+'px '+ih.toFixed(1)+'px');r.setProperty('--wall-pos',((${g.w}-iw)/2-${g.x}).toFixed(1)+'px '+((${g.h}-ih)/2-${g.y}).toFixed(1)+'px');window.__wallGeo=${JSON.stringify(g)};window.FxLive&&window.FxLive.geo&&window.FxLive.geo(window.__wallGeo);})()`;
// 2026-11-18 用户定：拼成一整张总是对不齐，不再拼接，侧栏、各页面、Hark 页面各自按自己的大小铺一张（cover 居中）；标题栏不铺壁纸
const WALL_STITCH = false;
function sendWallGeo() {
  if (!WALL_STITCH) return;
  try {
    for (const v of [titlebar, sidebar, ...Object.values(pages)]) { const wc = v?.webContents; if (wc && !wc.isDestroyed()) { const g = wallGeoOf(wc); if (g) wc.send('wall-geo', g); } }
    for (const [id, e] of views) { const wc = e.view?.webContents; if (wc && !wc.isDestroyed()) { const g = wallGeoOf(wc); if (g) wc.executeJavaScript(harkGeoJs(g), false).catch(() => {}); } }
  } catch (e) { log('WARN', '发送壁纸位置失败', e && e.message); }
}
// 动态壁纸的鼠标视差：拼接后每个视图只收得到自己上面的鼠标事件，各算各的会错开。
// 主进程按整个窗口读鼠标位置（-1~1），发给标题栏、侧栏、各页面和当前 Hark 页面，大家用同一个值；鼠标不动就不发。
let wallMouseTimer = null, wallMouseLast = '';
const wallLiveWanted = () => !!(cfg.fxWall !== false && cfg.fxLive !== false && LIVE_FX.has(themeVars(themeId()).fx));
function wallMouseTick() {
  try {
    if (!win || win.isDestroyed?.() || !win.isVisible() || win.isMinimized() || !win.isFocused()) return; // 失焦时动态壁纸已暂停，不用再跟鼠标
    const p = screen.getCursorScreenPoint(), cb = win.getContentBounds();
    const cl = v => Math.max(-1, Math.min(1, v));
    const m = [cl(((p.x - cb.x) / Math.max(1, cb.width) - 0.5) * 2), cl(((p.y - cb.y) / Math.max(1, cb.height) - 0.5) * 2)].map(v => Math.round(v * 500) / 500);
    const key = m.join(); if (key === wallMouseLast) return; wallMouseLast = key;
    for (const v of [titlebar, sidebar, ...Object.values(pages)]) { const wc = v?.webContents; if (wc && !wc.isDestroyed()) wc.send('wall-mouse', m); }
    const e = views.get(current), wc = e?.view?.webContents;
    if (wc && !wc.isDestroyed() && isHark(current)) wc.executeJavaScript(`window.FxLive&&window.FxLive.mouse&&window.FxLive.mouse(${m[0]},${m[1]})`, false).catch(() => {});
  } catch {}
}
function syncWallMouse() {
  const on = wallLiveWanted();
  if (on && !wallMouseTimer) wallMouseTimer = setInterval(wallMouseTick, 33);
  else if (!on && wallMouseTimer) { clearInterval(wallMouseTimer); wallMouseTimer = null; wallMouseLast = ''; }
}
// ---------- 页面错位（画面和点击位置上下错开）的防护（v0.7.2） ----------
// 只把当前页面挂在窗口里并放在最上层，其余网页视图摘下来（不销毁，后台照常运行），避免隐藏的视图挡住点击；
// 显示后下一帧再设一次尺寸（先少 1 像素再恢复，强制重新计算点击区域）并重绘；最大化 / 还原 / 贴边 / 改 DPI 后重新排版。
const attached = new Set();
function attachTop(view) { try { win.contentView.addChildView(view); attached.add(view); } catch (e) { log('WARN', '挂载页面失败', e && e.message); } } // 已挂载的会被移到最上层
function detachView(view) {
  try { view.setVisible(false); } catch {}
  if (!attached.has(view)) return;
  attached.delete(view);
  try { win.contentView.removeChildView(view); } catch {}
}
function layoutInfo(id) {
  try {
    const cb = win.getContentBounds(), e = views.get(id), wc = e?.view?.webContents;
    let sf = '?'; try { sf = screen.getDisplayMatching(win.getBounds()).scaleFactor; } catch {}
    const vb = e?.view?.getBounds ? e.view.getBounds() : null, b = o => o ? `${o.x},${o.y} ${o.width}x${o.height}` : '-';
    let z = '-'; try { if (wc && !wc.isDestroyed() && wc.getZoomFactor) z = Math.round(wc.getZoomFactor() * 100) / 100; } catch {}
    return `窗口内容=${b(cb)} 页面=${b(vb)} 期望=${b(rectFor(id))} 缩放=${z} DPI=${sf} 侧边栏=${contentRect().sw} 标题栏=${titlebar ? TITLE_H : 0}`;
  } catch (e) { return 'err ' + (e && e.message); }
}
function settleView(id, view, jiggle) {
  if (!view || views.get(id)?.view !== view || current !== id) return;
  const r = rectFor(id);
  try { if (jiggle) view.setBounds({ ...r, height: Math.max(0, r.height - 1) }); view.setBounds(r); } catch {}
  const wc = view.webContents;
  try { if (isHark(id) && !wc.isDestroyed() && wc.getZoomFactor && Math.abs(wc.getZoomFactor() - cfg.harkZoom) > 0.001) wc.setZoomFactor(cfg.harkZoom); } catch {}
  try { if (!wc.isDestroyed()) wc.invalidate(); } catch {}
}
// 窗口状态变化：马上排一次，Windows 最终尺寸有时晚到，再补一次
let relayoutTimer = null;
function relayoutSoon() {
  layout();
  clearTimeout(relayoutTimer);
  relayoutTimer = setTimeout(() => { layout(); const v = views.get(current)?.view; if (v) { settleView(current, v, true); repaintHark(current, v); } }, 150);
}
// Hark 页面只剩主题壁纸、内容不显示：开着「Hark 页面跟随主题」时，只重设尺寸 / 重绘不够，要让页面连主题一起重画（见 hark-repaint.js）
// manual = 右键「修复页面错位」：撤掉主题 → 排版重绘 → 稍等套回；否则是切换 / 窗口变化后的自动轻量重画（不闪）
const harkRepaintAt = new WeakMap(); // wc -> 上次自动重画的时间
function repaintHark(id, view, manual = false) {
  try {
    if (!view || views.get(id)?.view !== view || current !== id) return;
    const wc = view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!manual && !harkRepaint.shouldAutoRepaint({ isCurrent: current === id, sameView: views.get(id)?.view === view, lastAt: harkRepaintAt.get(wc) })) return;
    const skin = isHark(id) && skinFor(wc);
    const steps = harkRepaint.repaintSteps({ hark: isHark(id), skin, live: harkLiveWanted(skin), manual });
    if (!steps.length) return;
    if (!manual) harkRepaintAt.set(wc, Date.now());
    for (const step of steps) {
      if (step === 'unskin') { harkUnskinned.add(wc); applyHarkCSS(wc, false, id); applyHarkLive(wc, id); }
      else if (step === 'settle') settleView(id, view, true);
      else if (step === 'reskin') setTimeout(() => {
        harkUnskinned.delete(wc);
        if (wc.isDestroyed()) return;
        applyHarkCSS(wc, true, id); applyHarkLive(wc, id); settleView(id, view, true);
      }, harkRepaint.REPAINT_WAIT_MS);
      else if (step === 'restyle') applyHarkCSS(wc, true, id);
      else if (step === 'restart-live') wc.executeJavaScript(harkRepaint.LIVE_OFF_JS, false).catch(() => {}).then(() => { if (!wc.isDestroyed()) applyHarkLive(wc, id); });
    }
    if (manual) log('INFO', `修复页面错位：重画 Hark 页面 ${id}：${steps.join(' → ')}`); // 自动重画（窗口移动也会触发）不写日志，免得刷屏
  } catch (e) { log('WARN', '重画 Hark 页面失败', e && e.message); }
}
// 切到很久没看的 Hark 账号偶尔整页空白（只剩背景、没有文字），要过一阵再点进去才恢复：
// 切换后 1.5 秒查一次页面里有没有看得见的字；没有就让页面以为自己重新回到前台（visibilitychange / resize）并重绘，
// 6 秒后还是空白、且页面不在加载中，就重新加载这个账号页面（页面本来就是空的，重载不会丢内容）
const HARK_BLANK_JS = `(() => { const b = document.body; if (!b) return true;
  const vw = innerWidth, vh = innerHeight, seen = new Map();
  const shown = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
    if (seen.has(e)) return seen.get(e); const cs = getComputedStyle(e);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) { seen.set(e, false); return false; } } return true; };
  const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let n, k = 0, chars = 0;
  while ((n = w.nextNode()) && k < 400) { const t = n.nodeValue.trim(); if (!t) continue; k++;
    const el = n.parentElement; if (!el || el.closest('script,style,noscript,[data-ht-bg]')) continue;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
    if (shown(el) && (chars += t.length) >= 8) return false; }
  return true; })()`;
const HARK_WAKE_JS = `(() => { try { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('resize')); } catch {} })()`;
function watchHarkBlank(id, view) {
  const alive = () => view && views.get(id)?.view === view && current === id && !view.webContents.isDestroyed();
  const blank = () => alive() && !view.webContents.isLoadingMainFrame() ? view.webContents.executeJavaScript(HARK_BLANK_JS, false).catch(() => false) : Promise.resolve(false);
  setTimeout(async () => {
    if (!await blank()) return;
    log('WARN', `Hark 页面切换后空白 ${id}，重新唤醒并重绘：${layoutInfo(id)}`);
    const wc = view.webContents;
    try { view.setVisible(false); view.setVisible(true); } catch {}
    wc.executeJavaScript(HARK_WAKE_JS, false).catch(() => {});
    settleView(id, view, true); repaintHark(id, view, true);
    setTimeout(async () => {
      if (!await blank()) { log('INFO', `Hark 页面空白已恢复 ${id}`); return; }
      log('WARN', `Hark 页面仍然空白 ${id}，重新加载`);
      try { wc.reload(); } catch {}
    }, 6000);
  }, 1500);
}
// 右键「修复页面错位」：重新排版 + 重新挂到最上层 + 强制重算点击区域 + 重绘
function fixLayout(id) {
  log('INFO', `修复页面错位 ${id} 之前：${layoutInfo(id)}`);
  layout();
  const e = views.get(id);
  if (e?.view && current === id) {
    attachTop(e.view); e.view.setVisible(true);
    for (const [k, x] of views) if (k !== id && x.view) detachView(x.view);
    syncApprovalView();
    settleView(id, e.view, true);
    if (isHark(id)) repaintHark(id, e.view, true); // 开着跟随主题时只重绘不够：撤掉主题重画一遍再套回（和手动关跟随主题再修复一样）
    setTimeout(() => { settleView(id, e.view, true); log('INFO', `修复页面错位 ${id} 之后：${layoutInfo(id)}`); }, Math.max(120, harkRepaint.REPAINT_WAIT_MS + 60));
  }
}

function createView(id) {
  const hark = isHark(id);
  const ses = webSession(id);
  const wp = { session: ses, spellcheck: false, backgroundThrottling: true, contextIsolation: true, sandbox: true };
  if (id === 'chatgpt') wp.v8CacheOptions = 'bypassHeatCheck'; // 脚本第一次运行就写代码缓存，下次打开解析更快
  const view = new WebContentsView({ webPreferences: wp });
  view.setBackgroundColor('#11131a');
  const wc = view.webContents;
  hookKeys(wc);
  if (id === 'chatgpt') { wc.setUserAgent(chromeUA()); hookGoogleUA(wc); hookNavLog(wc, 'view'); hookChatBoost(wc); }
  if (isMail(id)) {
    wc.setUserAgent(chromeUA());
    if (isGmail(id)) hookGoogleUA(wc, noSafe); // Gmail：和 ChatGPT 一样，accounts.google.com 顶层用 Firefox 标识，其他用 Chrome
    wc.on('page-title-updated', (_e, t) => { if (views.get(id)?.view === view) mailTitle(id, t); });
  }
  hookNoDrag(wc);
  hookLinks(id, wc);
  let lastGood = '';
  wc.on('did-navigate', (_e, u) => { if (/^https?:/.test(u || '')) lastGood = u; });
  if (hark) {
    watchHarkLogin(wc.session);
    wc.on('dom-ready', () => { cssKeys.delete(wc); harkLoginNavigated(wc, id); applyHarkCSS(wc, true, id); applyHarkLive(wc, id); applyHarkMedia(wc); }); // 新文档：旧样式已随旧页面没了
    wc.on('did-navigate-in-page', (_e, _u, isMain) => { if (isMain) { harkLoginNavigated(wc, id); applyHarkMedia(wc); } }); // 单页应用里换路由（如登录后跳到 /chat）
  }
  wc.on('dom-ready', () => { if (!WALL_STITCH) return; const g = wallGeoOf(wc); if (g) wc.executeJavaScript(harkGeoJs(g), false).catch(() => {}); }); // 壁纸按整个窗口拼接（已关：拼接时载入那一刻的窗口大小会被写死，放大窗口后壁纸被切断）
  wc.on('did-finish-load', () => { if (hark) { wc.setZoomFactor(cfg.harkZoom); if (cfg.accounts.some(a => a.id === id)) syncProfile(id); } }); // 账号页面加载 / 唤醒：顺便同步资料（30 分钟内最多一次）
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = 被新的跳转取消，正常
    log('WARN', `页面加载失败 账号=${id} ${code} ${desc} ${navStr(url)}`);
    const html = `<body style="background:#16161a;color:#ccc;font:14px 'Microsoft YaHei',sans-serif;display:grid;place-items:center;height:100vh;margin:0">
      <div style="text-align:center"><div style="font-size:18px;margin-bottom:8px">页面没打开</div>
      <div style="color:#888;margin-bottom:16px">${desc}（${code}）<br>${navStr(url)}</div>
      <div style="color:#888">检查代理是否开着，然后按 F5 重试</div></div></body>`;
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });
  wc.on('render-process-gone', (_e, d) => {
    if (views.get(id)?.view !== view) return; // 已经休眠 / 关掉的页面
    log('ERROR', '页面进程崩溃 ' + crashInfo(`账号=${id}`, wc, d));
    if (id === 'chatgpt' && navLog.length) log('INFO', '最近的 ChatGPT 导航：\n' + navText());
    showCrashPage(wc, lastGood || homeUrl(id), d); // 只影响这一个页面，主窗口和其他账号不受影响
  });
  wc.on('unresponsive', () => log('WARN', `页面无响应 账号=${id} url=${navStr(wcUrl(wc)) || '-'}`));
  wc.on('responsive', () => log('INFO', `页面恢复响应 账号=${id}`));
  view.setVisible(false);
  view.setBounds(rectFor(id)); // 不在这里挂到窗口：show() 只挂当前页面（后台页面不挂也照常加载、查状态）
  const e = { view, lastActive: Date.now() };
  views.set(id, e);
  wc.loadURL(homeUrl(id)).catch(() => {});
  if (hark) { attachCapture(id, wc); hookKick(id); }
  return e;
}

// ---------- 分区（session）：每个分区挂一次下载处理；ChatGPT 分区用普通 Chrome 的 UA ----------
const hookedSessions = new Set();
function hookSession(ses) {
  if (!ses || hookedSessions.has(ses)) return ses;
  hookedSessions.add(ses);
  ses.on('will-download', onWillDownload);
  return ses;
}
function webSession(id) {
  const ses = session.fromPartition('persist:' + id);
  if (id === 'chatgpt' && !hookedSessions.has(ses)) {
    // 去掉 UA 里的 Electron/x、HarkTabs/x，版本号和内置 Chromium 一致
    try { ses.setUserAgent(chromeUA(), 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'); } catch {}
    try { ses.webRequest.onBeforeSendHeaders(chatHeaders); } catch (e) { log('WARN', '设置 ChatGPT 请求头失败', e.message); }
    // 每个分区只能有一个 onBeforeRequest：这是 persist:chatgpt 唯一的一个（只匹配统计域名），开关关掉时原样放行
    try { ses.webRequest.onBeforeRequest({ urls: TELEMETRY_PATTERNS }, chatBeforeRequest); } catch (e) { log('WARN', '设置 ChatGPT 统计拦截失败', e.message); }
    try { ses.protocol.handle('harkfont', serveFont); } catch (e) { log('WARN', '注册内置字体失败', e && e.message); }
  }
  if (isMail(id) && !hookedSessions.has(ses)) {
    try { ses.setUserAgent(chromeUA(), 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'); } catch {}
    if (isGmail(id)) try { ses.webRequest.onBeforeSendHeaders(mailHeaders); } catch (e) { log('WARN', '设置 Gmail 请求头失败', e.message); }
  }
  return hookSession(ses);
}
// ---------- ChatGPT 加速（v0.7.2）：只作用于 ChatGPT 页面，三个开关都能即时生效 ----------
// 不碰 ChatGPT 自己的动画（思考中闪烁、流式输出、语音球、加载指示），也不加任何「关掉全部动画」的规则。
// 1) 长对话优化：给「最后 4 条以外」的旧消息打标记，标记上用 content-visibility:auto，滚出屏幕的旧消息不排版不绘制；
//    contain-intrinsic-size 用 auto 记住真实高度，滚动条不跳。正在生成的那条（含 .result-streaming / 停止按钮）永远不标。
//    找不到消息元素（页面改版）就什么都不做。
const CHAT_CV_ATTR = 'data-hark-cv';
const CHAT_CV_CSS = `[${CHAT_CV_ATTR}]:not(:has(.result-streaming)):not(:has([data-writing-block])){content-visibility:auto;contain-intrinsic-size:auto 640px}`;
const CHAT_CV_JS = `(()=>{try{
  const A=${JSON.stringify(CHAT_CV_ATTR)},KEEP=4;
  const SEL='article[data-testid^="conversation-turn"],[data-testid^="conversation-turn-"]:not(article [data-testid^="conversation-turn-"])';
  const w=window; if(w.__harkCV){w.__harkCV.scan();return 'again';}
  let t=0;
  const busy=el=>!!el.querySelector('.result-streaming,[data-writing-block]');
  const scan=()=>{t=0;try{
    const list=[...document.querySelectorAll(SEL)].filter(el=>!el.parentElement||!el.parentElement.closest(SEL));
    const n=list.length;
    list.forEach((el,i)=>{const on=i<n-KEEP&&!busy(el);if(on!==el.hasAttribute(A))on?el.setAttribute(A,''):el.removeAttribute(A);});
  }catch(e){}};
  const later=()=>{if(!t)t=setTimeout(scan,400);};
  const mo=new MutationObserver(later);
  mo.observe(document.documentElement,{childList:true,subtree:true});
  w.__harkCV={scan,stop(){mo.disconnect();clearTimeout(t);document.querySelectorAll('['+A+']').forEach(el=>el.removeAttribute(A));delete w.__harkCV;}};
  scan();return 'on';
}catch(e){return 'err';}})()`;
const CHAT_CV_STOP_JS = `(()=>{try{if(window.__harkCV)window.__harkCV.stop();document.querySelectorAll('[${CHAT_CV_ATTR}]').forEach(el=>el.removeAttribute('${CHAT_CV_ATTR}'));}catch(e){}})()`;
const chatCssKeys = new WeakMap();
async function applyChatBoost(wc) {
  try {
    if (!wc || wc.isDestroyed()) return;
    const u = wcUrl(wc);
    if (!under(hostOf(u), 'chatgpt.com')) return; // 只在 chatgpt.com 页面里注入（不进 Cloudflare / Google / 崩溃页）
    await applyChatSkin(wc).catch(e => log('WARN', 'ChatGPT 美化注入失败', e && e.message));
    const old = chatCssKeys.get(wc);
    if (cfg.chatLongConv) {
      if (!old) {
        chatCssKeys.set(wc, 'pending');
        const k = await wc.insertCSS(CHAT_CV_CSS);
        if (cfg.chatLongConv && chatCssKeys.get(wc) === 'pending') chatCssKeys.set(wc, k); else wc.removeInsertedCSS(k).catch(() => {});
      }
      await wc.executeJavaScript(CHAT_CV_JS, false).catch(() => {});
    } else {
      if (old) { chatCssKeys.delete(wc); if (old !== 'pending') await wc.removeInsertedCSS(old).catch(() => {}); }
      await wc.executeJavaScript(CHAT_CV_STOP_JS, false).catch(() => {});
    }
  } catch (e) { log('WARN', 'ChatGPT 加速注入失败', e && e.message); }
}
function hookChatBoost(wc) {
  wc.on('did-start-navigation', (e, _u, inPlace, isMain) => { // 整页跳转后旧样式随文档消失，重新插
    const main = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMain;
    const same = e && typeof e.isSameDocument === 'boolean' ? e.isSameDocument : inPlace;
    if (main !== false && !same) { chatCssKeys.delete(wc); chatSkinState.delete(wc); }
  });
  wc.on('dom-ready', () => applyChatBoost(wc));
  wc.on('did-navigate-in-page', (_e, _u, isMain) => { if (isMain !== false) applyChatBoost(wc); }); // ChatGPT 内部切换对话
}
function restyleChatView() { const wc = views.get('chatgpt')?.view?.webContents; if (wc) applyChatBoost(wc); }
// 4) ChatGPT 美化：把 HarkTabs 配色映射到 ChatGPT 的 CSS 变量，外加强调色、用户气泡圆角、所选字体。
//    规则：不写任何 animation / transition / @keyframes；不改 --text-secondary / --text-tertiary（思考中闪烁、加载提示用它们）；
//    不改代码块 / 公式的排版，只换正文字体（代码保持等宽）。安全模式下不注入。
let fontBuf = null;
function serveFont(req) {
  try {
    if (!/^harkfont:\/\/fonts\/wenkai\.ttf/i.test(req.url)) return new Response('not found', { status: 404 });
    fontBuf ||= fs.readFileSync(FONT_FILE);
    return new Response(fontBuf, { headers: { 'content-type': 'font/ttf', 'access-control-allow-origin': '*', 'cache-control': 'max-age=31536000' } });
  } catch (e) { log('WARN', '读取内置字体失败', e && e.message); return new Response('error', { status: 500 }); }
}
function chatSkinCss(p, fontId) {
  const f = FONTS[fontId] || FONTS.wenkai;
  const wenkai = /HT WenKai/.test(f.body);
  const fam = (wenkai ? '"HT WenKai"' : f.hark) + FALLBACK;
  const bubble = mix(p.card, p.acc, p.dark ? 0.22 : 0.12);
  return [
    wenkai ? `@font-face{font-family:"HT WenKai";src:local("LXGW WenKai Screen"),url("harkfont://fonts/wenkai.ttf") format("truetype");font-display:swap}` : '',
    `:root,html.light,html.dark,.light,.dark{` +
      `--main-surface-primary:${p.bg}!important;--main-surface-secondary:${p.card}!important;--main-surface-tertiary:${p.hover}!important;` +
      `--sidebar-surface-primary:${p.side}!important;--sidebar-surface-secondary:${p.hover}!important;--sidebar-surface-tertiary:${p.active}!important;` +
      `--bg-primary:${p.bg}!important;--bg-secondary:${p.card}!important;--bg-elevated-primary:${p.card}!important;--bg-elevated-secondary:${p.side}!important;` +
      `--composer-surface-primary:${p.card}!important;--message-surface:${bubble}!important;--text-primary:${p.txt}!important;` +
      `--border-light:${p.line}!important;--border-medium:${p.btnline}!important;--link:${p.acctxt}!important;--link-hover:${p.acc}!important;` +
      `--font-sans:${fam}!important;--default-font-family:${fam}!important}`,
    `html,body{background-color:${p.bg}!important;font-family:${fam}!important}`,
    `#stage-slideover-sidebar,#stage-slideover-sidebar nav{background-color:${p.side}!important}`,
    `button,input,textarea,select,[contenteditable="true"]{font-family:inherit}`,
    `.user-message-bubble-color{background-color:${bubble}!important;color:${p.txt}!important;border-radius:20px 20px 6px 20px!important}`,
    `button[data-testid="send-button"],#composer-submit-button{background-color:${p.acc}!important;color:${p.onacc}!important}`,
    `.markdown a,.prose a{color:${p.acctxt}!important}`,
    `::selection{background-color:${mix(p.acc, p.bg, 0.6)};color:${p.txt};-webkit-text-fill-color:${p.txt};text-shadow:none}`,
    chatFxCss(p)
  ].filter(Boolean).join('\n');
}
// 特效风格带进 ChatGPT：壁纸 / 背景（底色变透明让它透出来）、星尘的彩字。只在「ChatGPT 美化」打开时生效
const fxWallCache = {};
function fxWallUrl(name) {
  if (!(name in fxWallCache)) {
    try { fxWallCache[name] = 'data:image/jpeg;base64,' + fs.readFileSync(path.join(__dirname, 'fx', name + '.jpg')).toString('base64'); }
    catch (e) { fxWallCache[name] = ''; log('WARN', '读取主题壁纸失败', name, e && e.message); }
  }
  return fxWallCache[name];
}
const FX_IMG = new Set(['star', 'witch', 'aurora', 'fubuki', 'abyss', 'pixel', 'meteor', 'rain']); // 带图片壁纸的风格（fx/<图名>-day|night.jpg）
const FX_IMG_NAME = { fubuki: 'sakura' }; // 樱吹雪的图叫 sakura（和安卓 CodexFx.IMG 一致）
// 动态壁纸的遮罩（雨夜都市：窗玻璃的形状），Hark 页面里也要用 data: 地址；没有遮罩的主题返回空串
const fxMaskCache = {};
function fxMaskUrl(fx) {
  const name = (FX_IMG_NAME[fx] || fx) + '-mask';
  if (!(name in fxMaskCache)) {
    const f = path.join(__dirname, 'fx', name + '.png');
    try { fxMaskCache[name] = fs.existsSync(f) ? 'data:image/png;base64,' + fs.readFileSync(f).toString('base64') : ''; }
    catch (e) { fxMaskCache[name] = ''; }
  }
  return fxMaskCache[name];
}
const fxWallFor = (fx, d) => fxWallUrl((FX_IMG_NAME[fx] || fx) + '-' + (d ? 'night' : 'day'));
const FX_VEIL = { // 壁纸上再盖一层薄纱，保证文字可读：[昼, 夜]
  witch: ['rgba(243,231,207,.55)', 'rgba(20,14,9,.4)'], star: ['rgba(255,255,255,.2)', 'rgba(6,9,26,.3)'],
  aurora: ['rgba(238,244,246,.35)', 'rgba(5,10,18,.32)'], fubuki: ['rgba(251,245,236,.3)', 'rgba(12,14,36,.5)'],
  abyss: ['rgba(232,246,247,.3)', 'rgba(3,12,22,.35)'], pixel: ['rgba(240,248,236,.3)', 'rgba(10,8,4,.35)'],
  meteor: ['rgba(11,13,36,.3)', 'rgba(11,13,36,.3)'],
  rain: ['rgba(8,11,26,.3)', 'rgba(8,11,26,.3)']
};
const FX_GRAD = {
  // 流星雨：Hark / ChatGPT 页面里是静态夜空（动画只在 HarkTabs 自己的页面里跑）
  meteor: d => d ? 'linear-gradient(155deg,transparent 46%,rgba(200,220,255,.35) 47%,transparent 49%) 0 0/100% 100%,radial-gradient(1px 1px at 20% 30%,#fff,transparent),radial-gradient(1px 1px at 70% 20%,#fff,transparent),radial-gradient(1.5px 1.5px at 85% 60%,#fff,transparent),radial-gradient(1px 1px at 40% 75%,#fff,transparent),radial-gradient(ellipse 80% 40% at 50% 45%,rgba(150,140,255,.14),transparent 70%),linear-gradient(180deg,#04061a,#0a1030 55%,#1a1440)'
    : 'radial-gradient(ellipse 80% 40% at 50% 45%,rgba(255,255,255,.3),transparent 70%),linear-gradient(180deg,#cfc8f2,#e6d8f5 45%,#f9dbe4 80%,#ffe8d2)',
  aurora: d => `radial-gradient(ellipse 60% 45% at 80% 0%,rgba(80,220,200,${d ? .18 : .16}),transparent 70%),radial-gradient(ellipse 55% 50% at 15% 10%,rgba(140,100,255,${d ? .2 : .14}),transparent 70%),radial-gradient(ellipse 60% 50% at 60% 110%,rgba(255,130,200,.13),transparent 70%)`,
  glass: d => d ? 'radial-gradient(circle at 12% 18%,rgba(255,90,170,.4) 0,transparent 34%),radial-gradient(circle at 85% 12%,rgba(70,140,255,.4) 0,transparent 36%),radial-gradient(circle at 70% 85%,rgba(140,90,255,.4) 0,transparent 38%)'
    : 'radial-gradient(circle at 12% 18%,#ffb3d9 0,transparent 32%),radial-gradient(circle at 85% 12%,#a6d8ff 0,transparent 34%),radial-gradient(circle at 70% 85%,#c8b6ff 0,transparent 36%)',
  // 霓虹：网格 + 两团霓虹光晕（夜：洋红地平线 + 青色顶光；昼：粉青波普色块）
  neon: d => d ? 'radial-gradient(ellipse 70% 38% at 50% 108%,rgba(255,62,165,.30),transparent 70%),radial-gradient(ellipse 50% 35% at 88% -6%,rgba(46,242,255,.20),transparent 70%),'
      + 'linear-gradient(rgba(46,242,255,.09) 1px,transparent 1px) 0 0/28px 28px,linear-gradient(90deg,rgba(255,62,165,.07) 1px,transparent 1px) 0 0/28px 28px'
    : 'radial-gradient(circle at 92% 6%,rgba(0,194,214,.20) 0,transparent 30%),radial-gradient(circle at 6% 96%,rgba(255,46,147,.18) 0,transparent 32%),'
      + 'linear-gradient(rgba(255,46,147,.08) 1px,transparent 1px) 0 0/24px 24px,linear-gradient(90deg,rgba(0,194,214,.08) 1px,transparent 1px) 0 0/24px 24px'
};
function chatFxCss(p) {
  if (!p.fx) return '';
  const d = p.dark, out = [];
  if (cfg.fxWall !== false) {
    let bgimg = '';
    if (FX_IMG.has(p.fx)) { const u = fxWallFor(p.fx, d); if (u) bgimg = `url("${u}") var(--wall-pos,center)/var(--wall-size,cover) fixed`; }
    else if (FX_GRAD[p.fx]) bgimg = FX_GRAD[p.fx](d);
    if (bgimg) {
      const veil = FX_VEIL[p.fx] ? FX_VEIL[p.fx][d ? 1 : 0] : 'transparent';
      out.push(`html{background:linear-gradient(${veil},${veil}) fixed,${bgimg},${p.bg}!important}`,
        `body,#main,main,[class*="bg-token-main-surface-primary"]{background:transparent!important}`,
        `:root,html.light,html.dark,.light,.dark{--main-surface-primary:transparent!important;--bg-primary:transparent!important}`,
        `#stage-slideover-sidebar,#stage-slideover-sidebar nav{background-color:${p.side}cc!important}`);
      if (p.fx === 'star') out.push(d ? `.markdown{text-shadow:0 1px 3px rgba(0,0,12,.6)}` : `.markdown{text-shadow:0 0 6px rgba(255,255,255,.7)}`);
    }
  }
  if (cfg.fxText !== false && p.fx === 'star') {
    const g = d ? 'linear-gradient(100deg,#5ff0ff,#c09bff 35%,#ff8ad8 70%,#ffd36b)' : 'linear-gradient(100deg,#0a1670,#3d0a86 35%,#7a0848 70%,#5a2203)';
    out.push(`.markdown{background-image:${g};-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}`,
      `.markdown pre,.markdown pre *,.markdown code,.markdown table *,.markdown a,.markdown img{-webkit-text-fill-color:currentColor}`);
  }
  return out.join('\n');
}
const chatSkinState = new WeakMap(); // wc -> { key, sig }
async function applyChatSkin(wc) {
  const want = cfg.chatSkin && !chatSafe();
  const st = chatSkinState.get(wc);
  const css = want ? chatSkinCss(themeVars(themeId()), cfg.font) : '';
  if (st && st.sig === css) return;
  if (st) { chatSkinState.delete(wc); if (st.key && st.key !== 'pending') await wc.removeInsertedCSS(st.key).catch(() => {}); }
  if (!want) return;
  const mine = { key: 'pending', sig: css };
  chatSkinState.set(wc, mine);
  const k = await wc.insertCSS(css);
  if (chatSkinState.get(wc) === mine) mine.key = k; else wc.removeInsertedCSS(k).catch(() => {});
}
// 2) 拦截统计脚本：只拦纯统计 / 埋点 / 报错上报。Statsig（功能开关）、chatgpt.com 自己的接口、登录、Cloudflare 一律不拦。
const TELEMETRY_HOSTS = ['browser-intake-datadoghq.com', 'browser-intake-datadoghq.eu', 'browser-intake-us3-datadoghq.com', 'browser-intake-us5-datadoghq.com',
  'browser-intake-ap1-datadoghq.com', 'ingest.sentry.io', 'ingest.us.sentry.io', 'google-analytics.com', 'googletagmanager.com', 'stats.g.doubleclick.net',
  'api.segment.io', 'cdn.segment.com', 'api-js.mixpanel.com', 'widget.intercom.io', 'js.intercomcdn.com', 'api-iam.intercom.io'];
const TELEMETRY_PATTERNS = TELEMETRY_HOSTS.flatMap(h => [`*://${h}/*`, `*://*.${h}/*`]);
const NEVER_BLOCK = ['chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com', 'cloudflare.com', 'challenges.cloudflare.com', 'statsig.com',
  'statsigapi.net', 'featuregates.org', 'google.com', 'gstatic.com', 'googleapis.com', 'apple.com', 'microsoftonline.com', 'live.com', 'auth0.com'];
function shouldBlockTelemetry(d) {
  if (!cfg || !cfg.chatBlockTelemetry || chatSafe()) return false;
  if (d && (d.resourceType === 'mainFrame' || d.resourceType === 'subFrame')) return false; // 页面本身从不拦
  const h = hostOf(d && d.url);
  if (!h || NEVER_BLOCK.some(x => under(h, x))) return false;
  return TELEMETRY_HOSTS.some(x => under(h, x));
}
// 和请求头回调一样：无论出什么错都必须且只调用一次 callback
function chatBeforeRequest(d, cb) {
  let done = false;
  const reply = r => { if (done) return; done = true; try { cb(r); } catch (e) { log('WARN', 'ChatGPT 统计拦截回调失败', e); } };
  try { reply({ cancel: shouldBlockTelemetry(d) }); }
  catch (e) { log('WARN', 'ChatGPT 统计拦截出错（已放行）', e); reply({ cancel: false }); }
}
// 3) 切换更快：见 enforceAlive()（开着时 ChatGPT 页面常驻，不休眠、不占名额）；切换标签只改可见性，从不重新 loadURL。

// ---------- ChatGPT 的浏览器标识（UA） ----------
// 规则（v0.7.1）：整个 Cloudflare 人机验证流程、chatgpt.com、openai.com 一律是同一个 Chrome 标识，不改 sec-ch-ua
// （和页面里 navigator.userAgentData 保持一致，标识对不上 Turnstile 会一直转圈 / 反复验证）。
// 只有「顶层页面是 accounts.google.com」的那个窗口里发往 Google 的请求才用 Firefox 标识并去掉 sec-ch-ua*。
// 安全模式：完全不改请求头、不切换标识。
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';
const chatSafe = () => !!(cfg && cfg.chatgptSafeMode);
function isGoogleAuth(url) {
  const h = hostOf(url);
  return h === 'accounts.google.com' || h === 'accounts.youtube.com' || /^accounts\.google\.[a-z.]+$/.test(h);
}
const isGoogleHost = h => ['google.com', 'gstatic.com', 'googleapis.com', 'googleusercontent.com', 'youtube.com'].some(d => under(h, d)) || /^accounts\.google\.[a-z.]+$/.test(h);
const neverFirefox = h => ['cloudflare.com', 'chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com'].some(d => under(h, d));
// 'firefox' | 'chrome'
const noSafe = () => false; // 邮箱（Gmail）没有安全模式
function uaKind(d, safe = chatSafe) {
  if (safe()) return 'chrome';
  const h = hostOf(d && d.url);
  if (!h || neverFirefox(h)) return 'chrome';
  const type = d.resourceType;
  if (type === 'mainFrame') return isGoogleAuth(d.url) ? 'firefox' : 'chrome'; // 顶层文档按目标地址
  if (type === 'subFrame' || !isGoogleHost(h)) return 'chrome';
  // Google 登录页自己发的子资源 / XHR：跟着页面（navigator.userAgent 已是 Firefox）
  try { const wc = d.webContents; if (wc && !wc.isDestroyed() && isGoogleAuth(wc.getURL())) return 'firefox'; } catch {}
  return 'chrome';
}
function rewriteHeaders(d, safe = chatSafe) {
  const h = { ...((d && d.requestHeaders) || {}) };
  if (uaKind(d, safe) === 'firefox') {
    for (const k of Object.keys(h)) {
      const lk = k.toLowerCase();
      if (lk.startsWith('sec-ch-ua')) delete h[k];
      else if (lk === 'user-agent') h[k] = FIREFOX_UA;
    }
    if (!Object.keys(h).some(k => k.toLowerCase() === 'user-agent')) h['User-Agent'] = FIREFOX_UA;
  } else {
    const ua = chromeUA();
    for (const k of Object.keys(h)) if (k.toLowerCase() === 'user-agent' && h[k] !== ua) h[k] = ua;
  }
  return h;
}
// webRequest 回调：无论出什么错都必须且只调用一次 callback，否则请求会一直挂着
function chatHeaders(d, cb) {
  let done = false;
  const reply = r => { if (done) return; done = true; try { cb(r); } catch (e) { log('WARN', 'ChatGPT 请求头回调失败', e); } };
  try {
    if (chatSafe()) return reply({ cancel: false });
    reply({ requestHeaders: rewriteHeaders(d) });
  } catch (e) {
    log('WARN', 'ChatGPT 请求头处理出错（已原样放行）', e);
    reply({ cancel: false });
  }
}
// Gmail 分区：同样的规则，只是没有安全模式
function mailHeaders(d, cb) {
  let done = false;
  const reply = r => { if (done) return; done = true; try { cb(r); } catch (e) { log('WARN', 'Gmail 请求头回调失败', e); } };
  try { reply({ requestHeaders: rewriteHeaders(d, noSafe) }); }
  catch (e) { log('WARN', 'Gmail 请求头处理出错（已原样放行）', e); reply({ cancel: false }); }
}
// 页面里 navigator.userAgent 也要跟着换：主框架每次开始跳转 / 重定向时按目标地址设置
function wantUA(url, safe = chatSafe) { return !safe() && isGoogleAuth(url) ? FIREFOX_UA : chromeUA(); }
function syncUA(wc, url, safe = chatSafe) {
  try {
    if (!wc || wc.isDestroyed() || !url) return;
    const want = wantUA(url, safe);
    if (wc.getUserAgent() !== want) wc.setUserAgent(want);
  } catch (e) { log('WARN', '切换浏览器标识失败', e); }
}
function hookGoogleUA(wc, safe = chatSafe) {
  const on = (e, url, inPlace, isMain) => {
    try {
      const main = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMain;
      const same = e && typeof e.isSameDocument === 'boolean' ? e.isSameDocument : inPlace;
      if (main === false || same) return;
      syncUA(wc, (e && e.url) || url, safe);
    } catch (err) { log('WARN', 'UA 同步出错', err); }
  };
  wc.on('did-start-navigation', on);
  wc.on('did-redirect-navigation', on);
}
// 打开 / 关闭安全模式后，已打开的 ChatGPT 页面和弹窗立刻换回统一的 Chrome 标识
function applyChatUA() {
  const list = [views.get('chatgpt')?.view?.webContents, ...[...popups].filter(w => w.__harkId === 'chatgpt').map(w => w.webContents)];
  for (const wc of list) syncUA(wc, wcUrl(wc));
}
const chromeMajor = () => String(process.versions.chrome || '130').split('.')[0];
function chromeUA() {
  let ua = String(app.userAgentFallback || '');
  ua = ua.replace(/\s(Electron|HarkTabs|hark-tabs)\/\S+/gi, '').replace(/Chrome\/(\d+)\.[\d.]+/, 'Chrome/$1.0.0.0').replace(/\s+/g, ' ').trim();
  if (!/Chrome\/\d+/.test(ua) || process.platform === 'win32')
    ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor()}.0.0.0 Safari/537.36`;
  return ua;
}

// ---------- 外部链接：离开本站的链接 / 弹窗交给系统浏览器，登录用的弹窗留在程序里 ----------
// 登录白名单（这些地址一直在程序里打开，保证登录状态留在对应分区里）：
const AUTH_HOSTS = new Set(['accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com',
  'login.microsoftonline.com', 'login.microsoft.com', 'login.live.com', 'account.live.com', 'auth.openai.com', 'auth0.openai.com',
  'challenges.cloudflare.com']);
const AUTH_SUFFIXES = ['.clerk.accounts.dev', '.auth0.com', '.okta.com', '.workos.com', '.authkit.app', '.stytch.com', '.firebaseapp.com'];
const AUTH_PATH = /^\/(login|logout|signin|sign-in|signup|sign-up|sessions?|oauth2?|authorize|auth|sso|saml|callback)(\/|$)/i;
const hostOf = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
const under = (h, d) => h === d || h.endsWith('.' + d);
function isAuthUrl(url) {
  let u; try { u = new URL(url); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (AUTH_HOSTS.has(h) || AUTH_SUFFIXES.some(s => h.endsWith(s))) return true;
  if (under(h, 'github.com') && /^\/(login|sessions?|session|logout)(\/|$)/i.test(u.pathname)) return true; // github.com/login、/login/oauth、/sessions/two-factor
  // 通用 OAuth / SSO 地址（带 client_id / redirect_uri 或路径像登录）
  if (u.searchParams.has('client_id') || u.searchParams.has('redirect_uri') || AUTH_PATH.test(u.pathname)) return true;
  return false;
}
function isHome(id, url) {
  const h = hostOf(url);
  if (!h) return false;
  if (isGh(id)) return under(h, 'github.com');
  if (id === 'chatgpt') return under(h, 'chatgpt.com');
  if (isMail(id)) return mailHome(id, h);
  const hh = hostOf(cfg.startUrl).replace(/^www\./, '') || 'hark.com';
  return under(h, hh) || under(h, 'hark.com');
}
// 返回 'internal'（程序里打开）或 'external'（系统浏览器）
function routeUrl(id, url) {
  let proto = '';
  try { proto = new URL(url).protocol; } catch { return 'internal'; }
  if (proto === 'mailto:') return 'external';
  if (proto !== 'http:' && proto !== 'https:') return 'internal'; // about:blank、blob:、data: 等交给页面自己
  if (!cfg.externalLinks) return 'internal';
  if (isHome(id, url) || isAuthUrl(url)) return 'internal';
  return 'external';
}
function openExternal(url, from) {
  log('INFO', `系统浏览器打开 来自=${from} ${navStr(url)}`);
  shell.openExternal(url).catch(e => log('WARN', '打开外部链接失败', e.message));
}
const popups = new Set(); // 程序里打开的弹窗（登录等）
function popupOptions() {
  const p = themeVars(themeId());
  // 普通 BrowserWindow，和打开它的页面同一个分区（window.open 默认继承）；不开 Node、不开 webview
  return { width: 560, height: 760, autoHideMenuBar: true, backgroundColor: p.bg, icon: path.join(__dirname, 'icon.png'), title: 'HarkTabs',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, spellcheck: false } };
}
function hookLinks(id, wc, isPopup = false) {
  if (isHark(id) && !isPopup) {
    wc.on('before-input-event', (_e, inp) => { if (inp.type === 'mouseDown' || inp.type === 'keyDown') harkClickAt.set(wc, Date.now()); });
    wc.session.webRequest?.onBeforeSendHeaders; // noop keep session warm
  }
  const usePreviewUrl = url => {
    if (!isHark(id) || !/^harktabs-preview:\/\/open\?/i.test(String(url || ''))) return false;
    if (Date.now() - (harkClickAt.get(wc) || 0) > 1500) return true; // 只响应真实用户点击，拦截脚本自动触发
    try {
      const p = new URL(url).searchParams.get('p') || '';
      if (p) openPreviewWindow(p);
    } catch {}
    return true;
  };
  const useMailVerification = url => {
    if (!isMail(id) || !verificationUrl(url)) return false;
    if (!registration?.openVerification(url)) askBox({ type: 'info', message: '没有正在等待验证的注册账号', detail: '请先回到一键注册，继续原账号或使用模板，然后在邮箱中点击验证链接。' }).catch(() => {});
    return true;
  };
  if (isMail(id)) {
    wc.on('context-menu', (_e, p) => {
      const items = [];
      if (p.linkURL) {
        items.push({ label: '复制链接地址', click: () => clipboard.writeText(p.linkURL) });
        if (verificationUrl(p.linkURL)) items.push({ label: '在注册账号中打开此验证链接', click: () => useMailVerification(p.linkURL) });
      }
      if (p.selectionText) items.push({ role: 'copy', label: '复制选中文字' });
      if (p.isEditable) items.push({ role: 'paste', label: '粘贴' });
      if (!items.length) return;
      popThemedMenu(items, { webContents: wc }); // role 项（复制 / 粘贴）作用在这个邮箱页面上
    });
    for (const event of ['will-navigate','will-redirect']) wc.on(event, (e, url) => { if (useMailVerification(url)) e.preventDefault(); });
  }
  wc.setWindowOpenHandler(({ url }) => {
    if (usePreviewUrl(url)) return { action: 'deny' };
    if (useMailVerification(url)) return { action: 'deny' };
    if (!url || url === 'about:blank') return { action: 'allow', overrideBrowserWindowOptions: popupOptions() }; // 页面随后自己填地址（多半是登录）
    if (routeUrl(id, url) === 'external') { openExternal(url, id); return { action: 'deny' }; }
    // GitHub 主页面：站内新窗口链接直接在本页打开（原来的行为）
    if (isGh(id) && !isPopup && isHome(id, url) && !isAuthUrl(url)) { wc.loadURL(url).catch(() => {}); return { action: 'deny' }; }
    return { action: 'allow', overrideBrowserWindowOptions: popupOptions() };
  });
  wc.on('did-create-window', (child, details) => {
    try {
      popups.add(child);
      child.__harkId = id;
      child.on('closed', () => { popups.delete(child); log('INFO', `弹窗已关闭 来自=${id}`); }); // 关弹窗不会退出程序（见 window-all-closed）
      try { child.setMenuBarVisibility(false); } catch {}
      const cwc = child.webContents;
      let lastGood = '';
      cwc.on('did-navigate', (_e, u) => { if (/^https?:/.test(u || '')) lastGood = u; });
      cwc.on('render-process-gone', (_e, d) => {
        log('ERROR', '弹窗页面进程崩溃 ' + crashInfo(`来自=${id}`, cwc, d));
        if (id === 'chatgpt' && navLog.length) log('INFO', '最近的 ChatGPT 导航：\n' + navText());
        showCrashPage(cwc, lastGood || details?.url || '', d);
      });
      cwc.on('unresponsive', () => log('WARN', `弹窗无响应 来自=${id} url=${navStr(wcUrl(cwc)) || '-'}`));
      if (id === 'chatgpt') {
        const u = details?.url || '';
        hookNavLog(cwc, 'popup');
        try { cwc.setUserAgent(wantUA(u)); } catch {}
        hookGoogleUA(cwc);
        // 直接弹出 Google 登录：第一次请求已经用了 Firefox 请求头，再按 Firefox UA 重新打开一次，让页面里的 navigator.userAgent 也一致
        if (!chatSafe() && isGoogleAuth(u)) cwc.loadURL(u, { userAgent: FIREFOX_UA }).catch(() => {});
      } else if (isGmail(id)) {
        const u = details?.url || '';
        try { cwc.setUserAgent(wantUA(u, noSafe)); } catch {}
        hookGoogleUA(cwc, noSafe);
        if (isGoogleAuth(u)) cwc.loadURL(u, { userAgent: FIREFOX_UA }).catch(() => {});
      }
      hookLinks(id, cwc, true); // 弹窗里再开的新窗口同样处理；弹窗内部的跳转不拦（登录流程会经过很多域名）
    } catch (e) { log('ERROR', '处理弹窗失败', e); }
  });
  if (isPopup) return;
  // 主页面里点链接跳到别的网站：拦下来交给系统浏览器。正在登录页上时不拦（登录完成会跳回来）
  wc.on('will-navigate', (e, url) => {
    try {
      if (isMail(id) && verificationUrl(url)) return;
      if (e && e.isMainFrame === false) return;
      if (routeUrl(id, url) !== 'external') return;
      const cur = wc.getURL();
      if (cur && isAuthUrl(cur) && !isHome(id, cur)) return;
      if (cur && /^data:/.test(cur)) return; // 崩溃页 / 加载失败页上的「重新加载」
      e.preventDefault();
      openExternal(url, id);
    } catch (err) { log('WARN', '处理跳转出错', err); }
  });
}

// ---------- 下载：保存到「下载」文件夹，侧边栏底部显示进度，完成后通知 ----------
const downloads = []; // { id, name, path, received, total, state: progress|done|failed|cancelled, err, at, item }
let dlSeq = 0, dlPushTimer = null;
const downloadsDir = () => { try { return app.getPath('downloads'); } catch { return path.join(require('os').homedir(), 'Downloads'); } };
function uniquePath(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length) || 'download';
  let p = path.join(dir, name), i = 1;
  const taken = q => fs.existsSync(q) || downloads.some(d => d.state === 'progress' && d.path.toLowerCase() === q.toLowerCase());
  while (taken(p)) p = path.join(dir, `${base} (${i++})${ext}`);
  return p;
}
function dlView() {
  return downloads.slice(0, 4).map(d => ({ id: d.id, name: d.name, received: d.received, total: d.total, state: d.state, err: d.err || '',
    pct: d.total > 0 ? Math.min(100, Math.round(d.received / d.total * 100)) : null }));
}
function dlPush() { if (dlPushTimer) return; dlPushTimer = setTimeout(() => { dlPushTimer = null; push(); }, 300); }
const isInstaller = p => /\.(exe|msi|msix|appx)$/i.test(p);
const isOwnInstaller = p => /harktabs.*setup.*\.exe$/i.test(path.basename(p));
function onWillDownload(_e, item, wc) {
  try {
    const dir = downloadsDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const raw = String(item.getFilename() || 'download').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 180) || 'download';
    const p = uniquePath(dir, raw);
    item.setSavePath(p);
    const d = { id: ++dlSeq, name: path.basename(p), path: p, received: 0, total: item.getTotalBytes() || 0, state: 'progress', at: Date.now(), item };
    downloads.unshift(d);
    for (let i = downloads.length - 1; downloads.length > 20 && i >= 0; i--) if (downloads[i].state !== 'progress') downloads.splice(i, 1);
    log('INFO', `开始下载 ${d.name} ${d.total || '?'} 字节`);
    item.on('updated', (_ev, st) => {
      d.received = item.getReceivedBytes(); d.total = item.getTotalBytes() || d.total;
      d.paused = st === 'interrupted' || item.isPaused?.();
      dlPush();
    });
    item.once('done', (_ev, st) => {
      d.received = item.getReceivedBytes(); d.total = item.getTotalBytes() || d.received;
      d.item = null;
      if (st === 'completed') {
        d.state = 'done'; d.at = Date.now();
        log('INFO', `下载完成 ${d.name}`);
        toast({ title: '下载完成', body: `${d.name}\n点这里在文件夹中显示`, silent: true, onClick: () => shell.showItemInFolder(d.path) });
      } else if (st === 'cancelled') {
        d.state = 'cancelled'; d.at = Date.now(); log('INFO', `下载已取消 ${d.name}`);
      } else {
        d.state = 'failed'; d.err = '下载中断（网络断开或文件被占用）'; d.at = Date.now();
        log('WARN', `下载失败 ${d.name} ${st}`);
        toast({ title: '下载失败', body: `${d.name}\n${d.err}`, silent: true, onClick: bringToFront });
      }
      push();
    });
    push();
    // 只为下载而开的空白弹窗：开始下载后关掉
    const bw = wc && !wc.isDestroyed?.() ? BrowserWindow.fromWebContents(wc) : null;
    if (bw && popups.has(bw)) { const u = wc.getURL(); if (!u || u === 'about:blank') setTimeout(() => { try { bw.close(); } catch {} }, 300); }
  } catch (e) { log('ERROR', '处理下载失败', e); }
}
// 运行下载的程序：通过资源管理器启动，不做 HarkTabs 的子进程（程序退出也不会把它带走）
function runDetached(p) {
  if (process.platform !== 'win32') return shell.openPath(p);
  try {
    const c = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [p], { detached: true, stdio: 'ignore', windowsHide: false });
    c.on('error', e => { log('WARN', '启动失败', e.message); shell.openPath(p); });
    c.unref();
  } catch (e) { log('WARN', '启动失败', e.message); return shell.openPath(p); }
  return Promise.resolve('');
}
async function openDownload(id) {
  const d = downloads.find(x => x.id === id);
  if (!d || d.state !== 'done') return;
  if (!fs.existsSync(d.path)) { askBox({ type: 'warning', message: '文件已经不在了（可能被移动或删除）', detail: d.path }); return; }
  if (isOwnInstaller(d.path)) {
    const { response } = await askBox({ type: 'question', buttons: ['退出并安装', '取消'], defaultId: 0, cancelId: 1,
      message: '安装新版本需要先退出 HarkTabs', detail: '点「退出并安装」会关闭 HarkTabs 并运行安装程序。账号、登录和设置都会保留。' });
    if (response !== 0) return;
    log('INFO', `运行安装程序并退出 ${d.name}`);
    await runDetached(d.path);
    setTimeout(() => app.quit(), 1200);
    return;
  }
  if (isInstaller(d.path)) { log('INFO', `运行程序 ${d.name}`); await runDetached(d.path); return; }
  const err = await shell.openPath(d.path);
  if (err) { log('WARN', '打开文件失败', err); shell.showItemInFolder(d.path); }
}
function dlCancel(id) { const d = downloads.find(x => x.id === id); try { d?.item?.cancel(); } catch {} }
function dlDismiss(id) {
  const i = downloads.findIndex(x => x.id === id);
  if (i >= 0 && downloads[i].state !== 'progress') { downloads.splice(i, 1); push(); }
}

// 网页里的拖动区域（-webkit-app-region: drag）：ChatGPT / Hark 等网站给自家桌面版写的，在无边框窗口里会被 Electron 当成"拖动窗口"，
// 吞掉那块区域的点击（ChatGPT 侧边栏顶部的搜索 / 收起按钮点不动、顶部一条错位）。网页视图里一律关掉，只留 HarkTabs 自己的标题栏能拖。
const NO_DRAG_CSS = '*,*::before,*::after{-webkit-app-region:no-drag !important;app-region:no-drag !important}';
function hookNoDrag(wc) {
  const f = () => { try { if (!wc.isDestroyed()) wc.insertCSS(NO_DRAG_CSS, { cssOrigin: 'user' }).catch(() => {}); } catch {} };
  wc.on('dom-ready', f);
}
// 休眠：先立刻藏起来，再在空闲时慢慢关掉，避免卡住正在用的页面
function closeView(id) {
  if (registration?.runner.protectedAccount(id)) return;
  const e = views.get(id);
  if (!e?.view) return;
  const view = e.view, wc = view.webContents;
  if (id === splitId) { splitId = null; setTimeout(() => { layout(); push(); }, 0); }
  try { wc.session.cookies.flushStore().catch(() => {}); } catch {} // 休眠前先把登录 Cookie 写进磁盘，避免下次打开要重新登录
  e.view = null;
  if (mailUnread.delete(id)) push();
  view.setVisible(false);
  wc.setAudioMuted(true);
  setTimeout(() => {
    detachView(view);
    try { wc.debugger.detach(); } catch {}
    try { if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false }); } catch {}
  }, 400);
}
function show(target) {
  if (target === 'gh') target = ghc.ghNav('entry'); // 侧边栏的 GitHub 入口：总是进 GitHub 控制台（从某个账号回控制台也靠它）
  if (target === 'mail') { // 侧边栏的邮箱入口：上次用的那个邮箱；一个都没有时弹出「添加邮箱」
    target = mailActive();
    if (!target) { mailAddMenu(); return; }
  }
  if (target === 'chatgpt' && !cfg.showChatGPT) target = 'dashboard';
  if (isGh(target) && !ghIds().includes(target)) target = 'dashboard';
  if (isMail(target) && !mailIds().includes(target)) target = 'dashboard';
  if (isMail(target) && cfg.mailCurrent !== target) { cfg.mailCurrent = target; saveCfg(); }
  if (!PAGES.includes(target) && !isWeb(target) && !cfg.accounts.find(a => a.id === target)) target = 'dashboard';
  if (isGh(target) && cfg.ghCurrent !== target) { cfg.ghCurrent = target; saveCfg(); }
  if (splitId && target === splitId) splitId = (isWeb(current) || isHark(current)) && current !== target ? current : null; // 点了右边那个：左右对调（左边是内部页面时就关掉分屏）
  const prev = views.get(current);
  if (prev) prev.lastActive = Date.now();
  if (target !== current) prevPage = current;
  current = target;
  if (cfg.accounts.some(a => a.id === target)) { lastHarkId = target; expandGroupOf(target); }
  let e = null;
  if (!PAGES.includes(target)) {
    e = views.get(target);
    if (!e?.view) e = createView(target);
    e.lastActive = Date.now();
    if (isHark(target)) { ackTask(target); const t = tasks.get(target); if (t) t.next = Math.min(t.next, Date.now() + 500); }
  }
  // 当前页面挂到最上层并按当前窗口尺寸重新定位；其余网页视图摘下（不销毁、不重新加载）
  layout(); // GitHub 区域进出时标签栏要显示 / 隐藏，内容区上下移
  if (e) { attachTop(e.view); e.view.setBounds(rectFor(target)); e.view.setVisible(true); }
  for (const [k, p] of Object.entries(pages)) p.setVisible(k === target);
  for (const [id, x] of views) if (id !== target && x.view && !(splitOn() && id === splitId)) detachView(x.view);
  if (splitOn()) { const sv = views.get(splitId).view; attachTop(sv); sv.setBounds(rectFor(splitId)); sv.setVisible(true); }
  placeSplitBar();
  syncApprovalView(); // 批准卡片要在账号页面之上：账号页面挂到最上层之后再挂一次
  if (e) { const v = e.view; setTimeout(() => settleView(target, v, isHark(target)), 60); setTimeout(() => log('INFO', `切换到 ${target}：${layoutInfo(target)}`), 200);
    // 切到 Hark 账号：再排一次并自动轻量重画（开着跟随主题时偶尔只剩壁纸、内容不显示；页面换了 / 已切走就什么都不做）
    if (isHark(target)) { setTimeout(() => { settleView(target, v, true); repaintHark(target, v); }, 300); watchHarkBlank(target, v); } }
  (e ? e.view.webContents : pages[target].webContents).focus();
  clearTimeout(aliveTimer); aliveTimer = setTimeout(enforceAlive, 2500); // 等新页面先加载起来，再休眠旧的
  push();
}
let aliveTimer = null, prevPage = null;
// 手动休眠（GitHub / 邮箱）：要休眠的页面里有正在看的，先切回侧边栏上一个页面（没有就回账号总览），再关掉
function pageValid(id) {
  if (!id) return false;
  if (PAGES.includes(id)) return true;
  if (isGh(id)) return ghIds().includes(id);
  if (isMail(id)) return mailIds().includes(id);
  if (id === 'chatgpt') return !!cfg.showChatGPT;
  return cfg.accounts.some(a => a.id === id);
}
function leaveTarget(excl) { return [prevPage, lastHarkId].find(id => pageValid(id) && !excl.includes(id)) || 'dashboard'; }
function sleepPages(ids, what) {
  const list = [...new Set(ids)].filter(id => views.get(id)?.view);
  if (!list.length) return 0;
  if (list.includes(current)) show(leaveTarget(list));
  for (const id of list) closeView(id);
  log('INFO', `手动休眠 ${what || ''} ${list.join(',')}`);
  push();
  return list.length;
}
// 「休眠账号」列表：每个账号一行，标明运行中 / 已休眠；点一下只休眠这一个（正在看的也可以），已休眠的灰掉
const sleepItems = (list, what) => list.map(x => { const on = !!views.get(x.id)?.view;
  return { label: `${x.name} · ${on ? '运行中' : '已休眠'}${x.id === current ? '（正在看）' : ''}`, enabled: on, click: () => sleepPages([x.id], what) }; });
// ---------- 后退 / 前进（所有网页视图：Hark 账号、ChatGPT、GitHub、邮箱）----------
// 只调用浏览器自己的历史记录（含页面内 pushState 的条目），不拦截、不改写页面里的跳转，SPA 照常工作
const navWc = id => { const wc = views.get(id)?.view?.webContents; return wc && !wc.isDestroyed() ? wc : null; };
function navCan(id, dir) {
  const wc = navWc(id); if (!wc) return false;
  try {
    const h = wc.navigationHistory;
    if (h && typeof h.canGoBack === 'function') return !!(dir < 0 ? h.canGoBack() : h.canGoForward());
    return !!(dir < 0 ? wc.canGoBack?.() : wc.canGoForward?.());
  } catch { return false; }
}
function navGo(id, dir) {
  if (!navCan(id, dir)) return false;
  const wc = navWc(id);
  try {
    const h = wc.navigationHistory;
    if (h && typeof h.goBack === 'function') dir < 0 ? h.goBack() : h.goForward();
    else dir < 0 ? wc.goBack() : wc.goForward();
    return true;
  } catch (e) { log('WARN', '后退 / 前进失败', e && e.message); return false; }
}
// 刷新：崩溃页 / 加载失败页（data:）回到首页；hard = 忽略缓存强制刷新
function navReload(id, hard) {
  const wc = navWc(id); if (!wc) return;
  if (wcUrl(wc).startsWith('data:')) return void wc.loadURL(homeUrl(id)).catch(() => {});
  if (hard && typeof wc.reloadIgnoringCache === 'function') wc.reloadIgnoringCache(); else wc.reload();
}
function enforceAlive() {
  const now = Date.now(), idle = cfg.discardAfterMin * 60000, pIdle = cfg.pinnedIdleMin * 60000;
  const isPinned = id => !!cfg.accounts.find(a => a.id === id)?.pinned;
  const never = id => sleepFor(id) === 0; // 单页自动休眠 = 永不：和常驻一样不休眠、不占名额
  const idleOf = id => (sleepFor(id) > 0 ? sleepFor(id) * 60000 : idle);
  const bg = [...views.entries()].filter(([id, e]) => e.view && id !== current && id !== splitId && !never(id) && !registration?.runner.protectedAccount(id) &&
    !handoffUsesAccount(id) &&
    !brainStore?.jobs.some(j => j.workerId === id && brainActive(j)) &&
    !brainStore?.localRuns?.some(r => r.masterId === id && ['planning','routing','executing','summarizing'].includes(r.state)));
  const victims = [];
  // 常驻账号：不占名额，只按自己的闲置时间休眠
  for (const [id, e] of bg) if (isPinned(id) && pIdle > 0 && now - e.lastActive > pIdle) victims.push([id, e]);
  // 普通账号：按最近使用排序，超出名额或闲置太久的休眠
  const normal = bg.filter(([id]) => !isPinned(id)).sort((a, b) => b[1].lastActive - a[1].lastActive);
  const curNormal = current && views.get(current)?.view && !isPinned(current) && !never(current) && !PAGES.includes(current) ? 1 : 0;
  const slots = Math.max(1, cfg.maxAlive) - curNormal; // 后台还能留几个普通账号（当前页面若是普通账号，占一个名额）
  normal.forEach(([id, e], i) => { if (i >= slots || now - e.lastActive > idleOf(id)) victims.push([id, e]); });
  let n = 0;
  for (const [id, x] of victims) {
    x.view?.setVisible(false);
    setTimeout(() => { if (current !== id && views.get(id) === x) { closeView(id); push(); } }, 600 * n++); // 一个一个关，错开时间
  }
  if (victims.length) push();
}
// ---------- 单个页面的自动休眠（ChatGPT / 每个 GitHub 账号）----------
const SLEEP_OPTS = [[5, '5 分钟'], [15, '15 分钟'], [30, '30 分钟'], [60, '1 小时'], [180, '3 小时'], [0, '永不休眠']];
const sleepFor = id => { const m = cfg.sleepMin; return m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, id) && Number.isFinite(m[id]) ? m[id] : null; };
const sleepLabel = id => { const v = sleepFor(id); return v == null ? `跟随全局（${cfg.discardAfterMin} 分钟）` : v === 0 ? '永不' : SLEEP_OPTS.find(o => o[0] === v)?.[1] || v + ' 分钟'; };
function setSleep(id, v) {
  if (!cfg.sleepMin || typeof cfg.sleepMin !== 'object') cfg.sleepMin = {};
  if (v == null) delete cfg.sleepMin[id]; else if (SLEEP_OPTS.some(o => o[0] === v)) cfg.sleepMin[id] = v; else return;
  log('INFO', `自动休眠 ${id} -> ${sleepLabel(id)}`);
  saveCfg(); clearTimeout(aliveTimer); aliveTimer = setTimeout(enforceAlive, 1500); push();
}
const MAIL_SLEEP_DEFAULT = 30; // 新加的邮箱默认 30 分钟不用就休眠（右键可以改）
function setSleepQuiet(id, v) { if (!cfg.sleepMin || typeof cfg.sleepMin !== 'object') cfg.sleepMin = {}; cfg.sleepMin[id] = v; }
function sanitizeSleep(raw) { // 迁移：v0.7.2 早期版本的 chatKeepAlive=true → ChatGPT 永不休眠
  const out = {};
  const src = raw && raw.sleepMin && typeof raw.sleepMin === 'object' ? raw.sleepMin : (raw && raw.chatKeepAlive === false ? {} : { chatgpt: 0 });
  for (const [k, v] of Object.entries(src)) if (VALID_ID.test(k) && SLEEP_OPTS.some(o => o[0] === v)) out[k] = v;
  return out;
}
const sleepMenu = id => ({ label: `自动休眠：${sleepLabel(id)}`, submenu: [
  { label: `跟随全局（${cfg.discardAfterMin} 分钟）`, type: 'radio', checked: sleepFor(id) == null, click: () => setSleep(id, null) },
  ...SLEEP_OPTS.map(([v, l]) => ({ label: l, type: 'radio', checked: sleepFor(id) === v, click: () => setSleep(id, v) }))] });
const fixItem = id => ({ label: '修复页面错位', enabled: current === id && !!views.get(id)?.view, click: () => fixLayout(id) });
// 启动时把常驻账号在后台依次打开
function wakePinned() {
  cfg.accounts.filter(a => a.pinned).forEach((a, i) => setTimeout(() => {
    if (!views.get(a.id)?.view) { createView(a.id); push(); }
  }, 2000 + i * 1500));
}
function setPinned(id, on) {
  const a = cfg.accounts.find(x => x.id === id); if (!a) return;
  if (on) a.pinned = true; else delete a.pinned;
  log('INFO', `常驻 ${id} -> ${!!on}`); saveCfg();
  if (on && !views.get(id)?.view) createView(id);
  clearTimeout(aliveTimer); aliveTimer = setTimeout(enforceAlive, 1500);
  push();
}

// ---------- 任务状态：主进程直接查 /api/conversations/status（休眠账号也能查） ----------
// 返回 {statuses:{<会话id>: 状态}}。已确认：unread = 任务做完、结果还没看；needs_input = 等你输入/确认；没有条目 = 空闲。
// 其他非空值当作进行中；含 error/fail/abort/cancel 的当作异常。
const harkOrigin = () => { try { return new URL(cfg.startUrl).origin; } catch { return 'https://hark.com'; } };
const tasks = new Map(); // id -> { st:{会话id:原始值}, base, next, busy, ack:{会话id:类别}, fails, logged }
let taskNotificationPolicy, taskOriginOrder = Date.now();
const pendingTaskOrigins = new Map(), acceptedNativeTaskRequests = new Set();
const taskOriginKey = (accountId, conversationId) => accountId + '\0' + conversationId;
const nextTaskOriginOrder = () => taskOriginOrder = Math.max(taskOriginOrder + 1, Date.now());
function acceptTaskOrigin(accountId, conversationId, origin) {
  const key = taskOriginKey(accountId, conversationId), pending = pendingTaskOrigins.get(key);
  if (pending?.order !== origin.order) return;
  pendingTaskOrigins.delete(key);
  const t = tasks.get(accountId); if (t) t.next = Math.min(t.next, Date.now() + 1000);
}
function acceptNativeTaskRequest(accountId, requestId) {
  acceptedNativeTaskRequests.add(taskOriginKey(accountId, requestId));
  if (acceptedNativeTaskRequests.size > 1000) acceptedNativeTaskRequests.delete(acceptedNativeTaskRequests.values().next().value);
  for (const pending of pendingTaskOrigins.values()) if (pending.accountId === accountId && pending.kind === 'native-message' && pending.turnId === requestId) {
    acceptTaskOrigin(pending.accountId, pending.conversationId, pending);
  }
}
function legacyTaskOrigin(accountId, conversationId) {
  if (brainStore?.jobs.some(j => j.workerId === accountId && j.conversationId === conversationId)) return 'controlled';
  for (const w of handoffStore?.windows || []) for (const p of w.projects || []) {
    for (const op of [p.operation, p.lastOperation]) if (op?.accountId === accountId && op.conversationId === conversationId) {
      return op.kind === 'message' || (op.kind === 'continuation' && op.messageIds?.length) ? 'direct' : 'controlled';
    }
    if (p.conversationId !== conversationId && p.sessions?.some(s => s.accountId === accountId && s.conversationId === conversationId)) return 'controlled';
  }
  return false;
}
function markTaskOrigin(accountId, conversationId, source) {
  const origin = { ...source, order: source.order ?? nextTaskOriginOrder() };
  if (!conversationId || !taskNotificationPolicy) return origin;
  const previous = brainStore.transport.taskOrigins[accountId]?.[conversationId];
  if (previous?.order >= origin.order) return origin;
  taskNotificationPolicy.mark(accountId, conversationId, origin);
  if (brainStore.transport.taskOrigins[accountId]?.[conversationId]?.order !== origin.order) return origin;
  const pendingKey = taskOriginKey(accountId, conversationId);
  pendingTaskOrigins.delete(pendingKey);
  if (origin.kind !== 'native-message' || !acceptedNativeTaskRequests.has(taskOriginKey(accountId, origin.turnId))) {
    pendingTaskOrigins.set(pendingKey, { ...origin, accountId, conversationId });
  }
  const t = tasks.get(accountId);
  // The previous turn's status/ack is never inherited by a new message.
  if (t) { delete t.st[conversationId]; delete t.ack[conversationId]; t.next = Math.min(t.next, Date.now() + 1000); }
  for (const note of liveNotes) {
    const meta = taskNoteOrigins.get(note);
    if (meta?.accountId === accountId && meta.conversationId === conversationId && ['done', 'input'].includes(meta.category)) {
      try { note.close(); } catch {}
    }
  }
  push(); return origin;
}
function taskOf(id) {
  let t = tasks.get(id);
  if (!t) tasks.set(id, t = { st: {}, base: false, next: 0, busy: false, ack: {}, fails: 0, logged: false });
  return t;
}
function classify(v) {
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { v = JSON.parse(v); } catch {} }
  if (v && typeof v === 'object') v = v.status;
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['unread', 'completed', 'complete', 'done', 'finished'].includes(s)) return 'done';
  if (s === 'needs_input' || /needs?[_ -]?input|approval/.test(s)) return 'input';
  if (/error|fail|abort|cancel/.test(s)) return 'error';
  return 'running';
}
const viewing = id => current === id && !!win && !win.isDestroyed() && win.isFocused() && !win.isMinimized();
const taskInterval = id => (current === id && views.get(id)?.view ? 8000 : 20000);
const NO_STATUS_HEADERS = /^(if-none-match|if-modified-since|content-type|accept)$/i;
async function pollTask(id) {
  const t = taskOf(id);
  if (t.busy) return;
  t.busy = true;
  const originOrderAtStart = taskOriginOrder;
  try {
    const ses = session.fromPartition('persist:' + id);
    if (!t.logged) { // 从没登录过的账号（没有 hark.com 的 Cookie）不查，一分钟后再看
      const ck = await ses.cookies.get({ url: harkOrigin() }).catch(() => []);
      if (!ck.length) { t.next = Date.now() + 60000; return; }
      t.logged = true;
    }
    const headers = { accept: 'application/json' };
    for (const [k, v] of Object.entries(auth.get(id)?.headers || {})) if (!NO_STATUS_HEADERS.test(k)) headers[k] = v;
    const r = await withTimeout(ses.fetch(harkOrigin() + '/api/conversations/status', { cache: 'no-store', credentials: 'include', headers }), 15000);
    if (!r || !r.ok) {
      if (!t.fails) log('WARN', `任务状态查询失败 账号=${id} ${r ? r.status : '超时'}`);
      t.fails++; t.next = Date.now() + 60000; return;
    }
    const j = await r.json().catch(() => null);
    const st = j && j.statuses && typeof j.statuses === 'object' ? j.statuses : {};
    if (isFlagged(id)) return; // 查询途中被标成不可用：丢掉结果
    if (t.fails) log('INFO', `任务状态恢复 账号=${id}`);
    t.fails = 0;
    applyStatuses(id, st, originOrderAtStart);
    t.next = Date.now() + taskInterval(id);
  } catch (e) {
    if (!t.fails) log('WARN', `任务状态查询出错 账号=${id}`, e.message);
    t.fails++; t.next = Date.now() + 60000;
  } finally { t.busy = false; }
}
function applyStatuses(id, raw, originOrderAtStart = taskOriginOrder) {
  if (isFlagged(id)) return;
  const t = taskOf(id), prev = t.st, first = !t.base;
  const st = {};
  const eligible = taskNotificationPolicy ? taskNotificationPolicy.filter(id, raw, classify) : raw;
  for (const [k, v] of Object.entries(eligible)) {
    if ((brainStore?.transport.taskOrigins?.[id]?.[k]?.order || 0) > originOrderAtStart) continue;
    if (pendingTaskOrigins.has(taskOriginKey(id, k)) && ['done', 'input'].includes(classify(v))) continue;
    if (v !== null && v !== undefined && v !== '') st[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  t.st = st; t.base = true;
  const saved = first && data.taskAck?.[id];
  if (saved) for (const [k, v] of Object.entries(st)) { const c = classify(v); if (saved[k] === v && c && c !== 'running') t.ack[k] = c; }
  let changed = first;
  for (const k of Object.keys(t.ack)) if (!(k in st)) delete t.ack[k];
  for (const k of Object.keys(prev)) if (!(k in st)) changed = true;
  for (const [k, v] of Object.entries(st)) {
    if (prev[k] === v) continue;
    changed = true;
    if (first) continue; // 第一次查询只当基准，不为已经存在的状态弹通知
    log('INFO', `任务状态 账号=${id} 会话=${k.slice(0, 10)} ${prev[k] ?? '无'} -> ${v}`); // 原始值记日志，方便确认“进行中”的真实取值
    const c = classify(v), pc = classify(prev[k]);
    if (c !== pc && (c === 'done' || c === 'input' || c === 'error')) {
      if (viewing(id)) t.ack[k] = c; // 正在看这个账号：不弹通知，也不亮点
      else notifyTask(id, k, c);
    }
  }
  if (changed) { rememberAck(id); push(); }
}
// 已读（看过 / 手动清除）的完成、需要输入、异常状态记进 data.json：重启后同样的状态不再亮角标
function rememberAck(id) {
  const t = tasks.get(id); if (!t?.base) return;
  const m = {};
  for (const [k, c] of Object.entries(t.ack)) if (k in t.st && classify(t.st[k]) === c) m[k] = t.st[k];
  data.taskAck ||= {};
  if (JSON.stringify(data.taskAck[id] || {}) === JSON.stringify(m)) return;
  if (Object.keys(m).length) data.taskAck[id] = m; else delete data.taskAck[id];
  saveData();
}
// 右键「清除通知状态」：把这个账号现有的完成 / 需要输入 / 异常全部当作已处理，角标和任务栏计数恢复默认
function clearTaskNotice(id) {
  const t = tasks.get(id);
  if (t) for (const [k, v] of Object.entries(t.st)) { const c = classify(v); if (c && c !== 'running') t.ack[k] = c; }
  for (const note of liveNotes) if (taskNoteOrigins.get(note)?.accountId === id) { try { note.close(); } catch {} }
  rememberAck(id);
  log('INFO', `清除通知状态 账号=${id}`); push();
}
function taskView(id) {
  const t = tasks.get(id);
  if (!t?.base) return null;
  taskNotificationPolicy?.prune(id, t, classify);
  let running = 0;
  const n = { error: 0, input: 0, done: 0 };
  for (const [k, v] of Object.entries(t.st)) {
    const c = classify(v);
    if (c === 'running') running++; else if (c && t.ack[k] !== c) n[c]++;
  }
  const dot = n.error ? 'error' : n.input ? 'input' : n.done ? 'done' : null;
  // 头像右上角只显示一个图标，和安卓版一样：需要输入 > 异常 > 进行中 > 完成未读
  const badge = n.input ? 'input' : n.error ? 'error' : running ? 'run' : n.done ? 'done' : null;
  const parts = [];
  if (running) parts.push(`进行中 ${running}`);
  if (n.input) parts.push(`需要你输入 ${n.input}`);
  if (n.error) parts.push(`任务异常 ${n.error}`);
  if (n.done) parts.push(`完成未读 ${n.done}`);
  return { running, dot, badge, text: parts.join(' · '), done: n.done, input: n.input };
}
function ackTask(id) {
  const t = tasks.get(id);
  if (!t) return;
  let changed = false;
  for (const [k, v] of Object.entries(t.st)) { const c = classify(v); if (c && c !== 'running' && t.ack[k] !== c) { t.ack[k] = c; changed = true; } }
  if (changed) { rememberAck(id); push(); }
}
function taskTick() {
  if (!cfg) return;
  const now = Date.now();
  for (const a of cfg.accounts) {
    if (a.flag) { if (tasks.has(a.id)) tasks.delete(a.id); continue; } // 不可用的账号：不查状态、不记录、不通知
    const t = taskOf(a.id); if (!t.busy && now >= t.next) pollTask(a.id);
  }
}
// 页面发出消息后 ~1 秒再查一次（只看请求完成事件，不读请求内容）
const kicked = new Set();
function hookKick(id) {
  if (kicked.has(id)) return;
  kicked.add(id);
  try {
    session.fromPartition('persist:' + id).webRequest.onCompleted({ urls: [harkOrigin() + '/api/messages/send*'] }, () => {
      const t = taskOf(id); t.logged = true; t.next = Math.min(t.next, Date.now() + 1000);
    });
  } catch (e) { log('WARN', '监听发送请求失败', e.message); }
}

// ---------- 系统通知（Windows 右下角卡片） ----------
const notifySupported = () => { try { return Notification.isSupported(); } catch { return false; } };
// 安装版的程序目录里有卸载程序；免安装版没有（免安装版没有开始菜单快捷方式，Windows 可能不显示通知）
const isPortable = () => app.isPackaged && process.platform === 'win32' && !fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall HarkTabs.exe'));
const liveNotes = []; // 留住引用，避免被回收后点击没反应
const taskNoteOrigins = new WeakMap();
function appIcon() { try { const i = nativeImage.createFromPath(path.join(__dirname, 'icon.png')); return i.isEmpty() ? undefined : i; } catch { return undefined; } }
function toast({ title, body, icon, onClick, silent, task }) {
  if (!notifySupported()) { log('WARN', '系统不支持通知'); return false; }
  try {
    const n = new Notification({ title, body, icon: icon || appIcon(), silent: silent ?? !cfg.notifySound });
    if (task) taskNoteOrigins.set(n, task);
    liveNotes.push(n); while (liveNotes.length > 30) liveNotes.shift();
    n.on('click', () => { try { onClick?.(); } catch (e) { log('ERROR', '通知点击处理失败', e); } });
    n.on('failed', (_e, err) => log('WARN', '通知显示失败', String(err)));
    n.show();
    return true;
  } catch (e) { log('ERROR', '通知失败', e); return false; }
}
function bringToFront() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
const TASK_TITLE = { done: '任务完成', input: '需要你输入', error: '任务异常' };
const TASK_BODY = { done: '有一个任务做完了，点这里查看结果', input: '任务在等你确认或补充信息，点这里处理', error: '有一个任务异常结束了，点这里看看' };
function notifyTask(id, convId, c) {
  if (!cfg.notifyTasks) return;
  if (['done', 'input'].includes(c) && taskNotificationPolicy?.controlled(id, convId)) return;
  const a = cfg.accounts.find(x => x.id === id);
  if (!a || a.flag) return;
  let icon;
  if (a.avatar) { try { const i = nativeImage.createFromDataURL(a.avatar); if (!i.isEmpty()) icon = i; } catch {} }
  log('INFO', `通知 账号=${id} ${TASK_TITLE[c]}`);
  toast({ title: `${a.name} · ${TASK_TITLE[c]}`, body: TASK_BODY[c], icon, onClick: () => openConversation(id, convId),
    task: { accountId: id, conversationId: convId, category: c } });
}
// 点通知：把窗口拿到前面，切到这个账号（休眠的会唤醒），再尽量打开那个会话
function openConversation(id, convId) {
  bringToFront();
  if (!cfg.accounts.find(a => a.id === id)) return;
  show(id);
  const e = views.get(id);
  if (!e?.view || !convId) return;
  const wc = e.view.webContents;
  const go = () => setTimeout(() => focusConversation(id, wc, convId).catch(err => log('WARN', '打开会话失败', err.message)), 1200);
  if (wc.isLoading()) wc.once('did-finish-load', go); else go();
}
const clickConvLink = (wc, convId) => wc.executeJavaScript(`(() => { const id = ${JSON.stringify(convId)};
  const a = [...document.querySelectorAll('a[href]')].find(x => (x.getAttribute('href') || '').includes(id));
  if (a) { a.click(); return a.getAttribute('href'); } return ''; })()`, true).catch(() => '');
async function focusConversation(id, wc, convId) {
  if (wc.isDestroyed()) return;
  // 1) 页面里有指向这个会话的链接（侧边列表等）就直接点它
  if (await clickConvLink(wc, convId)) return;
  await new Promise(r => setTimeout(r, 1500));
  if (wc.isDestroyed() || await clickConvLink(wc, convId)) return;
  // 2) 查会话列表：不属于项目的会话在主对话页（/chat），项目里的会话不猜网址，停在当前页
  let conv = null;
  try {
    const r = await withTimeout(session.fromPartition('persist:' + id).fetch(harkOrigin() + '/api/conversations', { cache: 'no-store', credentials: 'include' }), 8000);
    if (r?.ok) {
      const j = await r.json();
      const list = Array.isArray(j) ? j : (j.conversations || j.items || j.data || []);
      conv = Array.isArray(list) ? list.find(x => x && x.id === convId) : null;
    }
  } catch {}
  if (!conv) return;
  const inProject = conv.projectId || conv.project_id || conv.project?.id;
  if (inProject) return;
  let p = ''; try { p = new URL(wc.getURL()).pathname; } catch {}
  if (!p.startsWith('/chat')) {
    await wc.loadURL(harkOrigin() + '/chat').catch(() => {});
    setTimeout(() => { if (!wc.isDestroyed()) clickConvLink(wc, convId); }, 2000);
  }
}
// 免安装版：手动创建开始菜单快捷方式（带 AppUserModelID），Windows 才会显示通知
function makeStartMenuShortcut() {
  if (process.platform !== 'win32') return { ok: false, msg: '只有 Windows 需要' };
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', APP_LABEL + '.lnk');
  const ok = shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'replace' : 'create', {
    target: process.execPath, args: (app.isPackaged ? '' : `"${app.getAppPath()}"`) + (REGISTRATION_TEST ? ' --registration-test' : PREVIEW ? ' --preview' : ''), cwd: path.dirname(process.execPath),
    appUserModelId: APP_ID, icon: app.isPackaged ? process.execPath : path.join(__dirname, 'icon.ico'), iconIndex: 0,
    description: 'HarkTabs'
  });
  log('INFO', `创建开始菜单快捷方式 ${ok}`);
  return { ok, msg: ok ? '已创建开始菜单快捷方式，现在可以点「测试通知」试试' : '创建失败' };
}

// ---------- 导出 / 导入配置（和安卓版同一种 JSON 格式，可以互相导入） ----------
// 格式：{ app:"HarkTabs", format:1, version, exportedAt, current, accounts:[{id,name,flag,note,pin,avatarPng?,quota?}], settings:{...} }
// 不含 Cookie、登录信息、GitHub 令牌。
const VALID_ID = /^[A-Za-z0-9_-]{1,48}$/;
const RESERVED_IDS = new Set(['github', 'gh', 'chatgpt', ...PAGES, 'mail']);
const newAccountId = () => { let id; do id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); while (cfg.accounts.some(a => a.id === id)); return id; };
function settingsJson() {
  return { ...(cfg.importedExtra || {}), // 安卓独有的设置（比如 runDetect）原样带回去
    theme: cfg.theme, themeMode: cfg.themeMode, rotate: cfg.themeRotate, font: cfg.font, maxAlive: cfg.maxAlive, idleMin: cfg.discardAfterMin,
    pinIdleMin: cfg.pinnedIdleMin, textZoom: Math.round(cfg.harkZoom * 100), lite: cfg.liteMode, menuPrewarm: !!cfg.menuPrewarm, skin: cfg.simpleSkin,
    showChatGPT: !!cfg.showChatGPT, hideUnavailable: !!cfg.hideUnavailable, // ChatGPT 只导出显示 / 隐藏，不含登录
    pcLink: pcLinkBackup() }; // 本地连接：开关、文件夹、地址和各账号的密钥名（不含密钥）
}
const SETTING_MAP = { theme: 'theme', themeMode: 'themeMode', rotate: 'themeRotate', font: 'font', maxAlive: 'maxAlive', idleMin: 'discardAfterMin',
  pinIdleMin: 'pinnedIdleMin', textZoom: 'harkZoom', lite: 'liteMode', menuPrewarm: 'menuPrewarm', skin: 'simpleSkin', showChatGPT: 'showChatGPT', hideUnavailable: 'hideUnavailable' };
function pcLinkBackup() {
  const c = pcLinkLib.normalizeConfig(cfg.pcLink);
  return { enabled: c.enabled, restoreOnStart: c.restoreOnStart, dir: c.dir, python: c.python, url: c.url,
    service: cfg.mcp.find(m => m.id === c.serviceId)?.name || '', tunnel: cfg.mcp.find(m => m.id === c.tunnelId)?.name || '',
    accounts: Object.fromEntries(cfg.accounts.filter(a => a.pcKey).map(a => [a.id, a.pcKey])) };
}
// 导入：只恢复设置和「本机已有账号」的密钥名；开关只记期望状态（下次启动时按它恢复），不在导入时启动服务
function applyPcLinkBackup(o) {
  if (!o || typeof o !== 'object') return;
  const c = pcLinkLib.normalizeConfig(cfg.pcLink), byName = n => n && cfg.mcp.find(m => m.name === n)?.id;
  cfg.pcLink = pcLinkLib.normalizeConfig({ ...c, enabled: o.enabled === true, restoreOnStart: o.restoreOnStart !== false,
    dir: o.dir, python: o.python, url: o.url, serviceId: byName(o.service) || c.serviceId, tunnelId: byName(o.tunnel) || c.tunnelId });
  if (o.accounts && typeof o.accounts === 'object') for (const [id, name] of Object.entries(o.accounts)) {
    const a = cfg.accounts.find(x => x.id === id);
    if (a && typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) a.pcKey = name;
  }
}
function applySettingsJson(o) {
  if (!o || typeof o !== 'object') return;
  const extra = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === 'pcLink') { try { applyPcLinkBackup(v); } catch (e) { log('WARN', '导入本地连接设置失败', e.message); } continue; }
    const key = SETTING_MAP[k];
    if (!key) { if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) extra[k] = v; continue; }
    try {
      if (k === 'theme') { if (THEMES[v]) SETTERS.theme(v); }        // 先设配色（会把轮换关掉），再设轮换
      else if (k === 'themeMode') { if (v === 'system' || v === 'fixed') cfg.themeMode = v; }
      else if (k === 'textZoom') { if (Number.isFinite(+v)) SETTERS.harkZoom(+v / 100); }
      else if (k === 'font') { if (FONTS[v]) SETTERS.font(v); }
      else if (k !== 'rotate') SETTERS[key](v);
    } catch (e) { log('WARN', '导入设置失败', k, e.message); }
  }
  if (typeof o.rotate === 'string') try { SETTERS.themeRotate(o.rotate); } catch {}
  cfg.importedExtra = extra;
}
// 备份可以分部分：账号列表 / 额度记录 / 设置 / GitHub 账号名 / 本地 Agent。登录、Cookie、令牌、模型密钥始终不导出
const BACKUP_PARTS = [
  { key: 'accounts', label: '账号列表', hint: '名称、头像、标记、常驻、分组（不含登录）' },
  { key: 'quota', label: '额度记录', hint: '每个账号最近一次读到的额度' },
  { key: 'settings', label: '设置', hint: '配色、字体、休眠、缩放、本地连接（只有密钥名，不含密钥）等' },
  { key: 'github', label: 'GitHub 账号名', hint: '只有名字和顺序，不含登录和令牌' },
  { key: 'mail', label: '邮箱列表', hint: '只有名字和邮箱类型，不含登录和 Cookie' },
  { key: 'agent', label: '本地 Agent', hint: 'agent 列表、项目和对话记录' }];
const AGENT_KEYS = ['agents', 'projects', 'threads', 'expandedProjects', 'showAllProjects'];
async function readAgentData() {
  const wc = pages.dispatch?.webContents;
  if (!wc || wc.isDestroyed()) return null;
  try {
    const raw = await wc.executeJavaScript(`JSON.stringify(Object.fromEntries(${JSON.stringify(AGENT_KEYS)}.map(k => [k, localStorage.getItem(k)])))`);
    const o = {};
    for (const [k, v] of Object.entries(JSON.parse(raw))) { if (v != null) try { o[k] = JSON.parse(v); } catch {} }
    return o;
  } catch (e) { log('WARN', '读取本地 Agent 数据失败：' + e.message); return null; }
}
const byId = list => Array.isArray(list) ? list.filter(x => x && typeof x === 'object' && typeof x.id === 'string' && x.id) : [];
async function writeAgentData(incoming, replace) {
  const wc = pages.dispatch?.webContents;
  if (!wc || wc.isDestroyed() || !incoming || typeof incoming !== 'object') return false;
  const cur = (await readAgentData()) || {};
  const out = {};
  for (const k of ['agents', 'projects', 'threads']) {
    const inc = byId(incoming[k]);
    if (replace) { out[k] = inc; continue; }
    const mine = byId(cur[k]), ids = new Set(inc.map(x => x.id));
    out[k] = k === 'threads' ? [...inc, ...mine.filter(x => !ids.has(x.id))] : [...mine.filter(x => !ids.has(x.id)), ...inc];
  }
  out.expandedProjects = (Array.isArray(incoming.expandedProjects) ? incoming.expandedProjects : []).filter(id => out.projects.some(p => p.id === id));
  try {
    await wc.executeJavaScript(`(() => { const o = ${JSON.stringify(JSON.stringify(out))}; for (const [k, v] of Object.entries(JSON.parse(o))) localStorage.setItem(k, JSON.stringify(v)); })()`);
    wc.reload();
    return true;
  } catch (e) { log('WARN', '写入本地 Agent 数据失败：' + e.message); return false; }
}
// 一个账号在备份 / 手机同步里的样子：名称、标记、常驻、分组、头像（PNG）。不含登录
function accountBackupJson(a) {
  const o = { id: a.id, name: a.name, flag: !!a.flag, note: a.flag || a.note || '', pin: !!a.pinned, groupId: accountGroups.exportGroupId(a) };
  if (a.avatar) { try { const i = nativeImage.createFromDataURL(a.avatar); if (!i.isEmpty()) o.avatarPng = i.toPNG().toString('base64'); else if (/^data:image\//.test(a.avatar) && a.avatar.length < 2e6) o.avatar = a.avatar; } catch {} }
  return o;
}
async function exportConfig() {
  const parts = await askText({ title: '导出配置', label: '选择要导出的部分', hint: '登录状态、Cookie、令牌和模型密钥始终不会导出。',
    ok: '下一步', checks: BACKUP_PARTS.map(p => ({ ...p, checked: true })) });
  if (!parts) return { ok: false, msg: '' };
  if (!parts.length) return { ok: false, msg: '没有选择任何部分，未导出。' };
  const has = k => parts.includes(k);
  const d = new Date(), pad = n => String(n).padStart(2, '0');
  const name = `HarkTabs-备份-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: '导出配置', defaultPath: path.join(app.getPath('documents'), name),
    filters: [{ name: 'HarkTabs 备份', extensions: ['json'] }] });
  if (canceled || !filePath) return { ok: false, msg: '' };
  const root = { app: 'HarkTabs', format: 1, version: 'pc-' + VERSION, platform: 'pc', exportedAt: Date.now(), parts };
  const done = [];
  if (has('accounts') || has('quota')) {
    root.accounts = cfg.accounts.map(a => {
      const o = has('accounts') ? accountBackupJson(a) : { id: a.id, name: a.name };
      if (has('quota') && data.quota[a.id]) o.quota = data.quota[a.id];
      return o;
    });
    if (has('accounts')) {
      root.current = cfg.accounts.some(a => a.id === current) ? current : '';
      root.groups = accountGroups.exportGroups(cfg);
      root.collaborationGroups = cfg.brain.teams.map(g => ({ ...g, memberIds: [...g.memberIds], masterIds: [...g.masterIds] }));
      done.push(`${root.accounts.length} 个账号` + (root.groups.length ? `（${root.groups.length} 个分组）` : ''));
    }
    if (has('quota')) done.push('额度记录');
  }
  if (has('settings')) { root.settings = settingsJson(); done.push('设置'); }
  if (has('github')) { root.github = cfg.ghAccounts.map(g => ({ id: g.id, name: g.name })); done.push('GitHub 账号名'); }
  if (has('mail')) { root.mail = cfg.mailAccounts.map(m => ({ id: m.id, provider: m.provider, name: m.name })); done.push(`${root.mail.length} 个邮箱`); }
  if (has('agent')) {
    const a = await readAgentData();
    if (a) { root.agent = a; done.push(`本地 Agent（${byId(a.threads).length} 个对话）`); }
  }
  try {
    fs.writeFileSync(filePath, JSON.stringify(root, null, 2), 'utf8');
    log('INFO', `导出配置：${parts.join(',')}`);
    return { ok: true, msg: `已导出：${done.join('、') || '（空）'}\n${filePath}` };
  } catch (e) { return { ok: false, msg: '导出失败：' + e.message }; }
}
function avatarFromPng(b64) {
  try {
    let img = nativeImage.createFromBuffer(Buffer.from(String(b64), 'base64'));
    if (img.isEmpty()) return null;
    const { width: w, height: h } = img.getSize(), side = Math.min(w, h);
    img = img.crop({ x: Math.floor((w - side) / 2), y: Math.floor((h - side) / 2), width: side, height: side }).resize({ width: 128, height: 128, quality: 'best' });
    return 'data:image/jpeg;base64,' + img.toJPEG(88).toString('base64');
  } catch { return null; }
}
async function importConfig() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: '导入配置', properties: ['openFile'],
    filters: [{ name: 'HarkTabs 备份', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }] });
  if (canceled || !filePaths[0]) return { ok: false, msg: '' };
  let root;
  try { root = JSON.parse(fs.readFileSync(filePaths[0], 'utf8').replace(/^\uFEFF/, '')); } catch { return { ok: false, msg: '这不是有效的 HarkTabs 备份文件' }; }
  if (root?.app !== 'HarkTabs' || !root || typeof root !== 'object') return { ok: false, msg: '这不是有效的 HarkTabs 备份文件' };
  const arr = Array.isArray(root.accounts) ? root.accounts : [];
  // 旧备份没有 parts：账号对象里带了什么就算有什么
  const oldStyle = !Array.isArray(root.parts);
  const avail = {
    accounts: arr.length > 0 && (oldStyle || root.parts.includes('accounts')),
    quota: arr.some(o => o?.quota),
    settings: !!root.settings && typeof root.settings === 'object',
    github: Array.isArray(root.github) && root.github.length > 0,
    mail: Array.isArray(root.mail) && root.mail.length > 0,
    agent: !!root.agent && typeof root.agent === 'object' };
  if (!Object.values(avail).some(Boolean)) return { ok: false, msg: '这个备份里没有可导入的内容' };
  const at = Number(root.exportedAt) || 0;
  const whenStr = at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
  const parts = await askText({ title: '导入配置', label: '选择要导入的部分', hint: `备份导出于 ${whenStr}。灰色的部分备份里没有。`, ok: '下一步',
    checks: BACKUP_PARTS.map(p => ({ ...p, checked: avail[p.key], disabled: !avail[p.key] })) });
  if (!parts) return { ok: false, msg: '' };
  if (!parts.length) return { ok: false, msg: '没有选择任何部分，未导入。' };
  const has = k => parts.includes(k);
  let replace = false;
  if (has('accounts') || has('agent')) {
    const what = [has('accounts') && `${arr.length} 个账号（${arr.map(o => o?.name || '账号').join('、')}）`, has('agent') && '本地 Agent 数据'].filter(Boolean).join('和');
    const { response } = await askBox({ type: 'question', title: '导入配置', buttons: ['合并', '替换', '取消'], defaultId: 0, cancelId: 2,
      message: `要导入${what}。`,
      detail: '合并：保留本机现有内容，同一个账号 / 对话用备份里的更新，备份里多出来的加进来。\n\n' +
        '替换：完全换成备份里的；本机有、备份里没有的账号会被删除（连同它在本机的登录状态），本地 Agent 的对话也会被换掉。\n\n' +
        '注意：登录状态不会被导出，换设备导入后需要在每个账号页面各自登录一次。' });
    if (response === 2) return { ok: false, msg: '' };
    replace = response === 1;
  }
  if (replace) {
    const { response: r2 } = await askBox({ type: 'warning', buttons: ['取消', '替换'], defaultId: 0, cancelId: 0,
      message: '确定替换？', detail: '本机有、备份里没有的内容会被删除，登录状态无法恢复。' });
    if (r2 !== 1) return { ok: false, msg: '' };
  }
  const done = [];
  if (!has('accounts') && has('quota')) { // 只导入额度：按 id 更新已有账号，不增删账号
    let n = 0;
    for (const o of arr) if (o?.quota && cfg.accounts.some(a => a.id === o.id) && mergeQuota(o.id, o.quota)) n++;
    done.push(`${n} 个账号的额度记录`);
  }
  const incoming = [];
  if (has('accounts')) for (const o of arr) {
    if (!o || typeof o !== 'object') continue;
    let id = typeof o.id === 'string' && VALID_ID.test(o.id) && !RESERVED_IDS.has(o.id) && !isGh(o.id) && !isMail(o.id) ? o.id : '';
    if (!id || incoming.some(a => a.id === id)) { if (id) continue; id = newAccountId(); } // 不能当分区名的 id 换成新的（需要重新登录）
    const old = cfg.accounts.find(a => a.id === id);
    const a = old || { id, name: '账号' };
    if (typeof o.name === 'string' && o.name.trim()) a.name = o.name.trim().slice(0, 20);
    const note = typeof o.note === 'string' ? o.note.trim().slice(0, 30) : '';
    if (o.flag === true || (typeof o.flag === 'string' && o.flag)) { a.flag = note || (typeof o.flag === 'string' ? o.flag : '') || '不可用'; delete a.note; }
    else { delete a.flag; if (note) a.note = note; else delete a.note; }
    if ('pin' in o) { if (o.pin) a.pinned = true; else delete a.pinned; } // 旧备份没有这个字段：保持本机现状
    accountGroups.importGroupId(a, o); // 不存在的组在 normalizeGroups 里清掉
    if (o.avatarPng) { const av = avatarFromPng(o.avatarPng); if (av) a.avatar = av; }
    else if (typeof o.avatar === 'string' && o.avatar.startsWith('data:image/')) a.avatar = o.avatar;
    if (has('quota')) mergeQuota(id, o.quota);
    incoming.push(a);
  }
  if (has('accounts') && !incoming.length) return { ok: false, msg: '备份里没有可用的账号' };
  if (has('accounts') && Array.isArray(root.groups)) importGroups(root.groups, replace);
  if (has('accounts') && replace) {
    const keep = new Set(incoming.map(a => a.id));
    const removed = cfg.accounts.filter(a => !keep.has(a.id));
    if (removed.some(a => a.id === current)) show('dashboard');
    for (const r of removed) {
      forgetBrainAccount(r.id);
      closeView(r.id); views.delete(r.id); auth.delete(r.id); tasks.delete(r.id);
      delete data.quota[r.id]; delete data.history[r.id]; delete data.hourly[r.id];
      session.fromPartition('persist:' + r.id).clearStorageData().catch(() => {});
    }
    cfg.accounts = incoming;
  } else {
    for (const a of incoming) if (!cfg.accounts.includes(a)) cfg.accounts.push(a);
  }
  if (has('accounts') && Array.isArray(root.collaborationGroups)) {
    const incomingTeams = root.collaborationGroups.filter(g => g && typeof g.id === 'string');
    cfg.brain.teams = replace ? incomingTeams : [...cfg.brain.teams.filter(g => !incomingTeams.some(t => t.id === g.id)), ...incomingTeams];
  }
  if (has('accounts')) done.push(`账号（现在共 ${cfg.accounts.length} 个）`);
  if (has('quota') && has('accounts')) done.push('额度记录');
  if (has('settings')) { applySettingsJson(root.settings); done.push('设置'); }
  if (has('github')) { importGhAccounts(root.github); done.push('GitHub 账号名'); }
  if (has('mail')) { importMailAccounts(root.mail); done.push('邮箱列表'); }
  if (has('agent')) done.push(await writeAgentData(root.agent, replace) ? '本地 Agent' : '本地 Agent（失败，见日志）');
  normalizeGroups();
  brainPolicy.normalize(cfg); brainEngine?.reconcile(); localCoordinator?.reconcile();
  saveCfg(); saveData();
  for (const a of cfg.accounts) { const t = taskOf(a.id); t.logged = false; t.next = Math.min(t.next || Infinity, Date.now() + 2000); }
  clearTimeout(aliveTimer); aliveTimer = setTimeout(enforceAlive, 1500);
  push();
  log('INFO', `导入配置 ${replace ? '替换' : '合并'}：${parts.join(',')}`);
  return { ok: true, msg: `已导入：${done.join('、')}。` + (has('accounts') ? '\n没登录过的账号需要在页面里登录一次。' : '') };
}
function mergeQuota(id, q) {
  if (!q || typeof q !== 'object' || (Number(q.at) || 0) <= (data.quota[id]?.at || 0)) return false;
  data.quota[id] = { dailyLimit: q.dailyLimit, dailyUsed: q.dailyUsed, dailyResetsAt: q.dailyResetsAt, poolLimit: q.poolLimit, poolUsed: q.poolUsed, poolResetsAt: q.poolResetsAt, at: Number(q.at) };
  return true;
}
// 备份里的 GitHub 账号：同 id 的改名，没有的加上（新分区需要登录一次），按备份里的顺序排；本机多出来的不删
function importGhAccounts(list) {
  if (!Array.isArray(list)) return;
  const order = [];
  for (const o of list) {
    if (!o || typeof o !== 'object' || !isGh(o.id) || order.includes(o.id)) continue;
    let g = cfg.ghAccounts.find(x => x.id === o.id);
    if (!g) { g = { id: o.id, name: 'GitHub' }; cfg.ghAccounts.push(g); }
    if (typeof o.name === 'string' && o.name.trim()) g.name = o.name.trim().slice(0, 30);
    order.push(o.id);
  }
  cfg.ghAccounts = [...order.map(id => cfg.ghAccounts.find(g => g.id === id)), ...cfg.ghAccounts.filter(g => !order.includes(g.id))];
}
// 备份里的邮箱：同 id 的改名，没有的加上（新分区需要登录一次），按备份里的顺序排；本机多出来的不删
function importMailAccounts(list) {
  if (!Array.isArray(list)) return;
  const order = [];
  for (const o of list) {
    if (!o || typeof o !== 'object' || !isMail(o.id) || !MAIL_PROVIDERS[o.provider] || order.includes(o.id)) continue;
    let m = mailOf(o.id);
    if (!m) { m = { id: o.id, provider: o.provider, name: MAIL_PROVIDERS[o.provider].name }; cfg.mailAccounts.push(m); if (sleepFor(o.id) == null) setSleepQuiet(o.id, MAIL_SLEEP_DEFAULT); }
    m.provider = o.provider;
    if (typeof o.name === 'string' && o.name.trim()) m.name = o.name.trim().slice(0, 30);
    order.push(o.id);
  }
  cfg.mailAccounts = [...order.map(mailOf), ...cfg.mailAccounts.filter(m => !order.includes(m.id))];
  if (!mailOf(cfg.mailCurrent)) cfg.mailCurrent = mailActive();
}
async function backupAndReport(fn) {
  const r = await fn();
  if (r.msg) askBox({ type: r.ok ? 'info' : 'warning', message: r.msg });
  return r;
}

// ---------- 快捷键 ----------
function hookKeys(wc) {
  wc.on('before-input-event', (ev, input) => {
    if (input.type !== 'keyDown') return;
    // 当前显示的网页视图（Hark 账号 / ChatGPT / GitHub / 邮箱）：F1 后退、F2 前进、F5 刷新、Ctrl+F5 强制刷新。
    // 焦点在网页里或在侧边栏 / 标题栏都一样；F1 / F2 先拦下，网页收不到。程序自己的页面上不做事（F1 / F2 也照样拦下）。
    const fk = input.key, web = !PAGES.includes(current), mods = input.alt || input.meta || input.shift;
    if ((fk === 'F1' || fk === 'F2') && !input.control && !mods) { if (web) navGo(current, fk === 'F1' ? -1 : 1); ev.preventDefault(); return; }
    if (fk === 'F5' && !mods) { if (web) navReload(current, !!input.control); ev.preventDefault(); return; }
    if (!(input.control || input.meta)) return;
    const k = input.key.toLowerCase();
    let done = true;
    if (k === 'b') toggleSidebar();
    else if (k === '0') show('dashboard');
    else if (k === 'm' && input.shift) show('mcp');
    // Ctrl+G：不在 GitHub → 控制台；控制台 → 上次用的账号；某账号 → 下一个；最后一个 → 回控制台。Ctrl+Shift+G 反方向
    else if (k === 'g') show(ghc.ghNav(input.shift ? 'back' : 'cycle', { current, ids: ghIds(), last: cfg.ghCurrent }));
    else if (/^[1-9]$/.test(k) && ghArea(current) && ghc.ghNav('index', { current, ids: ghIds(), n: +k })) show(ghc.ghNav('index', { current, ids: ghIds(), n: +k })); // GitHub 区域里：Ctrl+数字 = 第 n 个 GitHub 账号
    else if (k === 'j' && cfg.showChatGPT) show('chatgpt');
    else if (k === ',') show('settings');
    else if (k === '=' || k === '+' || k === '-') setScale(cfg.uiScale + (k === '-' ? -0.05 : 0.05));
    else if (/^[1-9]$/.test(k) && cfg.accounts[+k - 1]) show(cfg.accounts[+k - 1].id);
    else if (k === 'tab') {
      const ids = ['dashboard', 'agent', ...(cfg.showChatGPT ? ['chatgpt'] : []), ghArea(current) ? current : ghc.CONSOLE_ID, ...(mailActive() ? [isMail(current) ? current : mailActive()] : []), ...cfg.accounts.map(a => a.id), 'mcp', 'settings'];
      const i = ids.indexOf(current);
      show(ids[(i + (input.shift ? -1 : 1) + ids.length) % ids.length]);
    } else done = false;
    if (done) ev.preventDefault();
  });
}
function toggleSidebar() { cfg.sidebarCollapsed = !cfg.sidebarCollapsed; saveCfg(); relayoutSoon(); push(); }

// ---------- 头像 ----------
async function pickAvatar(id) {
  const a = cfg.accounts.find(x => x.id === id);
  if (!a) return;
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: `给「${a.name}」选头像`, properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
  });
  if (canceled || !filePaths[0]) return;
  let img = nativeImage.createFromPath(filePaths[0]);
  if (img.isEmpty()) { askBox({ type: 'error', message: '这张图片读不出来，换一张 PNG 或 JPG 试试。' }); return; }
  const { width: w, height: h } = img.getSize(), side = Math.min(w, h); // 居中裁成正方形
  img = img.crop({ x: Math.floor((w - side) / 2), y: Math.floor((h - side) / 2), width: side, height: side })
           .resize({ width: 128, height: 128, quality: 'best' });
  manualProfileEdit(a); delete a.autoAvatarSrc;
  a.avatar = 'data:image/jpeg;base64,' + img.toJPEG(88).toString('base64');
  saveCfg(); push();
}
function clearAvatar(id) { const a = cfg.accounts.find(x => x.id === id); if (a) { manualProfileEdit(a); delete a.avatar; delete a.autoAvatarSrc; saveCfg(); push(); } }

// ---------- 自动同步昵称头像（每个账号单独开关，默认关）----------
// 用这个账号自己的分区（persist:<id>）查 Hark 资料：先 /api/auth/get-session（better-auth：{session,user:{name,image}}），
// 再 /api/profile；都拿不到时，若该账号页面正开着，就在页面里同源查一遍并找头像图片。不为了同步去唤醒休眠的页面。
// 日志只写字段名，不写昵称、头像地址、邮箱。
const PROFILE_EVERY = 30 * 60000;
const PROFILE_ENDPOINTS = ['/api/auth/get-session', '/api/profile'];
const PROFILE_NAME_KEYS = ['name', 'displayName', 'display_name', 'nickname', 'fullName', 'full_name', 'preferredName', 'preferred_name', 'username', 'userName'];
const PROFILE_AVATAR_KEYS = ['image', 'avatar', 'avatarUrl', 'avatar_url', 'avatarURL', 'picture', 'photo', 'photoUrl', 'photo_url', 'photoURL', 'imageUrl', 'image_url', 'profileImage', 'profile_image', 'profilePicture', 'profile_picture', 'icon'];
const profSync = new Map(); // id -> { at, busy, why }
const sha256 = s => require('crypto').createHash('sha256').update(String(s)).digest('hex');
function profileObjects(j) {
  const out = [], seen = new Set();
  const visit = (o, d) => {
    if (!o || typeof o !== 'object' || Array.isArray(o) || d > 3 || seen.has(o)) return;
    seen.add(o);
    for (const k of ['user', 'profile', 'me', 'viewer', 'account', 'data']) visit(o[k], d + 1); // 先看 user / profile 里面的
    out.push(o);
  };
  visit(j, 0);
  return out;
}
const AVATAR_MIME = /^image\/(png|jpe?g|gif|webp|svg\+xml|bmp)$/i;
function absUrl(u) {
  if (typeof u !== 'string') return '';
  u = u.trim();
  if (!u || u.length > 4e6) return '';
  if (/^data:/i.test(u)) return /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml)[;,]/i.test(u) ? u : '';
  try { const x = new URL(u, harkOrigin() + '/'); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : ''; } catch { return ''; }
}
// 头像地址的种类，只给日志用（不写路径和查询串）
function urlKind(u) {
  if (typeof u !== 'string' || !u.trim()) return '无';
  u = u.trim();
  if (/^data:/i.test(u)) return 'data';
  if (u.startsWith('//')) { try { return '协议相对(' + new URL('https:' + u).host + ')'; } catch { return '协议相对'; } }
  if (/^https?:\/\//i.test(u)) { try { return '绝对(' + new URL(u).host + ')'; } catch { return '绝对'; } }
  return '相对路径';
}
// 字段值：字符串直接用；对象取 .value / .text（Hark 资料页的字段可能是 {value:…}）
function textVal(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) v = typeof v.value === 'string' ? v.value : typeof v.text === 'string' ? v.text : typeof v.value === 'object' && v.value ? textVal(v.value) : '';
  if (typeof v !== 'string') return '';
  v = v.replace(/\s+/g, ' ').trim();
  return v && !/@/.test(v) && v.length <= 80 ? v : '';
}
function findKey(j, k) { for (const o of profileObjects(j)) { const v = textVal(o[k]); if (v) return v; } return ''; }
function findRaw(j, k) { for (const o of profileObjects(j)) if (o[k] != null) return o[k]; return undefined; }
function pickProfile(j) {
  let name = '', avatar = '', raw = '';
  for (const o of profileObjects(j)) {
    if (!name) for (const k of PROFILE_NAME_KEYS) { const v = textVal(o[k]); if (v) { name = v; break; } }
    if (!name) { const f = textVal(o.given_name || o.firstName || o.first_name), l = textVal(o.family_name || o.lastName || o.last_name);
      if (f) name = [f, l].join(' ').trim(); }
    if (!avatar) for (const k of PROFILE_AVATAR_KEYS) { const v = o[k]; const r = typeof v === 'string' ? v : v && typeof v === 'object' ? v.url || v.src || '' : ''; const u = absUrl(r); if (u) { avatar = u; raw = r; break; } }
  }
  return { name: name.slice(0, 20), avatar, rawAvatar: raw };
}
// 按 Hark 实际接口挑：昵称 /api/profile.nickname → /api/profile.name → user.displayUsername → user.name → user.username；
// 头像 user.image → /api/profile 的头像字段。user.image 为空且有 monogramColor = Hark 默认字母头像，不改头像。
function pickHark(sess, prof) {
  const user = sess && typeof sess === 'object' && sess.user && typeof sess.user === 'object' ? sess.user : null;
  let name = '', nameSrc = '';
  const tries = [[prof, 'nickname', '/api/profile.nickname'], [prof, 'name', '/api/profile.name'],
    [user, 'displayUsername', 'user.displayUsername'], [user, 'name', 'user.name'], [user, 'username', 'user.username']];
  for (const [o, k, src] of tries) { if (!o) continue; const v = o === user ? textVal(user[k]) : findKey(o, k); if (v) { name = v; nameSrc = src; break; } }
  let avatar = '', rawAvatar = '', avSrc = '', monogram = false;
  if (user) {
    const v = user.image, r = typeof v === 'string' ? v : v && typeof v === 'object' ? v.url || v.src || '' : '';
    if (absUrl(r)) { avatar = absUrl(r); rawAvatar = r; avSrc = 'user.image'; }
    else if (!r && user.monogramColor) monogram = true;
  }
  if (!avatar && prof) for (const k of PROFILE_AVATAR_KEYS) { const v = findRaw(prof, k); const r = typeof v === 'string' ? v : v && typeof v === 'object' ? v.url || v.src || '' : ''; if (absUrl(r)) { avatar = absUrl(r); rawAvatar = r; avSrc = '/api/profile.' + k; break; } }
  if (!name || (!avatar && !monogram)) { // 其他形状：通用字段名兜底
    for (const [j, src] of [[prof, '/api/profile'], [sess, '/api/auth/get-session']]) {
      if (!j) continue; const g = pickProfile(j);
      if (!name && g.name) { name = g.name; nameSrc = src + '(通用)'; }
      if (!avatar && !monogram && g.avatar) { avatar = g.avatar; rawAvatar = g.rawAvatar; avSrc = src + '(通用)'; }
    }
  }
  return { name: name.slice(0, 20), nameSrc, avatar, avKind: urlKind(rawAvatar), avSrc, monogram };
}
function fieldNames(j) { // 只记字段名，方便以后对接口
  if (!j || typeof j !== 'object') return j === null ? 'null' : typeof j;
  return profileObjects(j).map(o => Object.keys(o).slice(0, 20).join(',')).join(' | ').slice(0, 300);
}
const PAGE_PROFILE_JS = `(async () => {
  const out = {};
  for (const p of ${JSON.stringify(PROFILE_ENDPOINTS)}) {
    try { const r = await fetch(p, { credentials: 'include', cache: 'no-store', headers: { accept: 'application/json' } }); if (r.ok) { const j = await r.json(); if (j) out[p] = j; } } catch {}
  }
  const img = document.querySelector('img[alt*="avatar" i], img[class*="avatar" i], [class*="avatar" i] img, img[src*="googleusercontent"], img[src*="avatar" i]');
  out.img = img && img.src ? img.src : '';
  return out;
})()`;
async function fetchProfile(id) {
  const ses = session.fromPartition('persist:' + id);
  const ck = await ses.cookies.get({ url: harkOrigin() }).catch(() => []);
  if (!ck.length) return { err: '未登录', soon: true };
  const headers = { accept: 'application/json' };
  for (const [k, v] of Object.entries(auth.get(id)?.headers || {})) if (!NO_STATUS_HEADERS.test(k)) headers[k] = v;
  const why = [], got = {};
  for (const p of PROFILE_ENDPOINTS) { // 两个都查：昵称常在 /api/profile，头像在 get-session 的 user.image
    try {
      const r = await withTimeout(ses.fetch(harkOrigin() + p, { cache: 'no-store', credentials: 'include', headers }), 10000);
      if (!r || !r.ok) { why.push(`${p}=${r ? r.status : '超时'}`); continue; }
      const j = await r.json().catch(() => undefined);
      if (j && typeof j === 'object') got[p] = j; else why.push(`${p}=非JSON`);
    } catch (e) { why.push(`${p}=出错`); }
  }
  let via = Object.keys(got).join('+');
  let pr = via ? pickHark(got['/api/auth/get-session'], got['/api/profile']) : null;
  const wc = views.get(id)?.view?.webContents; // 只用已经开着的页面，不唤醒
  if ((!pr || (!pr.name && !pr.avatar)) && wc && !wc.isDestroyed() && /^https:/.test(wcUrl(wc))) {
    try {
      const res = await withTimeout(wc.executeJavaScript(PAGE_PROFILE_JS, true), 8000) || {};
      const ps = res['/api/auth/get-session'], pp = res['/api/profile'];
      let q = ps || pp ? pickHark(ps, pp) : null;
      if ((!q || (!q.avatar && !q.monogram)) && absUrl(res.img)) q = { ...(q || { name: '', nameSrc: '' }), avatar: absUrl(res.img), avKind: urlKind(res.img), avSrc: 'page-img' };
      if (q && (q.name || q.avatar)) { pr = q; via = ps || pp ? 'page-fetch' : 'page-img'; }
      else why.push(`page=${ps || pp ? '字段[' + fieldNames(pp || ps) + ']' : '无'}`);
    } catch { why.push('page=出错'); }
  }
  if (pr && (pr.name || pr.avatar)) return { ...pr, via };
  for (const [p, j] of Object.entries(got)) why.push(`${p}=字段[${fieldNames(j)}]`);
  return { err: why.join(' ') };
}
const sniffMime = b => b.length > 3 && b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.length > 2 && b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.length > 11 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
  : b.length > 5 && b.toString('latin1', 0, 4) === 'GIF8' ? 'image/gif' : /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(b.toString('utf8', 0, 512)) ? 'image/svg+xml' : '';
// 把下载到的字节变成头像：nativeImage 能解的（png/jpeg/部分 gif）裁成 128 PNG；webp/svg 等解不了的原样存成 data URL（侧边栏是 Chromium，能显示）
function avatarFromBytes(buf, ct) {
  if (!buf || !buf.length) return { err: '空内容' };
  if (buf.length > 5 * 1024 * 1024) return { err: '太大' };
  const mime = (AVATAR_MIME.test(ct) ? ct.toLowerCase().replace('image/jpg', 'image/jpeg') : '') || sniffMime(buf);
  if (!mime) return { err: `类型=${ct || '未知'}` };
  const i = mime === 'image/svg+xml' ? null : nativeImage.createFromBuffer(buf); // svg 交给 Chromium 显示
  if (i && !i.isEmpty()) return { img: i };
  if (buf.length > 1024 * 1024) return { err: `类型=${mime} 无法解码且太大` };
  return { dataUrl: `data:${mime};base64,` + buf.toString('base64'), mime };
}
function avatarFromDataUrl(url) {
  const m = /^data:(image\/[\w.+-]+)(;base64)?,(.*)$/is.exec(url);
  if (!m) return { err: 'data格式' };
  let buf; try { buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8'); } catch { return { err: 'data解码' }; }
  return avatarFromBytes(buf, m[1]);
}
const PAGE_AVATAR_JS = u => `(async () => { try {
  const r = await fetch(${JSON.stringify(u)}, { credentials: 'include', cache: 'no-store' });
  if (!r.ok) return { status: r.status };
  const b = await r.blob(); if (b.size > 5 * 1024 * 1024) return { status: r.status, big: true };
  return await new Promise(res => { const f = new FileReader(); f.onload = () => res({ data: f.result, type: b.type }); f.onerror = () => res({ status: r.status }); f.readAsDataURL(b); });
} catch (e) { return { status: '出错' }; } })()`;
async function avatarData(id, url) {
  if (url.startsWith('data:')) return avatarFromDataUrl(url);
  const ses = session.fromPartition('persist:' + id);
  const headers = { accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5', Referer: harkOrigin() + '/' };
  let host = ''; try { host = new URL(url).hostname.toLowerCase(); } catch {}
  if (host && under(host, new URL(harkOrigin()).hostname.replace(/^www\./, '')))  // 登录头只发给 Hark 自己的域名
    for (const [k, v] of Object.entries(auth.get(id)?.headers || {})) if (!NO_STATUS_HEADERS.test(k)) headers[k] = v;
  let err = '';
  try {
    const r = await withTimeout(ses.fetch(url, { cache: 'no-store', credentials: 'include', referrer: harkOrigin() + '/', headers }), 15000);
    const ct = (r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('content-type') || '' : '').split(';')[0].trim();
    if (!r) err = '超时';
    else if (!r.ok) err = `状态=${r.status} 类型=${ct || '未知'}`;
    else { const res = avatarFromBytes(Buffer.from(await r.arrayBuffer()), ct); if (!res.err) return res; err = `状态=${r.status} ${res.err}`; }
  } catch (e) { err = '出错'; }
  const wc = views.get(id)?.view?.webContents; // 分区下载不行、页面正开着：在页面里带登录取一次
  if (wc && !wc.isDestroyed() && /^https:/.test(wcUrl(wc))) {
    try {
      const res = await withTimeout(wc.executeJavaScript(PAGE_AVATAR_JS(url), true), 15000);
      if (res && typeof res.data === 'string' && res.data.startsWith('data:')) {
        const d = avatarFromDataUrl(res.data.replace(/^data:(application\/octet-stream|)?(;|,)/i, (m0, _t, sep) => `data:${res.type || 'image/png'}${sep}`));
        if (!d.err) return { ...d, page: true };
        err += ` 页面=${d.err}`;
      } else err += ` 页面=${res ? res.status : '超时'}`;
    } catch { err += ' 页面=出错'; }
  }
  return { err };
}
async function syncProfile(id, force) {
  const a = cfg.accounts.find(x => x.id === id);
  if (!a || !a.autoProfile || a.flag) return { ok: false };
  const st = profSync.get(id) || {}; profSync.set(id, st);
  if (st.busy || (!force && st.at && Date.now() - st.at < PROFILE_EVERY)) return { ok: false, skipped: true };
  st.busy = true; st.at = Date.now();
  try {
    const pr = await fetchProfile(id);
    if (pr.err) {
      if (st.why !== pr.err) log('WARN', `同步昵称头像失败 账号=${id} ${pr.err}`);
      st.why = pr.err; if (pr.soon) st.at = Date.now() - PROFILE_EVERY + 5 * 60000; // 还没登录：5 分钟后再看
      return { ok: false };
    }
    st.why = '';
    const b = cfg.accounts.find(x => x.id === id);
    if (!b || !b.autoProfile) return { ok: false }; // 同步途中被关掉 / 删掉 / 手动改过
    let nameChanged = false, avChanged = false;
    if (pr.name && pr.name !== b.name) { b.name = pr.name; nameChanged = true; }
    let avNote = '';
    if (pr.avatar) {
      const h = sha256(pr.avatar).slice(0, 16);
      if (h !== b.autoAvatarSrc || !b.avatar) {
        const got = await avatarData(id, pr.avatar).catch(() => ({ err: '出错' }));
        if (got.img && b.autoProfile) {
          let img = got.img;
          const { width: w, height: hh } = img.getSize(), side = Math.min(w, hh);
          img = img.crop({ x: Math.floor((w - side) / 2), y: Math.floor((hh - side) / 2), width: side, height: side }).resize({ width: 128, height: 128, quality: 'best' });
          const png = img.toPNG();
          try { const dir = path.join(app.getPath('userData'), 'avatars'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, id + '.png'), png); } catch {}
          b.avatar = 'data:image/png;base64,' + png.toString('base64'); b.autoAvatarSrc = h; avChanged = true;
        } else if (got.dataUrl && b.autoProfile) {
          b.avatar = got.dataUrl; b.autoAvatarSrc = h; avChanged = true; avNote = ` 头像格式=${got.mime}(原样)`;
        } else if (got.err) log('WARN', `同步头像下载失败 账号=${id} 头像地址=${pr.avKind} ${got.err}`);
      }
    }
    log('INFO', `同步昵称头像 账号=${id} 来源=${pr.via} 昵称=${pr.name ? (nameChanged ? '已更新' : '未变') + ' 字段=' + pr.nameSrc : '无'} 头像=${pr.avatar ? (avChanged ? '已更新' : '未变') + ' 字段=' + pr.avSrc + ' 地址=' + pr.avKind : pr.monogram ? '默认字母头像(不改)' : '无'}${avNote}`);
    if (nameChanged || avChanged) { saveCfg(); push(); }
    return { ok: true, via: pr.via, nameChanged, avChanged };
  } catch (e) { log('WARN', `同步昵称头像出错 账号=${id}`, e && e.message); return { ok: false }; }
  finally { st.busy = false; }
}
function setAutoProfile(id, on) {
  const a = cfg.accounts.find(x => x.id === id); if (!a) return false;
  if (!!a.autoProfile === !!on) return false;
  if (on) { a.autoProfile = true; delete a.autoProfileOff; } else { delete a.autoProfile; delete a.autoProfileOff; }
  log('INFO', `自动同步昵称头像 ${id} -> ${!!on}`); saveCfg(); push();
  if (on) syncProfile(id, true);
  return true;
}
// 手动改了名字 / 头像：自动关掉这个账号的同步，并在菜单里留个说明
function manualProfileEdit(a) { if (a && a.autoProfile) { delete a.autoProfile; a.autoProfileOff = true; log('INFO', `手动修改资料，自动同步已关闭 ${a.id}`); } }
function profileTick() { if (cfg) for (const a of cfg.accounts) if (a.autoProfile && !a.flag) syncProfile(a.id); }
const autoProfileItem = acc => ({ label: acc.autoProfileOff && !acc.autoProfile ? '自动同步昵称头像（已手动修改，自动同步已关闭）' : '自动同步昵称头像',
  type: 'checkbox', checked: !!acc.autoProfile, click: () => setAutoProfile(acc.id, !acc.autoProfile) });

// ---------- 粘贴链接打开 / 剪贴板里的 Hark 链接 ----------
// 只认 https；hark.com 及子域直接在账号页面里打开，其他网站先确认。日志只写 host + path，不写查询串。
let lastHarkId = null, clipOffer = null, clipTimer = null;
const isHarkHost = h => under(String(h || '').toLowerCase().replace(/\.$/, ''), 'hark.com');
const linkStr = u => { try { const x = new URL(u); return x.host + x.pathname; } catch { return '-'; } };
function targetHarkAccount() {
  const ok = id => cfg.accounts.some(a => a.id === id);
  if (ok(current)) return current;
  if (ok(lastHarkId)) return lastHarkId;
  return (cfg.accounts.find(a => !a.flag) || cfg.accounts[0])?.id || null;
}
function firstHttps(text) { const m = String(text || '').trim().match(/^https:\/\/\S+$/i); return m ? m[0] : ''; }
async function openLinkIn(id, raw) {
  const a = cfg.accounts.find(x => x.id === id); if (!a) return false;
  let u; try { u = new URL(String(raw || '').trim()); } catch { askBox({ type: 'warning', message: '这不是有效的链接。' }); return false; }
  if (u.protocol !== 'https:') { askBox({ type: 'warning', message: '只支持 https:// 开头的链接。' }); return false; }
  if (!isHarkHost(u.hostname)) {
    const { response } = await askBox({ type: 'question', buttons: ['取消', '打开'], defaultId: 0, cancelId: 0,
      message: `这个链接不是 hark.com 的`, detail: `网站：${u.host}\n仍要在「${a.name}」的页面里打开吗？` });
    if (response !== 1) return false;
  }
  log('INFO', `在账号打开链接 账号=${id} ${u.host}${u.pathname}`);
  show(id);
  const wc = views.get(id)?.view?.webContents;
  if (wc && !wc.isDestroyed()) wc.loadURL(u.href).catch(() => {});
  return true;
}
async function pasteLinkOpen(id) {
  id = id || targetHarkAccount();
  const a = cfg.accounts.find(x => x.id === id); if (!a) return;
  let pre = ''; try { pre = firstHttps(clipboard.readText()); } catch {}
  const v = await askText({ title: '粘贴链接打开', label: `在「${a.name}」打开链接`, hint: '只支持 https:// 链接；hark.com 的链接直接在这个账号里打开，其他网站会先确认。', value: pre, ok: '打开', max: 4000 });
  if (v == null || !v.trim()) return;
  await openLinkIn(id, v);
}
function clearClipOffer() { clipOffer = null; clearTimeout(clipTimer); push(); }
async function checkClipboard() {
  if (!cfg || !win || win.isDestroyed()) return;
  let url = ''; try { url = firstHttps(clipboard.readText()); } catch {}
  if (!url) return;
  let u; try { u = new URL(url); } catch { return; }
  if (!isHarkHost(u.hostname)) return;
  const h = sha256(u.href);
  if (h === cfg.lastClipHash) return; // 同一个链接只提示一次（只存哈希，不存链接）
  cfg.lastClipHash = h; saveCfg();
  const id = targetHarkAccount(), a = cfg.accounts.find(x => x.id === id); if (!a) return;
  log('INFO', `检测到剪贴板 Hark 链接 ${u.host}${u.pathname}`);
  if (cfg.sidebarCollapsed) { // 侧边栏收起时放不下提示条：用对话框
    const { response } = await askBox({ type: 'question', buttons: ['忽略', '打开'], defaultId: 1, cancelId: 0,
      message: `检测到 Hark 链接，在当前账号「${a.name}」打开？`, detail: u.host + u.pathname });
    if (response === 1) openLinkIn(id, u.href);
    return;
  }
  clipOffer = { url: u.href, id };
  clearTimeout(clipTimer); clipTimer = setTimeout(clearClipOffer, 90000);
  push();
}
const clipView = () => { if (!clipOffer) return null; const a = cfg.accounts.find(x => x.id === clipOffer.id); return a ? { name: a.name, link: linkStr(clipOffer.url) } : null; };
ipcMain.on('clip-open', () => { const o = clipOffer; clearClipOffer(); if (o) openLinkIn(o.id, o.url); });
ipcMain.on('clip-ignore', () => clearClipOffer());

// ---------- 本地 MCP 服务 ----------
// 子进程环境：Windows 上从注册表（HKLM + HKCU Environment）重读 PATH 并展开 %变量%，合并当前 PATH
function readRegEnv(key) {
  return require('child_process').execFileSync('reg', ['query', key, '/v', 'Path'], { windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
}
function childEnv() {
  let env;
  try { env = pcLinkLib.refreshPath({ env: process.env, readReg: readRegEnv }); }
  catch (e) { log('WARN', '刷新 PATH 失败', e.message); env = { ...process.env }; }
  // HarkMCP 的密钥 / 日志目录（更新不会清空）；旧文件夹里的 config.json 供第一次运行时迁移
  env.HARKMCP_HOME = path.join(app.getPath('userData'), 'HarkMCP');
  env.HARKMCP_PUBLIC_HOSTNAME = new URL(pcLinkLib.normalizeConfig(cfg.pcLink).url).host;
  const prev = cfg.pcLink && cfg.pcLink.prevDir;
  if (prev) env.HARKMCP_OLD_CONFIG = path.join(prev, 'config.json'); else delete env.HARKMCP_OLD_CONFIG;
  return env;
}
// 电脑 MCP 运行命令、工作区外写入（沙箱模式）、应用控制输入前在本机弹窗确认（pc-confirm.js）；令牌每次启动 HarkTabs 随机生成，只传给电脑 MCP 进程
const installDirectory = () => app.isPackaged ? path.dirname(process.execPath) : '';
async function showConfirm(options, signal) {
  if (win.isMinimized()) win.restore();
  win.show(); win.flashFrame(true);
  try { return (await askBox({ ...options, signal })).response; }
  finally { if (!win.isDestroyed()) win.flashFrame(false); }
}
// ---------- HarkTabs 专属批准卡片（approvals.js） ----------
// 请求来自绑定了 Hark 账号的访问密钥时：不弹系统对话框，而是在那个账号的窗口底部显示 HarkTabs 自己画的卡片（approval.html，
// 单独的 WebContentsView，不是注入 Hark 网页的内容，网页伪造不了），同时发给配对的手机；电脑和手机谁先回答算谁的。
// 卡片是固定模板，只用 *Dialog() 生成的 message / detail / buttons；返回值和 showConfirm 一样是按钮序号，后面的逻辑不变。
// 找不到对应账号（旧版 HarkMCP 没带 key_id、密钥没绑账号、账号已删除）→ 还是系统对话框。
const approvalHub = new ApprovalHub();
let approvalView = null, approvalHeight = 0;
function approvalAccount(request) {
  if (!request?.keyId) return null;
  const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
  if (!entry) return null;
  try {
    const key = mcpAccess.describe(accessService(entry)).keys.find(k => k.id === request.keyId);
    const account = key?.accountId ? cfg.accounts.find(a => a.id === key.accountId) : null;
    return account && isHark(account.id) ? account : null;
  } catch { return null; }
}
// trust=false：信任期不自动放行（统筹中心删除不干净或未合入 main 的 worktree）
async function askApproval(request, options, signal, { trust = true } = {}) {
  const account = approvalAccount(request);
  if (!account) return showConfirm(options, signal);
  const cancelId = Number.isInteger(options.cancelId) ? options.cancelId : 0;
  if (signal.aborted) return cancelId;
  const offer = approvalHub.offer({ accountId: account.id, kind: request.kind, dialog: options, ttlMs: 125000, trust }); // 确认通道 2 分钟超时先到，这里只是兜底
  if (offer.auto) return (await offer.promise).choice; // 信任期内自动「允许一次」，日志在 approvalHub 的 auto 事件里写
  const onAbort = () => offer.cancel();
  signal.addEventListener('abort', onAbort, { once: true });
  approvalArrived(account);
  try {
    const result = await offer.promise;
    if (!result) return cancelId; // 超时 / 调用方断开 / HarkTabs 关闭 = 拒绝
    log('INFO', `批准卡片：${result.choice === cancelId ? '已拒绝' : '已允许'} ${request.kind}（${account.name}，来源 ${result.via === 'phone' ? '手机' : '电脑'}）${result.trustMs ? `，并信任这个账号 ${result.trustMs / 60000} 分钟` : ''}`);
    return result.choice;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (win && !win.isDestroyed() && !approvalHub.list().length) win.flashFrame(false);
  }
}
// 不在这个账号、或窗口不在前台：任务栏闪烁 + 系统通知（点通知切到这个账号）
function approvalArrived(account) {
  if (!win || win.isDestroyed()) return;
  if (current === account.id && win.isFocused() && !win.isMinimized()) return;
  try { win.flashFrame(true); } catch {}
  let icon;
  if (account.avatar) { try { const i = nativeImage.createFromDataURL(account.avatar); if (!i.isEmpty()) icon = i; } catch {} }
  toast({ title: `「${account.name}」请求批准`, body: '电脑 MCP 需要你批准，点这里查看', icon, silent: false,
    onClick: () => { bringToFront(); if (cfg.accounts.some(a => a.id === account.id)) show(account.id); } });
}
const approvalItems = () => cfg.accounts.some(a => a.id === current) ? approvalHub.list(current) : [];
function ensureApprovalView() {
  if (approvalView && !approvalView.webContents.isDestroyed()) return approvalView;
  const v = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: false, contextIsolation: true, sandbox: true } });
  try { v.setBackgroundColor('#00000000'); } catch {}
  const wc = v.webContents;
  hookKeys(wc);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', ev => ev.preventDefault());
  wc.on('did-finish-load', () => { wc.setZoomFactor(cfg.uiScale); sendApprovals(); });
  wc.on('render-process-gone', (_e, d) => { log('ERROR', '界面进程崩溃 ' + crashInfo('approval.html', wc, d)); if (approvalView === v) { detachView(v); approvalView = null; setTimeout(syncApprovalView, 500); } });
  wc.loadFile(path.join(__dirname, 'approval.html')).catch(() => {});
  approvalView = v; approvalHeight = 0;
  return v;
}
function sendApprovals() {
  if (!approvalView || approvalView.webContents.isDestroyed()) return;
  const a = cfg.accounts.find(x => x.id === current);
  try { if (Math.abs(approvalView.webContents.getZoomFactor() - cfg.uiScale) > 0.001) approvalView.webContents.setZoomFactor(cfg.uiScale); } catch {}
  approvalView.webContents.send('approvals', { items: approvalItems(), accountName: a?.name || '', trustMinutes: [...TRUST_MINUTES], now: Date.now(), palette: lookPalLite(), fontv: fontVars(cfg.font) });
}
// 贴在账号页面底部、水平居中，宽度和 Hark 网页的输入框差不多（略宽一点），不再占满整行；
// 窗口窄于这个宽度时才铺满。高度按卡片内容，最多窗口内容区的 45%（再多在卡片里滚动）
const APPROVAL_W = 860; // Hark 输入框约 768px + 两侧留白；跟着 Hark 网页缩放走，才能和输入框对齐
function approvalBounds(r, zoom, wanted) {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const width = Math.min(r.width, Math.round(APPROVAL_W * z));
  const max = Math.round(r.height * 0.45), h = Math.min(max, Math.max(Math.min(160, max), wanted || max));
  return { x: r.x + Math.round((r.width - width) / 2), y: r.y + r.height - h, width, height: h };
}
function placeApprovalView() {
  if (!approvalView || !attached.has(approvalView) || !win || win.isDestroyed()) return;
  const { r } = contentRect();
  try { approvalView.setBounds(approvalBounds(r, cfg.harkZoom, approvalHeight)); } catch {}
}
// 当前是有待批准卡片的 Hark 账号时挂到最上层，否则摘下
function syncApprovalView() {
  if (!win || win.isDestroyed()) return;
  if (!approvalItems().length) { if (approvalView) detachView(approvalView); sendApprovals(); return; }
  const v = ensureApprovalView();
  sendApprovals();
  attachTop(v); placeApprovalView(); v.setVisible(true);
}
approvalHub.on('change', () => { syncApprovalView(); push(); });
// 按账号限时信任：设置 / 到期 / 取消、每次自动允许都写一条 INFO 日志（只写账号名和请求类型，不写请求内容）
const accountName = id => cfg.accounts.find(a => a.id === id)?.name || id;
const minutesLeft = ms => Math.max(1, Math.ceil(ms / 60000));
approvalHub.on('trust', x => {
  if (x.reason === 'set') log('INFO', `批准卡片：信任账号「${accountName(x.accountId)}」${x.ms / 60000} 分钟（来源 ${x.via === 'phone' ? '手机' : '电脑'}，只在内存里，重启失效）`);
  else log('INFO', `批准卡片：账号「${accountName(x.accountId)}」的信任${x.reason === 'cancel' ? '已提前取消' : '已到期'}`);
});
approvalHub.on('auto', x => log('INFO', `批准卡片：信任期内自动允许一次${x.queued ? "（排队中的卡片）" : ""} 账号「${accountName(x.accountId)}」 请求类型=${x.kind || '-'}（按钮「${x.button}」） 信任还剩 ${minutesLeft(x.remainingMs)} 分钟`));
const fromApprovalView = e => !!approvalView && e.sender === approvalView.webContents && e.senderFrame === e.sender.mainFrame && attached.has(approvalView);
ipcMain.on('approval-answer', (e, p) => {
  if (!fromApprovalView(e)) return;
  const item = approvalHub.get(String(p?.id || ''));
  if (!item || item.accountId !== current) return; // 只认当前显示的这个账号的卡片
  // trustMs 只能是 15 / 60 / 240 分钟（approvals.js 里校验，不合法整个回答都不算）；只信任这张卡片的账号
  approvalHub.answer(item.id, p?.choice, 'pc', p?.trustMs === undefined ? undefined : p.trustMs);
});
// 侧栏上点「信任 · 剩 N 分 ✕」：提前取消这个账号的信任（只认侧栏发来的）
ipcMain.on('approval-untrust', (e, id) => {
  if (!sidebar || e.sender !== sidebar.webContents || e.senderFrame !== e.sender.mainFrame) return;
  if (typeof id === 'string' && cfg.accounts.some(a => a.id === id)) approvalHub.cancelTrust(id);
});
ipcMain.on('approval-height', (e, h) => {
  if (!fromApprovalView(e) || !Number.isFinite(h)) return;
  approvalHeight = Math.max(0, Math.min(5000, Math.round(h * cfg.uiScale)));
  placeApprovalView();
});
// ---------- Codex 手机远控（codex-bridge.js） ----------
// 只有「MCP 服务 → 手机远控」里开了「允许手机远控 Codex」才创建电脑桥；app-server 第一次有请求时才启动，空闲 30 分钟自动关。
// Codex 要批准时：手机收到事件，电脑上同时放一张批准卡片（放在当前的 Hark 账号窗口，没有就放第一个 Hark 账号），谁先答算谁。
let codexBridge = null;
function codexCardAccount() {
  return cfg.accounts.find(a => a.id === current && isHark(a.id)) || cfg.accounts.find(a => isHark(a.id)) || null;
}
function offerCodexApproval(args) { return offerRemoteApproval('Codex', args); }
// 手机远控（Codex / Antigravity）要批准时：电脑上放一张批准卡片，谁先答算谁
function offerRemoteApproval(name, { kind, dialog, ttlMs }) {
  const account = codexCardAccount();
  if (!account) return null;
  const offer = approvalHub.offer({ accountId: account.id, kind, dialog, ttlMs });
  if (offer.auto) return offer; // 信任期内自动允许一次：不弹通知
  if (win && !win.isDestroyed() && !(current === account.id && win.isFocused() && !win.isMinimized())) {
    try { win.flashFrame(true); } catch {}
    toast({ title: `${name} 请求批准`, body: `手机远控的 ${name} 需要你批准，点这里查看`, silent: false,
      onClick: () => { bringToFront(); if (cfg.accounts.some(a => a.id === account.id)) show(account.id); } });
  }
  offer.promise.then(() => { if (win && !win.isDestroyed() && !approvalHub.list().length) win.flashFrame(false); });
  return offer;
}
function codexBridgeOf() {
  if (cfg.phoneSync.codex !== true) return null;
  return ensureCodexBridge();
}
// 电脑本地 agent 页（sessions.html）用：不看手机远控开关，和手机共用同一个桥
function ensureCodexBridge() {
  if (!codexBridge) codexBridge = new CodexBridge({ offerApproval: offerCodexApproval, getMode: () => cfg.phoneSync.codexMode, log, clientVersion: VERSION });
  return codexBridge;
}
function stopCodexBridge() { const b = codexBridge; codexBridge = null; b?.shutdown(); }
// ---------- Antigravity 手机远控（agy-bridge.js） ----------
// 只有「MCP 服务 → 手机远控」里开了「允许手机远控 Antigravity」才创建电脑桥；agy acp 第一次有请求时才启动，空闲 30 分钟自动关。
// 不改 ~/.gemini 或 Antigravity 的任何设置；权限档（批准授权 / 完全访问）只在 HarkTabs 里实现。
let agyBridge = null;
function agyBridgeOf() {
  if (cfg.phoneSync.antigravity !== true) return null;
  return ensureAgyBridge();
}
function ensureAgyBridge() {
  if (!agyBridge) agyBridge = new AgyBridge({ offerApproval: args => offerRemoteApproval('Antigravity', args), getMode: () => cfg.phoneSync.agyMode, log, clientVersion: VERSION });
  return agyBridge;
}
function stopAgyBridge() { const b = agyBridge; agyBridge = null; b?.shutdown(); }
// ---------- ZCode 手机远控（zcode-bridge.js） ----------
// 只有「MCP 服务 → 手机远控」里开了「允许手机远控 ZCode」才创建电脑桥；ZCode 的 app-server 第一次有请求时才启动，空闲 30 分钟自动关。
// 不改 ~/.zcode 或 ZCode 的任何设置；权限档（批准授权 / 完全访问）只在 HarkTabs 里实现，永远不选「本项目都允许」。
let zcodeBridge = null;
function zcodeBridgeOf() {
  if (cfg.phoneSync.zcode !== true) return null;
  return ensureZcodeBridge();
}
function ensureZcodeBridge() {
  if (!zcodeBridge) zcodeBridge = new ZcodeBridge({ offerApproval: args => offerRemoteApproval('ZCode', args), getMode: () => cfg.phoneSync.zcodeMode,
    getDir: () => cfg.phoneSync.zcodeDir || '', log });
  return zcodeBridge;
}
function stopZcodeBridge() { const b = zcodeBridge; zcodeBridge = null; b?.shutdown(); }
// ---------- 电脑本地 agent（sessions.html） ----------
// 直接接 Codex / Antigravity / ZCode 的已有会话，和手机远控共用上面三个桥；只认 sessions 页发来的请求。
const localAgents = createLocalAgents({ bridgeOf: k => ({ codex: ensureCodexBridge, agy: ensureAgyBridge, zcode: ensureZcodeBridge })[k]?.(), log });
const fromSessionsPage = e => !!pages.agent && e.sender === pages.agent.webContents && e.senderFrame === e.sender.mainFrame;
ipcMain.handle('local-agent', async (e, p) => {
  if (!fromSessionsPage(e)) return { ok: false, error: '无权限' };
  const kind = String(p?.kind || ''), op = String(p?.op || '');
  // 页面里取消勾选某家：不再推它的事件；手机远控和统筹中心都没在用它才关掉它的进程
  if (op === 'release') {
    localAgents.unwatch(kind);
    const hubBusy = !!hubParts && (() => { try { return hubParts.store.list({ state: 'RUNNING' }).some(t => t.executor === kind); } catch { return false; } })();
    if (!hubBusy) {
      if (kind === 'codex' && cfg.phoneSync.codex !== true) stopCodexBridge();
      if (kind === 'agy' && cfg.phoneSync.antigravity !== true) stopAgyBridge();
      if (kind === 'zcode' && cfg.phoneSync.zcode !== true) stopZcodeBridge();
    }
    return { ok: true, result: {} };
  }
  try {
    const pushEv = ev => { const wc = pages.agent?.webContents; if (wc && !wc.isDestroyed()) wc.send('local-agent-event', ev); };
    if (op === 'list' || op === 'open' || op === 'send') localAgents.watch(kind, pushEv);
    const r = await localAgents.call(kind, op, p?.args);
    if (r.ok && (op === 'list' || op === 'open' || op === 'send')) localAgents.watch(kind, pushEv);
    return r;
  } catch (x) { log('WARN', '本地 agent：调用失败', kind, op, x.message); return { ok: false, error: x.message || '出错了' }; }
});
// 工作区外写入：拒绝 / 允许一次 / 允许并加入工作区。要加的文件夹由 HarkTabs 按请求里的路径重新计算（上一级文件夹），太大的目录不提供
async function confirmFileWrite(request, signal) {
  const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
  const folders = entry ? pcWorkspaces.workspaceSuggestion(request.paths, { platform: process.platform, home: app.getPath('home'),
    systemRoot: process.env.SystemRoot || '', protectedDirs: [app.getPath('userData'), installDirectory(), path.join(app.getPath('userData'), 'HarkMCP')] }) : [];
  const response = await askApproval(request, pcWorkspaces.fileWriteDialog(request, folders), signal);
  if (response === 2 && folders.length && !signal.aborted) {
    try {
      mcpAccess.addWorkspaces(accessService(entry), folders, { platform: process.platform, protectedDirs: [app.getPath('userData'), installDirectory()] });
      log('INFO', '本地连接：已加入可读写工作区 ' + folders.join('、')); push();
    } catch (error) { log('WARN', '本地连接：工作区没有加入（这次仍然允许）', error.message); }
  }
  log('INFO', `本地连接：工作区外${pcWorkspaces.OP_TEXT[request.op] || '写入'}${response === 0 ? '已拒绝' : '已允许'}（${request.key}）`);
  return response === 1 || (response === 2 && folders.length > 0);
}
// 名单外程序：拒绝 / 允许 30 分钟（HarkMCP 自己记时间）/ 允许并加入名单（终端没有这一项）
// 输入 / 按键确认；含敏感按键时第三个按钮「允许并信任这个程序」把程序加入敏感按键信任名单（终端没有这一项）
async function confirmAppInput(request, signal) {
  const response = await askApproval(request, pcWorkspaces.appInputDialog(request), signal);
  const exe = pcWorkspaces.appName(request.exe, true);
  const sensitive = Array.isArray(request.sensitive) && request.sensitive.length > 0;
  const remember = response === 2 && sensitive && !!exe && !pcWorkspaces.APP_TERMINAL.has(exe);
  if (remember && !signal.aborted) {
    const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
    try {
      if (!entry) throw Error('找不到本机 MCP 服务');
      const service = accessService(entry);
      const current = mcpAccess.describe(service).appControl || { apps: [], sensitiveKeys: [] };
      const apps = current.apps.includes(exe) ? current.apps : [...current.apps, exe];
      mcpAccess.setAppControl(service, { apps, sensitiveKeys: [...(current.sensitiveKeys || []), exe] });
      log('INFO', '本地连接：已信任 ' + exe + ' 的敏感按键'); push();
    } catch (error) { log('WARN', '本地连接：没有加入敏感按键信任（这次仍然允许）', error.message); }
  }
  if (sensitive) log('INFO', `本地连接：敏感按键 ${request.sensitive.join(' ')} → ${exe || '?'} ${response === 0 ? '已拒绝' : '已允许'}（${request.key}）`);
  return response === 1 || remember;
}
async function confirmAppAccess(request, signal) {
  const exe = pcWorkspaces.appName(request.exe, true);
  if (!exe) return false;
  const response = await askApproval(request, pcWorkspaces.appAccessDialog(request), signal);
  const remember = response === 2 && !pcWorkspaces.APP_TERMINAL.has(exe);
  if (remember && !signal.aborted) {
    const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
    try {
      if (!entry) throw Error('找不到本机 MCP 服务');
      const service = accessService(entry);
      const current = mcpAccess.describe(service).appControl || { apps: [] };
      mcpAccess.setAppControl(service, { apps: [...current.apps, exe] });
      log('INFO', '本地连接：已把 ' + exe + ' 加入应用控制名单'); push();
    } catch (error) { log('WARN', '本地连接：没有加入应用控制名单（这次仍然允许）', error.message); }
  }
  log('INFO', `本地连接：控制 ${exe} ${response === 0 ? '已拒绝' : '已允许'}（${request.key}）`);
  return response === 1 || remember;
}
// ---------- 本地连接「GitHub 账号」工具（github-tools.js） ----------
// 只在各 GitHub 账号自己的分区里打开 https://github.com 页面；隐藏窗口用完即关，页面里只运行 github-tools.js 写死的脚本。
// 不读取、不导出、不记录 Cookie 和令牌。接受 / 拒绝邀请每次都弹 HarkTabs 确认框（不走批准卡片的信任期，没有全部放行）。
const githubHiddenPages = new WeakSet();
const githubDownloadGuard = new WeakSet();
let githubHiddenCount = 0;
const githubHost = u => { try { const x = new URL(u); return x.protocol === 'https:' && x.hostname === 'github.com'; } catch { return false; } };
function githubAccountId(id) {
  if (!isGh(id) || !ghIds().includes(id)) throw Error('找不到这个 GitHub 账号');
  return id;
}
function githubGrant(request) {
  const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
  if (!entry || !request.keyId) return { permission: 'none', enabled: false, tools: {} };
  try {
    const info = mcpAccess.describe(accessService(entry));
    const key = (info.keys || []).find(k => k.id === request.keyId);
    return { permission: key?.permission || 'none', enabled: !!key && key.enabled !== false, tools: info.tools || {} };
  } catch { return { permission: 'none', enabled: false, tools: {} }; }
}
const githubRun = (wc, js) => wc.executeJavaScriptInIsolatedWorld(1999, [{ code: js }], false);
async function githubLoadHidden(id, url, { timeoutMs = 25000 } = {}) {
  githubAccountId(id);
  const href = githubTools.checkGithubUrl(url);
  if (githubHiddenCount >= 4) throw Error('GitHub 页面同时打开太多，请稍后再试');
  githubHiddenCount++;
  const ses = webSession(id);
  if (!githubDownloadGuard.has(ses)) { // 隐藏窗口里不下载任何东西
    githubDownloadGuard.add(ses);
    ses.on('will-download', (_e, item, wc) => { if (wc && githubHiddenPages.has(wc)) { try { item.cancel(); } catch {} } });
  }
  let w;
  try {
    w = new BrowserWindow({ show: false, width: 1280, height: 900, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false } });
  } catch (error) { githubHiddenCount--; throw error; }
  const wc = w.webContents;
  githubHiddenPages.add(wc);
  wc.setAudioMuted(true);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  const stay = (e, u) => { if (!githubHost(u)) e.preventDefault(); }; // 只停在 github.com
  wc.on('will-navigate', stay); wc.on('will-redirect', stay);
  let closed = false;
  const close = () => { if (closed) return; closed = true; githubHiddenCount--; try { if (!w.isDestroyed()) w.destroy(); } catch {} };
  const timeout = (ms, what) => new Promise((_, reject) => setTimeout(() => reject(Error(what)), ms));
  try {
    await Promise.race([wc.loadURL(href), timeout(timeoutMs, 'GitHub 页面加载超时')]);
    if (!githubHost(wc.getURL())) throw Error('页面跳到了 github.com 以外');
  } catch (error) { close(); throw error; }
  return {
    run: js => Promise.race([githubRun(wc, js), timeout(15000, '读取页面超时')]),
    waitNavigation: ms => Promise.race([new Promise(resolve => {
      const done = () => setTimeout(resolve, 1500);
      wc.once('did-finish-load', done); wc.once('did-navigate-in-page', done);
    }), timeout(ms, '等待页面跳转超时')]),
    close
  };
}
const githubRunner = githubTools.createGithubRunner({
  accounts: () => cfg.ghAccounts.map(g => ({ id: g.id, name: g.name })),
  loadHidden: githubLoadHidden,
  currentPage: id => {
    githubAccountId(id);
    const wc = views.get(id)?.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    return { url: wc.getURL(), run: js => Promise.race([githubRun(wc, js), new Promise((_, r) => setTimeout(() => r(Error('读取页面超时')), 15000))]) };
  },
  showUrl: async (id, url) => {
    githubAccountId(id);
    const href = githubTools.checkGithubUrl(url);
    show(id); bringToFront();
    const wc = views.get(id)?.view?.webContents;
    if (wc && !wc.isDestroyed()) wc.loadURL(href).catch(() => {});
  },
  grant: githubGrant,
  log: (level, message) => log(level, message)
});
// ---------- 本地统筹中心（hub-store.js / hub-git.js / hub-tools.js） ----------
// 调控库在 HarkTabs 数据目录的 dispatch\ 里，只由主进程读写；Hark 账号经电脑 MCP 的 hub_* 工具（POST /dispatch）访问。
// 统筹工具只对「统筹中心」角色的密钥开放（这里按配置文件里的密钥重新检查）；普通连接只能看只读看板。
// worktree 创建 / 网关提交的确认卡片吃这把密钥绑定账号的信任期；删除只有「干净且已合入 main」才吃信任期。
let hubParts = null;
function hub() {
  if (hubParts) return hubParts;
  const userData = app.getPath('userData');
  const store = hubStoreLib.createHubStore({ userData });
  const git = createHubGit({ binDir: path.join(userData, 'bin') });
  // 额度：Codex / Antigravity 用本地 Agent 现成的额度接口（localAgents 在后面定义，调用时才取）；Claude 靠限流识别
  const readings = async kind => {
    const r = await localAgents.call(kind, 'quota', {});
    if (!r?.ok) throw Error(r?.error || '读不到额度');
    return r.result;
  };
  // 限额恢复后续 Codex / Antigravity / ZCode 会话：和本地 Agent 页同一套桥；observe 收回合开始 / 结束（判完成、判中途撞限额），open 是漏掉事件时的后备
  const agents = { send: (kind, args) => localAgents.call(kind, 'send', args), open: (kind, args) => localAgents.call(kind, 'open', args),
    observe: (kind, fn) => localAgents.observe(kind, fn) };
  const claude = createClaudeRunner();
  // 自动续跑前的确认：卡片放在这把统筹密钥绑定的 Hark 账号上，和 MCP 请求同一套批准卡片与信任期（只认统筹角色、启用、指纹对得上的密钥）
  const autoConfirm = ({ keyId, keyFp, kind, dialog, ttlMs }) => {
    for (const m of cfg.mcp.filter(x => pcLinkLib.isServiceEntry(x))) {
      const g = hubGrant({ service: m.id, keyId });
      if (!g.enabled || g.role !== 'hub' || (keyFp && g.keyFp !== keyFp)) continue;
      const account = approvalAccount({ service: m.id, keyId });
      if (!account) continue;
      const offer = approvalHub.offer({ accountId: account.id, kind, dialog, ttlMs, trust: true });
      if (!offer.auto) approvalArrived(account);
      return offer;
    }
    return null;
  };
  const runner = createHubRunner({ store, git, grant: hubGrant, log: (level, message) => log(level, message), readings, claude, agents, autoConfirm,
    harkQuota: accountId => data.quota?.[accountId] || null, onWake: () => scheduleHubWork(500) });
  hubParts = { store, git, runner, claude, pump: { running: false, last: null }, work: { running: false, last: null } };
  return hubParts;
}
// 按配置文件读这把密钥现在的状态：启用、权限、角色、指纹（轮换后变）、绑定账号
function hubGrant(request) {
  const none = { enabled: false, permission: 'none', role: 'normal', keyFp: '' };
  const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
  if (!entry || !request.keyId) return none;
  try {
    const key = (mcpAccess.describe(accessService(entry)).keys || []).find(k => k.id === request.keyId);
    if (!key) return none;
    return { enabled: key.enabled !== false, permission: key.permission || 'none', role: key.role === 'hub' ? 'hub' : 'normal', keyFp: key.fingerprint || '',
      keyName: key.name || key.id, accountId: key.accountId || '' };
  } catch { return none; }
}
// 邮箱 pump：由 HarkTabs 定时调用 config.pump.script（不建 Windows 计划任务）。脚本未配置、不存在或不在 Windows 上就不跑
async function hubPumpTick() {
  if (process.platform !== 'win32') return;
  let h;
  try { h = hub(); } catch (error) { return; }
  if (h.pump.running) return;
  let config;
  try { config = h.store.config(); } catch (error) { log('WARN', '统筹中心：读取配置失败', error.message); return; }
  if (config.pump?.enabled === false || !config.pump?.script || !fs.existsSync(config.pump.script)) return;
  h.pump.running = true;
  try {
    h.pump.last = await h.git.pump(config);
    if (h.pump.last.code !== 0) log('WARN', `统筹中心：邮箱 pump 退出码 ${h.pump.last.code}`);
  } catch (error) { h.pump.last = { code: -1, output: error.message, at: Date.now() }; log('WARN', '统筹中心：邮箱 pump 失败', error.message); }
  finally { h.pump.running = false; }
}
let hubPumpTimer = null;
function scheduleHubPump() {
  clearTimeout(hubPumpTimer);
  let sec = 30;
  try { sec = Math.max(10, Math.min(Number(hub().store.config().pump?.intervalSec) || 30, 3600)); } catch {}
  hubPumpTimer = setTimeout(async () => { await hubPumpTick(); scheduleHubPump(); }, sec * 1000);
  hubPumpTimer.unref?.();
}
app.whenReady().then(() => { if (process.platform === 'win32') scheduleHubPump(); });
// 统筹中心定时工作：轮询 VM 里运行中的 Claude 回合（增量读 stream-json），限额恢复后自动续跑「限额中断」的任务。
// 间隔由 tick 按需给出（有运行中的回合时按 pollSec，没有时 1 分钟；到限额重置时间前后会提前醒来）
let hubWorkTimer = null;
function scheduleHubWork(ms = 60000) {
  clearTimeout(hubWorkTimer);
  hubWorkTimer = setTimeout(async () => {
    let next = 60000;
    let h = null;
    try { h = hub(); } catch {}
    if (h && !h.work.running) {
      h.work.running = true;
      try { const r = await h.runner.tick(); next = r.nextMs; h.work.last = { at: Date.now(), done: (r.done || []).length }; }
      catch (error) { log('WARN', '统筹中心：定时工作失败', error.message); }
      finally { h.work.running = false; }
    }
    scheduleHubWork(Math.max(1000, Math.min(next, 5 * 60000)));
  }, ms);
  hubWorkTimer.unref?.();
}
app.whenReady().then(() => scheduleHubWork(15000));
// 汇总当前允许只读预览的本地项目根目录：MCP 工作区 + 三家本地 Agent 已知会话目录与项目根目录（不拉起任何子进程）
let agyProjCache = { at: 0, roots: [] };
function previewProtectedDirs() {
  return [app.getPath('userData'), installDirectory(), path.join(app.getPath('userData'), 'HarkMCP')].filter(Boolean);
}
function previewRoots() {
  const roots = [];
  for (const m of (cfg.mcp || []).filter(x => pcLinkLib.isServiceEntry(x))) {
    try { for (const w of mcpAccess.describe(accessService(m)).workspaces || []) if (w?.path) roots.push(w.path); } catch {}
  }
  for (const t of codexBridge?.threads?.values?.() || []) if (t?.cwd) roots.push(t.cwd);
  for (const p of codexBridge?.projectInfo?.projects || []) for (const r of p?.roots || []) if (r) roots.push(r);
  for (const s of agyBridge?.sessions?.values?.() || []) if (s?.cwd) roots.push(s.cwd);
  for (const p of agyBridge?.projectInfo?.projects || []) for (const r of p?.roots || []) if (r) roots.push(r);
  for (const s of zcodeBridge?.sessions?.values?.() || []) if (s?.cwd) roots.push(s.cwd);
  if (!agyBridge && Date.now() - agyProjCache.at > 60000) {
    try {
      const info = readAgyProjects({ home: app.getPath('home'), appData: app.getPath('appData') });
      agyProjCache = { at: Date.now(), roots: (info?.projects || []).flatMap(p => p.roots || []) };
    } catch { agyProjCache = { at: Date.now(), roots: [] }; }
  }
  roots.push(...agyProjCache.roots);
  if (hubParts) {
    try { for (const repo of Object.values(hubParts.store.config().repos || {})) { if (repo?.main) roots.push(repo.main); if (repo?.worktrees) roots.push(repo.worktrees); } } catch {}
  }
  return roots;
}
function previewOptions(cwd = '') {
  return { cwd: String(cwd || ''), roots: previewRoots(), protectedDirs: previewProtectedDirs(), home: app.getPath('home') };
}
const EXEC_OPEN_EXT = /\.(exe|msi|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|scr|pif|com|reg|lnk|hta|cpl|jar)$/i;
const previewWinData = new WeakMap();
async function openPreviewWindow(rawPath, cwd = '') {
  const r = await previewFile(rawPath, previewOptions(cwd));
  if (!r.ok) { askBox({ type: 'info', message: '无法直接预览该文件', detail: `${rawPath}\n\n${r.error}` }).catch(() => {}); return r; }
  const w = new BrowserWindow({ width: 960, height: 700, parent: win || undefined, autoHideMenuBar: true, backgroundColor: '#0b0d14',
    icon: path.join(__dirname, 'icon.png'), title: r.result.name + ' - 预览',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  try { w.setMenuBarVisibility(false); } catch {}
  previewWinData.set(w.webContents, r);
  w.loadFile(path.join(__dirname, 'preview.html')).catch(() => {});
  return r;
}
ipcMain.handle('preview-window-init', e => previewWinData.get(e.sender) || { ok: false });
ipcMain.handle('file-preview', async (e, p) => {
  if (!e.sender.getURL().startsWith('file:')) return { ok: false, error: '无权限' };
  return previewFile(String(p?.path || ''), previewOptions(p?.cwd));
});
ipcMain.handle('file-open', async (e, p) => {
  if (!e.sender.getURL().startsWith('file:')) return { ok: false, error: '无权限' };
  const res = resolveLocalFile(String(p?.path || ''), previewOptions(p?.cwd));
  if (!res.ok) return res;
  if (EXEC_OPEN_EXT.test(res.path)) { shell.showItemInFolder(res.path); return { ok: true, shownInFolder: true }; }
  const err = await shell.openPath(res.path);
  if (err) shell.showItemInFolder(res.path);
  return { ok: true };
});
// 手机端加密只读预览桥（与远控同协议 /harktabs/preview/rpc）
const previewBridge = {
  async call(op, args = {}) {
    if (op !== 'file.preview') return { ok: false, error: '不认识的操作', code: 'unknown_op' };
    return previewFile(String(args?.path || ''), previewOptions(args?.cwd));
  },
  async waitEvents() { return { epoch: '0', seq: 0, reset: false, events: [] }; }
};
// 本地连接「Agent 传话」（agent-relay.js）：和本地 Agent 页同一套 Codex / Antigravity / ZCode 桥；权限和工具开关按 GitHub 工具同样的方式重新检查
const agentRelay = createAgentRelay({
  call: (kind, op, args) => localAgents.call(kind, op, args),
  resolveFile: (raw, cwd) => resolveLocalFile(raw, previewOptions(cwd)),
  grant: githubGrant,
  log: (level, message) => log(level, message)
});
const commandConfirm = createConfirmServer({
  log: (level, message) => log(level, message),
  github: (request, ctx) => githubRunner.handle(request, ctx),
  dispatch: (request, ctx) => hub().runner.handle(request, ctx),
  relay: request => agentRelay.handle(request),
  ask: async (request, signal) => {
    if (!win || win.isDestroyed()) return false;
    // 本地统筹中心：确认框内容由 hub-tools.js 按任务记录生成（不取请求里的文字）；trust 决定这张卡片吃不吃信任期
    if (String(request.kind || '').startsWith('hub_')) return !!request.dialog && (await askApproval(request, request.dialog, signal, { trust: request.trust === true })) === 1;
    // GitHub 邀请：确认框内容由 github-tools.js 在主进程里生成（不取请求里的文字）；每次都问，不走批准卡片的信任期
    if (request.kind === 'github_invite') return !!request.dialog && (await showConfirm(request.dialog, signal)) === 1;
    if (request.kind === 'file_write') return confirmFileWrite(request, signal);
    if (request.kind === 'app_input') return confirmAppInput(request, signal);
    if (request.kind === 'app_access') return confirmAppAccess(request, signal);
    // 「允许并记住」只在按规则放行时提供；规则由 HarkTabs 按命令重新解析得出，不采用请求里的任何规则
    const entry = cfg.mcp.find(m => m.id === request.service && pcLinkLib.isServiceEntry(m));
    let rule = null;
    if (entry) {
      try {
        const info = mcpAccess.describe(accessService(entry));
        rule = pcWorkspaces.rememberRule(request, { platform: process.platform, workspaces: info.workspaces || [], approval: info.commands?.approval });
      } catch { rule = null; }
    }
    const response = await askApproval(request, pcWorkspaces.confirmDialog(request, rule), signal);
    if (response === 2 && rule && !signal.aborted) {
      try { mcpAccess.addCommandRule(accessService(entry), rule, { platform: process.platform }); log('INFO', '电脑 MCP：已记住运行规则 ' + pcWorkspaces.ruleText(rule)); push(); }
      catch (error) { log('WARN', '电脑 MCP：规则没有保存（这次仍然允许）', error.message); }
    }
    return response === 1 || (response === 2 && !!rule);
  }
});
commandConfirm.start().catch(e => log('WARN', '运行命令确认通道启动失败（运行命令会一律拒绝）', e.message));
function computerToolEnv(m) {
  // HARKTABS_PID / HARKTABS_EXE：应用控制永远不能操作 HarkTabs 自己的窗口（含确认框）
  return { HARKTABS_PID: String(process.pid), HARKTABS_EXE: process.execPath, HARKMCP_SERVICE_ID: m.id, HARKMCP_CONFIRM_URL: commandConfirm.url, HARKMCP_CONFIRM_TOKEN: commandConfirm.url ? commandConfirm.token : '',
    HARKMCP_GITHUB_URL: commandConfirm.url ? commandConfirm.url.replace(/\/confirm$/, '/github') : '',
    HARKMCP_DISPATCH_URL: commandConfirm.url ? commandConfirm.url.replace(/\/confirm$/, '/dispatch') : '',
    HARKMCP_RELAY_URL: commandConfirm.url ? commandConfirm.url.replace(/\/confirm$/, '/relay') : '',
    HARKMCP_PROTECTED: [app.getPath('userData'), installDirectory()].filter(Boolean).join(path.delimiter) };
}
function whereExe(name, env) {
  if (process.platform !== 'win32') return '';
  try { return pcLinkLib.decodeOutput(require('child_process').execFileSync('where.exe', [name], { env, windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return ''; }
}
let mcpLogTimer = null;
const procs = new Map(); // id -> { child, status, code, log[] , startedAt, readyUrl, readyTimer, unreadyCount, probing }
const tunnelHealCooldown = new Map(); // id -> lastAutoHealAt
function mcpStatus(id) {
  const p = procs.get(id);
  return { status: p?.status || 'stopped', code: p?.code ?? null, startedAt: p?.startedAt || null, logTail: (p?.log || []).slice(-6) };
}
function probeTunnelReady(id) {
  const p = procs.get(id);
  if (!p?.child || p.stopping || !p.readyUrl || p.probing) return;
  p.probing = true;
  const finish = ok => {
    p.probing = false;
    if (!p.child || p.stopping || procs.get(id) !== p) return;
    if (ok) {
      p.unreadyCount = 0;
      if (p.status === 'waiting') { p.status = 'running'; push(); }
      return;
    }
    p.unreadyCount = (p.unreadyCount || 0) + 1;
    if (Date.now() - (p.startedAt || 0) >= 6000 && p.status === 'running') { p.status = 'waiting'; push(); }
    if (p.unreadyCount >= 3 && Date.now() - (tunnelHealCooldown.get(id) || 0) >= 90000) {
      tunnelHealCooldown.set(id, Date.now());
      const m = cfg?.mcp?.find(x => x.id === id);
      log('WARN', `MCP 隧道持续 0 连接（假活），自动重启重连: ${m?.name || id}`);
      mcpLog(id, '[HarkTabs] 检测到隧道持续 0 连接，正在自动重启重连…');
      restartMcpService(id).catch(e => log('WARN', '自动重启隧道失败', e.message));
    }
  };
  try {
    const req = require('http').get(p.readyUrl, { timeout: 2500 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < 4096) body += c; });
      res.on('end', () => finish(pcLinkLib.isTunnelReadyPayload(body, res.statusCode)));
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  } catch { finish(false); }
}
function mcpLog(id, line) {
  const p = procs.get(id); if (!p) return;
  for (const l of String(line).split(/\r?\n/)) {
    if (!l.trim()) continue;
    p.log.push(l.slice(0, 400));
    if (!p.readyUrl) {
      const readyUrl = pcLinkLib.parseTunnelReadyUrl(l);
      if (readyUrl) {
        p.readyUrl = readyUrl;
        setTimeout(() => probeTunnelReady(id), 2000).unref?.();
        p.readyTimer = setInterval(() => probeTunnelReady(id), 15000);
        p.readyTimer.unref?.();
      }
    }
  }
  if (p.log.length > 300) p.log.splice(0, p.log.length - 300);
  if (!mcpLogTimer) mcpLogTimer = setTimeout(() => { mcpLogTimer = null; push(); }, 1000); // 输出很多时也最多每秒刷新一次界面
}
// 电脑 MCP（命令里有 hark_mcp.py）启动前先确认 Python 和 mcp 包（本次运行成功一次后不再检查）
const depsWaiting = new Set();
function mcpStart(id) {
  const m = cfg.mcp.find(x => x.id === id);
  if (!m || !m.cmd || ['running', 'waiting'].includes(procs.get(id)?.status)) return;
  if (pcLinkLib.isServiceEntry(m) && !pcLink.depsReady()) {
    if (depsWaiting.has(id)) return;
    depsWaiting.add(id);
    pcLink.ensureDeps().then(r => {
      depsWaiting.delete(id);
      if (r.ok) return mcpSpawn(id);
      procs.set(id, { status: 'error', code: null, log: [pcLinkLib.redact(r.msg || '缺少 Python 依赖')], startedAt: null }); push();
    }, e => { depsWaiting.delete(id); log('WARN', '检查 Python 依赖失败', e.message); });
    return;
  }
  mcpSpawn(id);
}
function mcpSpawn(id) {
  const m = cfg.mcp.find(x => x.id === id);
  if (!m || !m.cmd || ['running', 'waiting'].includes(procs.get(id)?.status)) return;
  const p = { status: 'running', code: null, log: [], startedAt: Date.now(), readyUrl: '', readyTimer: null, unreadyCount: 0, probing: false };
  procs.set(id, p);
  try {
    if (pcLinkLib.isServiceEntry(m)) {
      mcpAccess.configureEndpoint(accessService(m));
      mcpAccess.setLocalAccess(accessService(m), cfg.pcLink.enabled === true);
    }
    const env = childEnv(); // 重新读注册表里的 PATH：程序启动后才装的 cloudflared 等也能找到
    if (pcLinkLib.isServiceEntry(m)) Object.assign(env, computerToolEnv(m)); // 只给电脑 MCP：确认通道和受保护目录
    p.child = spawn(resolveCommand(m.cmd, { env, where: name => whereExe(name, env) }), { cwd: m.cwd || undefined, shell: true, windowsHide: true, env });
  } catch (err) { p.status = 'error'; mcpLog(id, '启动失败：' + err.message); return; }
  mcpLog(id, `> ${m.cmd}`);
  log('INFO', `MCP 启动 ${m.name}: ${m.cmd}`);
  // 输出按行解码：不是合法 UTF-8 时按 GBK（中文 Windows 的 cmd 报错），不再出现乱码
  for (const stream of [p.child.stdout, p.child.stderr]) {
    if (!stream) continue;
    const dec = pcLinkLib.lineDecoder(t => mcpLog(id, t));
    stream.on('data', d => dec.push(d)); stream.on('end', () => dec.flush());
  }
  p.child.on('error', err => { p.status = 'error'; mcpLog(id, '启动失败：' + err.message); });
  p.child.on('exit', code => { if (p.readyTimer) { clearInterval(p.readyTimer); p.readyTimer = null; } p.status = code === 0 || p.stopping ? 'stopped' : 'error'; p.code = code; p.child = null; mcpLog(id, `进程已退出（${code ?? '被结束'}）`); if (p.status === 'error' && m.port && p.log.some(l => /10048|address already in use|只允许使用一次/i.test(l))) mcpLog(id, `端口 ${m.port} 已被其他进程占用（多半是旧版本没退出的服务）：点「结束旧进程」后再启动`); log(p.status === 'error' ? 'ERROR' : 'INFO', `MCP 退出 ${m.name} code=${code}`, p.status === 'error' ? p.log.slice(-15).join('\n') : ''); });
  push();
}
// sync：退出程序时同步结束整棵进程树（cmd → py → python），避免更新 / 退出后 hark_mcp.py 残留占着端口
function mcpStop(id, sync = false) {
  const p = procs.get(id);
  if (!p?.child) return;
  p.stopping = true;
  if (p.readyTimer) { clearInterval(p.readyTimer); p.readyTimer = null; }
  if (process.platform === 'win32') {
    const args = ['/pid', String(p.child.pid), '/T', '/F'];
    if (sync) { try { require('child_process').execFileSync('taskkill', args, { windowsHide: true, timeout: 5000, stdio: 'ignore' }); } catch {} }
    else execFile('taskkill', args, () => {});
  } else p.child.kill();
}
function mcpStopAll(sync = false) { for (const id of procs.keys()) mcpStop(id, sync); }
// 端口被占用（WinError 10048）：找出占着端口的进程，常见是旧版本没退出的 hark_mcp.py
async function portOwners(port) {
  if (process.platform !== 'win32' || !port) return [];
  const r = await runFile('netstat', ['-ano'], {});
  const pids = portOwnerLib.parseNetstat(pcLinkLib.decodeOutput(r.stdout), port).filter(pid => pid !== process.pid);
  const out = [];
  for (const pid of pids) {
    const q = await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`], {});
    out.push(portOwnerLib.parseProcessJson(pcLinkLib.decodeOutput(q.stdout)) || { pid, name: '', cmd: '' });
  }
  return out;
}
async function freeMcpPort(id) {
  const m = cfg.mcp.find(x => x.id === id);
  if (!m?.port) return { ok: false, msg: '这个服务没有填写本机端口' };
  if (procs.get(id)?.child) return { ok: false, msg: '服务正在由 HarkTabs 运行，请先停止' };
  const owners = await portOwners(m.port);
  if (!owners.length) return { ok: true, msg: `端口 ${m.port} 没有被占用，可以直接启动` };
  const safe = owners.every(portOwnerLib.isHarkMcpProcess);
  const { response } = await askBox({ type: 'warning', buttons: ['结束并启动', '只结束', '取消'], defaultId: safe ? 0 : 2, cancelId: 2, noLink: true,
    message: `端口 ${m.port} 被以下进程占用`,
    detail: owners.map(o => `PID ${o.pid}  ${o.name || '未知程序'}\n${o.cmd || '（读不到命令行）'}`).join('\n\n') + '\n\n' +
      (safe ? '这是之前没有退出的本机 MCP 服务（hark_mcp.py），可以放心结束。' : '注意：这不是 hark_mcp.py，请确认它不是你需要的程序再结束。') });
  if (response === 2) return { ok: false, msg: '已取消' };
  for (const o of owners) await runFile('taskkill', ['/PID', String(o.pid), '/T', '/F'], {});
  await pause(800);
  const left = await portOwners(m.port);
  log('INFO', `MCP 端口 ${m.port}：结束旧进程 ${owners.map(o => `${o.pid}(${o.name})`).join(', ')}${left.length ? '，仍被占用' : ''}`);
  if (left.length) return { ok: false, msg: `端口 ${m.port} 仍被 PID ${left.map(o => o.pid).join('、')} 占用，可能需要以管理员身份结束` };
  if (response === 0) mcpStart(id);
  return { ok: true, msg: `已结束旧进程（PID ${owners.map(o => o.pid).join('、')}）${response === 0 ? '，正在启动' : ''}` };
}

// ---------- 主脑：权限只由本地管理页面修改，MCP 不提供授权工具 ----------
let brainEngine, brainTransport, brainStore, brainServer, brainServerError = '', brainServerSync = Promise.resolve();
let handoffCoordinator, handoffStore, handoffTickQueued = false, handoffPolling = false, handoffPowerId = null;
const handoffWindows = new Map();
const handoffScope = new Map(); // webContents ID -> fixed task window ID
const handoffActive = w => ['running', 'draining', 'summarizing', 'starting'].includes(w.state);
function handoffUsesAccount(id) { return !!handoffStore?.windows.some(w => w.accountId === id && handoffActive(w)); }
function syncHandoffPower() {
  const running = !!handoffStore?.windows.some(w => handoffActive(w) &&
    (w.state !== 'running' || w.projects?.some(p => ['sending', 'running', 'needs_input'].includes(p.state) || p.queue?.length)));
  if (running && handoffPowerId === null) handoffPowerId = powerSaveBlocker.start('prevent-app-suspension');
  if (!running && handoffPowerId !== null) { powerSaveBlocker.stop(handoffPowerId); handoffPowerId = null; }
}
function saveHandoffStore() { handoffStorage.atomicJson(file('handoff.json'), handoffStore); }
function handoffBundleRoot(task) {
  if (!task.workspaceRoot) return file('handoffs');
  if (!path.isAbsolute(task.workspaceRoot) || !fs.statSync(task.workspaceRoot).isDirectory()) throw Error('请填写已存在的绝对工作目录');
  return path.join(task.workspaceRoot, '.harktabs', 'handoffs');
}
function handoffView() {
  if (!handoffCoordinator) return { groups: [], windows: [], accounts: [] };
  return { groups: handoffStore.groups, windows: handoffStore.windows,
    accounts: cfg.accounts.map(a => ({ id: a.id, name: a.name, flag: a.flag,
      ...brainTransport.status(a.id), quota: data.quota[a.id] || null,
      conversations: Object.keys(brainStore.transport.conversationTemplates[a.id] || {}).map(id => ({ id })) })) };
}
function scheduleHandoffTick() {
  if (!handoffCoordinator || handoffTickQueued) return;
  handoffTickQueued = true;
  setImmediate(() => {
    handoffTickQueued = false;
    Promise.resolve(handoffCoordinator.tick()).catch(e => log('WARN', '交接调度：' + e.message));
  });
}
async function pollHandoffQuota() {
  if (!handoffCoordinator || handoffPolling || !handoffStore.windows.some(w => handoffActive(w) || w.state === 'blocked')) return;
  handoffPolling = true;
  try {
    const groupIds = new Set(handoffStore.windows.filter(w => handoffActive(w) || w.state === 'blocked').map(w => w.groupId));
    const ids = [...new Set(handoffStore.groups.filter(g => groupIds.has(g.id) && g.enabled !== false).flatMap(g => g.memberIds))]
      .filter(id => cfg.accounts.some(a => a.id === id && !a.flag));
    await Promise.allSettled(ids.map(async id => { await brainTransport.restoreSession(id); await refreshQuota(id); }));
    scheduleHandoffTick();
  } finally { handoffPolling = false; }
}
function captureHandoffNavigation(id, event) {
  if (!brainStore || event.request.method !== 'POST' || !event.request.postData) return;
  try {
    const request = new URL(event.request.url);
    if (request.origin !== new URL(cfg.startUrl).origin || request.pathname !== '/api/messages/send') return;
    const body = JSON.parse(event.request.postData), conv = body.conversationId || body.conversation_id;
    if (typeof conv !== 'string' || !conv || conv.length > 200) return;
    const document = new URL(event.documentURL);
    if (document.origin !== request.origin || document.username || document.password) return;
    // Remember only a real, observed navigation whose path/query identifies this conversation.
    const matches = document.pathname.split('/').some(part => decodeURIComponent(part) === conv) ||
      [...document.searchParams].some(([key, value]) => /^(conversationId|conversation_id|threadId|id)$/.test(key) && value === conv);
    if (!matches || [...document.searchParams.keys()].some(key => /token|secret|password|code/i.test(key))) return;
    ((brainStore.transport.conversationUrls ||= {})[id] ||= {})[conv] = document.href;
    (brainStore.transport.conversationNavigation ||= {})[id] = { url: document.href, conversationId: conv };
    saveBrainStore();
  } catch {}
}
function handoffNativeUrl(accountId, conversationId) {
  if (!conversationId) return null;
  const exact = brainStore.transport.conversationUrls?.[accountId]?.[conversationId];
  if (exact) return exact;
  const observed = brainStore.transport.conversationNavigation?.[accountId];
  if (!observed) return null;
  try {
    const url = new URL(observed.url);
    if (url.origin !== new URL(cfg.startUrl).origin) return null;
    let rebound = false;
    url.pathname = url.pathname.split('/').map(part => {
      if (decodeURIComponent(part) !== observed.conversationId) return part;
      rebound = true; return encodeURIComponent(conversationId);
    }).join('/');
    for (const [key, value] of url.searchParams) if (value === observed.conversationId && /^(conversationId|conversation_id|threadId|id)$/.test(key)) {
      url.searchParams.set(key, conversationId); rebound = true;
    }
    return rebound ? url.href : null;
  } catch { return null; }
}
function isLocalPageUrl(rawUrl, fileName) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'file:') return false;
    const got = path.resolve(require('node:url').fileURLToPath(u));
    const want = path.resolve(__dirname, fileName);
    return process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
  } catch { return false; }
}
function requireHandoffAdmin(e, request) {
  const isMainPage = pages.handoff?.webContents === e.sender;
  const scopedId = handoffScope.get(e.sender.id);
  if (e.senderFrame !== e.sender.mainFrame || (!isMainPage && !scopedId) ||
      !isLocalPageUrl(e.sender.getURL(), 'handoff.html')) throw Error('请在交接组窗口执行此操作');
  if (scopedId && (!request.windowId || request.windowId !== scopedId)) throw Error('此窗口只能管理自己的任务，请返回交接组总览');
}
function openHandoffWindow(id) {
  const task = handoffStore.windows.find(w => w.id === id);
  if (!task) throw Error('任务窗口不存在');
  const existing = handoffWindows.get(id);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return; }
  const taskWindow = new BrowserWindow({ width: 1120, height: 820, minWidth: 700, minHeight: 520,
    title: task.title + ' · 交接组', icon: path.join(__dirname, 'icon.png'), backgroundColor: themeVars(themeId()).bg,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false } });
  const contentsId = taskWindow.webContents.id;
  handoffWindows.set(id, taskWindow); handoffScope.set(contentsId, id);
  taskWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  taskWindow.webContents.on('will-navigate', event => event.preventDefault());
  taskWindow.webContents.on('did-finish-load', () => { taskWindow.webContents.setZoomFactor(cfg.uiScale); push(); });
  taskWindow.on('closed', () => { handoffWindows.delete(id); handoffScope.delete(contentsId); });
  taskWindow.loadFile(path.join(__dirname, 'handoff.html'), { query: { windowId: id } });
}
// 本地统筹中心页（hub.html）：只读看板 + 打开调控库文件夹。只认 hub 页发来的请求
ipcMain.handle('hub', async (e, p) => {
  if (e.senderFrame !== e.sender.mainFrame || pages.hub?.webContents !== e.sender || !e.sender.getURL().startsWith('file:')) return { ok: false, msg: '请在本地统筹中心页面操作' };
  try {
    const h = hub();
    if (p?.action === 'open-folder') { h.store.config(); const err = await shell.openPath(h.store.root); return { ok: !err, msg: err || '' }; }
    const config = h.store.config();
    const valid = (keyId, keyFp) => cfg.mcp.filter(m => pcLinkLib.isServiceEntry(m)).some(m => { const g = hubGrant({ service: m.id, keyId }); return g.enabled && g.role === 'hub' && g.keyFp === keyFp; });
    const board = h.store.board(valid);
    const claude = config.executors?.claude || {};
    return { ok: true, board, pump: { enabled: config.pump?.enabled !== false, intervalSec: config.pump?.intervalSec || 30, scriptFound: !!config.pump?.script && fs.existsSync(config.pump.script), running: h.pump.running, last: h.pump.last ? { code: h.pump.last.code, at: h.pump.last.at } : null },
      repos: Object.entries(config.repos || {}).map(([name, r]) => ({ name, main: r.main, worktrees: r.worktrees })),
      claude: { enabled: !!claude.enabled, implemented: true, host: claude.host || '（从 vm-ssh-info.txt 读取）', user: claude.user || '', proxyEnv: claude.proxyEnv || '', egress: h.runner.egressBoard() },
      quota: { defaultThresholdPct: config.quota?.defaultThresholdPct, safetyMarginPct: config.quota?.safetyMarginPct, autoResume: config.quota?.autoResume !== false, ...h.runner.quotaBoard() },
      work: h.work.last };
  } catch (error) { return { ok: false, msg: error.message }; }
});
ipcMain.handle('handoff', async (e, request) => {
  try {
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw Error('交接操作无效');
    requireHandoffAdmin(e, request);
    const p = request, findWindow = () => {
      const task = handoffStore.windows.find(w => w.id === p.windowId);
      if (!task) throw Error('任务窗口不存在');
      return task;
    };
    switch (p.action) {
      case 'group-save': { const group = handoffCoordinator.upsertGroup(p); return { ok: true, id: group.id }; }
      case 'group-delete': handoffCoordinator.removeGroup(p.id); return { ok: true };
      case 'window-create': {
        if (p.workspaceRoot) handoffBundleRoot(p);
        const created = handoffCoordinator.createWindow(p);
        const task = handoffStore.windows.find(w => w.id === created.id);
        if (!task.projects.length) handoffCoordinator.addProject(task.id, { title: '主项目' });
        pollHandoffQuota().catch(() => {});
        return { ok: true, id: task.id, windowId: task.id, projectId: task.projects[0]?.id };
      }
      case 'project-add': {
        const task = findWindow();
        if (p.conversationId && !brainStore.transport.conversationTemplates[task.accountId]?.[p.conversationId]) throw Error('请先在这个账号打开目标会话并正常发送一条消息，再绑定');
        const created = handoffCoordinator.addProject(task.id, p);
        const project = task.projects.find(project => project.id === created.id);
        if (p.conversationId) {
          try {
            const snapshot = await brainTransport.inspectConversation(task.accountId, p.conversationId, { signal: AbortSignal.timeout(10000) });
            if (!project.messages.length) project.messages.push(...handoffStorage.historyMessages(snapshot.history));
            saveHandoffStore(); push();
          } catch { return { ok: true, id: project.id, projectId: project.id, msg: '已绑定项目；暂时未能读取原会话历史，请在原生 Hark 中检查连接' }; }
        }
        return { ok: true, id: project.id, projectId: project.id };
      }
      case 'send': { findWindow(); const message = handoffCoordinator.send(p.windowId, p.projectId, p.text); return { ok: true, id: message?.id }; }
      case 'handoff': findWindow(); handoffCoordinator.requestHandoff(p.windowId); return { ok: true };
      case 'pause': findWindow(); handoffCoordinator.pause(p.windowId); return { ok: true };
      case 'resume': findWindow(); handoffCoordinator.resume(p.windowId); scheduleHandoffTick(); return { ok: true };
      case 'window-open': findWindow(); openHandoffWindow(p.windowId); return { ok: true };
      case 'native-open': {
        const task = findWindow(), project = task.projects.find(project => project.id === p.projectId);
        if (!project) throw Error('项目不存在');
        const accountId = task.accountId;
        if (!cfg.accounts.some(a => a.id === accountId)) throw Error('执行账号不存在');
        const url = handoffNativeUrl(accountId, project.conversationId);
        if (url && new URL(url).origin === new URL(cfg.startUrl).origin) openLinkIn(accountId, url);
        else show(accountId);
        if (win.isMinimized()) win.restore(); win.show(); win.focus();
        return { ok: true, msg: url ? '已打开原生项目会话' : '已打开执行账号，请在 Hark 中选择对应项目会话' };
      }
      case 'bundle-open': {
        const task = findWindow(), latest = task.handoffs?.at(-1);
        const target = task.bundlePath || latest?.path || latest?.bundlePath;
        const root = handoffBundleRoot(task);
        if (!target) throw Error('尚未生成交接资料');
        const safe = handoffStorage.containedPath(root, path.relative(root, target));
        if (!fs.existsSync(safe)) throw Error('交接资料目录不存在');
        const error = await shell.openPath(safe);
        if (error) throw Error('无法打开交接资料目录');
        return { ok: true };
      }
      default: throw Error('不支持的交接操作');
    }
  } catch (error) { return { ok: false, msg: error.message || '交接操作失败' }; }
});
let localCoordinator, modelClient, modelSecrets = {};
const keyFor = id => {
  if (!modelSecrets[id] || !safeStorage.isEncryptionAvailable()) return '';
  try { return safeStorage.decryptString(Buffer.from(modelSecrets[id], 'base64')); } catch { return ''; }
};
function localView() {
  if (!localCoordinator) return null;
  return { profiles: (cfg.modelProfiles || []).map(p => ({ ...p, keySet: !!modelSecrets[p.id] })),
    preferences: cfg.coordinationDefaults || {},
    runs: brainStore.localRuns.slice(-20).reverse(), encryptionAvailable: safeStorage.isEncryptionAvailable(),
    masters: cfg.accounts.filter(a => brainPolicy.isMaster(cfg, a)).map(a => ({ id:a.id,
      conversations: Object.keys(brainStore.transport.conversationTemplates[a.id] || {}),
      sourceUncertain: !!brainStore.transport.sourceUncertain[a.id],
      targets: cfg.accounts.filter(t => brainPolicy.canCall(cfg,a.id,t.id)).map(t => t.id) })) };
}
function requireLocalAdmin(e) {
  if (e.senderFrame !== e.sender.mainFrame || ![pages.local?.webContents,pages.dispatch?.webContents].includes(e.sender) || !e.sender.getURL().startsWith('file:')) throw Error('请在本地调度页面执行此操作');
}
ipcMain.handle('local-profile-save', (e, p) => {
  requireLocalAdmin(e);
  try {
    const next = modelProfile(p), previous = (cfg.modelProfiles || []).find(x => x.id === next.id);
    if (p.apiKey !== undefined && (typeof p.apiKey !== 'string' || p.apiKey.length > 8000)) throw Error('密钥格式无效');
    if (previous && new URL(previous.baseUrl).origin !== new URL(next.baseUrl).origin && !p.apiKey) throw Error('更换接口域名时请重新填写密钥，避免将旧密钥发到其他平台');
    if (p.apiKey) {
      if (!safeStorage.isEncryptionAvailable()) throw Error('系统凭据加密不可用，未保存密钥');
      modelSecrets[next.id] = safeStorage.encryptString(p.apiKey).toString('base64');
      writeJSON('model-secrets.json', modelSecrets);
    }
    cfg.modelProfiles = [...(cfg.modelProfiles || []).filter(x => x.id !== next.id), next]; saveCfg(); push();
    return { ok:true, id:next.id };
  } catch(err) { return {ok:false,msg:err.message}; }
});
ipcMain.handle('local-profile-delete', (e, id) => {
  requireLocalAdmin(e);
  for (const r of brainStore.localRuns.filter(r => r.profileId === id)) localCoordinator.stop(r.id);
  cfg.modelProfiles = (cfg.modelProfiles || []).filter(p => p.id !== id); delete modelSecrets[id];
  writeJSON('model-secrets.json', modelSecrets); saveCfg(); push(); return {ok:true};
});
ipcMain.handle('local-profile-test', async (e, id) => {
  requireLocalAdmin(e);
  try {
    const p = (cfg.modelProfiles || []).find(p => p.id === id), key = keyFor(id);
    if (!p || !key) throw Error('请先保存配置和密钥');
    const r = await modelClient.generate({...p,retries:0,maxOutputTokens:128},key,{system:'This is an API connectivity test. Reply OK only.',text:'OK'});
    return {ok:true,msg:'连接成功（这是一次真实模型请求）',usage:r.usage};
  } catch(err) { return {ok:false,msg:err.message}; }
});
ipcMain.handle('local-start', (e, p) => {
  requireLocalAdmin(e);
  try { return {ok:true,...localCoordinator.start(p)}; } catch(err) { return {ok:false,msg:err.message}; }
});
ipcMain.handle('local-preferences', (e, p) => {
  requireLocalAdmin(e);
  if (!p || typeof p !== 'object' || !Array.isArray(p.allowedIds)) return {ok:false,msg:'请选择允许使用的账号'};
  if (!cfg.modelProfiles?.some(m=>m.id===p.profileId)) return {ok:false,msg:'请先保存并选择一个调度模型'};
  if (!p.masterId || !p.conversationId || !p.allowedIds.length) return {ok:false,msg:'请选择主脑、会话和允许参与的账号'};
  for (const [k,lo,hi] of [['maxTasks',1,30],['maxModelCalls',1,20],['maxRounds',1,10]])
    if (!Number.isInteger(p[k]) || p[k]<lo || p[k]>hi) return {ok:false,msg:'请检查任务和调用次数的限制'};
  cfg.coordinationDefaults = Object.fromEntries(['profileId','masterId','conversationId','allowedIds','maxTasks','maxModelCalls','maxRounds'].map(k=>[k,p[k]]));
  saveCfg(); push(); return {ok:true,msg:'调控设置已保存，返回对话即可开始'};
});
ipcMain.handle('local-stop', (e, id) => { requireLocalAdmin(e); localCoordinator.stop(id); return {ok:true}; });
ipcMain.handle('local-release-source', (e, id) => {
  requireLocalAdmin(e);
  if ([...localCoordinator.controllers.keys()].some(key => brainStore.localRuns.find(r => r.id === key)?.masterId === id)) return {ok:false,msg:'该主脑仍在调度中'};
  brainStore.transport.sourceUncertain[id] = false; saveBrainStore(); brainEngine.drain(); push(); return {ok:true};
});
function saveBrainStore() {
  const pending = file('brain.json.tmp');
  fs.writeFileSync(pending, JSON.stringify(brainStore, null, 2));
  try { fs.renameSync(pending, file('brain.json')); }
  catch (err) {
    // Redirected/encrypted Windows profiles can reject same-directory renames as EXDEV.
    // Retain the previous complete record so startup can recover an interrupted copy.
    if (err.code !== 'EXDEV') throw err;
    const target = file('brain.json');
    if (fs.existsSync(target)) fs.copyFileSync(target, file('brain.json.bak'));
    fs.copyFileSync(pending, target);
    fs.unlinkSync(pending);
  }
}
function forgetBrainAccount(id) {
  if (!brainEngine) return;
  for (const c of brainStore.connections.filter(c => c.accountId === id)) c.revoked = true;
  for (const key of ['templates','replyEndpoints','createTemplates','conversations','conversationTemplates','sourceUncertain','stopTemplates','conversationUncertain','conversationProjects','statusEndpoints','conversationUrls','conversationNavigation','completedTurns','taskOrigins']) if (brainStore.transport[key]) delete brainStore.transport[key][id];
  for (const key of pendingTaskOrigins.keys()) if (key.startsWith(id + '\0')) pendingTaskOrigins.delete(key);
  for (const key of acceptedNativeTaskRequests) if (key.startsWith(id + '\0')) acceptedNativeTaskRequests.delete(key);
  brainTransport.headers.delete(id);
  scheduleHandoffTick();
}
function brainView() {
  if (!brainEngine) return null;
  const gateways = cfg.mcp.filter(pcLinkLib.isServiceEntry).map(m => mcpAccess.describe(accessService(m)));
  const managed = new Set(gateways.flatMap(m => m.keys.map(k => k.connectionId).filter(Boolean)));
  return { ...cfg.brain, listening: !!brainServer?.listening, serverError: brainServerError,
    gatewayUrls: gateways
      .filter(m => m.installed && m.keys.some(k => k.enabled && k.collaborationEnabled)).map(m => m.publicUrl.replace(/\/mcp\/?$/, '') + '/collaboration/mcp'),
    accounts: cfg.accounts.map(a => ({ id: a.id, ...brainTransport.status(a.id), conversationId: brainStore.transport.conversations[a.id] || '' })),
    connections: brainStore.connections.filter(c => !c.revoked).map(({ tokenHash, ...c }) => c),
    legacyConnections: brainStore.connections.filter(c => !c.revoked && !managed.has(c.id)).map(({ tokenHash, ...c }) => c),
    jobs: brainStore.jobs.slice(-100).reverse() };
}
function requireBrainAdmin(e) {
  if (e.senderFrame !== e.sender.mainFrame || !['brain', 'dashboard', 'mcp', 'mcp-collaboration'].some(p => pages[p]?.webContents === e.sender) ||
    !e.sender.getURL().startsWith('file:')) throw Error('请在 MCP 服务或账号总览修改协作设置');
}
function syncBrainServer() {
  brainServerSync = brainServerSync.then(updateBrainServer, updateBrainServer);
  return brainServerSync;
}
async function updateBrainServer() {
  if (brainServer && (!cfg.brain.enabled || brainServer.address()?.port !== cfg.brain.port)) {
    const old = brainServer; brainServer = null; old.close(); old.closeAllConnections();
  }
  if (!cfg.brain.enabled || brainServer) return;
  try {
    const created = await createMcpServer({ engine: brainEngine, publicUrl: () => cfg.brain.publicUrl, port: cfg.brain.port });
    if (!cfg.brain.enabled) { created.close(); return; }
    brainServer = created; brainServerError = '';
    created.on('error', e => { brainServerError = e.message; push(); });
  } catch (e) { brainServerError = e.message; }
  push();
}
ipcMain.handle('brain-group', (e, patch) => {
  requireBrainAdmin(e);
  try {
    const group = brainPolicy.updateGroup(cfg, patch); saveCfg(); brainEngine.reconcile(); localCoordinator?.reconcile(); push();
    return { ok: true, group };
  } catch (err) { return { ok: false, msg: err.message }; }
});
ipcMain.handle('brain-settings', async (e, patch) => {
  requireBrainAdmin(e);
  try {
    if (!patch || typeof patch !== 'object') throw Error('设置无效');
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw Error('启用状态无效');
    if (patch.port !== undefined && (!Number.isInteger(patch.port) || patch.port < 1024 || patch.port > 65535)) throw Error('端口须为 1024–65535 的整数');
    for (const [key,min,max] of [['timeoutMin',1,240],['reservePct',0,90]])
      if (patch[key] !== undefined && (!Number.isFinite(patch[key]) || patch[key] < min || patch[key] > max)) throw Error('等待时限或额度保留数值无效');
    if (patch.publicUrl !== undefined && typeof patch.publicUrl !== 'string') throw Error('公网地址无效');
    if (patch.publicUrl) {
      const u = new URL(patch.publicUrl);
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !['/', '/mcp'].includes(u.pathname)) throw Error('公网地址须为 HTTPS 域名或 /mcp 地址，不带凭据或参数');
    }
    const allowed = ['enabled', 'timeoutMin', 'reservePct', 'port', 'publicUrl'];
    cfg.brain = { ...cfg.brain, ...Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k))) };
    brainPolicy.normalize(cfg); saveCfg(); brainEngine.reconcile(); localCoordinator?.reconcile(); await syncBrainServer(); push();
    return { ok: true };
  } catch (err) { return { ok: false, msg: err.message }; }
});
ipcMain.handle('brain-connect', (e, p) => {
  requireBrainAdmin(e);
  try { return { ok: true, ...brainEngine.createConnection(p?.accountId, p?.conversationId) }; }
  catch (err) { return { ok: false, msg: err.message }; }
});
ipcMain.handle('brain-revoke', (e, id) => {
  requireBrainAdmin(e); brainEngine.revoke(id); brainEngine.reconcile(); localCoordinator?.reconcile(); push(); return { ok: true };
});
ipcMain.handle('brain-release', (e, id) => {
  requireBrainAdmin(e);
  const job = brainStore.jobs.find(j => j.id === id);
  if (!job || brainActive(job)) return { ok: false, msg: '执行中的任务不能释放占用' };
  job.remoteUncertain = false; brainEngine.persist(); brainEngine.drain(); return { ok: true };
});

// ---------- 手机同步（v0.14 草案）：内置 HTTP 服务，手机扫码配对后拉取账号列表 ----------
// 只发：账号（名称、头像、标记、常驻、分组、身份哈希）+ 分组，可选设置（去掉本地连接）。不发令牌、MCP 密钥、邮箱、注册模板、协作组、额度。
// 登录状态（Hark 的 Cookie）只有开了「同步登录状态」才从单独的接口发，并且端到端加密（见 phone-sync.js）。
// 配对密钥存在 %APPDATA%\HarkTabs\phone-sync.json（能用 Windows 加密就加密），不进 config.json、不进备份、不写日志。
let phoneServer = null, phoneSyncError = '', phoneLast = null, phoneSecretCache = '', phoneSecretTemp = '';
function phoneSecret(regen) {
  if (!regen && phoneSecretCache) return phoneSecretCache;
  const available = safeStorage.isEncryptionAvailable();
  const io = { available, decrypt: b => safeStorage.decryptString(Buffer.from(b, 'base64')), encrypt: k => safeStorage.encryptString(k).toString('base64') };
  // 重新生成：只有用户在 MCP 服务页点「重新生成密钥」才走这里；平时一直用 phone-sync.json 里的同一个密钥，重启不变
  const stored = regen ? {} : readJSON('phone-sync.json', {});
  const r = phoneSyncLib.loadSecret(stored, io);
  if (r.temp) { if (!phoneSecretTemp) log('WARN', '手机同步：' + r.warn); return (phoneSecretTemp ||= r.key); } // 下次调用再试着读已保存的密钥
  phoneSecretTemp = '';
  if (r.write) writeJSON('phone-sync.json', r.write);
  if (r.warn) log('WARN', '手机同步：' + r.warn);
  else if (regen) log('INFO', '手机同步：已重新生成配对密钥（旧手机需要重新扫码）');
  else if (!stored.enc && !stored.plain) log('INFO', '手机同步：已生成配对密钥');
  return (phoneSecretCache = r.key);
}
// 账号身份：用这个账号自己的分区查 /api/auth/get-session，取用户 ID / 邮箱，只在内存里缓存 10 分钟；发给手机的只有 HMAC 哈希。
// 手机用它把电脑的账号对上手机上已登录的同一个 Hark 账号（两边账号 ID 不一样也能对上），不用重新登录。
const phoneWho = new Map(); // id -> { at, ident }
async function harkIdentityOf(id) {
  const c = phoneWho.get(id);
  if (c && Date.now() - c.at < (c.ident ? 10 * 60000 : 60000)) return c.ident;
  let ident = null;
  try {
    const ses = session.fromPartition('persist:' + id);
    const ck = await ses.cookies.get({ url: harkOrigin() }).catch(() => []);
    if (ck.length) {
      const r = await withTimeout(ses.fetch(harkOrigin() + '/api/auth/get-session', { cache: 'no-store', credentials: 'include', headers: { accept: 'application/json' } }), 8000);
      if (r && r.ok) ident = phoneSyncLib.harkIdentity(await r.json().catch(() => null));
    }
  } catch {}
  phoneWho.set(id, { at: Date.now(), ident });
  return ident;
}
async function phoneSyncPayload() {
  const root = { app: 'HarkTabs', format: 1, version: 'pc-' + VERSION, platform: 'pc', exportedAt: Date.now(), sync: true,
    parts: cfg.phoneSync.includeSettings ? ['accounts', 'settings'] : ['accounts'], logins: cfg.phoneSync.syncLogins === true };
  const secret = phoneSecret();
  root.accounts = await Promise.all(cfg.accounts.map(async a => {
    const o = accountBackupJson(a);
    const who = phoneSyncLib.identityHashes(secret, await harkIdentityOf(a.id));
    if (who.length) o.who = who;
    return o;
  }));
  root.groups = accountGroups.exportGroups(cfg);
  if (cfg.phoneSync.includeSettings) { const st = settingsJson(); delete st.pcLink; root.settings = st; }
  root.lan = phoneSyncLib.lanUrls(cfg.phoneSync.port); // 电脑现在的局域网地址：电脑换了 IP 时，手机能自己更新（不用重新扫码）
  return root;
}
// 登录状态（只有开了「同步登录状态」才发）：每个账号分区里 Hark 域名下的全部 Cookie（含 HttpOnly），整包加密。
// Hark 的登录靠 Cookie（better-auth 的会话 Cookie；电脑版自己查额度、任务状态也只带分区 Cookie），localStorage 不导出。
async function phoneLoginsPayload(secret) {
  if (cfg.phoneSync.syncLogins !== true) return null;
  const domains = [...new Set([hostOf(cfg.startUrl).replace(/^www\./, ''), 'hark.com'].filter(Boolean))];
  const accounts = [];
  for (const a of cfg.accounts) {
    const list = await session.fromPartition('persist:' + a.id).cookies.get({}).catch(() => []);
    const cookies = phoneSyncLib.exportCookies(list, domains);
    if (!cookies.length) continue;
    accounts.push({ id: a.id, who: phoneSyncLib.identityHashes(secret, await harkIdentityOf(a.id)), at: Date.now(), cookies });
  }
  const env = phoneSyncLib.encryptLogins(secret, { app: 'HarkTabs', kind: 'logins', exportedAt: Date.now(), domains, accounts });
  env.count = accounts.length;
  return env;
}
function phoneSyncView() {
  const c = cfg.phoneSync || phoneSyncLib.DEFAULTS;
  return { running: !!phoneServer?.listening, port: c.port, auto: c.auto, remoteUrl: c.remoteUrl, includeSettings: c.includeSettings, syncLogins: c.syncLogins === true,
    approvals: c.approvals !== false, codex: c.codex === true, codexMode: c.codexMode === 'full' ? 'full' : 'approve',
    antigravity: c.antigravity === true, agyMode: c.agyMode === 'full' ? 'full' : 'approve',
    zcode: c.zcode === true, zcodeMode: c.zcodeMode === 'full' ? 'full' : 'approve', zcodeDir: c.zcodeDir || '', lanIp: c.lanIp, error: phoneSyncError, last: phoneLast };
}
function startPhoneSync() {
  if (phoneServer) return Promise.resolve(true);
  phoneSecret();
  const srv = phoneSyncLib.createSyncServer({ getSecret: () => phoneSecret(), buildPayload: phoneSyncPayload, buildLogins: phoneLoginsPayload, log,
    approvals: () => cfg.phoneSync.approvals !== false ? approvalHub : null, // 批准卡片也发到手机（默认开）
    codex: codexBridgeOf, // 手机远控 Codex（默认关，关着 403）
    agy: agyBridgeOf, // 手机远控 Antigravity（默认关，关着 403）
    zcode: zcodeBridgeOf, // 手机远控 ZCode（默认关，关着 403）
    preview: () => (cfg.pcLink?.enabled || cfg.phoneSync?.codex || cfg.phoneSync?.antigravity || cfg.phoneSync?.zcode) ? previewBridge : null,
    onLogins: info => log('INFO', `手机同步：已发送 ${info.accounts} 个账号的登录状态（加密） 来源=${info.via}`),
    onSync: info => { phoneLast = { at: info.at, via: info.via, accounts: info.accounts }; log('INFO', `手机同步：已发送 ${info.accounts} 个账号 来源=${info.via}`); push(); } });
  phoneServer = srv; phoneSyncError = '';
  return new Promise(resolve => {
    srv.once('error', e => {
      phoneSyncError = e.code === 'EADDRINUSE' ? `端口 ${cfg.phoneSync.port} 已被占用，换一个端口再试` : e.message;
      log('WARN', '手机同步：启动失败', e.message);
      if (phoneServer === srv) phoneServer = null;
      push(); resolve(false);
    });
    srv.listen(cfg.phoneSync.port, '0.0.0.0', () => { log('INFO', `手机同步：已启动 端口=${cfg.phoneSync.port}`); push(); resolve(true); });
  });
}
function stopPhoneSync(quiet) {
  const srv = phoneServer; phoneServer = null;
  if (srv) { try { srv.close(); srv.closeAllConnections?.(); } catch {} if (!quiet) log('INFO', '手机同步：已停止'); }
  if (!quiet) push();
}
ipcMain.handle('phone-sync', async (e, p) => {
  if (e.senderFrame !== e.sender.mainFrame || pages.mcp?.webContents !== e.sender || !e.sender.getURL().startsWith('file:')) throw Error('请在 MCP 服务页面管理手机同步');
  try {
    const op = p?.op;
    if (op === 'start') { const ok = await startPhoneSync(); if (!ok) return { ok: false, msg: phoneSyncError || '启动失败' }; }
    else if (op === 'stop') { stopPhoneSync(); stopCodexBridge(); stopAgyBridge(); stopZcodeBridge(); }
    else if (op === 'regen') { phoneSecretCache = ''; phoneSecret(true); phoneWho.clear(); }
    else if (op === 'set') {
      const c = { ...cfg.phoneSync };
      if (p.port !== undefined) { const n = Number(p.port); if (!Number.isInteger(n) || n < 1024 || n > 65535) throw Error('端口须为 1024–65535 的整数'); c.port = n; }
      if (p.remoteUrl !== undefined) c.remoteUrl = phoneSyncLib.cleanRemote(p.remoteUrl);
      if (p.auto !== undefined) c.auto = p.auto === true;
      if (p.includeSettings !== undefined) c.includeSettings = p.includeSettings === true;
      if (p.syncLogins !== undefined) c.syncLogins = p.syncLogins === true;
      if (p.approvals !== undefined) c.approvals = p.approvals === true;
      if (p.codex !== undefined) c.codex = p.codex === true;
      if (p.codexMode !== undefined) c.codexMode = p.codexMode === 'full' ? 'full' : 'approve';
      if (p.antigravity !== undefined) c.antigravity = p.antigravity === true;
      if (p.agyMode !== undefined) c.agyMode = p.agyMode === 'full' ? 'full' : 'approve';
      if (p.zcode !== undefined) c.zcode = p.zcode === true;
      if (p.zcodeMode !== undefined) c.zcodeMode = p.zcodeMode === 'full' ? 'full' : 'approve';
      if (p.zcodeDir !== undefined) c.zcodeDir = String(p.zcodeDir || '');
      if (p.lanIp !== undefined) c.lanIp = String(p.lanIp || '');
      const portChanged = c.port !== cfg.phoneSync.port;
      cfg.phoneSync = phoneSyncLib.normalizeConfig(c); saveCfg();
      // 电脑本地 agent 页还在用的桥不关（只是手机不能再连）
      if (!cfg.phoneSync.codex && !localAgents.inUse('codex')) stopCodexBridge();
      if (!cfg.phoneSync.antigravity && !localAgents.inUse('agy')) stopAgyBridge();
      if ((!cfg.phoneSync.zcode && !localAgents.inUse('zcode')) || p.zcodeDir !== undefined) stopZcodeBridge(); // 改了安装目录：下次请求时用新目录重启
      if (p.zcode !== undefined || p.zcodeMode !== undefined) log('INFO', `手机远控 ZCode：${cfg.phoneSync.zcode ? '已允许' : '已关闭'}，手机默认权限=${cfg.phoneSync.zcodeMode === 'full' ? '完全访问' : '批准授权'}`);
      if (p.antigravity !== undefined || p.agyMode !== undefined) log('INFO', `手机远控 Antigravity：${cfg.phoneSync.antigravity ? '已允许' : '已关闭'}，手机默认权限=${cfg.phoneSync.agyMode === 'full' ? '完全访问' : '批准授权'}`);
      if (p.codex !== undefined || p.codexMode !== undefined) log('INFO', `手机远控 Codex：${cfg.phoneSync.codex ? '已允许' : '已关闭'}，手机默认权限=${cfg.phoneSync.codexMode === 'full' ? '完全访问' : '批准授权'}`);
      if (portChanged && phoneServer) { stopPhoneSync(true); await startPhoneSync(); }
      push();
    }
    // 'get'（以及上面每个操作之后）：返回配对信息。密钥只在这里给 MCP 服务页面，不进 state 广播
    const c = cfg.phoneSync, ips = phoneSyncLib.lanAddresses();
    const lanIp = ips.some(x => x.ip === c.lanIp) ? c.lanIp : (ips[0]?.ip || '');
    // 记住二维码里用的局域网 IP：下次启动网卡顺序变了也优先用同一个（IP 本身变了才换）
    if (lanIp && lanIp !== c.lanIp) { cfg.phoneSync = phoneSyncLib.normalizeConfig({ ...c, lanIp }); saveCfg(); }
    const link = phoneSyncLib.pairLink({ lanIp, port: c.port, remoteUrl: c.remoteUrl, secret: phoneSecret() });
    return { ok: true, view: phoneSyncView(), ips, lanIp, link, qr: phoneSyncLib.qrDataUrl(link) };
  } catch (err) { return { ok: false, msg: err.message }; }
});

// ---------- 账号分组 ----------
// cfg.groups = [{ id, name, collapsed, pinned, order }]，账号上记 groupId（没有 = 未分组）。
// cfg.accounts 始终按侧边栏显示顺序排好：置顶的组 → 其他组（按 order）→ 未分组，所以 Ctrl+数字、Ctrl+Tab 和侧边栏一致。
const sortedGroups = () => accountGroups.sortGroups(cfg.groups);
function normalizeGroups() {
  if (cfg.brain?.schemaVersion !== 3) brainPolicy.normalize(cfg);
  accountGroups.normalize(cfg);
}
const groupOf = id => (cfg.groups || []).find(g => g.id === id);
function newGroupId() { let id; do id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); while (groupOf(id)); return id; }
function createGroup(name, accountId) {
  const id = newGroupId();
  let n = cfg.groups.length + 1; while (cfg.groups.some(g => g.name === '新分组 ' + n)) n++;
  const nm = typeof name === 'string' && name.trim() ? name.trim().slice(0, 20) : '新分组 ' + n;
  cfg.groups.push({ id, name: nm, collapsed: false, pinned: false, order: cfg.groups.length ? Math.max(...cfg.groups.filter(g => !g.pinned).map(g => g.order), -1) + 0.5 : 0 });
  if (accountId) setAccountGroup(accountId, id, true);
  normalizeGroups();
  log('INFO', `新建分组 ${id}`); saveCfg(); push();
  return id;
}
// 改账号所在的组；quiet = 由调用方保存
function setAccountGroup(accountId, groupId, quiet) {
  const a = cfg.accounts.find(x => x.id === accountId); if (!a) return false;
  if (groupId && groupOf(groupId)) { a.groupId = groupId; const g = groupOf(groupId); if (g.collapsed && accountId === current) g.collapsed = false; }
  else delete a.groupId;
  if (!quiet) { normalizeGroups(); saveCfg(); push(); }
  return true;
}
function expandGroupOf(accountId) {
  const g = groupOf(cfg.accounts.find(a => a.id === accountId)?.groupId);
  if (g && g.collapsed) { g.collapsed = false; saveCfg(); }
}
async function deleteGroup(id, confirmed) {
  const g = groupOf(id); if (!g) return false;
  const n = cfg.accounts.filter(a => a.groupId === id).length;
  if (!confirmed) {
    const { response } = await askBox({ type: 'warning', buttons: ['取消', '删除分组'], defaultId: 0, cancelId: 0,
      message: `删除分组「${g.name}」？`, detail: n ? `组里的 ${n} 个账号会移到「未分组」，账号本身不会被删除。` : '这个分组里没有账号。' });
    if (response !== 1) return false;
  }
  for (const a of cfg.accounts) if (a.groupId === id) delete a.groupId;
  cfg.groups = cfg.groups.filter(x => x.id !== id);
  normalizeGroups(); log('INFO', `删除分组 ${id}（${n} 个账号移到未分组）`); saveCfg(); push();
  return true;
}
const importGroups = (list, replace) => accountGroups.importGroups(cfg, list, replace);
// 侧边栏发来的分组操作：{ op, id, ... }
function groupOp(p) {
  const op = p?.op, g = groupOf(p?.id);
  if (op === 'create') return void createGroup(p.name, p.accountId);
  if (op === 'order' && Array.isArray(p.ids)) {
    p.ids.forEach((id, i) => { const x = groupOf(id); if (x) x.order = i; });
    cfg.groups.filter(x => !p.ids.includes(x.id)).forEach((x, i) => { x.order = p.ids.length + i; });
  } else if (op === 'move') { if (!setAccountGroup(p.accountId, p.groupId, true)) return; }
  else if (!g) return;
  else if (op === 'rename') { if (typeof p.name === 'string' && p.name.trim()) g.name = p.name.trim().slice(0, 20); }
  else if (op === 'collapse') g.collapsed = p.collapsed === undefined ? !g.collapsed : !!p.collapsed;
  else if (op === 'pin') { g.pinned = p.pinned === undefined ? !g.pinned : !!p.pinned; if (!g.pinned) g.order = Math.max(-1, ...cfg.groups.map(x => x.order)) + 1; }
  else if (op === 'delete') return void deleteGroup(g.id, false);
  else return;
  normalizeGroups(); saveCfg(); push();
}
ipcMain.on('group', (_e, p) => groupOp(p));
const editGroup = id => sidebar?.webContents.send('edit-group', id);
function newGroupAndEdit(accountId) { const id = createGroup('', accountId); setTimeout(() => editGroup(id), 60); return id; }
// 账号右键「移到组 ›」
function moveToGroupItem(acc) {
  return { label: '移到组', submenu: [
    ...sortedGroups().map(g => ({ label: (g.pinned ? '📌 ' : '') + g.name, type: 'checkbox', checked: acc.groupId === g.id, click: () => setAccountGroup(acc.id, g.id) })),
    ...(cfg.groups.length ? [{ type: 'separator' }] : []),
    { label: '新建组…', click: () => newGroupAndEdit(acc.id) },
    { label: '移出分组', enabled: !!acc.groupId, click: () => setAccountGroup(acc.id, '') }] };
}
// 分组标题右键
ipcMain.on('group-menu', (_e, id) => {
  const g = groupOf(id); if (!g) return;
  const n = cfg.accounts.filter(a => a.groupId === id).length;
  popMenu([
    { label: '改名', click: () => editGroup(id) },
    { label: g.pinned ? '取消置顶' : '置顶', click: () => groupOp({ op: 'pin', id, pinned: !g.pinned }) },
    { label: g.collapsed ? '展开' : '折叠', click: () => groupOp({ op: 'collapse', id }) },
    { label: '新建组', click: () => newGroupAndEdit() },
    { type: 'separator' },
    { label: `删除组…${n ? `（${n} 个账号移到未分组）` : ''}`, click: () => deleteGroup(id, false) }]);
});
// 账号列表空白处 / 「账号」标题 / 「未分组」右键
ipcMain.on('list-menu', () => {
  const hidden = cfg.accounts.filter(a => a.flag).length;
  popMenu([
    { label: '添加账号', click: () => addAccount() },
    { label: '新建组', click: () => newGroupAndEdit() },
    ...(cfg.groups.length ? [{ label: '分组', submenu: [
      { label: '全部展开', click: () => { cfg.groups.forEach(g => { g.collapsed = false; }); saveCfg(); push(); } },
      { label: '全部折叠', click: () => { cfg.groups.forEach(g => { g.collapsed = true; }); saveCfg(); push(); } }] }] : []),
    { type: 'separator' },
    { label: `隐藏不可用账号${hidden ? `（${hidden} 个）` : ''}`, type: 'checkbox', checked: !!cfg.hideUnavailable,
      click: () => { SETTERS.hideUnavailable(!cfg.hideUnavailable); saveCfg(); push(); } }]);
});

// ---------- 账号操作 ----------
function move(id, d) {
  const i = cfg.accounts.findIndex(a => a.id === id), j = i + d;
  if (i < 0 || j < 0 || j >= cfg.accounts.length) return;
  if ((cfg.accounts[i].groupId || '') !== (cfg.accounts[j].groupId || '')) return; // 只在同一组里挪
  [cfg.accounts[i], cfg.accounts[j]] = [cfg.accounts[j], cfg.accounts[i]];
  saveCfg(); push();
}
function setFlag(id, note) {
  const a = cfg.accounts.find(x => x.id === id); if (!a) return;
  if (note) a.flag = note; else delete a.flag;
  // 标记为不可用：清掉任务状态（角标消失），之后不查不通知；取消标记：重新开始查（第一次只当基准，不补发通知）
  if (note) tasks.delete(id); else { tasks.delete(id); taskOf(id).next = Date.now() + 1500; }
  brainEngine?.reconcile();
  localCoordinator?.reconcile();
  log('INFO', `账号标记 ${id} -> ${note || '无'}`); saveCfg(); push();
}
// 删除账号（右键菜单 和 额度总览的批量删除 走同一条路）：关页面、清登录数据（persist 分区）和额度记录
async function dropAccount(id) {
  if (registration?.runner.protectedAccount(id)) return false;
  if (!cfg.accounts.some(x => x.id === id)) return false;
  if (current === id) show('dashboard'); // 不删正在显示的页面：先切走
  const pcKeyName = cfg.accounts.find(x => x.id === id)?.pcKey;
  cfg.accounts = cfg.accounts.filter(x => x.id !== id);
  if (pcKeyName) pcLink.forget(pcKeyName); // 后台撤销这个账号的本地连接密钥
  forgetBrainAccount(id); brainPolicy.normalize(cfg); brainEngine?.reconcile();
  localCoordinator?.reconcile();
  closeView(id);
  views.delete(id); auth.delete(id); tasks.delete(id); profSync.delete(id);
  auth.delete(id); saveAuth(); delete data.quota[id]; delete data.history[id]; delete data.hourly[id]; if (data.taskAck) delete data.taskAck[id]; saveData();
  await session.fromPartition('persist:' + id).clearStorageData().catch(() => {});
  log('INFO', `删除账号 ${id}`);
  saveCfg(); push(); return true;
}
async function removeAccount(id) {
  const a = cfg.accounts.find(x => x.id === id);
  if (!a) return;
  const { response } = await askBox({
    type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
    message: `删除「${a.name}」？`, detail: '会同时清除这个账号在本程序里的登录信息和额度记录。'
  });
  if (response !== 1) return;
  await dropAccount(id);
}
// 额度总览 = 账号管理：批量删除 / 标记不可用 / 常驻 / 立即休眠（规则和右键菜单一样）
async function dashBatch(p) {
  const ids = [...new Set(Array.isArray(p?.ids) ? p.ids : [])].filter(id => cfg.accounts.some(a => a.id === id));
  if (!ids.length) return { ok: false, n: 0 };
  const op = p.op;
  if (op === 'delete') {
    const names = ids.map(id => cfg.accounts.find(a => a.id === id).name);
    const { response } = await askBox({
      type: 'warning', buttons: ['取消', `删除 ${ids.length} 个`], defaultId: 0, cancelId: 0,
      message: `删除选中的 ${ids.length} 个账号？`,
      detail: `${names.slice(0, 8).join('、')}${names.length > 8 ? ' 等' : ''}\n会同时清除这些账号在本程序里的登录信息（本地登录数据）和额度记录，无法恢复。`
    });
    if (response !== 1) return { ok: false, n: 0, canceled: true };
    let n = 0; for (const id of ids) if (await dropAccount(id)) n++;
    return { ok: true, n };
  }
  let n = 0;
  for (const id of ids) {
    const a = cfg.accounts.find(x => x.id === id);
    if (op === 'flag' && !a.flag) { setFlag(id, '不可用'); n++; }
    else if (op === 'unflag' && a.flag) { setFlag(id, ''); n++; }
    else if (op === 'pin' && !a.pinned) { setPinned(id, true); n++; }
    else if (op === 'unpin' && a.pinned) { setPinned(id, false); n++; }
    else if (op === 'sleep' && views.get(id)?.view && id !== current) { closeView(id); n++; }
    else if (op === 'autosync-on' && !a.autoProfile) { if (setAutoProfile(id, true)) n++; }
    else if (op === 'autosync-off' && a.autoProfile) { if (setAutoProfile(id, false)) n++; }
  }
  push(); return { ok: true, n };
}
ipcMain.handle('dash-batch', (_e, p) => dashBatch(p));

ipcMain.on('split-drag', (e, p) => { // 分隔条拖动：x 是鼠标在（铺满后的）分隔条页面里的横坐标
  if (!splitBar || e.sender !== splitBar.webContents || !p) return;
  if (p.phase === 'start') { splitDragging = true; placeSplitBar(); return; }
  if (p.phase === 'move' && splitDragging && Number.isFinite(p.x) && p.w > 0) { cfg.splitRatio = Math.min(0.8, Math.max(0.2, p.x / p.w)); layout(); return; }
  if (p.phase === 'end') { splitDragging = false; saveCfg(); layout(); return; }
  if (p.phase === 'reset') { cfg.splitRatio = 0.5; saveCfg(); layout(); }
});
ipcMain.on('ready', e => { push(); if (!WALL_STITCH) return; const g = wallGeoOf(e.sender); if (g) try { e.sender.send('wall-geo', g); } catch {} }); // 不拼接时不发：发了会把当时的窗口大小写死，放大后壁纸被切断
ipcMain.on('log', (_e, m) => log('UI', String(m).slice(0, 2000)));
ipcMain.on('show', (e, t) => { show(t); if (handoffScope.has(e.sender.id)) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
ipcMain.on('toggle-sidebar', toggleSidebar);
ipcMain.on('add', () => addAccount());
function addAccount() {
  let id; do id = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); while (cfg.accounts.some(a => a.id === id));
  cfg.accounts.push({ id, name: '账号' + (cfg.accounts.length + 1) });
  saveCfg(); show(id);
}
ipcMain.on('rename', (_e, p) => {
  const a = cfg.accounts.find(x => x.id === p?.id);
  if (a && typeof p.name === 'string' && p.name.trim()) { const n = p.name.trim().slice(0, 20); if (n !== a.name) manualProfileEdit(a); a.name = n; saveCfg(); }
  push();
});
ipcMain.on('toggle-lite', () => { SETTERS.liteMode(!cfg.liteMode); saveCfg(); push(); });
// ---------- 清理旧版本残留 ----------
const OLD_APP_FILES = ['bar.html', 'bar-preload.js']; // v1 用过、现在不用的文件
async function cleanup() {
  const out = [];
  for (const f of OLD_APP_FILES) {
    const p = path.join(__dirname, f);
    if (!app.isPackaged && fs.existsSync(p)) { try { fs.rmSync(p); out.push('删除旧文件 ' + f); } catch (e) { out.push(`删不掉 ${f}：${e.message}`); } }
  }
  // v2 及以前的数据目录（%APPDATA%\\hark-tabs），v2.1 起改用 %APPDATA%\\HarkTabs
  const oldDir = path.join(app.getPath('appData'), 'hark-tabs');
  if (fs.existsSync(oldDir) && path.resolve(oldDir).toLowerCase() !== path.resolve(app.getPath('userData')).toLowerCase()) {
    try { fs.rmSync(oldDir, { recursive: true, force: true }); out.push('删除旧版本数据目录 %APPDATA%\\hark-tabs'); }
    catch (e) { out.push('旧数据目录有文件被占用，没删干净（关掉旧版本后再清理一次）'); log('WARN', '删除旧目录失败', e.message); }
  }
  // 已删除账号留下的登录数据
  const keep = new Set([...cfg.accounts.map(a => a.id), ...ghIds(), ...mailIds(), 'chatgpt']);
  const pdir = path.join(app.getPath('userData'), 'Partitions');
  let freed = 0;
  const size = p => { try { const st = fs.statSync(p); return st.isDirectory() ? fs.readdirSync(p).reduce((n, f) => n + size(path.join(p, f)), 0) : st.size; } catch { return 0; } };
  if (fs.existsSync(pdir)) for (const d of fs.readdirSync(pdir)) {
    if (keep.has(d)) continue;
    const p = path.join(pdir, d); freed += size(p);
    try { fs.rmSync(p, { recursive: true, force: true }); out.push('清除已删除账号的数据 ' + d); } catch (e) { log('WARN', '清理分区失败', d, e.message); }
  }
  // 各账号的网页缓存（不影响登录）
  for (const a of cfg.accounts) {
    const s = session.fromPartition('persist:' + a.id);
    await s.clearCache().catch(() => {});
    await s.clearCodeCaches({}).catch(() => {});
  }
  await session.defaultSession.clearCache().catch(() => {});
  out.push('清空网页缓存（登录状态保留）');
  // 配置同步：去掉旧版本字段，补齐新字段
  const known = new Set(Object.keys(DEFAULT_CFG));
  for (const k of Object.keys(cfg)) if (!known.has(k)) { delete cfg[k]; out.push('移除旧配置项 ' + k); }
  for (const k of known) if (cfg[k] === undefined) cfg[k] = structuredClone(DEFAULT_CFG[k]);
  for (const id of Object.keys(data.quota)) if (!keep.has(id)) delete data.quota[id];
  for (const id of Object.keys(data.history)) if (!keep.has(id)) delete data.history[id];
  for (const id of Object.keys(data.hourly)) if (!keep.has(id)) delete data.hourly[id];
  saveCfg(); writeJSON('data.json', data);
  try { const lf = path.join(app.getPath('userData'), 'logs', 'harktabs.log.old'); if (fs.existsSync(lf)) { fs.rmSync(lf); out.push('删除旧日志'); } } catch {}
  refreshAll();
  log('INFO', '执行清理', out);
  return { items: out, freedMB: +(freed / 1048576).toFixed(1) };
}
ipcMain.handle('cleanup', cleanup);
// ---------- 存储与清理（设置 → 存储与清理）：分类 / 白名单 / 孤儿分区 / 日志筛选这些纯逻辑在 storage-clean.js ----------
// 数据都在 userData（%APPDATA%\HarkTabs）：config.json / data.json / brain.json / handoff.json / phone-sync.json / model-secrets.json /
// quota-auth.json / registration 的 json 和 .bak / avatars / handoffs / HarkMCP（密钥 + 日志）/ logs / Partitions\<账号>（各账号登录和缓存）/
// 默认会话的 Cache、Code Cache、GPUCache 等 / Crashpad。%LOCALAPPDATA% 下只有 electron-builder 可能留下的 hark-tabs-updater。
// 删除只走 storageRemove：realpath 后再按白名单校验，绝不碰 .codex / .gemini / Antigravity / ZCode 等其它程序的目录。
const storageLib = require('./storage-clean');
const LOG_KEEP_DAYS = 7;
let storageBusy = false;
const storageUD = () => app.getPath('userData');
const storageSub = (base, rel) => path.join(base, ...rel.split('/'));
const updaterDirs = () => { const l = process.env.LOCALAPPDATA; return l ? ['hark-tabs-updater', 'harktabs-updater'].map(n => path.join(l, n)) : []; };
function storageGuard(extraRoots = []) {
  return { roots: [storageUD(), ...updaterDirs(), ...extraRoots], p: path,
    deny: storageLib.denyDirs({ home: app.getPath('home'), env: { APPDATA: app.getPath('appData'), LOCALAPPDATA: process.env.LOCALAPPDATA || '' } }) };
}
async function storageRemove(target, extraRoots = []) {
  const g = storageGuard(extraRoots);
  let real;
  try { real = await fs.promises.realpath(target); } catch (e) { return { freed: 0, files: 0, skipped: e.code === 'ENOENT' ? [] : [{ path: target, code: e.code }] }; }
  for (const t of [target, real]) {
    const c = storageLib.checkTarget(t, g);
    if (!c.ok) { log('WARN', '存储清理：拒绝删除', t, c.reason); return { freed: 0, files: 0, skipped: [{ path: target, code: 'DENY', reason: c.reason }] }; }
  }
  return storageLib.removeTree(target);
}
// 现有的分区：Hark 账号、ChatGPT、GitHub、邮箱（id 就是 persist:<id>）
const storageKnown = () => [...cfg.accounts.map(a => ({ id: a.id, name: a.name, kind: 'Hark' })), { id: 'chatgpt', name: 'ChatGPT', kind: 'ChatGPT' },
  ...cfg.ghAccounts.map(g => ({ id: g.id, name: g.name, kind: 'GitHub' })), ...cfg.mailAccounts.map(m => ({ id: m.id, name: m.name, kind: '邮箱' }))];
// 正在被某个页面使用的分区目录名（session.storagePath）
function partitionsInUse() {
  const pdir = path.join(storageUD(), 'Partitions'), out = [];
  for (const wc of require('electron').webContents.getAllWebContents()) {
    try { const sp = wc.session.storagePath; if (sp && storageLib.same(path.dirname(sp), pdir, path)) out.push(path.basename(sp)); } catch {}
  }
  return out;
}
const sumSize = async paths => { let n = 0; for (const p of paths) n += await storageLib.dirSize(p); return n; };
const cacheSize = base => sumSize(storageLib.CACHE_DIRS.map(d => storageSub(base, d)));
// 盘点：每一类的大小和要删的路径（异步，不卡界面）
async function storagePlan() {
  const L = storageLib, UD = storageUD(), now = Date.now();
  const parts = (await L.list(path.join(UD, 'Partitions'))).filter(e => e.isDir);
  const byId = new Map(parts.map(e => [L.normId(e.name), e]));
  const known = storageKnown().filter(k => byId.has(L.normId(k.id))).map(k => ({ ...k, dir: byId.get(L.normId(k.id)).path }));
  const keep = [...storageKnown().map(k => k.id), registration?.runner.active?.run.accountId, registration?.runner.active?.mailId].filter(Boolean);
  // 缓存：默认会话（程序自己的页面）+ 每个账号分区
  let cache = await cacheSize(UD);
  const accounts = [];
  for (const k of known) {
    const total = await L.dirSize(k.dir), c = await cacheSize(k.dir);
    cache += c;
    accounts.push({ id: k.id, name: k.name, kind: k.kind, dir: k.dir, total, cache: c, login: Math.max(0, total - c) });
  }
  // 日志：超过 LOG_KEEP_DAYS 天的
  const logFiles = [];
  for (const d of L.LOG_DIRS) logFiles.push(...(await L.list(storageSub(UD, d))).filter(f => !f.isDir));
  const oldLogs = L.oldLogs(logFiles, { now, keepDays: LOG_KEEP_DAYS });
  // 崩溃报告
  const crash = [];
  for (const d of L.CRASH_DIRS) crash.push(...await L.list(storageSub(UD, d)));
  for (const c of crash) if (c.isDir) c.size = await L.dirSize(c.path);
  // 临时文件和安装包残留：userData 里写到一半的 .tmp/.new、更新缓存、下载文件夹里的旧版 HarkTabs 安装包
  const inst = L.strayTemp((await L.list(UD)).filter(f => !f.isDir), { now });
  const tempInUD = inst.reduce((n, x) => n + (x.size || 0), 0);
  for (const d of updaterDirs()) for (const e of await L.list(d)) { if (e.isDir) e.size = await L.dirSize(e.path); inst.push(e); }
  const dl = downloadsDir();
  const oldSetups = (await L.list(dl)).filter(f => !f.isDir && L.oldInstaller(f.name, app.getVersion()));
  // 已删除账号留下的分区
  const orphans = L.orphanPartitions(parts, { keep, inUse: partitionsInUse(), now });
  for (const o of orphans) o.size = await L.dirSize(o.path);
  const sum = a => a.reduce((n, x) => n + (x.size || 0), 0);
  const cats = [
    { key: 'cache', name: '网页缓存', desc: '各账号和程序页面的缓存、代码缓存、GPU 着色器缓存。删了会自动重新下载，不会登出', bytes: cache, count: 0, targets: [] },
    { key: 'logs', name: `旧日志（${LOG_KEEP_DAYS} 天前的）`, desc: `保留最近 ${LOG_KEEP_DAYS} 天和正在写的日志，出问题时还能查`, bytes: sum(oldLogs), count: oldLogs.length, targets: oldLogs.map(f => f.path) },
    { key: 'crash', name: '崩溃报告', desc: '程序或网页崩溃时留下的转储文件', bytes: sum(crash), count: crash.length, targets: crash.map(f => f.path) },
    { key: 'installers', name: '临时文件和旧安装包', desc: '没写完的临时文件、更新缓存，以及「下载」文件夹里比当前版本旧的 HarkTabs 安装包', bytes: sum(inst) + sum(oldSetups),
      count: inst.length + oldSetups.length, targets: inst.map(f => f.path), downloads: oldSetups.map(f => f.path), names: oldSetups.map(f => f.name) },
    { key: 'orphans', name: '已删除账号的残留', desc: '删掉的账号留下的登录和缓存文件夹，已经没有账号在用', bytes: sum(orphans), count: orphans.length, targets: orphans.map(f => f.path) }
  ];
  const total = await L.dirSize(UD);
  const loginTotal = accounts.reduce((n, a) => n + a.login, 0);
  // 不清理的部分 = userData 总大小 − 缓存 − 旧日志 − 崩溃报告 − 临时文件 − 孤儿分区 − 各账号登录数据（设置、记录、新日志、HarkMCP 等）
  const inUD = cache + sum(oldLogs) + sum(crash) + tempInUD + sum(orphans) + loginTotal;
  return { UD, cats, accounts, total, other: Math.max(0, total - inUD) };
}
const fmtS = storageLib.fmtSize;
async function storageScan() {
  const t0 = Date.now(), p = await storagePlan(), UD = p.UD;
  return { ok: true, ms: Date.now() - t0, total: p.total, totalText: fmtS(p.total), dir: UD, other: fmtS(p.other), keepDays: LOG_KEEP_DAYS,
    portable: isPortable(), packaged: app.isPackaged,
    cats: p.cats.map(c => ({ key: c.key, name: c.name, desc: c.desc, bytes: c.bytes, size: fmtS(c.bytes), count: c.count, names: c.names })),
    junk: fmtS(p.cats.reduce((n, c) => n + c.bytes, 0)),
    accounts: p.accounts.map(a => ({ id: a.id, name: a.name, kind: a.kind, login: fmtS(a.login), cache: fmtS(a.cache), cacheBytes: a.cache })),
    where: [
      { name: '数据文件夹（设置、账号、记录）', path: UD },
      { name: '各账号的登录和缓存', path: path.join(UD, 'Partitions') },
      { name: '日志', path: path.join(UD, 'logs') },
      { name: '自带 HarkMCP 的密钥和日志', path: path.join(UD, 'HarkMCP') },
      { name: '崩溃报告', path: path.join(UD, 'Crashpad') },
      { name: '下载的文件（只清理旧版 HarkTabs 安装包）', path: downloadsDir() },
      ...(app.isPackaged ? [{ name: '程序本身', path: installDirectory() }] : [])
    ] };
}
// 用 session 的接口清缓存：正在运行的页面也安全，不删正在用的文件，不登出
async function clearSessionCache(ses) {
  await ses.clearCache().catch(() => {});
  await ses.clearCodeCaches({}).catch(() => {});
  await ses.clearStorageData({ storages: ['cachestorage', 'shadercache'] }).catch(() => {});
}
async function storageRun(keys, plan) {
  const res = { freed: 0, skipped: [], lines: [] };
  const take = r => { res.freed += r.freed; res.skipped.push(...r.skipped); return r; };
  for (const c of plan.cats.filter(c => keys.includes(c.key))) {
    if (c.key === 'cache') {
      for (const a of plan.accounts) await clearSessionCache(session.fromPartition('persist:' + a.id));
      await clearSessionCache(session.defaultSession);
      // GPU 进程的着色器缓存只能删文件；正在用的会被跳过（释放量按前后大小差算，这里不重复计）
      for (const d of storageLib.GPU_DIRS) res.skipped.push(...(await storageRemove(path.join(plan.UD, d))).skipped);
      let after = await cacheSize(plan.UD);
      for (const a of plan.accounts) after += await cacheSize(a.dir);
      const got = Math.max(0, c.bytes - after);
      res.freed += got; res.lines.push(`网页缓存：释放约 ${fmtS(got)}`);
      continue;
    }
    let freed = 0;
    for (const t of c.targets) freed += take(await storageRemove(t)).freed;
    for (const t of c.downloads || []) freed += take(await storageRemove(t, [downloadsDir()])).freed;
    res.lines.push(`${c.name}：释放 ${fmtS(freed)}`);
  }
  log('INFO', '存储清理', keys.join(','), fmtS(res.freed), '跳过', res.skipped.length);
  return res;
}
function storageReport(r) {
  const busy = r.skipped.filter(s => s.code !== 'DENY' && s.code !== 'SYMLINK').length, deny = r.skipped.filter(s => s.code === 'DENY').length;
  return { ok: true, freed: fmtS(r.freed), msg: `已释放 ${fmtS(r.freed)}\n` + r.lines.join('\n')
    + (busy ? `\n有 ${busy} 个文件正在使用，已跳过（关掉程序后再清一次就能删掉）` : '')
    + (deny ? `\n有 ${deny} 个路径不在 HarkTabs 的数据目录里，已拒绝删除` : '') };
}
async function storageClean(keys) {
  keys = (Array.isArray(keys) ? keys : []).filter(k => ['cache', 'logs', 'crash', 'installers', 'orphans'].includes(k));
  if (!keys.length) return { ok: false, msg: '没有选择要清理的项目' };
  const plan = await storagePlan();
  const cats = plan.cats.filter(c => keys.includes(c.key));
  const t = storageLib.planText(cats);
  if (!t.lines.length) return { ok: true, msg: '没有需要清理的内容' };
  const names = cats.find(c => c.key === 'installers')?.names || [];
  const r = await askBox({ type: 'question', title: '存储与清理', message: `清理约 ${fmtS(t.total)}？`,
    detail: t.lines.join('\n') + (names.length ? `\n\n「下载」文件夹里会删除：\n${names.slice(0, 8).join('\n')}${names.length > 8 ? `\n…等 ${names.length} 个` : ''}` : '')
      + '\n\n不会登出任何账号，也不会删除设置。正在使用的文件会自动跳过。', buttons: ['清理', '取消'], defaultId: 0, cancelId: 1 });
  if (r.response !== 0) return { ok: false, canceled: true };
  return storageReport(await storageRun(keys, plan));
}
async function storageAccountCache(id) {
  const k = storageKnown().find(a => a.id === id);
  if (!k) return { ok: false, msg: '账号不存在' };
  const e = (await storageLib.list(path.join(storageUD(), 'Partitions'))).find(x => x.isDir && storageLib.normId(x.name) === storageLib.normId(k.id));
  if (!e) return { ok: true, msg: `「${k.name}」还没有缓存` };
  const dir = e.path, before = await cacheSize(dir);
  await clearSessionCache(session.fromPartition('persist:' + k.id));
  const got = Math.max(0, before - await cacheSize(dir));
  log('INFO', '存储清理：清除账号缓存', k.id, fmtS(got));
  return { ok: true, msg: `「${k.name}」的缓存已清除，释放约 ${fmtS(got)}，登录保持不变` };
}
// 免安装版：彻底删除所有数据（双重确认）。程序退出后由一个独立的 cmd 用 rmdir /s /q 删除（不跟随目录联接），删不掉的重试几次
async function storageWipeAll() {
  const UD = storageUD(), g = storageGuard();
  const parentOk = storageLib.checkTarget(UD, { roots: [app.getPath('appData')], deny: g.deny, p: path }).ok;
  if (!storageLib.looksLikeAppData(UD) || !parentOk) return { ok: false, msg: '数据文件夹的位置不像 HarkTabs 的（' + UD + '），为安全起见已取消' };
  const a = await askBox({ type: 'warning', title: '彻底删除所有数据', message: '彻底删除 HarkTabs 的所有数据？',
    detail: `会删除：${UD}\n包括所有账号的登录、设置、头像、额度记录、自带 HarkMCP 的密钥和日志。删完程序会自动退出，不能恢复。\n\n不会删除程序文件本身，也不会碰 .codex、.gemini、Antigravity、ZCode 等其它程序的数据。想留一份设置可以先在「备份」里导出。`,
    buttons: ['继续', '取消'], defaultId: 1, cancelId: 1 });
  if (a.response !== 0) return { ok: false, canceled: true };
  const b = await askBox({ type: 'warning', title: '彻底删除所有数据', message: '再确认一次：真的全部删除吗？',
    detail: '所有账号都会被登出，设置恢复成第一次打开时的样子。', buttons: ['全部删除并退出', '取消'], defaultId: 1, cancelId: 1 });
  if (b.response !== 0) return { ok: false, canceled: true };
  const dirs = [UD, ...updaterDirs()].filter(d => d && !/[|"%^&<>]/.test(d));
  const script = 'try { Wait-Process -Id ([int]$env:HT_PID) -Timeout 60 -ErrorAction SilentlyContinue } catch {}; Start-Sleep -Seconds 2; '
    + 'foreach ($d in $env:HT_WIPE.Split("|")) { if (-not $d) { continue }; for ($i = 0; $i -lt 10 -and (Test-Path -LiteralPath $d); $i++) { '
    + '& "$env:SystemRoot\\System32\\cmd.exe" /d /c rmdir /s /q "$d" 2>$null; if (Test-Path -LiteralPath $d) { Start-Sleep -Seconds 2 } } }';
  try {
    spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, HT_PID: String(process.pid), HT_WIPE: dirs.join('|') } }).unref();
  } catch (e) { log('ERROR', '彻底删除：启动删除程序失败', e); return { ok: false, msg: '启动删除程序失败：' + e.message }; }
  log('INFO', '彻底删除所有数据：程序退出后删除', dirs.join(' | '));
  setTimeout(() => { try { mcpStopAll(true); } catch {} app.quit(); }, 300);
  return { ok: true, msg: '正在退出，退出后自动删除所有数据' };
}
// 设置 → 性能 →「各页面占用」：只读，列出每个进程的 CPU / 内存和它对应的页面
const perfSnapshot = require('./perf-snapshot');
ipcMain.handle('perf', e => {
  if (pages.settings?.webContents !== e.sender) throw Error('请在设置页操作');
  const labels = {};
  const name = wc => {
    const id = viewIdOf(wc);
    if (id) { const a = cfg.accounts.find(x => x.id === id); return a ? a.name : id; }
    for (const [k, v] of Object.entries(pages)) if (v?.webContents === wc) return '内部页面：' + k;
    if (sidebar?.webContents === wc) return '侧栏'; if (titlebar?.webContents === wc) return '标题栏'; if (ghTabsView?.webContents === wc) return 'GitHub 标签栏';
    let host = ''; try { host = new URL(wc.getURL()).host; } catch {}
    return (wc.getTitle() || host || '小窗口').slice(0, 30);
  };
  for (const wc of require('electron').webContents.getAllWebContents()) {
    try { if (wc.isDestroyed()) continue; const pid = wc.getOSProcessId(); (labels[pid] ||= []).push(name(wc)); } catch {}
  }
  return perfSnapshot.perfRows(app.getAppMetrics(), labels);
});
ipcMain.handle('storage', async (e, p) => {
  if (pages.settings?.webContents !== e.sender) throw Error('请在设置页操作');
  const action = p?.action;
  if (action === 'open') { const err = await shell.openPath(storageUD()); return { ok: !err, msg: err || '' }; }
  if (action === 'scan') return storageScan();
  if (storageBusy) return { ok: false, msg: '正在清理，请稍等' };
  storageBusy = true;
  try {
    if (action === 'clean') return await storageClean(p.keys);
    if (action === 'account-cache') return await storageAccountCache(String(p.id || ''));
    if (action === 'wipe-all') return await storageWipeAll();
    return { ok: false, msg: '未知操作' };
  } catch (err) { log('WARN', '存储清理出错', err); return { ok: false, msg: '出错了：' + err.message }; }
  finally { storageBusy = false; }
});
ipcMain.on('open-logs', () => { log('INFO', '打开日志文件夹'); require('electron').shell.openPath(path.join(app.getPath('userData'), 'logs')); });
ipcMain.on('settings', () => show('settings'));
ipcMain.on('avatar', (_e, id) => pickAvatar(id));
ipcMain.handle('mcp-save', (_e, m) => {
  if (!m || typeof m !== 'object') return null;
  const clean = { id: m.id || 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: String(m.name || '未命名服务').slice(0, 30),
    cmd: String(m.cmd || ''), cwd: String(m.cwd || ''), port: Number(m.port) || null, note: String(m.note || '').slice(0, 60), auto: !!m.auto };
  const i = cfg.mcp.findIndex(x => x.id === clean.id);
  if (i >= 0) cfg.mcp[i] = clean; else cfg.mcp.push(clean);
  saveCfg(); push();
  // 自带的 HarkMCP（resources\HarkMCP）除外：它的密钥和日志在 %APPDATA%\HarkTabs\HarkMCP
  const inst = app.isPackaged ? path.dirname(process.execPath) : '';
  if (inst && clean.cwd && pcLinkLib.isInside(clean.cwd, inst) && !pcLinkLib.isInside(clean.cwd, HARKMCP_DIR)) askBox({ type: 'warning', message: '工作目录在 HarkTabs 安装目录里',
    detail: `「${clean.name}」的工作目录在 ${inst} 里。更新 HarkTabs 时安装目录会被清空，你自己的文件、配置和密钥不要放在这里，请移到安装目录以外的文件夹。` }).catch(() => {});
  return clean.id;
});
ipcMain.on('mcp-del', (_e, id) => { mcpStop(id); procs.delete(id); cfg.mcp = cfg.mcp.filter(x => x.id !== id); saveCfg(); push(); });
ipcMain.on('mcp-start', (_e, id) => mcpStart(id));
ipcMain.on('mcp-stop', (_e, id) => mcpStop(id));
ipcMain.handle('mcp-port-free', async (e, p) => { requireMcpAdmin(e); try { return await freeMcpPort(String(p?.id || '')); } catch (err) { return { ok: false, msg: err.message }; } });
ipcMain.handle('mcp-log', (_e, id) => procs.get(id)?.log || []);
function requireMcpAdmin(e) {
  if (e.senderFrame !== e.sender.mainFrame || !['mcp','mcp-local','mcp-collaboration'].some(p => pages[p]?.webContents === e.sender) || !e.sender.getURL().startsWith('file:')) throw Error('请在 MCP 服务页面管理连接');
}
function accessService(service) {
  const selected = pcLinkLib.pickEntries(cfg.mcp, pcLinkLib.normalizeConfig(cfg.pcLink));
  return { ...service, home: path.join(app.getPath('userData'), 'HarkMCP'),
    ...(selected.serviceId === service.id && cfg.pcLink?.url ? { publicUrl: cfg.pcLink.url } : {}) };
}
async function restartMcpService(id) {
  const child = procs.get(id)?.child;
  if (!child) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('服务尚未退出，请手动停止后重新启动')), 8000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    mcpStop(id);
  });
  mcpStart(id);
}
ipcMain.handle('mcp-access', async (e, p) => {
  requireMcpAdmin(e);
  try {
    const entry = cfg.mcp.find(m => m.id === p?.id);
    if (!entry) throw Error('服务不存在');
    const service = accessService(entry);
    let info = mcpAccess.describe(service), extra = {};
    if (!info.supported) throw Error(info.reason || '这个服务暂不支持密钥管理');
    const scope = e.sender === pages['mcp-local']?.webContents ? 'local' : e.sender === pages['mcp-collaboration']?.webContents ? 'collaboration' : null;
    const belongs = key => !scope || (scope === 'local' ? key.permission !== 'none' : key.collaborationEnabled);
    let action = p.action || 'status';
    const old = info.keys.find(k => k.id === p.keyId);
    if (old && !belongs(old)) throw Error(scope === 'local' ? '请到多代理协作页面管理这条密钥' : '请到本地连接页面管理这条密钥');
    const shared = old?.collaborationEnabled && old.permission !== 'none';
    if (action === 'create' && scope) p = { ...p, access: scope === 'collaboration' ? 'none' : p.access || 'read', collaboration: scope === 'collaboration' };
    if (shared && scope && action === 'rotate') throw Error('请创建本功能的独立密钥，再添加到 Hark；旧连接会继续使用');
    if (shared && scope && action === 'revoke') {
      action = 'update'; p = { ...p, ...(scope === 'local' ? { access: 'none' } : { collaboration: false }) };
    }
    if (action === 'update' && old && scope) {
      if (shared && (p.enabled !== undefined || p.accountId !== undefined && p.accountId !== old.accountId)) throw Error('请先创建独立密钥，再分别调整使用账号或启停状态');
      if (scope === 'local' && p.collaboration !== undefined && p.collaboration !== old.collaborationEnabled || scope === 'collaboration' && p.access !== undefined && p.access !== old.permission) throw Error('请在对应的功能页面修改权限');
    }
    if (action === 'copy-key') {
      // 只把密钥本身复制到剪贴板，不发一键连接的提示词
      if (!old) throw Error('密钥不存在');
      let token = credentials().get(old.id) || mcpAccess.legacyToken(service, old.id);
      if (!token) return { ok: false, needsReplacement: true, msg: '旧版没有保存这条密钥。请更换一次，之后就可以直接复制' };
      credentials().remember(old.id, token);
      clipboard.writeText(token); token = '';
      return { ok: true, msg: '已复制' };
    }
    if (action === 'connect') {
      if (!old || !old.enabled) throw Error('请先启用这条连接');
      const collaboration = p.kind === 'collaboration';
      if (collaboration && !old.collaborationEnabled) throw Error('这条密钥用于本地连接，请在多代理协作中添加协作连接');
      if (!collaboration && old.permission === 'none') throw Error('这条密钥用于协作，请在本地连接中添加本地连接');
      const account = cfg.accounts.find(a => a.id === old.accountId);
      if (!account) throw Error('请先为这条连接选择 Hark 账号');
      let token = credentials().get(old.id) || mcpAccess.legacyToken(service, old.id);
      if (!token) return { ok: false, needsReplacement: true, msg: '旧版没有保存这条密钥。请更换一次，之后就可以直接添加连接' };
      credentials().remember(old.id, token);
      clipboard.writeText(token); token = '';
      const url = collaboration ? info.publicUrl.replace(/\/mcp\/?$/, '') + '/collaboration/mcp' : info.publicUrl;
      const result = await sendPromptTo(account.id, pcLinkLib.connectionPrompt({ url, collaboration, hub: !collaboration && old.role === 'hub', relay: !collaboration && old.role === 'relay' }));
      return { ok: result.ok, msg: result.ok ? '已打开该账号并复制密钥，请在 Hark 弹出的密钥输入框里粘贴并保存' : '连接指引尚未发送：' + result.msg };
    } else if (action === 'generate') {
      // 生成密钥：只为这条连接新增一把密钥（独立连接，沿用账号和权限）并复制到剪贴板；不打开 Hark、不发 Prompt，原密钥继续有效
      if (scope === 'collaboration') throw Error('请在本地连接页面生成密钥');
      if (!info.installed) throw Error('请先点击「更新本机 MCP」，原密钥会保留');
      if (!old) throw Error('密钥不存在');
      if (old.accountId && !cfg.accounts.some(a => a.id === old.accountId)) throw Error('绑定账号不存在，请先在连接设置里改选账号');
      const made = mcpAccess.duplicate(service, old.id);
      credentials().remember(made.id, made.key);
      clipboard.writeText(made.key);
      log('INFO', `本地连接：生成新密钥 ${made.id}（来自 ${old.id}）`);
      extra = { generatedId: made.id };
    } else if (action === 'install') {
      if (!procs.get(service.id)?.child && service.port) {
        const elsewhere = await net.fetch(`http://127.0.0.1:${service.port}/mcp`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
        if (elsewhere) throw Error('电脑 MCP 正由另一个程序运行。请先在原程序停止它，再回来升级；隧道无需修改');
      }
      extra = mcpAccess.install(service); await restartMcpService(service.id);
    } else if (['create','update','rotate','revoke'].includes(action)) {
      if (!info.installed) throw Error('请先点击“启用密钥管理”升级服务，原密钥会保留');
      if (action !== 'create' && !old) throw Error('密钥不存在');
      const accountId = p.accountId === undefined ? old?.accountId || '' : p.accountId;
      const account = accountId && cfg.accounts.find(a => a.id === accountId);
      const changingGrant = ['create','update'].includes(action) && p.enabled !== false;
      if (changingGrant && accountId && !account) throw Error('绑定账号不存在');
      const collaboration = p.collaboration === undefined ? !!old?.collaborationEnabled : p.collaboration === true;
      const addingCollaboration = changingGrant && collaboration && (!old?.collaborationEnabled || old.accountId !== accountId || (p.enabled === true && old.enabled === false));
      if (addingCollaboration && !brainPolicy.isMaster(cfg, account)) throw Error('请先在协作分组里把这个账号选为主控');
      let freshConnection;
      try {
        const previousToken = old && mcpAccess.legacyToken(service, old.id);
        if (previousToken && action !== 'revoke') credentials().remember(old.id, previousToken);
        const changes = { name: p.label, accountId, permission: p.access, enabled: p.enabled, role: p.role };
        if (p.role !== undefined && scope === 'collaboration') throw Error('请在本地连接页面设置统筹中心角色');
        if (['create','update'].includes(action)) {
          const enabled = p.enabled ?? old?.enabled ?? true;
          if (collaboration && enabled && (!old?.collaborationEnabled || !old.enabled || old.accountId !== accountId || !brainStore.connections.some(c => c.id === old.connectionId && !c.revoked))) {
            freshConnection = brainEngine.createConnection(accountId);
            changes.collaboration = { url: `http://127.0.0.1:${cfg.brain.port}/mcp`, token: freshConnection.token, connectionId: freshConnection.id };
          } else if (!collaboration) changes.collaboration = null;
        }
        if (action === 'create') { const created = mcpAccess.create(service, changes); credentials().remember(created.id, created.key); extra = { token: created.key, keyId: created.id }; }
        if (action === 'update') mcpAccess.update(service, { ...changes, id: p.keyId });
        if (action === 'rotate') { const rotated = mcpAccess.rotate(service, p.keyId); credentials().remember(rotated.id, rotated.key); extra = { token: rotated.key, keyId: rotated.id }; }
        if (action === 'revoke') { mcpAccess.revoke(service, p.keyId); credentials().forget(p.keyId); }
      } catch (err) { if (freshConnection) brainEngine.revoke(freshConnection.id); throw err; }
      if (old?.connectionId && (action === 'revoke' || ['create','update'].includes(action) && (!collaboration || p.enabled === false || old.accountId !== accountId))) brainEngine.revoke(old.connectionId);
      brainEngine.reconcile(); localCoordinator?.reconcile();
    } else if (action === 'app-windows') {
      // 应用名单的选择器：列出正在运行、有窗口的程序（只在本机界面使用，不经过 MCP）
      extra = { appWindows: await listAppWindows() };
    } else if (['workspaces', 'tools', 'commands', 'file-access', 'app-control'].includes(action)) {
      if (scope === 'collaboration') throw Error('请在本地连接页面修改工作区和工具');
      if (!info.installed) throw Error('请先点击「更新本机 MCP」，原密钥会保留');
      if (action === 'file-access') { const level = mcpAccess.setFileAccess(service, p.fileAccess); log('INFO', '本地连接：文件访问范围 ' + pcWorkspaces.FILE_ACCESS_TEXT[level]); }
      else if (action === 'app-control') { const saved = mcpAccess.setAppControl(service, p.appControl || {}); log('INFO', `本地连接：应用控制名单 ${saved.apps.length} 个${saved.ask ? '，名单外弹窗询问' : '，只用名单'}${saved.confirmInput ? '，每次输入前确认' : ''}`); }
      else if (action === 'workspaces') mcpAccess.setWorkspaces(service, p.workspaces, { platform: process.platform, protectedDirs: [app.getPath('userData'), installDirectory()] });
      else if (action === 'tools') mcpAccess.setTools(service, p.tools);
      else { const saved = mcpAccess.setCommands(service, p.commands, { platform: process.platform }); log('INFO', `本地连接：运行命令授权 ${pcWorkspaces.APPROVAL_TEXT[saved.approval]}，规则 ${saved.rules.length} 条`); }
      if (action === 'workspaces' || action === 'tools') log('INFO', action === 'workspaces' ? `本地连接：工作区已更新（${(p.workspaces || []).length} 个）` : '本地连接：工具开关已更新');
    } else if (action !== 'status') throw Error('未知操作');
    mcpAccess.setLocalAccess(service, cfg.pcLink.enabled === true);
    info = mcpAccess.describe(service); push();
    return { ok: true, ...info, ...extra, collaborationEnabled: !!info.keys.find(k => k.id === extra.keyId)?.collaborationEnabled,
      keys: info.keys.filter(belongs).map(k => ({ ...k, label: k.name, access: k.permission, canReconnect: credentials().has(k.id) || k.legacy })),
      toolCatalog: pcWorkspaces.TOOLS,
      collaborationUrl: info.publicUrl ? info.publicUrl.replace(/\/mcp\/?$/, '').replace(/\/$/, '') + '/collaboration/mcp' : '',
      msg: action === 'install' ? '密钥管理已启用，原密钥保留；之后修改授权无需重启' : action === 'status' ? '' :
        action === 'generate' ? '已生成新密钥并复制到剪贴板。它是一条新的独立连接（同账号、同权限），原密钥继续有效' :
        action === 'app-windows' ? '' : ['workspaces', 'tools', 'commands', 'file-access', 'app-control'].includes(action) ? '已保存，立即生效' :
        !cfg.brain.enabled && info.keys.some(k => k.collaborationEnabled) ? '连接已保存；请到多代理协作页面开启协作' : '已保存，立即生效' };
  } catch (err) { return { ok: false, msg: err.message }; }
});
// 升级到 v3 后提示一次：文件访问范围已改为「沙箱模式」，可以直接改回「受限」
let fileAccessNotice = null;
async function showFileAccessNotice() {
  const id = fileAccessNotice; fileAccessNotice = null;
  const service = cfg.mcp.find(m => m.id === id);
  if (!service || !win || win.isDestroyed()) return;
  try {
    const { response } = await askBox({ type: 'info', title: 'HarkTabs', noLink: true, buttons: ['保持沙箱模式', '改回受限'], defaultId: 0, cancelId: 0,
      message: '本地连接的文件访问范围已改为「沙箱模式」',
      detail: '沙箱模式：Hark 可以读取这台电脑上的文件（密钥、浏览器数据、系统凭据等永久禁止的位置除外）；在可读写工作区里写入照旧，在其他位置写入、修改、移动或删除都会先弹窗问你。\n\n如果只想让 Hark 访问工作区里的文件，点「改回受限」。以后可以在 MCP 服务 → 本地连接 → 文件访问范围 里随时修改。' });
    if (response === 1) { mcpAccess.setFileAccess(accessService(service), 'restricted'); log('INFO', '本地连接：文件访问范围改回「受限」'); push(); }
  } catch (error) { log('WARN', '本地连接：文件访问范围提示失败', error.message); }
}
// 正在运行、有可见窗口的程序（应用控制名单的选择器）。PowerShell 只读查询，10 秒超时；HarkTabs 自己和不能控制的程序不列出
function listAppWindows() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object { [pscustomobject]@{ name = $_.ProcessName; path = $_.Path; title = $_.MainWindowTitle } } | ConvertTo-Json -Compress";
  return new Promise(resolve => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) { log('WARN', '应用控制：读取窗口列表失败', error.message); return resolve([]); }
      let list; try { list = JSON.parse(stdout || '[]'); } catch { return resolve([]); }
      const own = String(process.execPath).toLowerCase(), seen = new Map();
      for (const w of Array.isArray(list) ? list : [list]) {
        const exe = pcWorkspaces.appName(path.win32.basename(String(w?.path || (w?.name ? w.name + '.exe' : ''))));
        if (!exe || String(w?.path || '').toLowerCase() === own) continue;
        if (!seen.has(exe)) seen.set(exe, { exe, titles: [] });
        if (seen.get(exe).titles.length < 3) seen.get(exe).titles.push(String(w.title || '').slice(0, 120));
      }
      resolve([...seen.values()].sort((a, b) => a.exe.localeCompare(b.exe)));
    });
  });
}
ipcMain.handle('mcp-probe', async (e, p) => {
  requireMcpAdmin(e);
  const id = typeof p === 'string' ? p : p?.id;
  const service = cfg.mcp.find(m => m.id === id);
  if (!service?.port) return { ok: false, msg: '这个条目没有本机端口；隧道请在 Hark 中测试连接' };
  try {
    const r = await net.fetch(`http://127.0.0.1:${service.port}/mcp`, { signal: AbortSignal.timeout(5000) });
    return { ok: [200,401,405,406].includes(r.status), msg: [401,405,406].includes(r.status) ? '本机服务有响应，连接时需要有效密钥；公网仍需在 Hark 中验证' : `本机服务返回 HTTP ${r.status}` };
  } catch (err) { return { ok: false, msg: '本机连接失败：' + err.message }; }
});
ipcMain.on('copy', (_e, t) => clipboard.writeText(String(t)));
// ---------- 本地连接（总开关 + 按账号本地连接） ----------
function runFile(file, args, opts) {
  return new Promise(resolve => {
    require('child_process').execFile(file, args, { ...opts, windowsHide: true, encoding: 'buffer', timeout: 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: stdout || Buffer.alloc(0), stderr: Buffer.concat([stderr || Buffer.alloc(0), Buffer.from(err && !stderr?.length ? String(err.message || '') : '')]) });
    });
  });
}
const pause = ms => new Promise(r => setTimeout(r, ms));
// 把连接指引填进账号的 Hark 输入框并发送：切到这个账号，用真实鼠标事件点发送；发不出去就把文字留在输入框里
async function sendPromptTo(id, text) {
  show(id);
  const wc = () => { const w = views.get(id)?.view?.webContents; return w && !w.isDestroyed() ? w : null; };
  const js = async (op, data = {}) => { const w = wc(); if (!w) return null;
    try { return await w.executeJavaScript(`(${pcLinkLib.composerPage.toString()})(${JSON.stringify(op)}, ${JSON.stringify(data)})`, true); } catch { return null; } };
  let filled = null;
  for (let i = 0; i < 90 && filled !== true; i++) { filled = await js('fill', { message: text }); if (filled === 'busy') return { ok: false, msg: '输入框里已有未发送的内容，没有覆盖' }; if (filled !== true) await pause(500); }
  if (filled !== true) return { ok: false, msg: '没有找到空白的 Hark 输入框（请先登录这个账号）' };
  for (let i = 0; i < 4; i++) {
    const point = await js('send-target');
    const w = wc();
    if (point && w) {
      const z = w.getZoomFactor?.() || 1, x = Math.round(point.x * z), y = Math.round(point.y * z);
      w.focus?.();
      w.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      w.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    }
    await pause(1200);
    const st = await js('state', { message: text });
    if (st && st.found && st.empty) return { ok: true };
  }
  if (await js('click-send') === true) { await pause(1200); const st = await js('state', { message: text }); if (st && st.found && st.empty) return { ok: true }; }
  return { ok: false, msg: '发送按钮没有响应' };
}
const pcLink = pcLinkLib.createPcLink({
  cfg: () => cfg, save: () => saveCfg(), push: () => push(), log: (l, m) => log(l, m),
  services: { start: id => mcpStart(id), stop: id => mcpStop(id), restart: id => restartMcpService(id),
    status: id => { const p = procs.get(id); return { status: p?.status || 'stopped', code: p?.code ?? null, log: p?.log || [] }; } },
  run: runFile, env: () => childEnv(), exists: f => fs.existsSync(f), clipboard,
  confirm: async o => (await askBox(o)).response,
  notify: o => { askBox(o); },
  rememberKey: (id, token) => credentials().remember(id, token),
  keepServices: () => cfg.brain.enabled,
  setLocalAccess: enabled => {
    const serviceId = pcLinkLib.pickEntries(cfg.mcp, pcLinkLib.normalizeConfig(cfg.pcLink)).serviceId;
    const service = cfg.mcp.find(m => m.id === serviceId);
    if (service) mcpAccess.setLocalAccess(accessService(service), enabled);
  },
  sendPrompt: (id, text) => sendPromptTo(id, text),
  installDir: () => app.isPackaged ? path.dirname(process.execPath) : '',
  openUrl: u => { shell.openExternal(u).catch(() => {}); },
  install: (file, args, opts) => runStreaming(file, args, opts) // pip install：输出逐行显示在 MCP 服务页
});
function runStreaming(file, args, { cwd, env, onLine } = {}) {
  return new Promise(resolve => {
    let child, done = false;
    const finish = code => { if (!done) { done = true; clearTimeout(timer); resolve({ code }); } };
    const timer = setTimeout(() => { onLine?.('超过 15 分钟仍未完成，已停止'); try { child?.kill(); } catch {} finish(-1); }, 15 * 60000);
    try { child = spawn(file, args, { cwd, env, windowsHide: true }); } catch (e) { onLine?.('启动失败：' + e.message); return finish(-1); }
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      const dec = pcLinkLib.lineDecoder(t => onLine?.(t));
      stream.on('data', x => dec.push(x)); stream.on('end', () => dec.flush());
    }
    child.on('error', e => { onLine?.('启动失败：' + e.message); finish(-1); });
    child.on('exit', code => finish(typeof code === 'number' ? code : -1));
  });
}
function requirePcLinkPage(e) {
  const ok = e.senderFrame === e.sender.mainFrame && [pages.mcp, pages['mcp-local'], pages['mcp-collaboration'], pages.dashboard].some(p => p?.webContents === e.sender) && e.sender.getURL().startsWith('file:');
  if (!ok) throw Error('请在 MCP 服务或账号总览页面操作');
}
ipcMain.handle('pc-link', async (e, p) => {
  try {
    requirePcLinkPage(e);
    if (p?.op === 'master') return pcLink.setMaster(p.on === true);
    if (p?.op === 'config') {
      const before = pcLink.view().url;
      const result = pcLink.setConfig(p);
      if (result.ok) {
        const view = pcLink.view(), service = cfg.mcp.find(m => m.id === view.serviceId);
        if (service) {
          const changed = mcpAccess.configureEndpoint(accessService(service));
          if ((changed || before !== view.url) && procs.get(service.id)?.child) await restartMcpService(service.id);
        }
      }
      return result;
    }
    if (p?.op === 'account') return await pcLink.setAccount(String(p.id || ''), p.on === true);
    if (p?.op === 'reissue') return await pcLink.reissue(String(p.id || ''));
    if (p?.op === 'add-service') return pcLink.addService();
    if (p?.op === 'deps') { const r = await pcLink.ensureDeps(); return { ...r, view: pcLink.view() }; }
    return { ok: true, view: pcLink.view() };
  } catch (err) { return { ok: false, msg: pcLinkLib.redact(err.message) }; }
});
ipcMain.handle('collaboration-setup', async (e, p) => {
  requireMcpAdmin(e);
  try {
    const enabled = p?.enabled === true;
    if (enabled) {
      const dependencies = await pcLink.ensureDeps();
      if (!dependencies.ok) return dependencies;
      const started = pcLink.startServices();
      if (!started.ok) return started;
    }
    cfg.brain.enabled = enabled;
    saveCfg(); brainEngine.reconcile(); localCoordinator?.reconcile();
    await syncBrainServer(); push();
    if (!enabled && !cfg.pcLink.enabled) {
      const view = pcLink.view(); mcpStop(view.serviceId); mcpStop(view.tunnelId);
    }
    if (enabled && brainServerError) return { ok: false, msg: '协作服务没有启动：' + brainServerError };
    return { ok: true, msg: enabled ? '协作已开启，电脑 MCP 和隧道已启动；接下来为派任务的账号添加连接' : '协作已关闭；本地连接继续保持原来的状态' };
  } catch (err) { return { ok: false, msg: pcLinkLib.redact(err.message) }; }
});
ipcMain.handle('mcp-onboard', async (e, p) => {
  requireMcpAdmin(e);
  try {
    const service = cfg.mcp.find(m => m.id === p?.id);
    const account = cfg.accounts.find(a => a.id === p?.accountId);
    if (!service || !account) return { ok: false, msg: '请先选择要连接的 Hark 账号' };
    const info = mcpAccess.describe(accessService(service));
    if (!info.publicUrl) return { ok: false, msg: '请先在本地连接设置中填写公网地址' };
    const collaboration = p.kind === 'collaboration';
    const url = collaboration ? info.publicUrl.replace(/\/mcp\/?$/, '') + '/collaboration/mcp' : info.publicUrl;
    const prompt = pcLinkLib.connectionPrompt({ url, collaboration });
    const result = await sendPromptTo(account.id, prompt);
    return { ok: result.ok, msg: result.ok ? '连接指引已发送。在 Hark 弹出的密钥输入框里粘贴刚复制的密钥' : '连接指引尚未发送：' + result.msg };
  } catch (err) { return { ok: false, msg: pcLinkLib.redact(err.message) }; }
});
// 任务栏图标右下角的小角标（Windows 叠加图标）：侧边栏画好 PNG 传过来；需要输入优先，其次显示完成未读的数量
let overlayKey = '';
ipcMain.on('taskbar-overlay', (_e, o) => {
  try {
    if (process.platform !== 'win32' || !win || typeof win.setOverlayIcon !== 'function') return;
    const key = o && o.png ? String(o.key || '') : '';
    if (key === overlayKey) return; overlayKey = key;
    const img = key ? nativeImage.createFromDataURL(String(o.png)) : null;
    win.setOverlayIcon(img && !img.isEmpty() ? img : null, key ? String(o.desc || '').slice(0, 60) : '');
  } catch (e) { log('WARN', '任务栏角标失败', e); }
});
ipcMain.handle('pick-dir', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return r.canceled ? '' : r.filePaths[0];
});
ipcMain.handle('refresh-quota', (_e, id) => (id ? refreshQuota(id) : refreshAll()));
// 右键菜单：只有一项的子菜单直接摊平成一级菜单项（分隔线不算）
function flatMenu(t) {
  return t.map(x => {
    if (!x || !Array.isArray(x.submenu)) return x;
    if (x.keepSubmenu) { const { keepSubmenu, ...rest } = x; return { ...rest, submenu: flatMenu(x.submenu) }; } // 只有一项也保留二级菜单（如「指令」）
    const sub = flatMenu(x.submenu), real = sub.filter(y => y.type !== 'separator');
    return real.length === 1 ? real[0] : { ...x, submenu: sub };
  });
}
const popMenu = t => popThemedMenu(flatMenu(t)); // 主题化菜单（popThemedMenu），在鼠标位置弹出
async function pcLinkMenu(id, on) {
  const r = await pcLink.setAccount(id, on);
  if (!r.ok && r.msg) askBox({ type: 'warning', message: '本地连接', detail: r.msg }).catch(() => {});
  else if (r.ok && !on && r.msg) askBox({ type: 'info', message: r.msg }).catch(() => {});
}
// 右键「本地连接 → 创建统筹中心连接 / 创建 Agent 传话连接」：给这个账号新建一条带角色的本地连接（独立密钥），
// 复制密钥并发对应的连接指引。和「本地连接（普通）」勾选（普通连接，acc.pcKey）互不影响
// - hub（本地统筹中心执行者）：权限跟本地连接页当前的文件访问范围（受限 → 查看文件；其他 → 查看、修改文件和运行命令）
// - relay（Agent 传话）：权限固定「查看、修改文件和运行命令」，并打开三个 Agent 传话工具；指引里带 Q: 前缀规则
const ROLE_LINKS = {
  hub: { title: '创建统筹中心连接', suffix: '统筹中心',
    detail: p => '会新建一条独立连接（角色：本地统筹中心执行者，权限：' + p + '），把密钥复制到剪贴板，并在这个账号发送连接指引。\n\n这条连接能用 hub_* 工具派工、建删 worktree、经网关提交，每一步仍会在电脑上弹批准卡片。以后可在「本地连接」页改权限、停用或删除。' },
  relay: { title: '创建 Agent 传话连接', suffix: 'Agent 传话',
    detail: p => '会新建一条独立连接（角色：Agent 传话，权限：' + p + '），打开「本地连接 → 工具 → Agent 传话」里的三个工具（对所有本地连接生效），把密钥复制到剪贴板，并在这个账号发送连接指引。\n\n之后在这个账号里：你说的话默认原样转给本地 Agent（Codex / Antigravity / ZCode），以「Q:」或「Q：」开头的才是和 Hark 本人说话。Claude Code 只能经本地统筹中心运行，不在这里。以后可在「本地连接」页停用或删除。' }
};
async function roleLinkMenu(id, role) {
  const R = ROLE_LINKS[role];
  const fail = msg => { askBox({ type: 'warning', message: R.title, detail: msg }).catch(() => {}); return { ok: false, msg }; };
  try {
    const account = cfg.accounts.find(a => a.id === id);
    if (!account) return fail('账号不存在');
    const serviceId = pcLinkLib.pickEntries(cfg.mcp, pcLinkLib.normalizeConfig(cfg.pcLink)).serviceId;
    const entry = cfg.mcp.find(m => m.id === serviceId);
    if (!entry) return fail('还没有本机 MCP 服务。请先在「MCP 服务 → 本地连接」打开连接开关。');
    const service = accessService(entry), info = mcpAccess.describe(service);
    if (!info.supported) return fail(info.reason || '这个服务暂不支持密钥管理');
    if (!info.installed) return fail('请先在「本地连接」页点「更新本机 MCP」，原密钥会保留。');
    if (!info.publicUrl) return fail('请先在本地连接设置中填写服务外网地址。');
    const permission = role === 'relay' || info.fileAccess !== 'restricted' ? 'full' : 'read';
    const permissionText = permission === 'read' ? '查看文件' : '查看、修改文件和运行命令';
    const r = await askBox({ type: 'question', buttons: ['取消', '创建并发送'], defaultId: 1, cancelId: 0, message: `给「${account.name}」${R.title}？`, detail: R.detail(permissionText) });
    if ((r?.response ?? r) !== 1) return { ok: false, canceled: true };
    const created = mcpAccess.create(service, { name: account.name + ' · ' + R.suffix, accountId: account.id, permission, enabled: true, role });
    credentials().remember(created.id, created.key);
    if (role === 'relay') mcpAccess.setTools(service, { agent_list_sessions: true, agent_send: true, agent_wait_reply: true, screenshot_window: true });
    mcpAccess.setLocalAccess(service, cfg.pcLink.enabled === true);
    brainEngine.reconcile(); localCoordinator?.reconcile();
    clipboard.writeText(created.key);
    log('INFO', `本地连接：为账号 ${account.id} ${R.title} ${created.id}`);
    push();
    const sent = await sendPromptTo(account.id, pcLinkLib.connectionPrompt({ url: info.publicUrl, hub: role === 'hub', relay: role === 'relay' }));
    if (!sent.ok) return fail('连接已创建、密钥已复制，但连接指引没能发送：' + sent.msg + '\n可在「本地连接」页点这条连接的「在 Hark 中添加 / 重新连接」。');
    askBox({ type: 'info', message: R.suffix + '连接已创建', detail: '密钥已复制。在 Hark 弹出的安全表单里粘贴一次即可。' }).catch(() => {});
    return { ok: true };
  } catch (err) { return fail(pcLinkLib.redact(err.message)); }
}
// 右键「指令」：把预设内容发到这个账号当前打开的 Hark 对话
// confirm：点击后先弹二次确认（detail 是说明），没有就直接发送
const COMMAND_PROMPTS = {
  handoff: { title: '账号转接Prompt', confirm: '它会让这个账号逐个查看所有未归档项目和主对话，把全部在途工作整理成一份转接 Prompt（只整理，不改动项目）。\n\n会发到这个账号当前打开的对话里（建议先切到主对话），并消耗这个账号的额度。', text: [
    '【账号转接】请把这个账号的全部在途工作整理成一份「转接 Prompt」，我会把它交给另一个全新的 Hark 账号，让新账号接手后就像你本人在继续工作。',
    '',
    '请这样做：',
    '1. 用 projects 工具列出我所有未归档的项目，逐个查看项目说明（project skill）、重要文件和最近的对话，弄清每个项目还在进行的事情；主对话里还没做完的事情也算一项。',
    '2. 这一步只整理：不要修改、归档或新建任何项目，也不要开始新任务。',
    '3. 最后把完整的转接 Prompt 放在一个代码块里输出，方便我整段复制。内容包括：',
    '   - 总体说明：这是从旧账号转来的工作，接手后沿用原来的项目名称、分工和工作方式；我的称呼、语言和长期偏好。',
    '   - 项目清单：每个项目的名称（与原来完全一致）、目标和范围、完整的项目说明（可直接作为新项目的 project skill）、规则和约定、用到的文件、仓库、网站和账号（只写名称和位置，不写密码、密钥或验证码）。',
    '   - 每个项目的当前进度：已完成、进行中、下一步、在等谁或等什么、未决问题。',
    '   - 定时任务和提醒：名称、时间和内容，供新账号重新建立。',
    '   - 主对话中未完成的事项。',
    '   - 接手步骤：新账号先按清单逐个创建同名项目并写入项目说明，再重建定时任务，最后回复一份核对清单给我确认。',
    '4. 拿不准的信息在 Prompt 里标「待确认」，不要编造。'].join('\n') },
  task: { title: '任务转接Prompt', text: [
    '【任务转接】请把你最近在做、还没完成的任务整理成一份简洁的「转接 Prompt」，我会交给另一个有额度的 Hark 账号继续做。不用覆盖所有窗口或全部在途工作，也不用让对方完全像你。',
    '',
    '只整理，不要继续做任务，也不要改动任何项目或文件。把转接 Prompt 放在一个代码块里输出，方便我整段复制。内容包括：',
    '- 任务目标和用户需求',
    '- 已完成的',
    '- 进行中 / 卡住的（卡在哪里）',
    '- 下一步',
    '- 关键文件、链接、仓库和分支（不写密码、密钥或验证码）',
    '- 用户定的规矩和偏好',
    '拿不准的地方标「待确认」，不要编造。尽量简短。'].join('\n') }
};
async function sendCommandPrompt(id, key) {
  const acc = cfg.accounts.find(a => a.id === id), c = COMMAND_PROMPTS[key];
  if (!acc || !c) return;
  if (c.confirm) {
    const { response } = await askBox({ type: 'question', buttons: ['发送', '取消'], defaultId: 0, cancelId: 1, noLink: true,
      message: `向「${acc.name}」发送「${c.title}」？`, detail: c.confirm });
    if (response !== 0) return;
  }
  log('INFO', `发送指令 ${key} 账号=${id}`);
  const r = await sendPromptTo(id, c.text);
  if (!r.ok) askBox({ type: 'warning', message: `「${c.title}」没有发送`, detail: r.msg || '' }).catch(() => {});
}
ipcMain.on('menu', (_e, id) => {
  const acc = cfg.accounts.find(a => a.id === id);
  if (!acc) return;
  const alive = !!views.get(id)?.view;
  popMenu([
    { label: '打开', click: () => show(id) },
    splitItem(id),
    { label: '粘贴链接打开…', click: () => pasteLinkOpen(id) },
    { label: '页面', submenu: [
      { label: '重新加载页面', enabled: alive, click: () => views.get(id)?.view?.webContents.reload() },
      fixItem(id)] },
    { label: '常驻（不占名额，保持在线）', type: 'checkbox', checked: !!acc.pinned, click: () => setPinned(id, !acc.pinned) },
    moveToGroupItem(acc),
    { type: 'separator' },
    { label: acc.flag ? `通知与状态（${acc.flag}）` : '通知与状态', submenu: [
      { label: '刷新额度', click: () => refreshQuota(id) },
      { label: '清除通知状态（恢复默认）', enabled: !acc.flag && !!taskView(id)?.dot, click: () => clearTaskNotice(id) },
      acc.flag ? { label: '取消「不可用」标记', submenu: [{ label: '取消「不可用」标记', click: () => setFlag(id, '') }] }
        : { label: '标记为不可用', submenu: ['额度用尽', '额度异常', '账号受限', '登录失效', '不可用'].map(n => ({ label: n, click: () => setFlag(id, n) })) }] },
    { label: '休眠', submenu: [{ label: '立即休眠', enabled: alive && id !== current, click: () => { closeView(id); push(); } }] },
    { type: 'separator' },
    { label: '账号', submenu: [
      { label: '重命名', click: () => sidebar.webContents.send('edit', id) },
      { label: '更换头像…', click: () => pickAvatar(id) },
      { label: '恢复默认头像', enabled: !!acc.avatar, click: () => clearAvatar(id) },
      autoProfileItem(acc),
      { label: '立即同步昵称头像', enabled: !!acc.autoProfile && !acc.flag, click: () => syncProfile(id, true) },
      { type: 'separator' },
      { type: 'separator' },
      { label: '删除账号…', click: () => removeAccount(id) }] },
    { label: '本地连接', keepSubmenu: true, submenu: [
      { label: '本地连接（普通）', type: 'checkbox', checked: !!acc.pcKey, click: () => pcLinkMenu(id, !acc.pcKey) },
      { label: '重新发密钥', enabled: !!acc.pcKey, click: async () => { const r = await pcLink.reissue(id); if (!r.ok && r.msg) askBox({ type: 'warning', message: '重新发密钥', detail: r.msg }).catch(() => {}); } },
      { type: 'separator' },
      { label: '创建统筹中心连接…', click: () => roleLinkMenu(id, 'hub') },
      { label: '创建 Agent 传话连接…', click: () => roleLinkMenu(id, 'relay') }] },
    { type: 'separator' },
    { label: '指令', keepSubmenu: true, submenu: [
      { label: '任务转接Prompt', click: () => sendCommandPrompt(id, 'task') },
      { label: '账号转接Prompt…', click: () => sendCommandPrompt(id, 'handoff') }] }
  ]);
});

// ---------- 外观 ----------
// 发给本程序页面的配色：带上特效开关（look.js 按它们给 <html> 打标记）
function lookPal() { return { ...themeVars(themeId()), fxWall: cfg.fxWall !== false, fxMotion: cfg.fxMotion !== false, fxText: cfg.fxText !== false, agentBg: cfg.agentBg || 'fade', fxLive: cfg.fxLive !== false }; }
function paintBg() {
  const p = themeVars(themeId());
  const src = p.dark ? 'dark' : 'light';
  if (nativeTheme.themeSource !== src && cfg.themeMode !== 'system') nativeTheme.themeSource = src; // 跟随系统时不改，避免反复触发
  try { win.setBackgroundColor(p.bg); } catch {}
  if (titlebar) { try { win.setTitleBarOverlay({ color: p.title, symbolColor: p.txt, height: TITLE_H }); } catch {} }
  for (const v of [sidebar, titlebar, ...Object.values(pages)]) if (v) try { v.setBackgroundColor(p.bg); } catch {}
  for (const e of views.values()) if (e.view) try { e.view.setBackgroundColor(p.bg); } catch {}
  syncWallMouse(); // 动态壁纸的鼠标视差
  if (cfg.simpleSkin) restyleHarkViews();
  restyleChatView(); // ChatGPT 美化跟着换色（开关关着时什么都不做）
}
function setScale(x) {
  cfg.uiScale = Math.min(1.5, Math.max(0.8, Math.round(x * 100) / 100));
  saveCfg();
  for (const v of [sidebar, ...Object.values(pages)]) if (v && !v.webContents.isDestroyed()) v.webContents.setZoomFactor(cfg.uiScale);
  layout(); push();
}
const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const SETTERS = {
  theme: v => {
    if (v === 'system') return SETTERS.themeMode('system'); // 旧版的「跟随系统」
    if (!THEMES[v]) return; cfg.theme = v; cfg.themeRotate = 'off';
    if (cfg.themeMode === 'system') cfg.theme = themeHalf(v, nativeTheme.shouldUseDarkColors); // 跟随系统时，点风格只换风格
    if (THEMES[cfg.theme].dark) cfg.lastDark = cfg.theme; else cfg.lastLight = cfg.theme; paintBg(); },
  // 昼 / 夜 / 跟随系统：只在当前风格里切换
  themeMode: v => { if (!['day', 'night', 'system'].includes(v)) return; cfg.themeRotate = 'off';
    if (v === 'system') { cfg.themeMode = 'system'; nativeTheme.themeSource = 'system'; }
    else { cfg.themeMode = 'fixed'; cfg.theme = themeHalf(cfg.theme, v === 'night'); }
    paintBg(); },
  themeRotate: v => { if (!['off', 'dark', 'light', 'all'].includes(v)) return; cfg.themeRotate = v; paintBg(); },
  fxWall: v => { cfg.fxWall = !!v; syncWallMouse(); restyleChatView(); if (cfg.simpleSkin) restyleHarkViews(); },
  fxMotion: v => { cfg.fxMotion = !!v; },
  agentBg: v => { if (['solid', 'frost', 'fade'].includes(v)) { cfg.agentBg = v; paintBg(); } },
  fxLive: v => { cfg.fxLive = !!v; paintBg(); }, // paintBg 里会 restyleHarkViews（含 Hark 页面的动态壁纸）
  fxText: v => { cfg.fxText = !!v; restyleChatView(); if (cfg.simpleSkin) restyleHarkViews(); },
  font: v => { if (!FONTS[v]) return; cfg.font = v; if (cfg.fontInHark) restyleHarkViews(); restyleChatView(); },
  uiScale: v => setScale(num(v, 0.8, 1.5, 1)),
  harkZoom: v => { cfg.harkZoom = num(v, 0.7, 1.5, 1);
    for (const [id, e] of views) if (e.view && isHark(id)) e.view.webContents.setZoomFactor(cfg.harkZoom);
    placeApprovalView(); sendWallGeo(); }, // 批准卡片宽度跟着 Hark 缩放，和输入框对齐
  liteMode: v => { cfg.liteMode = !!v;
    for (const [id, e] of views) if (e.view && isHark(id)) setReducedMotion(e.view.webContents.debugger, cfg.liteMode);
    restyleHarkViews(); },
  simpleSkin: v => { cfg.simpleSkin = !!v; restyleHarkViews(); },
  fontInHark: v => { cfg.fontInHark = !!v; restyleHarkViews(); },
  menuPrewarm: v => { cfg.menuPrewarm = !!v; if (cfg.menuPrewarm) makeSpareMenu(); else dropSpareMenu(); },
  maxAlive: v => { cfg.maxAlive = Math.round(num(v, 1, 12, 3)); clearTimeout(aliveTimer); aliveTimer = setTimeout(enforceAlive, 1500); },
  discardAfterMin: v => { cfg.discardAfterMin = Math.round(num(v, 3, 240, 10)); },
  pinnedIdleMin: v => { cfg.pinnedIdleMin = Math.round(num(v, 0, 1440, 0)); },
  nativeTitleBar: v => { cfg.nativeTitleBar = !!v; },
  notifyTasks: v => { cfg.notifyTasks = !!v; },
  notifySound: v => { cfg.notifySound = !!v; },
  externalLinks: v => { cfg.externalLinks = !!v; log('INFO', `外部链接用系统浏览器 -> ${cfg.externalLinks}`); },
  showChatGPT: v => { cfg.showChatGPT = !!v;
    if (!cfg.showChatGPT) { if (current === 'chatgpt') show('dashboard'); closeView('chatgpt'); } },
  chatgptSafeMode: v => { cfg.chatgptSafeMode = !!v; log('INFO', `ChatGPT 安全模式 -> ${cfg.chatgptSafeMode}`); applyChatUA(); restyleChatView(); },
  chatLongConv: v => { cfg.chatLongConv = !!v; log('INFO', `ChatGPT 长对话优化 -> ${cfg.chatLongConv}`); restyleChatView(); },
  chatBlockTelemetry: v => { cfg.chatBlockTelemetry = !!v; log('INFO', `ChatGPT 拦截统计脚本 -> ${cfg.chatBlockTelemetry}`); },
  hideUnavailable: v => { cfg.hideUnavailable = !!v; log('INFO', `隐藏不可用账号 -> ${cfg.hideUnavailable}`); },
  chatSkin: v => { cfg.chatSkin = !!v; log('INFO', `ChatGPT 美化 -> ${cfg.chatSkin}`); restyleChatView(); }
};
ipcMain.on('set', (_e, p) => {
  const f = SETTERS[p?.key];
  if (!f) return log('WARN', '未知设置', p?.key);
  try { f(p.value); } catch (e) { log('ERROR', '设置失败', p.key, e.message); }
  saveCfg(); push();
});
ipcMain.on('toggle-theme', () => {
  const dark = themeVars(themeId()).dark;
  SETTERS.themeMode(dark ? 'day' : 'night'); // 同一风格里昼夜互换
  saveCfg(); push();
});
ipcMain.on('reorder', (_e, p) => {
  // 旧格式：账号 id 数组；新格式：{ ids, id, groupId }（拖到别的组 / 未分组时顺便改组）
  const ids = Array.isArray(p) ? p : Array.isArray(p?.ids) ? p.ids : null;
  if (!ids) return;
  if (!Array.isArray(p) && typeof p.id === 'string') setAccountGroup(p.id, p.groupId, true);
  const byId = new Map(cfg.accounts.map(a => [a.id, a]));
  const next = [...new Set(ids)].map(id => byId.get(id)).filter(Boolean);
  for (const a of cfg.accounts) if (!next.includes(a)) next.push(a); // 防止漏掉账号
  cfg.accounts = next; normalizeGroups(); saveCfg(); push();
});
ipcMain.on('install-font', () => { log('INFO', '打开字体安装'); shell.openPath(FONT_FILE); });
ipcMain.handle('restart', async () => { await Promise.race([flushCookies(), new Promise(r => setTimeout(r, 1500))]); saveCfg(); clearTimeout(dataTimer); writeJSON('data.json', data); app.relaunch(); app.exit(0); });
// ---------- GitHub 多账号 ----------
function ghAdd() {
  let n = 2; while (cfg.ghAccounts.some(g => g.id === 'github-' + n)) n++;
  const id = 'github-' + n;
  cfg.ghAccounts.push({ id, name: 'GitHub ' + (cfg.ghAccounts.length + 1) });
  log('INFO', `添加 GitHub 账号 ${id}`);
  saveCfg(); show(id);
  return id;
}
async function ghRename(id) {
  const g = cfg.ghAccounts.find(x => x.id === id); if (!g) return;
  const v = await askText({ title: '重命名 GitHub 账号', label: `给「${g.name}」起个名字（比如 GitHub 用户名）`, value: g.name, max: 30 });
  if (v == null || !v.trim()) return;
  g.name = v.trim().slice(0, 30); saveCfg(); push();
}
async function ghRemove(id) {
  const g = cfg.ghAccounts.find(x => x.id === id); if (!g) return;
  if (cfg.ghAccounts.length <= 1) { askBox({ type: 'info', message: '至少要保留一个 GitHub 账号' }); return; }
  const { response } = await askBox({ type: 'warning', buttons: ['取消', '移除'], defaultId: 0, cancelId: 0,
    message: `移除 GitHub 账号「${g.name}」？`, detail: '会同时清除这个 GitHub 账号在本程序里的登录状态和网页数据，无法恢复。' });
  if (response !== 1) return;
  const wasCur = current === id;
  cfg.ghAccounts = cfg.ghAccounts.filter(x => x.id !== id);
  if (cfg.sleepMin) delete cfg.sleepMin[id];
  if (cfg.ghCurrent === id) cfg.ghCurrent = cfg.ghAccounts[0].id;
  cfg.ghExpanded = ghc.pruneExpanded(cfg.ghExpanded, ghIds());
  if (wasCur) show(ghc.CONSOLE_ID);
  closeView(id); views.delete(id); ghSummary.drop(id);
  saveCfg(); push();
  await session.fromPartition('persist:' + id).clearStorageData().catch(e => log('WARN', '清除 GitHub 分区失败', e.message));
  log('INFO', `移除 GitHub 账号 ${id}`);
}
// 排序：只改 cfg.ghAccounts 的顺序（控制台、标签栏、右键菜单、Ctrl+1–9 都跟着它）；返回有没有变
function ghReorder(ids) {
  const next = ghc.applyOrder(cfg.ghAccounts, ids);
  if (ghc.sameOrder(next.map(g => g.id), ghIds())) return false;
  cfg.ghAccounts = next; cfg.ghExpanded = ghc.pruneExpanded(cfg.ghExpanded, ghIds());
  saveCfg(); push();
  return true;
}
const ghMove = (id, delta) => ghReorder(ghc.moveBy(ghIds(), id, delta));
const ghMoveTo = (id, at) => ghReorder(ghc.moveTo(ghIds(), id, at));
function ghExpand(id, open) {
  const next = ghc.pruneExpanded(ghc.toggleExpanded(cfg.ghExpanded, id, open), ghIds());
  if (ghc.sameOrder(next, cfg.ghExpanded || [])) return;
  cfg.ghExpanded = next; saveCfg(); push();
}
// 在某个 GitHub 账号里打开固定网址（控制台快捷入口 / 右键「常用页面」）
function ghOpen(id, key) {
  if (!isGh(id) || !ghIds().includes(id)) return false;
  const url = key ? ghc.linkUrl(key) : null;
  if (key && !url) return false;
  const fresh = !views.get(id)?.view;
  show(id);
  const wc = views.get(id)?.view?.webContents;
  if (url && wc && !wc.isDestroyed()) wc.loadURL(url).catch(() => {});
  else if (!url && !fresh && wc && !wc.isDestroyed() && wcUrl(wc).startsWith('data:')) wc.loadURL(homeUrl(id)).catch(() => {});
  return true;
}
// 右键菜单（侧栏 GitHub、标签栏「⋯」）：id = 针对哪个账号；不给就用正在看的 / 上次用的
function ghMenu(_e, forId) {
  const act = isGh(forId) && ghIds().includes(forId) ? forId : ghActive(), alive = !!views.get(act)?.view, multi = cfg.ghAccounts.length > 1;
  const go = key => ghOpen(act, key);
  const goUrl = u => { show(act); views.get(act)?.view?.webContents.loadURL(u).catch(() => {}); };
  popMenu([
    { label: 'GitHub 控制台', type: 'checkbox', checked: current === ghc.CONSOLE_ID, click: () => show(ghc.CONSOLE_ID) },
    { label: '打开账号', submenu: [
      ...cfg.ghAccounts.map((g, i) => ({ label: `${g.name}${views.get(g.id)?.view ? '' : '（休眠）'}${i < 9 ? '    Ctrl+' + (i + 1) : ''}`, type: 'checkbox', checked: g.id === current, click: () => show(g.id) })),
      { type: 'separator' },
      { label: '添加 GitHub 账号', click: () => ghAdd() }] },
    { label: `在「${ghName(act)}」打开`, submenu: [
      ...['pulls', 'review', 'issues', 'notifications', 'orgs'].map(k => ({ label: ghc.GH_LINKS[k].label, click: () => go(k) })),
      { label: 'SE-MCRPG 组织', click: () => goUrl('https://github.com/SE-MCRPG') },
      { type: 'separator' },
      { label: '新建令牌（Fine-grained）', click: () => go('token') },
      { label: '令牌设置（Fine-grained）', click: () => goUrl('https://github.com/settings/personal-access-tokens') }] },
    { type: 'separator' },
    splitItem(act),
    { label: '重新加载', enabled: alive, click: () => views.get(act)?.view?.webContents.reload() },
    fixItem(act),
    { type: 'separator' },
    { label: '休眠', submenu: [
      ...sleepItems(cfg.ghAccounts, 'GitHub'),
      { type: 'separator' },
      { label: `休眠其他全部（保留「${ghName(act)}」）`, enabled: ghIds().some(g => g !== act && views.get(g)?.view), click: () => sleepPages(ghIds().filter(g => g !== act), 'GitHub') }] },
    sleepMenu(act),
    { type: 'separator' },
    ...(multi ? [{ label: '排序', submenu: (() => { const i = ghIds().indexOf(act), n = ghIds().length; return [
      { label: '上移    Alt+↑', enabled: i > 0, click: () => ghMove(act, -1) },
      { label: '下移    Alt+↓', enabled: i < n - 1, click: () => ghMove(act, 1) },
      { label: '移到最前', enabled: i > 0, click: () => ghMoveTo(act, 0) },
      { label: '移到最后', enabled: i < n - 1, click: () => ghMoveTo(act, n) }]; })() }] : []),
    { label: `重命名「${ghName(act)}」…`, click: () => ghRename(act) },
    { label: `移除「${ghName(act)}」…`, enabled: multi, click: () => ghRemove(act) }
  ]);
}
ipcMain.on('gh-menu', ghMenu);
ipcMain.on('gh-add', () => ghAdd()); // 标签栏的「+」
ipcMain.on('gh-reorder', (e, ids) => { if (e.sender === ghTabsView?.webContents && Array.isArray(ids)) ghReorder(ids); }); // 标签栏拖动 / Alt+←→ 排序
ipcMain.on('gh-switch', (_e, id) => { const t = ghc.ghNav('tab', { ids: ghIds(), target: id }); show(t); }); // 标签栏点标签 / 键盘选标签

// ---------- GitHub 控制台的摘要：用该账号的分区请求 github.com，读登录用户名、头像、未读通知、待我审查、我的 PR ----------
// 只读少量数字，不保存 Cookie / 令牌，结果只在内存里缓存 5 分钟（失败 1 分钟）；日志只写账号 id 和成功 / 失败，不写页面内容
const ghSummary = new ghc.SummaryCache({ ttl: 5 * 60000, failTtl: 60000 });
const GH_FETCH_MS = 8000;
async function ghGet(ses, url, accept) {
  const r = await ghc.timeout(ses.fetch(url, { cache: 'no-store', credentials: 'include', redirect: 'follow',
    headers: { accept: accept || 'text/html', ...(accept === 'application/json' ? { 'x-requested-with': 'XMLHttpRequest' } : {}) }, signal: AbortSignal.timeout(GH_FETCH_MS) }), GH_FETCH_MS + 500);
  return r;
}
async function ghPage(ses, url, accept) {
  try { const r = await ghGet(ses, url, accept); const t = await ghc.timeout(r.text(), GH_FETCH_MS); return { status: r.status, html: t, text: t }; }
  catch (e) { return { status: 0, html: '', text: '', error: ghc.shortError(e) }; }
}
async function ghAvatar(ses, login) {
  try {
    const r = await ghGet(ses, ghc.SUMMARY_URLS.avatar(login), 'image/*');
    const type = String(r.headers.get('content-type') || '').split(';')[0].trim();
    if (!r.ok || !/^image\/(png|jpeg|gif|webp)$/.test(type)) return '';
    const buf = Buffer.from(await ghc.timeout(r.arrayBuffer(), GH_FETCH_MS));
    return buf.length && buf.length <= 256 * 1024 ? `data:${type};base64,${buf.toString('base64')}` : '';
  } catch { return ''; }
}
async function ghFetchSummary(id) {
  const ses = webSession(id);
  const review = await ghPage(ses, ghc.SUMMARY_URLS.review);
  if (!review.status) throw Error(review.error || '网络失败');
  const first = ghc.buildSummary({ review });
  if (first.signedIn !== true) { if (first.signedIn == null) throw Error('读不到登录状态'); return first; }
  const [mine, indicator] = await Promise.all([ghPage(ses, ghc.SUMMARY_URLS.mine), ghPage(ses, ghc.SUMMARY_URLS.indicator, 'application/json')]);
  const has = indicator.status >= 200 && indicator.status < 300 ? ghc.parseIndicator(indicator.text) : null;
  const [unread, avatar] = await Promise.all([has ? ghPage(ses, ghc.SUMMARY_URLS.unread) : Promise.resolve(null), ghAvatar(ses, first.login)]);
  const sum = ghc.buildSummary({ review, mine, indicator, unread: unread || undefined });
  return { ...sum, avatar };
}
function ghCards() {
  ghSummary.keep(ghIds());
  return cfg.ghAccounts.map(g => ghc.cardView({ id: g.id, name: g.name, alive: !!views.get(g.id)?.view }, ghSummary.peek(g.id),
    { loading: ghSummary.loading(g.id), current, last: ghActive() }));
}
const ghConsoleSender = e => e.senderFrame === e.sender.mainFrame && pages[ghc.CONSOLE_ID]?.webContents === e.sender && e.sender.getURL().startsWith('file:');
ipcMain.handle('gh-console', async (e, a) => {
  if (!ghConsoleSender(e)) return { ok: false, msg: '只能在 GitHub 控制台里用' };
  const op = a?.op, id = a?.id, valid = isGh(id) && ghIds().includes(id);
  try {
    if (op === 'cards') return { ok: true, cards: ghCards() };
    if (op === 'summary') { // 读摘要：id 只读一个，不给就全部；force = 刷新按钮（忽略缓存）
      const ids = id ? (valid ? [id] : []) : ghIds();
      await Promise.all(ids.map(x => ghSummary.load(x, ghFetchSummary, { force: !!a.force }).then(r => {
        if (r?.error) log('WARN', `GitHub 摘要读取失败 ${x}：${r.error}`);
      })));
      return { ok: true, cards: ghCards() };
    }
    if (op === 'open') return { ok: valid && ghOpen(id, a.link || '') };
    if (op === 'add') { ghAdd(); return { ok: true }; }
    if (op === 'reorder') { ghReorder(a.ids); return { ok: true }; } // 拖动卡片 / 折叠行
    if (!valid) return { ok: false, msg: '这个 GitHub 账号已经不在了' };
    if (op === 'rename') { await ghRename(id); return { ok: true }; }
    if (op === 'remove') { await ghRemove(id); return { ok: true }; }
    if (op === 'sleep-now') return { ok: sleepPages([id], 'GitHub') > 0 };
    if (op === 'sleep-set') { const v = a.value == null || a.value === '' ? null : Number(a.value); setSleep(id, v); return { ok: true }; }
    if (op === 'menu') { ghMenu(null, id); return { ok: true }; }
    if (op === 'move') { ghMove(id, Number(a.delta) < 0 ? -1 : 1); return { ok: true }; } // Alt+↑↓
    if (op === 'expand') { ghExpand(id, a.open == null ? null : !!a.open); return { ok: true }; }
  } catch (err) { log('WARN', `GitHub 控制台操作失败 ${op}`, err?.message); return { ok: false, msg: '操作失败' }; }
  return { ok: false, msg: '不支持的操作' };
});

// ---------- 邮箱（网易163 / QQ邮箱 / Gmail，多个邮箱各自一个分区）----------
const GMAIL_HINT = 'Google 经常拦截内嵌浏览器里的登录（提示「此浏览器或应用可能不安全」）。HarkTabs 已经用了和 ChatGPT 一样的办法（登录页换成 Firefox 标识），' +
  '如果还是登录不了，就只能在系统浏览器里用 Gmail，这边没有别的办法了。';
function mailAdd(provider) {
  const pr = MAIL_PROVIDERS[provider]; if (!pr) return '';
  let n = 1; while (cfg.mailAccounts.some(m => m.id === 'mail-' + n)) n++;
  const id = 'mail-' + n;
  const same = cfg.mailAccounts.filter(m => m.provider === provider).length;
  cfg.mailAccounts.push({ id, provider, name: same ? `${pr.name} ${same + 1}` : pr.name });
  setSleepQuiet(id, MAIL_SLEEP_DEFAULT);
  log('INFO', `添加邮箱 ${id} ${provider}`);
  saveCfg(); show(id);
  if (provider === 'gmail') Promise.resolve(askBox({ type: 'info', message: 'Gmail 登录可能会失败', detail: GMAIL_HINT })).catch(() => {});
  return id;
}
const mailAddItems = () => Object.entries(MAIL_PROVIDERS).map(([k, p]) => ({ label: k === 'gmail' ? `${p.name}（Google 可能拦截登录）` : p.name, click: () => mailAdd(k) }));
function mailAddMenu() { popMenu([{ label: '添加邮箱', enabled: false }, { type: 'separator' }, ...mailAddItems()]); }
async function mailRename(id) {
  const m = mailOf(id); if (!m) return;
  const v = await askText({ title: '重命名邮箱', label: `给「${m.name}」起个名字（比如邮箱地址）`, value: m.name, max: 30 });
  if (v == null || !v.trim()) return;
  m.name = v.trim().slice(0, 30); saveCfg(); push();
}
async function mailRemove(id) {
  const m = mailOf(id); if (!m) return;
  const { response } = await askBox({ type: 'warning', buttons: ['取消', '删除'], defaultId: 0, cancelId: 0,
    message: `删除邮箱「${m.name}」？`, detail: '会同时清除这个邮箱在本程序里的登录状态和网页数据（Cookie、缓存），无法恢复。邮箱里的邮件不受影响。' });
  if (response !== 1) return;
  if (current === id) show(leaveTarget([id]));
  cfg.mailAccounts = cfg.mailAccounts.filter(x => x.id !== id);
  if (cfg.sleepMin) delete cfg.sleepMin[id];
  if (cfg.mailCurrent === id) cfg.mailCurrent = mailActive();
  closeView(id); views.delete(id); mailUnread.delete(id);
  saveCfg(); push();
  await session.fromPartition('persist:' + id).clearStorageData().catch(e => log('WARN', '清除邮箱分区失败', e.message));
  log('INFO', `删除邮箱 ${id}`);
}
// 未读数：只认「收件箱 / Inbox (3)」或标题开头的「(3)」；标题里有收件箱但没数字 = 0；其他标题（打开某封信）保持上次的数
function parseUnread(t, prev) {
  const s = String(t || '');
  let m = s.match(/(?:收件箱|Inbox|未读)\s*[(（](\d{1,5})[)）]/i) || s.match(/^\s*[(（](\d{1,5})[)）]/);
  if (m) return +m[1];
  if (/收件箱|Inbox/i.test(s)) return 0;
  return prev || 0;
}
function mailTitle(id, t) {
  const prev = mailUnread.get(id) || 0, n = parseUnread(t, prev);
  if (n === prev) return;
  if (n) mailUnread.set(id, n); else mailUnread.delete(id);
  push();
}
const mailLabel = m => `${m.name}${mailUnread.get(m.id) ? `（${mailUnread.get(m.id)} 未读）` : ''}${views.get(m.id)?.view ? '' : '（休眠）'}`;
function mailMenu() {
  const act = mailActive();
  if (!act) return mailAddMenu();
  const alive = !!views.get(act)?.view, ids = mailIds();
  const pr = MAIL_PROVIDERS[mailOf(act).provider];
  popMenu([
    { label: `切换邮箱（当前：${mailName(act)}）`, submenu: [
      ...cfg.mailAccounts.map(m => ({ label: `${mailLabel(m)} · ${MAIL_PROVIDERS[m.provider].name}`, type: 'checkbox', checked: m.id === act, click: () => show(m.id) })),
      { type: 'separator' },
      { label: '休眠邮箱', submenu: sleepItems(cfg.mailAccounts, '邮箱') },
      { label: '添加邮箱', submenu: mailAddItems() }] },
    splitItem(act),
    { label: '重新加载', enabled: alive, click: () => views.get(act)?.view?.webContents.reload() },
    fixItem(act),
    { label: '在系统浏览器打开当前页', enabled: alive, click: () => { const u = wcUrl(views.get(act)?.view?.webContents); openExternal(/^https?:/.test(u) ? u : pr.url, 'mail-menu'); } },
    { type: 'separator' },
    { label: `休眠邮箱（自动：${sleepLabel(act)}）`, submenu: [
      ...sleepItems(cfg.mailAccounts, '邮箱'),
      { type: 'separator' },
      { label: `休眠其他全部（保留「${mailName(act)}」）`, enabled: ids.some(i => i !== act && views.get(i)?.view), click: () => sleepPages(ids.filter(i => i !== act), '邮箱') },
      sleepMenu(act)] },
    { type: 'separator' },
    { label: `邮箱（${mailName(act)}）`, submenu: [
      { label: `重命名「${mailName(act)}」…`, click: () => mailRename(act) },
      { label: '添加邮箱', submenu: mailAddItems() },
      ...(isGmail(act) ? [{ label: 'Gmail 登录不了？', click: () => askBox({ type: 'info', message: 'Gmail 登录说明', detail: GMAIL_HINT }) }] : []),
      { type: 'separator' },
      { label: `删除「${mailName(act)}」…`, click: () => mailRemove(act) }] }
  ]);
}
ipcMain.on('mail-menu', mailMenu);
ipcMain.on('mail-switch', (_e, id) => { if (isMail(id) && mailIds().includes(id)) show(id); });

// ---------- 小输入框（重命名 GitHub 账号、粘贴 Cookie）：模态小窗口，结果只走 IPC，不写日志 ----------
const prompts = new Map(); // webContents.id -> { opts, finish, w }
function askText(opts) {
  return new Promise(resolve => {
    const p = themeVars(themeId());
    const w = new BrowserWindow({ parent: win, modal: true, width: 480, height: opts.checks ? 150 + opts.checks.length * 46 : opts.multiline ? 420 : 230, resizable: false, minimizable: false,
      maximizable: false, autoHideMenuBar: true, backgroundColor: p.bg, title: opts.title || 'HarkTabs', icon: path.join(__dirname, 'icon.png'), show: false,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: false, contextIsolation: true, sandbox: true } });
    const id = w.webContents.id;
    let done = false;
    const finish = v => { if (done) return; done = true; prompts.delete(id); resolve(v); };
    prompts.set(id, { opts: { title: opts.title || '', label: opts.label || '', hint: opts.hint || '', value: opts.value || '', multiline: !!opts.multiline,
      secret: !!opts.secret, max: opts.max || 0, ok: opts.ok || '确定', checks: Array.isArray(opts.checks) ? opts.checks : null }, finish, w });
    try { w.setMenuBarVisibility(false); } catch {}
    w.on('closed', () => finish(null));
    w.once('ready-to-show', () => w.show());
    w.loadFile(path.join(__dirname, 'prompt.html')).catch(() => {});
  });
}
ipcMain.handle('prompt-init', e => {
  const p = prompts.get(e.sender.id);
  return p ? { ...p.opts, palette: lookPalLite(), fontv: fontVars(cfg.font) } : null;
});
ipcMain.on('prompt-done', (e, v) => {
  const p = prompts.get(e.sender.id);
  if (!p) return;
  if (p.opts.checks) p.finish(Array.isArray(v) ? v.filter(k => p.opts.checks.some(c => c.key === k && !c.disabled)) : null);
  else p.finish(typeof v === 'string' ? v : null);
  try { p.w.close(); } catch {}
});

// ---------- 主题化消息框 askBox：代替 dialog.showMessageBox(win, …)，跟随当前主题配色 ----------
// 参数和返回值与 Electron showMessageBox 一致：{ type, title, message, detail, buttons, defaultId, cancelId, noLink, checkboxLabel, checkboxChecked, signal }
// → Promise<{ response, checkboxChecked }>，不会 reject。无边框透明模态小窗口（dialog.html），结果只走 IPC；
// noLink 只为兼容（这里本来就不会把按钮画成命令链接）。主窗口不存在 / 已销毁时退回系统对话框。打开后不跟随主题切换。
const boxes = new Map(); // webContents.id -> { opts, finish, w }
const BOX_W = 440 + 20;  // 卡片 440 宽 + 左右各 10px 阴影边（dialog.html 里的 padding）
// 打开本程序小窗口用的配色：特效风格只保留 data-fx 标记（静态描边），不铺壁纸、不开动画和彩字
// 小窗（批准卡片、输入框、弹窗、右键菜单）只用纯色：它们是透明的小窗口，铺壁纸会贴出整张图里错位的一角
const lookPalLite = () => ({ ...themeVars(themeId()), fxWall: false, fxMotion: false, fxText: false, fxLive: false });
function askBox(opts) {
  const o = opts || {};
  const buttons = Array.isArray(o.buttons) && o.buttons.length ? o.buttons.map(b => String(b)) : ['确定'];
  const inRange = v => Number.isInteger(v) && v >= 0 && v < buttons.length;
  // cancelId 没给时和 Electron 一样：找第一个叫「取消 / 否 / cancel / no」的按钮，找不到用 0
  const cancelId = inRange(o.cancelId) ? o.cancelId : Math.max(0, buttons.findIndex(b => /^(取消|否|cancel|no)$/i.test(b.trim())));
  const defaultId = inRange(o.defaultId) ? o.defaultId : -1;
  const checked0 = !!o.checkboxChecked;
  if (!win || win.isDestroyed()) {
    return Promise.resolve().then(() => dialog.showMessageBox(o)).catch(e => { log('WARN', '系统对话框出错', e && e.message); return { response: cancelId, checkboxChecked: checked0 }; });
  }
  const signal = o.signal;
  if (signal && signal.aborted) return Promise.resolve({ response: cancelId, checkboxChecked: checked0 });
  return new Promise(resolve => {
    let w;
    try {
      w = new BrowserWindow({ parent: win, modal: true, width: BOX_W, height: 220, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
        hasShadow: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, title: o.title || 'HarkTabs',
        icon: path.join(__dirname, 'icon.png'), webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: false, contextIsolation: true, sandbox: true } });
    } catch (e) { // 建窗口失败（极少见）：退回系统对话框
      log('WARN', '主题对话框创建失败，改用系统对话框', e && e.message);
      dialog.showMessageBox(win, o).then(resolve, () => resolve({ response: cancelId, checkboxChecked: checked0 }));
      return;
    }
    const id = w.webContents.id;
    let done = false, shown = false, timer = 0;
    const onAbort = () => { finish({ response: cancelId, checkboxChecked: checked0 }); try { w.close(); } catch {} };
    const finish = r => {
      if (done) return; done = true; boxes.delete(id); clearTimeout(timer);
      if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
      resolve(r);
    };
    const reveal = () => { // 按内容量好高度后再显示，居中在主窗口上（夹在主窗口所在显示器的工作区里）
      if (shown || w.isDestroyed()) return; shown = true;
      try {
        const [cw, ch] = w.getContentSize(), b = win.getBounds(), wa = screen.getDisplayMatching(b).workArea;
        const x = Math.round(b.x + (b.width - cw) / 2), y = Math.round(b.y + (b.height - ch) / 2);
        w.setPosition(Math.max(wa.x, Math.min(x, wa.x + wa.width - cw)), Math.max(wa.y, Math.min(y, wa.y + wa.height - ch)));
      } catch {}
      w.show(); w.focus();
    };
    boxes.set(id, { opts: { type: ['info', 'warning', 'error', 'question'].includes(o.type) ? o.type : 'none', title: String(o.title || ''), message: String(o.message ?? ''),
      detail: String(o.detail ?? ''), buttons, defaultId, cancelId, checkboxLabel: o.checkboxLabel ? String(o.checkboxLabel) : '', checkboxChecked: checked0 },
      finish, w, reveal, cancelId, n: buttons.length });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try { w.setMenuBarVisibility(false); } catch {}
    w.on('closed', () => finish({ response: cancelId, checkboxChecked: checked0 })); // Alt+F4 等直接关窗 = 取消
    timer = setTimeout(reveal, 1500); // 页面迟迟没报高度也要显示出来，不能把调用方卡住
    w.loadFile(path.join(__dirname, 'dialog.html')).catch(() => {});
  });
}
ipcMain.handle('box-init', e => {
  const b = boxes.get(e.sender.id);
  return b ? { ...b.opts, palette: lookPalLite(), fontv: fontVars(cfg.font) } : null;
});
ipcMain.on('box-size', (e, h) => {
  const b = boxes.get(e.sender.id);
  if (!b || b.w.isDestroyed()) return;
  try {
    const wa = screen.getDisplayMatching(win.getBounds()).workArea;
    const ch = Math.max(120, Math.min(Math.ceil(Number(h) || 220), wa.height - 40)); // 太高时卡片内部滚动
    b.w.setContentSize(BOX_W, ch);
  } catch {}
  b.reveal();
});
ipcMain.on('box-done', (e, r) => {
  const b = boxes.get(e.sender.id);
  if (!b) return;
  const i = r && Number.isInteger(r.response) && r.response >= 0 && r.response < b.n ? r.response : b.cancelId;
  b.finish({ response: i, checkboxChecked: !!(r && r.checkboxChecked) });
  try { b.w.close(); } catch {}
});

// ---------- 主题化弹出菜单 popThemedMenu：代替 Menu.buildFromTemplate(t).popup()，跟随当前主题配色 ----------
// template 和 Menu.buildFromTemplate 一样：label / click / type('separator' | 'checkbox' | 'radio' | 'normal' | 'submenu') / checked / enabled / visible / submenu / role；
// accelerator、sublabel 等忽略。opt.x / opt.y 是屏幕坐标（DIP），不给就用鼠标位置；opt.webContents：role 项（copy / paste …）作用的页面。
// 透明无边框小窗口（menu.html），挂在主窗口下（总在主窗口上面）、不进任务栏；失焦 / Esc / 点外面关闭；点了菜单项先关窗再执行 click。
let themedMenu = null; // 同一时间只开一个菜单 { w, items, wc, point, workArea, list }
const ROLE_LABEL = { copy: '复制', paste: '粘贴', cut: '剪切', selectAll: '全选', undo: '撤销', redo: '重做', delete: '删除', pasteAndMatchStyle: '粘贴为纯文本', reload: '重新加载' };
const ROLE_RUN = ['copy', 'paste', 'cut', 'selectAll', 'undo', 'redo', 'delete', 'pasteAndMatchStyle', 'reload'];
function closeThemedMenu() {
  const m = themedMenu; themedMenu = null;
  if (m && !m.w.isDestroyed()) try { m.w.close(); } catch {}
}
function popThemedMenu(template, opt = {}) {
  if (!win || win.isDestroyed()) return;
  closeThemedMenu();
  const items = []; // 序号 -> 原模板项（click 留在主进程，渲染进程只拿到序号）
  const ser = list => {
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      if (!x || x.visible === false) continue;
      if (x.type === 'separator') { if (out.length && !out[out.length - 1].sep) out.push({ sep: true }); continue; } // 去掉开头和连续的分隔线（原生菜单也这样）
      const sub = Array.isArray(x.submenu) ? ser(x.submenu) : null;
      const id = items.push(x) - 1;
      out.push({ id, label: String(x.label ?? ROLE_LABEL[x.role] ?? ''), type: x.type || 'normal', checked: !!x.checked,
        enabled: x.enabled !== false && (!sub || sub.length > 0), sub: sub && sub.length ? sub : null });
    }
    while (out.length && out[out.length - 1].sep) out.pop();
    return out;
  };
  const list = ser(template);
  if (!list.length) return;
  let point = screen.getCursorScreenPoint();
  if (Number.isFinite(opt.x) && Number.isFinite(opt.y)) point = { x: Math.round(opt.x), y: Math.round(opt.y) };
  const workArea = screen.getDisplayNearestPoint(point).workArea;
  let w = takeSpareMenu();
  const warm = !!w;
  try {
    if (!w) w = newMenuWindow(workArea);
  } catch (e) { // 建窗口失败（极少见）：退回原生菜单
    log('WARN', '主题菜单创建失败，改用系统菜单', e && e.message);
    try { Menu.buildFromTemplate(template).popup({ window: win }); } catch {}
    return;
  }
  const m = { w, items, wc: opt.webContents || null, point, workArea, list };
  themedMenu = m;
  try { w.setMenuBarVisibility(false); } catch {}
  w.on('blur', () => { if (themedMenu === m) closeThemedMenu(); });
  w.on('closed', () => { if (themedMenu === m) themedMenu = null; });
  if (warm) { try { w.webContents.send('menu-open', menuPayload(m)); } catch {} }
  else w.loadFile(path.join(__dirname, 'menu.html')).catch(() => {});
  setTimeout(makeSpareMenu, 600); // 开了预热：用掉了就再备一个
}
// 预热（设置 › 性能 可开，默认关）：备一个已加载好 menu.html 的隐藏窗口，右键时直接用（建窗口 + 加载页面要一两百毫秒，是之前菜单出得慢的主要原因）
let spareMenu = null;
function newMenuWindow(wa) {
  return new BrowserWindow({ parent: win, show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, focusable: true, width: 200, height: 100, x: wa.x, y: wa.y, title: 'HarkTabs',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), spellcheck: false, contextIsolation: true, sandbox: true } });
}
function makeSpareMenu() {
  if (!cfg.menuPrewarm || !win || win.isDestroyed() || (spareMenu && !spareMenu.w.isDestroyed())) return;
  let w;
  try { w = newMenuWindow(screen.getPrimaryDisplay().workArea); } catch { return; }
  const s = { w, ready: false };
  spareMenu = s;
  try { w.setMenuBarVisibility(false); } catch {}
  w.on('closed', () => { if (spareMenu === s) spareMenu = null; });
  w.webContents.once('did-finish-load', () => { s.ready = true; });
  w.loadFile(path.join(__dirname, 'menu.html')).catch(() => {});
}
function dropSpareMenu() { const s = spareMenu; spareMenu = null; if (s && !s.w.isDestroyed()) try { s.w.close(); } catch {} }
function takeSpareMenu() {
  const s = spareMenu;
  if (!s || s.w.isDestroyed() || !s.ready) return null;
  spareMenu = null;
  return s.w;
}
const menuPayload = m => ({ items: m.list, point: m.point, workArea: m.workArea, palette: lookPalLite(), fontv: fontVars(cfg.font) });
const menuOf = e => (themedMenu && !themedMenu.w.isDestroyed() && themedMenu.w.webContents.id === e.sender.id ? themedMenu : null);
ipcMain.handle('menu-init', e => {
  const m = menuOf(e);
  if (m) return menuPayload(m);
  return spareMenu && !spareMenu.w.isDestroyed() && spareMenu.w.webContents.id === e.sender.id ? { spare: true } : null;
});
ipcMain.on('menu-ready', (e, r) => {
  const m = menuOf(e);
  if (!m || !r) return;
  const wa = m.workArea, n = v => Math.round(Number(v) || 0);
  const width = Math.max(40, Math.min(n(r.width), wa.width)), height = Math.max(20, Math.min(n(r.height), wa.height));
  const x = Math.max(wa.x, Math.min(n(r.x), wa.x + wa.width - width)), y = Math.max(wa.y, Math.min(n(r.y), wa.y + wa.height - height));
  try { m.w.setBounds({ x, y, width, height }); m.w.show(); m.w.focus(); } catch {}
});
ipcMain.on('menu-close', e => { if (menuOf(e)) closeThemedMenu(); });
ipcMain.on('menu-pick', (e, id) => {
  const m = menuOf(e);
  if (!m) return;
  const x = Number.isInteger(id) ? m.items[id] : null;
  closeThemedMenu(); // 先关菜单再执行（click 里可能弹对话框）
  if (!x || x.enabled === false || Array.isArray(x.submenu)) return;
  setImmediate(() => {
    try {
      if (typeof x.click === 'function') {
        // 和原生一样：checkbox 点击时 checked 已经取反、radio 变为选中
        const item = { ...x, checked: x.type === 'checkbox' ? !x.checked : x.type === 'radio' ? true : !!x.checked };
        x.click(item, win, {});
      } else if (x.role && ROLE_RUN.includes(x.role) && m.wc && !m.wc.isDestroyed()) m.wc[x.role]();
    } catch (err) { log('WARN', '菜单项执行出错', err && err.message); }
  });
});

// ---------- ChatGPT 备用登录：粘贴在 Edge 里登录后复制的 __Secure-next-auth.session-token（值不写日志、不导出） ----------
const CHAT_COOKIE = '__Secure-next-auth.session-token';
const COOKIE_CHUNK = 3933; // next-auth 超过这个长度会拆成 .0 / .1 …
const COOKIE_VALUE = /^[A-Za-z0-9._~+/=-]+$/;
function parseSessionCookie(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const named = [];
  const re = /__Secure-next-auth\.session-token(\.(\d+))?["']?\s*[=:\t]\s*["']?([A-Za-z0-9._~+/=-]+)/g;
  let m;
  while ((m = re.exec(s))) named.push({ idx: m[2] == null ? -1 : +m[2], value: m[3] });
  let list;
  if (named.length) {
    const chunks = named.filter(x => x.idx >= 0).sort((a, b) => a.idx - b.idx);
    list = chunks.length ? chunks.map(x => ({ name: `${CHAT_COOKIE}.${x.idx}`, value: x.value }))
      : [{ name: CHAT_COOKIE, value: named[0].value }];
  } else {
    // 只粘了值：多段（每段一行）就按顺序拼起来，再按 next-auth 的方式重新拆
    const parts = s.replace(/^["']|["']$/g, '').split(/\s+/).filter(Boolean);
    if (!parts.length || !parts.every(x => COOKIE_VALUE.test(x))) return null;
    const v = parts.join('');
    if (v.length <= COOKIE_CHUNK) list = [{ name: CHAT_COOKIE, value: v }];
    else { list = []; for (let i = 0; i * COOKIE_CHUNK < v.length; i++) list.push({ name: `${CHAT_COOKIE}.${i}`, value: v.slice(i * COOKIE_CHUNK, (i + 1) * COOKIE_CHUNK) }); }
  }
  if (!list.length || list.some(c => !COOKIE_VALUE.test(c.value)) || list.reduce((n, c) => n + c.value.length, 0) < 20) return null;
  return list;
}
async function setChatCookie(text) {
  const list = parseSessionCookie(text);
  if (!list) return { ok: false, msg: '没认出 Cookie 值。请只复制 __Secure-next-auth.session-token 的「值」那一栏；如果有 .0 和 .1 两段，写成两行：名称=值。' };
  const ses = webSession('chatgpt');
  try {
    const old = await ses.cookies.get({ url: 'https://chatgpt.com' }).catch(() => []);
    for (const c of old) if (c.name === CHAT_COOKIE || c.name.startsWith(CHAT_COOKIE + '.')) await ses.cookies.remove('https://chatgpt.com', c.name).catch(() => {});
    const exp = Math.floor(Date.now() / 1000) + 30 * 86400;
    for (const c of list) await ses.cookies.set({ url: 'https://chatgpt.com/', name: c.name, value: c.value, domain: '.chatgpt.com', path: '/',
      secure: true, httpOnly: true, sameSite: 'lax', expirationDate: exp });
    await ses.cookies.flushStore().catch(() => {});
  } catch (e) {
    log('WARN', 'ChatGPT 登录 Cookie 设置失败（值不记录）', String(e && e.message || '').slice(0, 120).replace(/[A-Za-z0-9._~+/=-]{40,}/g, '…'));
    return { ok: false, msg: '设置失败，详见日志' };
  }
  log('INFO', `ChatGPT 登录 Cookie 已设置（${list.length} 段，值不记录）`);
  cfg.showChatGPT = true; saveCfg();
  show('chatgpt');
  views.get('chatgpt')?.view?.webContents.loadURL(cfg.chatgptUrl).catch(() => {});
  return { ok: true, msg: `已设置（${list.length} 段），正在重新打开 ChatGPT。如果还是没登录，说明这个 Cookie 已过期或复制不完整。` };
}
async function pasteChatCookie() {
  const v = await askText({ title: '粘贴 ChatGPT 登录 Cookie', multiline: true, secret: true, ok: '设置并刷新',
    label: '粘贴 __Secure-next-auth.session-token 的值',
    hint: '在 Edge 里登录 chatgpt.com → F12 → 应用程序 → Cookie → https://chatgpt.com → 找到 __Secure-next-auth.session-token，复制「值」。' +
      '如果是 .0 和 .1 两段，每段一行写成「名称=值」（或按顺序各粘一行值）。只存进 ChatGPT 页面的登录数据，不写日志、不导出。' });
  if (v == null) return;
  const r = await setChatCookie(v);
  askBox({ type: r.ok ? 'info' : 'warning', message: r.msg });
}

ipcMain.on('chat-menu', () => {
  const alive = !!views.get('chatgpt')?.view;
  const go = u => { show('chatgpt'); views.get('chatgpt')?.view?.webContents.loadURL(u).catch(() => {}); };
  popMenu([
    { label: '新对话', click: () => go(cfg.chatgptUrl) },
    splitItem('chatgpt'),
    { label: '重新加载', enabled: alive, click: () => views.get('chatgpt')?.view?.webContents.reload() },
    fixItem('chatgpt'),
    { label: '在系统浏览器打开当前页', enabled: alive, click: () => { const u = views.get('chatgpt')?.view?.webContents.getURL(); if (/^https?:/.test(u || '')) openExternal(u, 'chatgpt-menu'); } },
    { type: 'separator' },
    { label: `休眠（自动：${sleepLabel('chatgpt')}）`, submenu: [
      { label: '立即休眠 ChatGPT 页面', enabled: alive && current !== 'chatgpt', click: () => { closeView('chatgpt'); push(); } },
      sleepMenu('chatgpt')] },
    { label: '外观与加速', submenu: [
      { label: 'ChatGPT 美化（跟随 HarkTabs 主题）', type: 'checkbox', checked: !!cfg.chatSkin, enabled: !cfg.chatgptSafeMode, click: () => { SETTERS.chatSkin(!cfg.chatSkin); saveCfg(); push(); } },
      { label: '长对话优化', type: 'checkbox', checked: !!cfg.chatLongConv, click: () => { SETTERS.chatLongConv(!cfg.chatLongConv); saveCfg(); push(); } },
      { label: '拦截统计脚本', type: 'checkbox', checked: !!cfg.chatBlockTelemetry, click: () => { SETTERS.chatBlockTelemetry(!cfg.chatBlockTelemetry); saveCfg(); push(); } }] },
    { label: cfg.chatgptSafeMode ? '登录与工具（安全模式开）' : '登录与工具', submenu: [
      { label: '粘贴登录 Cookie…（Google 登录不了时用）', click: () => pasteChatCookie() },
      { label: 'ChatGPT 安全模式（不切换浏览器标识，Cloudflare 验证出问题时用）', type: 'checkbox', checked: !!cfg.chatgptSafeMode,
        click: () => { SETTERS.chatgptSafeMode(!cfg.chatgptSafeMode); saveCfg(); push(); if (alive) views.get('chatgpt')?.view?.webContents.reload(); } },
      { label: '复制最近的导航记录（诊断用，只有网址的域名和路径）', enabled: navLog.length > 0, click: () => clipboard.writeText(navText()) }] },
    { type: 'separator' },
    { label: '在侧边栏隐藏（设置里可以再打开）', click: () => { SETTERS.showChatGPT(false); saveCfg(); push(); } }
  ]);
});
// ---------- 下载 ----------
ipcMain.on('dl-open', (_e, id) => openDownload(Number(id)));
ipcMain.on('dl-folder', (_e, id) => { const d = downloads.find(x => x.id === Number(id)); if (d) fs.existsSync(d.path) ? shell.showItemInFolder(d.path) : shell.openPath(downloadsDir()); });
ipcMain.on('dl-cancel', (_e, id) => dlCancel(Number(id)));
ipcMain.on('dl-dismiss', (_e, id) => dlDismiss(Number(id)));
ipcMain.on('open-downloads', () => shell.openPath(downloadsDir()));

// ---------- 通知 / 更新 / 备份 ----------
ipcMain.handle('test-notify', () => {
  if (!notifySupported()) return { ok: false, msg: '这台电脑的系统不支持通知' };
  const ok = toast({ title: 'HarkTabs · 测试通知', body: '通知正常 ✓ 任务完成、需要你输入、任务异常时会这样提醒你', onClick: bringToFront });
  return { ok, msg: ok ? (isPortable() ? '已发送。免安装版如果没看到通知，点「创建开始菜单快捷方式」后再试' : '已发送，看看屏幕右下角') : '发送失败，详见日志' };
});
ipcMain.handle('notify-shortcut', () => makeStartMenuShortcut());
ipcMain.handle('export-config', () => exportConfig());
ipcMain.handle('import-config', () => importConfig());
ipcMain.on('gear-menu', () => {
  popMenu([
    { label: '设置', click: () => show('settings') },
    { label: '在当前账号打开链接…', enabled: !!targetHarkAccount(), click: () => pasteLinkOpen(targetHarkAccount()) },
    { type: 'separator' },
    { label: '备份配置', submenu: [
      { label: '导出配置…', click: () => backupAndReport(exportConfig) },
      { label: '导入配置…', click: () => backupAndReport(importConfig) }] },
    { label: '打开日志文件夹', click: () => shell.openPath(path.join(app.getPath('userData'), 'logs')) }
  ]);
});

app.whenReady().then(() => {
  log('INFO', `启动 v${VERSION} electron=${process.versions.electron} 系统=${process.platform} ${require('os').release()}`);
  try { // 上次没走正常退出（被系统强退 / GPU 进程不可用时 Chromium 直接结束程序）：把当时最后的 ChatGPT 导航写进日志
    if (fs.existsSync(file('running.lock'))) {
      let nav = '';
      try { nav = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'logs', 'chatgpt-nav.json'), 'utf8')).slice(-10).map(n => `${n.t} ${n.where} ${n.kind} ${n.url}`).join('\n'); } catch {}
      log('WARN', '上次没有正常退出（可能是程序被强制结束）' + (nav ? '，当时最后的 ChatGPT 导航：\n' + nav : ''));
    }
    fs.writeFileSync(file('running.lock'), String(process.pid));
  } catch {}
  Menu.setApplicationMenu(null);
  const rawCfg = readJSON('config.json', {});
  cfg = { ...DEFAULT_CFG, ...rawCfg };
  delete cfg.ghToken; // 检查更新已移除：以前保存的令牌下次保存配置时一并清掉
  cfg.sleepMin = sanitizeSleep(rawCfg);
  delete cfg.chatKeepAlive;
  if (!Array.isArray(cfg.accounts) || !cfg.accounts.length) cfg.accounts = structuredClone(DEFAULT_CFG.accounts);
  cfg.hideUnavailable = !!cfg.hideUnavailable;
  normalizeGroups();
  brainPolicy.normalize(cfg);
  if (!Array.isArray(cfg.mcp)) cfg.mcp = [];
  { // v0.10.3：HarkMCP 文件夹缺 hark_mcp.py 或未配置 → 改用自带的；电脑 MCP 条目同样改指向自带脚本
    const r = pcLinkLib.startupMigrate(cfg, { bundledDir: HARKMCP_DIR, exists: f => fs.existsSync(f) });
    if (r.changed) log('INFO', `本地连接：改用自带的 HarkMCP ${r.dir}${r.repointed.length ? `，已改指向的服务条目 ${r.repointed.length} 个` : ''}${r.prevDir ? `（原文件夹 ${r.prevDir}）` : ''}`); }
  if (cfg.pcLink.accessVersion < 2) {
    const selected = pcLinkLib.pickEntries(cfg.mcp, cfg.pcLink);
    const service = cfg.mcp.find(m => m.id === selected.serviceId);
    if (service?.auto && mcpAccess.describe(accessService(service)).keys.some(k => k.enabled && k.permission !== 'none')) cfg.pcLink.enabled = true;
    cfg.pcLink.accessVersion = 2;
  }
  if (cfg.pcLink.accessVersion < 3) {
    // v3：文件访问范围。已有 HarkMCP 配置迁移为「沙箱模式」（读取整个磁盘，工作区外写入要确认），启动后提示一次，可改回「受限」
    try {
      const selected = pcLinkLib.pickEntries(cfg.mcp, cfg.pcLink);
      const service = cfg.mcp.find(m => m.id === selected.serviceId) || cfg.mcp.find(m => pcLinkLib.isServiceEntry(m));
      if (service && pcLinkLib.isServiceEntry(service) && mcpAccess.migrateFileAccess(accessService(service))) {
        fileAccessNotice = service.id;
        log('INFO', '本地连接：文件访问范围已迁移为「沙箱模式」');
      }
    } catch (error) { log('WARN', '本地连接：文件访问范围迁移失败（保持受限）', error.message); }
    cfg.pcLink.accessVersion = 3;
  }
  for (const a of cfg.accounts) if (a && a.pcKey !== undefined && !(typeof a.pcKey === 'string' && /^[a-z0-9][a-z0-9-]{0,60}$/.test(a.pcKey))) delete a.pcKey;
  if (!cfg.importedExtra || typeof cfg.importedExtra !== 'object') cfg.importedExtra = {};
  if (!Array.isArray(cfg.ghAccounts)) cfg.ghAccounts = [];
  cfg.ghAccounts = cfg.ghAccounts.filter((g, i, arr) => g && isGh(g.id) && arr.findIndex(x => x && x.id === g.id) === i)
    .map(g => ({ id: g.id, name: String(g.name || 'GitHub').slice(0, 30) }));
  if (!cfg.ghAccounts.length) cfg.ghAccounts = [{ id: 'github', name: 'GitHub 1' }];
  if (!ghIds().includes(cfg.ghCurrent)) cfg.ghCurrent = cfg.ghAccounts[0].id;
  cfg.ghExpanded = ghc.pruneExpanded(cfg.ghExpanded, ghIds());
  if (!Array.isArray(cfg.mailAccounts)) cfg.mailAccounts = [];
  cfg.mailAccounts = cfg.mailAccounts.filter((m, i, arr) => m && isMail(m.id) && MAIL_PROVIDERS[m.provider] && arr.findIndex(x => x && x.id === m.id) === i)
    .map(m => ({ id: m.id, provider: m.provider, name: String(m.name || MAIL_PROVIDERS[m.provider].name).slice(0, 30) }));
  if (!mailOf(cfg.mailCurrent)) cfg.mailCurrent = mailActive();
  cfg.phoneSync = phoneSyncLib.normalizeConfig(cfg.phoneSync);
  if (cfg.theme === 'dark') cfg.theme = 'violet';
  if (cfg.theme === 'light') cfg.theme = 'cream';
  if (cfg.theme === 'system') { cfg.theme = 'cream'; cfg.themeMode = 'system'; } // 旧版「跟随系统」→ 暖米白风格 + 跟随系统
  if (!['fixed', 'system'].includes(cfg.themeMode)) cfg.themeMode = 'fixed';
  let sysDark = nativeTheme.shouldUseDarkColors; // Windows 改强调色、切高对比等也会触发 updated；只在明暗真的变了时重绘
  nativeTheme.on('updated', () => {
    const dk = nativeTheme.shouldUseDarkColors; if (dk === sysDark) return; sysDark = dk;
    if (cfg.themeMode === 'system' && cfg.themeRotate === 'off') { paintBg(); push(); }
  });
  saveCfg();
  data = readJSON('data.json', {});
  data.quota ||= {}; data.history ||= {}; data.hourly ||= {};
  brainStore = readJSON('brain.json', readJSON('brain.json.bak', { connections: [], jobs: [], transport: {} }));
  brainStore.transport ||= {};
  taskNotificationPolicy = new TaskNotificationPolicy({ store: brainStore.transport, legacySource: legacyTaskOrigin,
    changed: () => { saveBrainStore(); for (const [id, t] of tasks) taskNotificationPolicy?.prune(id, t, classify); push(); } });
  for (const conversations of Object.values(brainStore.transport.taskOrigins)) for (const origin of Object.values(conversations || {})) {
    if (Number.isSafeInteger(origin?.order)) taskOriginOrder = Math.max(taskOriginOrder, origin.order);
  }
  brainTransport = new HarkTransport({ config: () => cfg, store: brainStore.transport,
    sessionFor: id => session.fromPartition('persist:' + id), quota: id => data.quota[id],
    save: saveBrainStore, changed: push, onTaskOrigin: markTaskOrigin, onTaskAccepted: acceptTaskOrigin });
  brainEngine = new BrainEngine({ config: () => cfg, store: brainStore,
    save: saveBrainStore, changed: push, transport: brainTransport });
  handoffStore = handoffStorage.readStore(file('handoff.json'));
  handoffCoordinator = new HandoffCoordinator({ config: () => cfg, store: handoffStore,
    transport: brainTransport, quota: id => data.quota[id], save: saveHandoffStore,
    changed: () => { syncHandoffPower(); push(); }, quotaMaxAgeMs: 120000,
    writeBundle: (bundle, task) => handoffStorage.writeBundle(handoffBundleRoot(task), bundle, task) });
  cfg.modelProfiles = (Array.isArray(cfg.modelProfiles) ? cfg.modelProfiles : []).flatMap(p => { try { return [modelProfile(p)]; } catch { return []; } });
  modelSecrets = readJSON('model-secrets.json', {});
  modelClient = new ModelClient({ fetch: (...args) => net.fetch(...args) });
  localCoordinator = new LocalCoordinator({config:()=>cfg,store:brainStore,engine:brainEngine,transport:brainTransport,
    modelClient,profiles:()=>cfg.modelProfiles,keyFor,save:saveBrainStore,changed:push});
  saveCfg(); saveBrainStore();
  syncBrainServer();

  for (const a of cfg.accounts) if (brainPolicy.participates(cfg, a)) brainTransport.restoreSession(a.id).catch(() => {});
  for (const a of cfg.accounts) if (handoffStore.groups.some(g => g.memberIds.includes(a.id))) brainTransport.restoreSession(a.id).catch(() => {});

  const p0 = themeVars(themeId());
  const frameOpts = cfg.nativeTitleBar ? {} : { titleBarStyle: 'hidden', titleBarOverlay: { color: p0.title, symbolColor: p0.txt, height: TITLE_H } };
  win = new BaseWindow({ width: 1360, height: 860, minWidth: 900, minHeight: 560, title: APP_LABEL, backgroundColor: p0.bg, show: true,
    icon: path.join(__dirname, 'icon.png'), ...frameOpts });
  hookSession(session.defaultSession); // 本程序自己的页面
  const preload = path.join(__dirname, 'preload.js');
  if (fileAccessNotice) setTimeout(showFileAccessNotice, 4000);
  const mk = (file, query) => {
    const v = new WebContentsView({ webPreferences: { preload, spellcheck: false } });
    win.contentView.addChildView(v); hookKeys(v.webContents);
    // 程序自己的页面里点到外部链接（比如本地 agent 回复里的网址）：交给系统浏览器，页面本身不跳走、也不开空白窗口
    const outside = url => /^(https?:|mailto:)/i.test(url || '');
    v.webContents.setWindowOpenHandler(({ url }) => { if (outside(url)) openExternal(url, file); return { action: 'deny' }; });
    v.webContents.on('will-navigate', (e, url) => { if (outside(url)) { e.preventDefault(); openExternal(url, file); } });
    v.webContents.on('did-finish-load', () => { if (v !== titlebar) v.webContents.setZoomFactor(cfg.uiScale); push(); });
    let crashes = [];
    v.webContents.on('render-process-gone', (_e, d) => { // 程序自己的页面崩了：自动重载（1 分钟内最多 3 次）
      log('ERROR', '界面进程崩溃 ' + crashInfo(file, v.webContents, d));
      crashes = crashes.filter(t => Date.now() - t < 60000); crashes.push(Date.now());
      if (crashes.length <= 3) setTimeout(() => { try { if (!v.webContents.isDestroyed()) v.webContents.loadFile(path.join(__dirname, file), query ? { query } : undefined); } catch (e) { log('WARN', '重载界面失败', e); } }, 500);
    });
    v.webContents.loadFile(path.join(__dirname, file), query ? { query } : undefined);
    return v;
  };
  if (!cfg.nativeTitleBar) titlebar = mk('titlebar.html');
  sidebar = mk('sidebar.html');
  pages.dashboard = mk('dashboard.html');
  pages.agent = mk('sessions.html'); // 本地 agent：直接接 Codex / Antigravity / ZCode 的会话（原来只有界面的 agent.html 还留给「本地调度」）
  pages.dispatch = mk('agent.html', { mode: 'control' });
  pages.mcp = mk('mcp.html');
  pages['mcp-local'] = mk('mcp-local.html');
  pages['mcp-collaboration'] = mk('mcp-collaboration.html');
  pages.handoff = mk('handoff.html');
  pages.hub = mk('hub.html');
  pages.settings = mk('settings.html');
  pages.brain = mk('brain.html');
  pages.local = mk('local.html');
  pages.registration = mk('registration.html');
  pages[ghc.CONSOLE_ID] = mk('github.html');
  ghTabsView = mk('ghtabs.html'); ghTabsView.setVisible(false);
  splitBar = mk('splitbar.html'); try { splitBar.setBackgroundColor('#00000000'); } catch {} detachView(splitBar);
  registration = installRegistration({ ipcMain, safeStorage, dialog, nativeImage,
    webmail: {
      accounts: () => cfg.mailAccounts.map(m => ({ id: m.id, name: m.name, provider: m.provider })),
      providerFor: id => mailOf(id)?.provider,
      ensureMail: id => { if (!mailOf(id)) throw Error('邮箱不存在'); if (!views.get(id)?.view) createView(id); },
      getMail: id => views.get(id)?.view?.webContents,
      showMail: id => show(id)
    },
    page: () => pages.registration, window: () => win, read: readJSON,
    write: (name, value) => {
      const target = file(name), pending = target + '.new';
      fs.writeFileSync(pending, JSON.stringify(value, null, 2));
      if (fs.existsSync(target)) fs.copyFileSync(target, target + '.bak');
      try { fs.renameSync(pending, target); }
      catch (error) { if (error.code !== 'EXDEV') throw error; fs.copyFileSync(pending, target); fs.unlinkSync(pending); }
    }, changed: () => { syncRegistrationPower(); push(); },
    getContents: id => views.get(id)?.view?.webContents,
    otherContents: id => {
      const main = views.get(id)?.view?.webContents;
      return main ? BrowserWindow.getAllWindows().map(w => w.webContents).filter(wc => wc !== main && wc.session === main.session) : [];
    },
    openAccount: id => show(id),
    createAccount: run => {
      if (!cfg.accounts.some(a => a.id === run.accountId)) {
        cfg.accounts.push({ id: run.accountId, name: run.nickname });
        saveCfg();
      }
    },
    mirror: (run, template) => {
      const a = cfg.accounts.find(a => a.id === run.accountId);
      if (a) { a.name = run.nickname; a.avatar = template.avatar; a.autoProfile = true; saveCfg(); push(); }
    }
  });
  win.on('resize', layout);

  for (const ev of ['resized', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'moved', 'show'])
    try { win.on(ev, relayoutSoon); } catch {}
  try { screen.on('display-metrics-changed', relayoutSoon); screen.on('display-added', relayoutSoon); screen.on('display-removed', relayoutSoon); } catch {}
  win.on('closed', () => { mainClosed = true; mcpStopAll(); clearTimeout(dataTimer); try { writeJSON('data.json', data); } catch {} app.quit(); });
  paintBg();
  layout();
  show('dashboard');
  win.show(); win.focus();
  for (const m of cfg.mcp) if (m.auto) mcpStart(m.id);
  if (cfg.phoneSync.auto) startPhoneSync();
  pcLink.restore(); // 本地连接：只在上次是开着的（且勾了「启动时恢复」）时才启动
  wakePinned();
  setInterval(enforceAlive, 60000);
  setInterval(flushCookies, 2 * 60000); // 登录状态定期落盘
  let lastTheme = themeId();
  setTimeout(makeSpareMenu, 3000); // 启动稳定后备好右键菜单窗口
  setInterval(() => { if (themeId() !== lastTheme) { lastTheme = themeId(); paintBg(); push(); } }, 60000); // 每日轮换
  loadAuth();
  setTimeout(probeMissing, 30000);
  setInterval(refreshAll, cfg.quotaEveryMin * 60000);
  setInterval(pollHandoffQuota, 30000);
  setInterval(scheduleHandoffTick, 5000);
  setTimeout(pollHandoffQuota, 4000);
  setTimeout(refreshAll, 3000);
  cfg.accounts.forEach((a, i) => { taskOf(a.id).next = Date.now() + 4000 + i * 700; }); // 启动后错开时间查任务状态
  setInterval(taskTick, 1000);
  setInterval(profileTick, 5 * 60000); setTimeout(profileTick, 20000); // 自动同步昵称头像：只用分区查，不唤醒页面；每个账号 30 分钟内最多一次
  win.on('focus', () => setTimeout(checkClipboard, 150)); setTimeout(checkClipboard, 2500);
  // 性能：主窗口失去焦点（打开输入框 / 弹窗、切到别的程序）时暂停所有视图里的动态壁纸，回来再继续。
  // 以前弹窗开着时背后几层壁纸画布还在每秒画 60 帧，弹窗里选字、打字会卡
  const liveAll = on => { for (const wc of require('electron').webContents.getAllWebContents()) { try { if (!wc.isDestroyed()) wc.executeJavaScript(`window.FxLive&&window.FxLive.pause&&window.FxLive.pause(${!on})`, false).catch(() => {}); } catch {} } };
  win.on('blur', () => liveAll(false)); win.on('focus', () => liveAll(true));
});
// 只有主窗口关掉才退出；关掉登录弹窗、输入框等小窗口绝不退出程序
let mainClosed = false;
app.on('window-all-closed', () => {
  if (mainClosed || !win || (win.isDestroyed && win.isDestroyed())) app.quit();
  else log('WARN', 'window-all-closed 但主窗口还在，忽略');
});
// ---------- 登录状态落盘 ----------
// Chromium 的 Cookie 是攒一阵才写进磁盘的；程序被直接关掉 / 崩溃 / 关机时，最近登录的状态可能没写进去，下次打开就像没登录过。
// 所以：每 2 分钟、页面休眠时、退出前，都主动写一次。
function allSessions() {
  const set = new Set();
  try { for (const wc of require('electron').webContents.getAllWebContents()) { try { if (!wc.isDestroyed() && wc.session) set.add(wc.session); } catch {} } } catch {}
  return [...set];
}
const flushCookies = () => Promise.all(allSessions().map(ses => ses.cookies.flushStore().catch(() => {})));
let quitFlushed = false;
app.on('before-quit', e => { // 退出前等登录 Cookie 写完（最多 1.5 秒），再继续退出
  if (quitFlushed) return;
  quitFlushed = true; e.preventDefault();
  Promise.race([flushCookies(), new Promise(r => setTimeout(r, 1500))]).finally(() => app.quit());
});
let quitCleaned = false;
app.on('before-quit', () => { if (quitCleaned) return; quitCleaned = true; pcLink.flushClipboard(); commandConfirm.close(); registration?.close(); handoffCoordinator?.close(); if (handoffPowerId !== null) { powerSaveBlocker.stop(handoffPowerId); handoffPowerId = null; } log('INFO', '退出'); mcpStopAll(true); localCoordinator?.close(); brainEngine?.close(); brainServer?.close(); brainServer?.closeAllConnections(); stopPhoneSync(true); stopCodexBridge(); stopAgyBridge(); stopZcodeBridge(); });
app.on('will-quit', () => { try { fs.unlinkSync(file('running.lock')); } catch {} });
app.on('render-process-gone', (_e, wc, d) => { try { log('ERROR', '渲染进程退出 ' + crashInfo(`wc=${wc?.id}`, wc, d)); } catch {} });
let gpuCrashes = 0;
app.on('child-process-gone', (_e, d) => {
  try {
    if (d.reason === 'clean-exit') return;
    log('ERROR', `子进程异常 type=${d.type} reason=${d.reason} exitCode=${d.exitCode} name=${d.name || d.serviceName || ''}`);
    if (d.type === 'GPU') {
      gpuCrashes++;
      log('WARN', `GPU 进程第 ${gpuCrashes} 次崩溃（会自动重启，不退出程序）当前页面=${current}`);
      if (current === 'chatgpt' && navLog.length) log('INFO', '最近的 ChatGPT 导航：\n' + navText());
    }
  } catch {}
});
