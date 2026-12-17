package com.smile.harktabs

import android.graphics.Color

import org.json.JSONObject

/** 在页面最早时刻注入：包一层 fetch / XHR，看到含 harkTokens 的 JSON 就发给本机，只读不改 */
const val QUOTA_JS = """
(function(){
  if (window.__harkTabsQuota) return; window.__harkTabsQuota = 1;
  function find(o, d){
    if (!o || typeof o !== 'object' || d > 14) return null;
    if (o.harkTokens && typeof o.harkTokens === 'object') return o.harkTokens;
    for (var k in o) { try { var r = find(o[k], d + 1); if (r) return r; } catch (e) {} }
    return null;
  }
  var last = '';
  function send(m){
    try {
      var s = JSON.stringify(m); if (s === last) return; last = s;
      if (window.HarkTabsNative && window.HarkTabsNative.postMessage) window.HarkTabsNative.postMessage(s);
    } catch (e) {}
  }
  function check(t){
    if (typeof t !== 'string' || t.indexOf('harkTokens') < 0) return;
    try { var m = find(JSON.parse(t), 0); if (m) send(m); } catch (e) {}
  }
  var of = window.fetch;
  if (of) {
    window.fetch = function(){
      var p = of.apply(this, arguments);
      try {
        p.then(function(r){
          try {
            var ct = (r.headers && r.headers.get('content-type')) || '';
            if (ct.indexOf('json') >= 0) r.clone().text().then(check, function(){});
          } catch (e) {}
        }, function(){});
      } catch (e) {}
      return p;
    };
  }
  var X = window.XMLHttpRequest;
  if (X && X.prototype) {
    var os = X.prototype.send;
    X.prototype.send = function(){
      try {
        this.addEventListener('load', function(){
          try {
            var rt = this.responseType;
            if (rt === '' || rt === 'text') check(this.responseText);
            else if (rt === 'json' && this.response) check(JSON.stringify(this.response));
          } catch (e) {}
        });
      } catch (e) {}
      return os.apply(this, arguments);
    };
  }
})();
"""

/**
 * 任务通知：在页面最早时刻注入。
 * (a) 用一个假的 window.Notification（权限永远是 granted）接住网页发出的通知，转给本机；
 * (b) 同样接住 ServiceWorkerRegistration.showNotification；
 * (c) 兜底：每 2 秒看一次标题，稳定变化后把新旧标题发给本机判断（如 “(1) Hark”、标题里出现“完成”）。
 */
const val NOTIFY_JS = """
(function(){
  if (window.__harkTabsNotify) return; window.__harkTabsNotify = 1;
  function post(kind, t, b, tag){
    try {
      var o = window.HarkTabsNotify;
      if (o && o.postMessage) o.postMessage(JSON.stringify({kind: kind, title: String(t == null ? '' : t),
        body: String(b == null ? '' : b), tag: String(tag == null ? '' : tag)}));
    } catch (e) {}
  }
  function noop(){}
  function HN(title, opts){
    opts = opts || {};
    this.title = String(title == null ? '' : title); this.body = opts.body || ''; this.tag = opts.tag || '';
    this.data = opts.data == null ? null : opts.data; this.icon = opts.icon || ''; this.dir = opts.dir || 'auto';
    this.lang = opts.lang || ''; this.badge = opts.badge || ''; this.silent = !!opts.silent;
    this.requireInteraction = !!opts.requireInteraction; this.timestamp = Date.now();
    this.onclick = null; this.onshow = null; this.onclose = null; this.onerror = null;
    post('notify', this.title, this.body, this.tag);
    var self = this;
    setTimeout(function(){ try { if (typeof self.onshow === 'function') self.onshow({type: 'show', target: self}); } catch (e) {} }, 0);
  }
  HN.prototype.close = function(){ try { if (typeof this.onclose === 'function') this.onclose({type: 'close', target: this}); } catch (e) {} };
  HN.prototype.addEventListener = noop;
  HN.prototype.removeEventListener = noop;
  HN.prototype.dispatchEvent = function(){ return true; };
  try { Object.defineProperty(HN, 'permission', {get: function(){ return 'granted'; }, configurable: true}); } catch (e) { HN.permission = 'granted'; }
  HN.maxActions = 2;
  HN.requestPermission = function(cb){ try { if (typeof cb === 'function') cb('granted'); } catch (e) {} return Promise.resolve('granted'); };
  try { Object.defineProperty(window, 'Notification', {value: HN, writable: true, configurable: true}); } catch (e) { try { window.Notification = HN; } catch (e2) {} }
  try {
    if (navigator.permissions && navigator.permissions.query) {
      var oq = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = function(d){
        if (d && (d.name === 'notifications' || d.name === 'push'))
          return Promise.resolve({state: 'granted', status: 'granted', name: d.name, onchange: null, addEventListener: noop, removeEventListener: noop});
        return oq(d);
      };
    }
  } catch (e) {}
  try {
    var SWR = window.ServiceWorkerRegistration;
    if (SWR && SWR.prototype) {
      SWR.prototype.showNotification = function(t, o){ o = o || {}; post('notify', t, o.body, o.tag); return Promise.resolve(); };
      SWR.prototype.getNotifications = function(){ return Promise.resolve([]); };
    }
  } catch (e) {}
  var lastT = null, cand = null;
  setInterval(function(){
    try {
      var t = document.title || '';
      if (lastT === null) { lastT = t; return; }
      if (t === lastT) { cand = null; return; }
      if (cand === t) { var old = lastT; lastT = t; cand = null; post('title', t, old, ''); }
      else cand = t;
    } catch (e) {}
  }, 2000);
})();
"""

/** 精简动效：关掉动画、过渡和毛玻璃（移植自桌面版 LITE_CSS） */
const val LITE_CSS = """
*,*::before,*::after{animation-duration:.001ms!important;animation-delay:0s!important;animation-iteration-count:1!important;
transition-duration:.001ms!important;transition-delay:0s!important;scroll-behavior:auto!important}
*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;box-shadow:none!important;text-shadow:none!important}
[class*="blur"],[class*="glow"],[class*="Blur"],[class*="Glow"]{filter:none!important}
html,body{scroll-behavior:auto!important}
"""

/**
 * Hark 页面跟随主题（v2，和桌面版 harkSkinCss 同一套规则）：改写 Hark 自己的设计变量，卡片 / 圆角 / 层次保留；
 * ✦ 特效风格再铺壁纸（Store.fxWall）、Agent 回复彩字（Store.fxText）。没有动画；Hark 自带的大半径毛玻璃统一关掉（液态玻璃 12px），更省电。
 */
private fun hx(c: Int) = String.format("#%02x%02x%02x", Color.red(c), Color.green(c), Color.blue(c))
private fun rgba(h: String, a: Double): String { val c = Color.parseColor(h); return "rgba(${Color.red(c)},${Color.green(c)},${Color.blue(c)},$a)" }
private val wallData = HashMap<String, String>()
/** 壁纸做成 data: 地址（https 页面里不能直接引用 app 自带文件），每张只读一次 */
private fun wallUrl(c: android.content.Context, name: String): String = wallData.getOrPut(name) {
    try { "data:image/jpeg;base64," + android.util.Base64.encodeToString(c.assets.open("fx/$name.jpg").use { it.readBytes() }, android.util.Base64.NO_WRAP) } catch (_: Exception) { "" }
}

/** 手机竖屏时 ★ 高级主题用单独画的竖版底图（fx/<名字>-night-port.jpg）；横屏、没有竖版的风格返回 null */
fun portWall(c: android.content.Context, name: String): String? {
    if (c.resources.configuration.orientation != android.content.res.Configuration.ORIENTATION_PORTRAIT) return null
    return try { c.assets.open("fx/$name-night-port.jpg").close(); "$name-night-port" } catch (_: Exception) { null }
}

fun skinCss(c: android.content.Context, p: Palette): String {
    val b = p.b; val d = p.dark; val fx = b.fx; val wall = fx.isNotEmpty() && Store.fxWall; val glass = fx == "glass"
    val premium = fx in PREMIUM_FX
    // ★ 高级主题的气泡更透（约一半），让壁纸透出来；字靠下面加重的阴影保证清楚
    val a = if (!wall) 1.0 else if (glass) 0.58 else if (premium) 0.52 else 0.8
    fun surf(h: String, k: Double = 1.0) = rgba(h, minOf(1.0, a * k))
    val txt = b.txt; val bg = b.bg; val card = b.card; val side = b.side; val acc = b.acc
    val sub = hx(p.sub); val dim = hx(p.dim); val line = hx(p.line); val hover = hx(p.hover); val active = hx(p.active); val acctxt = hx(p.acctxt)
    val btnline = mix(card, txt, if (d) 0.13 else 0.14); val dash = mix(card, txt, 0.22)
    val onacc = if (androidx.core.graphics.ColorUtils.calculateContrast(Color.parseColor(acc), Color.WHITE) >= 3) "#ffffff" else (if (d) bg else txt)
    val blur = if (glass && !Store.lite) "blur(12px)" else "none"
    val v = linkedMapOf(
        "--text" to txt, "--text-primary" to txt, "--text-secondary" to sub, "--text-tertiary" to dim,
        "--text-primary-on" to onacc, "--fill-primary" to acc, "--fill-primary-on" to onacc, "--fill-secondary" to rgba(txt, 0.5), "--fill-tertiary" to rgba(txt, 0.06),
        "--transparent-primary" to rgba(txt, 0.3), "--stroke-primary" to line, "--stroke-secondary" to rgba(line, 0.6), "--stroke-composer" to btnline,
        "--hover-wash" to rgba(txt, if (d) 0.06 else 0.05), "--accent-fill-veil" to rgba(acc, 0.55), "--accent-fill-paper" to rgba(acc, 0.16), "--accent-glass-bg" to surf(active, 0.9),
        "--bubble-user-bg" to surf(mix(card, acc, if (d) 0.26 else 0.14)), "--bubble-agent-bg" to surf(card),
        "--composer-bg" to surf(card), "--thin-bg" to surf(side, 0.92), "--thin-glass-bg" to surf(card, 0.8),
        "--regular-bg" to surf(card, 1.1), "--regular-solid-bg" to card, "--regular-opaque-bg" to card,
        "--overlay-surface" to rgba(card, if (glass) 0.82 else 0.97), "--surface-secondary" to hover, "--cell-bg" to rgba(txt, 0.05),
        "--panel-skeleton-fill" to rgba(txt, 0.06), "--light-sweep" to rgba(acc, 0.14), "--color-info" to acctxt,
        "--system-green" to hx(p.ok), "--system-red" to hx(p.bad), "--continuous-backdrop" to blur, "--bg" to (if (wall) "transparent" else bg))
    val sb = StringBuilder()
    sb.append(":root,html *:not(svg):not(svg *){").append(v.entries.joinToString(";") { "${it.key}:${it.value}!important" }).append("}\n")
    sb.append("video:not([controls]),canvas{display:none!important}\nhtml{background:$bg!important}\n")
    sb.append("body,#root,#app{background:transparent!important;background-image:none!important;color:$txt}\n")
    sb.append("pre,code{font-family:monospace!important}\n::selection{background-color:${mix(acc, bg, 0.55)};color:$txt;-webkit-text-fill-color:$txt;text-shadow:none}\na{color:$acctxt}\n")
    if (wall) {
        val img = when (fx) {
            "star", "witch", "aurora", "fubuki", "abyss", "pixel", "meteor", "rain" -> wallUrl(c, (if (premium) portWall(c, CodexFx.IMG[fx]!!) else null) ?: (CodexFx.IMG[fx] + "-" + (if (d) "night" else "day"))).let { if (it.isEmpty()) "" else "url(\"$it\") ${if (fx == "fubuki") "45%" else "center"}/cover fixed" }
            "glass" -> (if (d) "radial-gradient(circle at 12% 18%,rgba(255,90,170,.4) 0,transparent 34%),radial-gradient(circle at 85% 12%,rgba(70,140,255,.4) 0,transparent 36%),radial-gradient(circle at 70% 85%,rgba(140,90,255,.4) 0,transparent 38%)"
                else "radial-gradient(circle at 12% 18%,#ffb3d9 0,transparent 32%),radial-gradient(circle at 85% 12%,#a6d8ff 0,transparent 34%),radial-gradient(circle at 70% 85%,#c8b6ff 0,transparent 36%)") + " fixed"
            "neon" -> (if (d) "linear-gradient(rgba(46,242,255,.05) 1px,transparent 1px) 0 0/28px 28px,linear-gradient(90deg,rgba(46,242,255,.05) 1px,transparent 1px) 0 0/28px 28px"
                else "linear-gradient(rgba(27,23,48,.05) 1px,transparent 1px) 0 0/24px 24px,linear-gradient(90deg,rgba(27,23,48,.05) 1px,transparent 1px) 0 0/24px 24px") + " fixed"
            else -> ""
        }
        val veil = when (fx) {
            "witch" -> if (d) "rgba(20,14,9,.4)" else "rgba(243,231,207,.55)"; "star" -> if (d) "rgba(6,9,26,.3)" else "rgba(255,255,255,.2)"
            "aurora" -> if (d) "rgba(5,10,18,.32)" else "rgba(238,244,246,.35)"; "fubuki" -> if (d) "rgba(12,14,36,.5)" else "rgba(251,245,236,.3)"; "abyss" -> if (d) "rgba(3,12,22,.35)" else "rgba(232,246,247,.3)"; "pixel" -> if (d) "rgba(10,8,4,.35)" else "rgba(240,248,236,.3)"
            "meteor" -> LIVE_VEIL["meteor"]!!; "rain" -> LIVE_VEIL["rain"]!!
            else -> "transparent"
        }
        if (img.isNotEmpty()) sb.append("html{background:linear-gradient($veil,$veil) fixed,$img,$bg!important}\n")
        if (premium) sb.append("[data-bubble-id]{text-shadow:0 1px 2px rgba(0,0,10,.85),0 0 8px rgba(0,0,10,.5)}\n")
        else if (fx in setOf("star", "aurora", "fubuki", "abyss", "pixel")) sb.append(if (d) "[data-bubble-id]{text-shadow:0 1px 3px rgba(0,0,12,.5)}\n" else "[data-bubble-id]{text-shadow:0 0 6px rgba(255,255,255,.7)}\n")
    }
    val composer = "form:has(textarea),[data-testid*=\"composer\" i]"
    when (fx) {
        "aurora" -> sb.append(if (d) "$composer{box-shadow:0 0 0 1.5px rgba(63,230,166,.5),0 -6px 22px rgba(63,230,166,.16),0 6px 22px rgba(150,110,255,.14)!important}\n"
            else "$composer{box-shadow:0 0 0 1.5px rgba(17,160,122,.4),0 6px 22px rgba(60,200,180,.14)!important}\n")
        "fubuki" -> sb.append("$composer{box-shadow:0 0 0 1.5px ${rgba(acc, 0.45)},0 6px 20px ${rgba(acc, if (d) 0.2 else 0.12)}!important}\n[data-testid\$=\"-card\"]{border-top:2px solid ${rgba(acc, 0.45)}!important}\n")
        "neon" -> sb.append(if (d) "$composer{box-shadow:0 0 0 1px #ff3ea5,0 0 10px rgba(255,62,165,.45)!important}\n" else "$composer{box-shadow:0 0 0 2px #1b1730,4px 4px 0 #ff2e93!important}\n")
        "witch" -> sb.append("[data-testid\$=\"-card\"]{border:1px dashed $dash!important}\n")
        "glass" -> sb.append("[data-testid\$=\"-card\"],form:has(textarea){box-shadow:inset 0 1px 0 ${rgba("#ffffff", if (d) 0.2 else 0.8)},0 6px 22px ${rgba("#000000", if (d) 0.3 else 0.08)}!important}\n")
    }
    if (fx.isNotEmpty() && Store.fxText) {
        val rain = when (fx) {
            "star" -> if (d) "#5ff0ff,#c09bff 35%,#ff8ad8 70%,#ffd36b" else "#0a1670,#3d0a86 35%,#7a0848 70%,#5a2203"
            "aurora" -> if (d) "#c8ffe6,#5ff2b4 35%,#5fd8f0 65%,#c3a6ff" else "#0b4f3e,#0e8a6a 40%,#127a8f 70%,#5b3fb0"
            "fubuki" -> if (d) "#ffe3ee,#ffaccb 45%,#ffd2a1" else "#4a1f33,#b02e63 55%,#8a4a1e"
            "glass" -> if (d) "#e8ecf7,#a9c1ff 55%,#d9b8ff" else "#1d2233,#3b4fb8 50%,#7a3fa8"
            "witch" -> if (d) "#f0e2c6,#f3c983 55%,#e6a46a" else "#3b2a1c,#7a3b2e 55%,#9a6a1e"
            "meteor", "rain" -> "#f4f2ff,#94faff 50%,#ffa3dc" // ★ 高级主题气泡很透，彩字调亮一点
            else -> if (d) "#e9e6ff,#7ff6ff 50%,#ff8ad0" else "#1b1730,#c2177a 60%,#007f8c"
        }
        val agent = ":is([data-entry-kind]:not([data-entry-kind=\"ask\" i]):not([data-entry-kind*=\"user\" i]) [data-bubble-id],[data-bubble-id][data-role=\"assistant\"])"
        // 含行内代码的段落不上彩字：WebView 会把 code 的底色也算进 background-clip:text，代码字被盖住看不见
        sb.append("$agent :is(p,li,h1,h2,h3,h4,blockquote):not(:has(code)){background-image:linear-gradient(100deg,$rain);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}\n")
        sb.append("$agent :is(code,pre,a,table,img,svg,button),$agent :is(p,li) :is(code,a){-webkit-text-fill-color:currentColor}\n")
        // 自己发的消息也上彩字
        val user = ":is([data-entry-kind=\"ask\" i] [data-bubble-id],[data-entry-kind*=\"user\" i] [data-bubble-id],[data-bubble-id][data-role=\"user\"])"
        sb.append("$user :is(p,li,h1,h2,h3,h4,blockquote,div,span:not([class*=\"icon\" i])):not(:has(p,li,div,span,img,svg,button,pre,code,a)){background-image:linear-gradient(100deg,$rain);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}\n")
        sb.append("$user :is(code,pre,a,img,svg,button),$user :is(p,li) :is(code,a){-webkit-text-fill-color:currentColor}\n")
        // 彩字是「透明字 + 渐变底色」：text-shadow 会从透明的字里透出来，把彩字蒙成灰色。
        // ★ 高级主题的彩字改用 drop-shadow（按画出来的字形投影，不会透进字里）；只挂在最里层，嵌套的元素各挂一层会让渐变字错位
        if (premium) {
            val shadow = "text-shadow:none!important;filter:drop-shadow(0 1px 1.2px rgba(0,0,12,.9)) drop-shadow(0 0 3px rgba(0,0,12,.45))"
            sb.append("$agent :is(p,li,h1,h2,h3,h4,blockquote):not(:has(p,li,blockquote,code)){$shadow}\n")
            sb.append("$user :is(p,li,h1,h2,h3,h4,blockquote,div,span:not([class*=\"icon\" i])):not(:has(p,li,div,span,img,svg,button,pre,code,a)){$shadow}\n")
        }
    }
    return sb.toString()
}

/** 精简动效 + 跟随主题时保留静态阴影（阴影不耗电，去掉才显得粗糙） */
private val LITE_CSS_MOTION = LITE_CSS.replace("box-shadow:none!important;text-shadow:none!important", "")

/** 生成把样式写进页面的脚本；样式为空时移除，改设置不用刷新页面 */
private var fxLiveSrc: String? = null
private val maskData = HashMap<String, String>()
private fun maskUrl(c: android.content.Context, name: String): String = maskData.getOrPut(name) {
    try { "data:image/png;base64," + android.util.Base64.encodeToString(c.assets.open("fx/$name.png").use { it.readBytes() }, android.util.Base64.NO_WRAP) } catch (_: Exception) { "" }
}
// 薄纱从 .3 减到 .12：气泡已经够深，壁纸不用再压暗
private val LIVE_VEIL = mapOf("meteor" to "rgba(11,13,36,.12)", "rain" to "rgba(8,11,26,.12)")

/** ★ 高级主题的动态壁纸：和电脑版同一份 fx-live.js（assets/fx-live.js），不接手指（touch:false），其余动画一样 */
fun liveInjectJs(c: android.content.Context): String {
    val p = currentPalette(); val fx = p.b.fx
    val on = Store.skin && Store.fxWall && Store.fxLive && fx in PREMIUM_FX
    if (!on) return "window.FxLive&&window.FxLive.set(false);"
    val code = fxLiveSrc ?: (try { c.assets.open("fx-live.js").use { it.readBytes().toString(Charsets.UTF_8) } } catch (_: Exception) { "" }).also { fxLiveSrc = it }
    val name = CodexFx.IMG[fx] ?: fx
    val port = portWall(c, name) != null
    val src = wallUrl(c, if (port) "$name-night-port" else "$name-night")
    if (code.isEmpty() || src.isEmpty()) return "window.FxLive&&window.FxLive.set(false);"
    val opts = JSONObject().put("scene", fx).put("src", src).put("veil", LIVE_VEIL[fx] ?: LIVE_VEIL["meteor"])
        .put("mask", maskUrl(c, if (port) "$name-mask-port" else "$name-mask")).put("touch", false).put("layout", if (port) "port" else "land")
    return "(function(){try{if(!window.FxLive){$code\n}if(window.FxLive&&document.body)window.FxLive.set(true,$opts);}catch(e){}})();"
}

fun cssInjectJs(c: android.content.Context): String {
    val css = buildString {
        if (Store.lite) append(if (Store.skin) LITE_CSS_MOTION else LITE_CSS)
        if (Store.skin) append(skinCss(c, currentPalette()))
    }
    return """
(function(){
  var id='harktabs-css', s=document.getElementById(id), css=${JSONObject.quote(css)};
  if (!css) { if (s) s.remove(); return; }
  if (!s) { s=document.createElement('style'); s.id=id; (document.head||document.documentElement).appendChild(s); }
  if (s.textContent !== css) s.textContent = css;
})();
""" + liveInjectJs(c)
}

/**
 * v0.4.2 任务状态检测（只在顶层页面里跑，装一次）。
 * v0.4.1 的“长请求 / aria-busy / 加载指示器”规则在 Hark 上一直成立（误报：所有账号永远在转圈），已全部删除。
 * 现在“进行中”只认两条规则：
 *  - stop-btn：输入框（composer）附近一个可见、可点的按钮，名字/aria-label/title/文字正好是“停止 / Stop / Stop generating / 取消生成”等；
 *  - run-chip：项目列表里的小标签（药丸形、尺寸很小），文字正好是“运行中 / 进行中 / Working / Running”。
 * 进入“进行中”要连续 2.5 秒有信号，回到“空闲”要连续 4 秒没信号；页面加载后前 6 秒不判断。
 * 待输入 / 异常 的标签规则不变。每 2 秒查一次（页面不可见时 5 秒），只在状态变化时上报，并附上命中的规则和元素摘要。
 * window.__harkTabsSnap() 返回当前检测快照（最多 15 行），给“当前检测快照”按钮用。
 */
const val STATUS_JS = """
(function(){
  try { if (window.top !== window) return; } catch (e) { return; }
  if (window.__harkTabsStatus) return; window.__harkTabsStatus = 1;
  var HOW = '__HOW__';
  function post(o){
    try { var b = window.HarkTabsStatus; if (b && b.postMessage) b.postMessage(JSON.stringify(o)); } catch (e) {}
  }
  post({kind: 'hello', how: HOW, host: String(location.host), path: String(location.pathname)});

  function norm(t){ return String(t == null ? '' : t).replace(/\s+/g, ' ').trim(); }
  function npath(p){
    return String(p || '/').split('/').map(function(s){
      if (!s) return s;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^\d{6,}$/.test(s) || /^[0-9a-f]{16,}$/i.test(s) || (s.length >= 16 && /^[A-Za-z0-9_\-.]+$/.test(s) && /\d/.test(s))) return ':id';
      return s.length > 40 ? ':long' : s;
    }).join('/');
  }
  function cut(t, n){ t = norm(t); return t.length > n ? t.slice(0, n - 1) + '…' : t; }
  function vis(el){
    try {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      var cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      if (el.offsetParent === null && cs.position !== 'fixed') return false;
      return true;
    } catch (e) { return false; }
  }
  function enabled(b){ return !(b.disabled || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]')); }
  function names(b){
    return [b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent].map(norm).filter(function(x){ return x; });
  }
  function snip(el, extra){
    try {
      var tag = el.tagName.toLowerCase(), al = norm(el.getAttribute('aria-label')), ti = norm(el.getAttribute('title')), tx = norm(el.textContent);
      var s = tag + (al ? ' aria="' + al + '"' : '') + (ti && ti !== al ? ' title="' + ti + '"' : '') + (tx && tx !== al ? ' "' + tx + '"' : '') + (extra || '');
      return cut(s, 60);
    } catch (e) { return '?'; }
  }

  var STOP_RE = /^(stop|stop generating|stop generation|stop response|stop responding|stop run|stop task|停止|停止生成|停止回答|停止运行|停止任务|取消生成)$/i;
  function composer(){
    var c = document.querySelectorAll('textarea,[contenteditable="true"],[contenteditable=""],[role="textbox"]'), best = null, bb = -1;
    for (var i = 0; i < c.length && i < 50; i++) {
      if (!vis(c[i])) continue;
      var b = c[i].getBoundingClientRect().bottom;
      if (b > bb) { bb = b; best = c[i]; }
    }
    return best;
  }
  function area(ed){
    if (!ed) return null;
    var f = ed.closest('form'); if (f) return f;
    var a = ed;
    for (var k = 0; k < 5 && a.parentElement && a.parentElement !== document.body; k++) a = a.parentElement;
    return a;
  }
  function areaButtons(ar){
    if (!ar) return [];
    var bs = ar.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"]'), out = [];
    for (var i = 0; i < bs.length && i < 80; i++) out.push(bs[i]);
    return out;
  }
  function stopBtn(){
    var bs = areaButtons(area(composer()));
    for (var i = 0; i < bs.length; i++) {
      var b = bs[i], ns = names(b), hit = false;
      for (var j = 0; j < ns.length; j++) if (ns[j].length <= 24 && STOP_RE.test(ns[j])) hit = true;
      if (hit && vis(b) && enabled(b)) return snip(b);
    }
    return '';
  }

  var CHIP_WORDS = ['运行中', '进行中', '正在运行', 'Working', 'Running', 'working', 'running', 'Working…', 'Running…', 'Working...', 'Running...'];
  var CHIP_XP = "//body//*[not(self::script or self::style or self::textarea or self::noscript or self::button)][text()[" +
    CHIP_WORDS.map(function(w){ return "normalize-space(.)='" + w + "'"; }).join(' or ') + "]]";
  function pillish(el){
    try {
      for (var e = el, k = 0; e && k < 2; e = e.parentElement, k++) {
        var cs = getComputedStyle(e), r = e.getBoundingClientRect();
        if (r.height > 36 || r.width > 180) return false;
        var bg = cs.backgroundColor, rad = parseFloat(cs.borderTopLeftRadius) || 0;
        if ((bg && bg !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(bg)) || rad >= 4 || (parseFloat(cs.borderTopWidth) || 0) > 0) return true;
      }
    } catch (e) {}
    return false;
  }
  function chipCands(){
    var out = [];
    try {
      var r = document.evaluate(CHIP_XP, document, null, 7, null);
      for (var i = 0; i < r.snapshotLength && i < 40; i++) {
        var el = r.snapshotItem(i);
        if (el.closest && el.closest('[contenteditable="true"],textarea,input,pre,code,[role="tab"],[role="tablist"],[role="menuitem"],[role="option"],button')) continue;
        if (norm(el.textContent).length > 12) continue;
        out.push(el);
      }
    } catch (e) {}
    return out;
  }
  function runChip(){
    var c = chipCands();
    for (var i = 0; i < c.length; i++) if (vis(c[i]) && pillish(c[i])) return snip(c[i]);
    return '';
  }

  function xp(words, exact){
    var c = words.map(function(w){ return exact ? "normalize-space(.)='" + w + "'" : "contains(.,'" + w + "')"; }).join(' or ');
    return "//body//*[not(self::script or self::style or self::textarea or self::noscript)][text()[" + c + "]]";
  }
  var INPUT_XP = xp(['需要输入', '等待输入', '待输入', 'Needs input', 'Needs Input', 'needs input', 'Needs your input', 'Input needed', 'Waiting for input'], false);
  var ERR_XP = xp(['失败', '已失败', '出错', '运行失败', '任务失败', 'Failed', 'failed', 'Error', 'Errored'], true);
  function countXP(x, maxLen){
    var n = 0, first = '';
    try {
      var r = document.evaluate(x, document, null, 7, null);
      for (var i = 0; i < r.snapshotLength && i < 100; i++) {
        var el = r.snapshotItem(i);
        if (el.closest && el.closest('[contenteditable="true"],textarea,input,pre,code')) continue;
        var t = norm(el.textContent);
        if (t.length <= maxLen && vis(el)) { n++; if (!first) first = snip(el); }
      }
    } catch (e) {}
    return {n: n, s: first};
  }

  var t0 = Date.now(), st = {run: false, input: -1, err: -1}, cand = null, candAt = 0, candSig = null, runAt = 0, errBase = -1, lastRun = null;
  function runSig(now){
    if (now - t0 < 6000) return null;
    var s = stopBtn(); if (s) return {rule: 'stop-btn', snip: s};
    s = runChip(); if (s) return {rule: 'run-chip', snip: s};
    return null;
  }
  function scan(){
    try {
      var now = Date.now(), ch = false, src = '', dur = 0, sn = '';
      // v0.4.4：Hark 没有停止按钮，进行中改由 /api/conversations/status 判断；这里不再算 stop-btn / run-chip（只留给快照用）
      var sig = null, w = false;
      if (w !== st.run) {
        if (cand !== w) { cand = w; candAt = now; candSig = sig; }
        else if (now - candAt >= (w ? 2500 : 4000)) {
          st.run = w; cand = null; ch = true;
          if (w) { runAt = now; lastRun = sig || candSig; src = lastRun.rule; sn = lastRun.snip; }
          else { src = 'idle'; dur = now - runAt; sn = lastRun ? ('之前：' + lastRun.rule + ' ' + lastRun.snip) : ''; }
        }
      } else cand = null;
      var inp = countXP(INPUT_XP, 24);
      if (inp.n !== st.input) { if (!src) { src = 'chip-input'; sn = inp.s; } st.input = inp.n; ch = true; }
      var e = countXP(ERR_XP, 12);
      if (errBase < 0 || e.n < errBase) errBase = e.n;
      var er = e.n - errBase;
      if (er !== st.err) { if (!src) { src = 'chip-error'; sn = e.s; } st.err = er; ch = true; }
      if (ch) post({kind: 'status', run: st.run, input: st.input, err: st.err, src: src, dur: dur, snip: cut(sn, 80)});
    } catch (e) {}
    setTimeout(scan, document.hidden ? 5000 : 2000);
  }
  setTimeout(scan, 1500);

  window.__harkTabsSnap = function(){
    var L = [];
    try {
      var now = Date.now(), sig = runSig(now + 6000);
      L.push('页面 ' + cut(npath(location.pathname), 60) + ' · ' + String(location.host));
      L.push('状态 ' + (st.run ? '进行中' : '空闲') + ' · 此刻规则 ' + (sig ? sig.rule + ' ' + sig.snip : '无命中'));
      var ed = composer();
      if (!ed) L.push('没找到输入框（textarea/contenteditable/textbox）');
      else {
        var ar = area(ed);
        L.push('输入框 ' + snip(ed).slice(0, 30) + ' → 区域 ' + ar.tagName.toLowerCase() + (ar.id ? '#' + ar.id : ''));
        var bs = areaButtons(ar), n = 0;
        for (var i = 0; i < bs.length && L.length < 13; i++) {
          var b = bs[i], v = vis(b);
          if (!v && !names(b).length) continue;
          n++;
          L.push('按钮 ' + snip(b, (v ? '' : ' [隐藏]') + (enabled(b) ? '' : ' [禁用]')));
        }
        if (!n) L.push('输入框附近没有按钮');
      }
      var c = chipCands();
      for (var k = 0; k < c.length && L.length < 15; k++)
        L.push('标签 ' + snip(c[k], (vis(c[k]) ? '' : ' [隐藏]') + (pillish(c[k]) ? ' [药丸]' : ' [非药丸]')));
      if (!c.length && L.length < 15) L.push('没有“运行中/进行中/Working/Running”文字');
      L = L.slice(0, 15);
      // v0.4.3：role=status / aria-live / aria-busy 等提示区域（最多 10 行，文字最多 24 字）
      var lv = document.querySelectorAll('[role="status"],[role="progressbar"],[role="alert"],[role="log"],[aria-live],[aria-busy="true"]'), m = 0;
      for (var q = 0; q < lv.length && m < 10; q++) {
        var el = lv[q], role = el.getAttribute('role'), live = el.getAttribute('aria-live'), busy = el.getAttribute('aria-busy');
        var tx = cut(el.textContent, 24);
        L.push('提示 ' + el.tagName.toLowerCase() + (role ? ' role=' + role : '') + (live ? ' live=' + live : '') + (busy === 'true' ? ' busy' : '') +
          (vis(el) ? '' : ' [隐藏]') + (tx ? ' "' + tx + '"' : ' (空)'));
        m++;
      }
      if (!m) L.push('没有 role=status / aria-live / aria-busy 元素');
    } catch (e) { L.push('快照出错：' + e); }
    return L.slice(0, 26).join('\n');
  };
})();
"""

/** how：docstart = 文档起始注入；eval = 页面加载完/切换地址后补注入（已装过就什么都不做） */
fun statusJs(how: String) = STATUS_JS.replace("__HOW__", how)

/**
 * v0.4.4 任务状态（常开，开销很小；只在 hark.com 顶层页面里跑）。
 *  - 自己轮询 GET /api/conversations/status（Hark 页面只在 /project 页才轮询）：前台账号 8 秒、后台 15 秒、出错/401 退到 60 秒；
 *  - 看到 /api/user/events 的 message 事件，或 /api/messages/send 的响应，1 秒防抖后立即再查一次；
 *  - 本机每 5 秒调一次 window.__harkTabsTaskTick(前台?)，页面在后台被限流时也能按时查；
 *  - 只在结果变化时上报（第一次必报，带 first:1）；上报前把每个值压成“短字段”（字符串/数字/布尔，≤24 字），不带长文字。
 * 页面隐藏（pagehide）时停止，回来（pageshow）继续。
 */
const val TASK_JS = """
(function(){
  try { if (window.top !== window) return; } catch (e) { return; }
  if (window.__harkTabsTask) return; window.__harkTabsTask = 1;
  var URL_ST = '/api/conversations/status';
  var fg = false, errN = 0, last = 0, busy = false, dead = false, kickT = 0, again = false, lastS = null, first = true, lastErr = '';
  function post(o){ try { var b = window.HarkTabsTask; if (b && b.postMessage) b.postMessage(JSON.stringify(o)); } catch (e) {} }
  function short(v){
    if (v == null) return null;
    var t = typeof v;
    if (t === 'boolean' || t === 'number') return v;
    if (t === 'string') return v.length <= 24 ? v : null;
    return undefined;
  }
  function slim(v){
    var t = typeof v;
    if (v == null || t !== 'object') { var s = short(v); return s === undefined ? '(' + t + ')' : (s === null && t === 'string' ? '(长文字)' : s); }
    if (Array.isArray(v)) return '[' + v.length + ']';
    var o = {}, n = 0;
    for (var k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k) || n >= 16) continue;
      var x = v[k], s2 = short(x);
      if (s2 !== undefined && s2 !== null) { o[k] = s2; n++; }
      else if (x && typeof x === 'object' && !Array.isArray(x)) {
        for (var k2 in x) {
          if (!Object.prototype.hasOwnProperty.call(x, k2) || n >= 16) continue;
          var s3 = short(x[k2]);
          if (s3 !== undefined && s3 !== null) { o[k + '.' + k2] = s3; n++; }
        }
      }
    }
    return o;
  }
  function due(){ return errN > 0 ? 60000 : (fg ? 8000 : 15000); }
  function done(){ busy = false; if (again) { again = false; kick('again'); } }
  function poll(why){
    if (dead) return;
    if (busy) { again = true; return; }
    busy = true; last = Date.now();
    var f = window.fetch;
    try {
      f.call(window, URL_ST, {credentials: 'include', cache: 'no-store', headers: {'accept': 'application/json'}}).then(function(r){
        if (!r.ok) {
          errN++;
          var e = 'http ' + r.status;
          if (e !== lastErr) { lastErr = e; post({kind: 'err', code: r.status, why: why}); }
          done(); return;
        }
        return r.json().then(function(j){
          var st = (j && typeof j === 'object' && j.statuses && typeof j.statuses === 'object') ? j.statuses : null;
          if (!st) { errN++; if (lastErr !== 'shape') { lastErr = 'shape'; post({kind: 'err', code: 'shape', keys: Object.keys(j || {}).slice(0, 10).join(',')}); } done(); return; }
          if (lastErr) post({kind: 'ok'});
          errN = 0; lastErr = '';
          var out = {}, n = 0;
          for (var id in st) { if (!Object.prototype.hasOwnProperty.call(st, id) || n >= 60) continue; out[id] = slim(st[id]); n++; }
          var s = JSON.stringify(out);
          if (s !== lastS || first) { lastS = s; post({kind: 'st', s: out, first: first ? 1 : 0, why: why}); first = false; }
          done();
        });
      }).catch(function(err){
        errN++;
        if (lastErr !== 'net') { lastErr = 'net'; post({kind: 'err', code: 'net', why: why}); }
        done();
      });
    } catch (e) { busy = false; }
  }
  function kick(why){
    if (dead) return;
    if (kickT) clearTimeout(kickT);
    kickT = setTimeout(function(){ kickT = 0; poll(why); }, 1000);
  }
  function tick(){ if (!dead && !busy && Date.now() - last >= due() - 600) poll('tick'); }
  window.__harkTabsTaskTick = function(isFg){
    var nf = !!isFg;
    if (nf && !fg) { fg = nf; if (Date.now() - last > 8000) kick('fg'); return; }
    fg = nf; tick();
  };
  window.__harkTabsTaskKick = function(){ kick('manual'); };

  // fetch：看 /api/messages/send 的响应（只看路径，不读内容）
  var of = window.fetch;
  if (of) {
    window.fetch = function(input, init){
      var p = of.apply(this, arguments);
      try {
        var u = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input);
        if (u.indexOf('/api/messages/send') >= 0) p.then(function(){ kick('send'); }, function(){});
      } catch (e) {}
      return p;
    };
  }
  // EventSource：/api/user/events 的 message 事件 = 有东西变了
  var OES = window.EventSource;
  if (OES) {
    var ES = function(u, c){
      var es = c === undefined ? new OES(u) : new OES(u, c);
      try {
        if (String(u).indexOf('/api/user/events') >= 0)
          es.addEventListener('message', function(){ kick('event'); });
      } catch (e) {}
      return es;
    };
    ES.prototype = OES.prototype; ES.CONNECTING = 0; ES.OPEN = 1; ES.CLOSED = 2;
    try { window.EventSource = ES; } catch (e) {}
  }
  window.addEventListener('pagehide', function(){ dead = true; });
  window.addEventListener('pageshow', function(){ if (dead) { dead = false; first = true; kick('show'); } });
  setInterval(tick, 4000);
  setTimeout(function(){ poll('load'); }, 1500);
})();
"""

/**
 * 聊天图片无级放缩查看器 + 行内文件名即时预览桥（只在顶层 Hark 页面安装一次）：
 *  1. 点按消息气泡里的截图/图片（>= 56x40，不在按钮内）弹出全屏查看器，支持双指捏合缩放（0.5x–8x）、双击放大/还原、单指拖动平移、保存到下载、返回键关闭；
 *  2. 自动识别行内 `code` 里的本地图片与代码文件名（如 `preview-compare-r5-dark.png`、`build_r5.py`），标出虚线下划线，点按发给本机原生文件预览器打开。
 */
const val MEDIA_JS = """
(function(){
  try { if (window.top !== window) return; } catch (e) { return; }
  if (window.__harkTabsMedia) return; window.__harkTabsMedia = 1;

  var EXT_RE = /\.(png|jpe?g|gif|webp|bmp|py|js|mjs|cjs|ts|tsx|jsx|kt|kts|java|go|rs|c|cc|cpp|h|hpp|cs|json|ya?ml|toml|ini|cfg|conf|md|txt|log|sql|sh|ps1|bat|cmd|html?|css|scss|vue|svelte|xml|gradle|diff|patch)(?:#L\d+(?:[-:]L?\d+)?|:\d+(?::\d+)?)?$/i;
  function isFileToken(raw){
    var s = String(raw || '').trim();
    if (!s || s.length > 240 || /[\r\n`<>${'$'}|;&]/.test(s)) return false;
    if (/^(https?|mailto|data|blob|javascript):/i.test(s)) return false;
    if (/\s/.test(s) && !/^[A-Za-z]:[\\/]/.test(s) && !/^file:\/\//i.test(s)) return false;
    return EXT_RE.test(s);
  }
  function post(o){
    try { var b = window.HarkTabsPreview; if (b && b.postMessage) b.postMessage(JSON.stringify(o)); } catch (e) {}
  }
  function esc(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
    });
  }

  var CSS = '.ht-mv-ov{position:fixed;inset:0;z-index:2147483646;background:rgba(8,10,16,.92);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);display:flex;flex-direction:column;color:#f3f4f8;font:13px/1.45 system-ui,-apple-system,sans-serif;user-select:none;-webkit-user-select:none;touch-action:none}' +
    '.ht-mv-bar{display:flex;align-items:center;gap:6px;padding:calc(10px + env(safe-area-inset-top,0px)) 12px 10px 12px;background:rgba(14,17,26,.86);border-bottom:1px solid rgba(255,255,255,.12);z-index:2}' +
    '.ht-mv-ttl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#eef0f6;font-size:13.5px}' +
    '.ht-mv-sub{font-size:11.5px;color:rgba(235,238,248,.65);margin-left:6px;font-weight:400}' +
    '.ht-mv-btn{appearance:none;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.09);color:#f3f4f8;border-radius:8px;padding:6px 10px;font:12.5px/1.15 inherit;white-space:nowrap}' +
    '.ht-mv-stage{flex:1;position:relative;overflow:hidden;display:flex;align-items:center;justify-content:center;touch-action:none;padding-bottom:env(safe-area-inset-bottom,0px)}' +
    '.ht-mv-img{max-width:96vw;max-height:calc(100vh - 76px);object-fit:contain;transform-origin:0 0;will-change:transform;pointer-events:none;border-radius:4px;box-shadow:0 10px 32px rgba(0,0,0,.6)}' +
    'code.ht-file-chip{text-decoration:underline dotted rgba(130,170,255,.78);text-underline-offset:3px;cursor:pointer}' +
    'code.ht-file-chip:active{background:rgba(120,160,255,.24)!important}';

  function ensureStyle(){
    if (document.getElementById('ht-mv-style')) return;
    var st = document.createElement('style');
    st.id = 'ht-mv-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  var overlay = null;
  function closeViewer(){
    if (!overlay) return false;
    overlay.remove();
    overlay = null;
    post({kind: 'viewer', open: false});
    return true;
  }
  window.__htCloseMedia = closeViewer;

  function openImage(src, title){
    if (!src) return;
    ensureStyle();
    closeViewer();
    var ov = document.createElement('div');
    ov.className = 'ht-mv-ov';
    var ttl = title || '图片预览';
    ov.innerHTML = '<div class="ht-mv-bar"><div class="ht-mv-ttl">' + esc(ttl) + '<span class="ht-mv-sub" id="ht-mv-pct">100%</span></div>' +
      '<button class="ht-mv-btn" data-a="out">−</button><button class="ht-mv-btn" data-a="reset">1:1</button><button class="ht-mv-btn" data-a="in">＋</button>' +
      '<button class="ht-mv-btn" data-a="save">保存</button><button class="ht-mv-btn" data-a="close">✕</button></div>' +
      '<div class="ht-mv-stage"><img class="ht-mv-img" alt="' + esc(ttl) + '"></div>';
    var stage = ov.querySelector('.ht-mv-stage');
    var img = ov.querySelector('.ht-mv-img');
    var pct = ov.querySelector('#ht-mv-pct');
    img.src = src;

    var scale = 1, tx = 0, ty = 0, MIN = 0.5, MAX = 8;
    function apply(){
      img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
      if (pct) pct.textContent = Math.round(scale * 100) + '%';
    }
    function reset(){ scale = 1; tx = 0; ty = 0; apply(); }
    function zoomAt(factor, cx, cy){
      var rect = img.getBoundingClientRect();
      var next = Math.max(MIN, Math.min(MAX, scale * factor));
      var ratio = next / scale;
      if (rect.width > 0 && rect.height > 0) {
        var ox = cx - (rect.left - tx), oy = cy - (rect.top - ty);
        tx = cx - ox * ratio - (rect.left - tx);
        ty = cy - oy * ratio - (rect.top - ty);
      }
      scale = (Math.abs(next - 1) < 0.03 && factor < 1) ? 1 : next;
      if (scale === 1) { tx = 0; ty = 0; }
      apply();
    }

    var pinchDist = 0, dragging = false, moved = false, sx = 0, sy = 0, stx = 0, sty = 0, lastTap = 0;
    stage.addEventListener('touchstart', function(e){
      if (e.touches.length === 2) {
        pinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        dragging = false; moved = true;
      } else if (e.touches.length === 1) {
        var now = Date.now();
        if (now - lastTap < 280) {
          e.preventDefault();
          if (scale > 1.25) reset(); else zoomAt(2.8 / scale, e.touches[0].clientX, e.touches[0].clientY);
          lastTap = 0; moved = true;
          return;
        }
        lastTap = now;
        dragging = true; moved = false; sx = e.touches[0].clientX; sy = e.touches[0].clientY; stx = tx; sty = ty;
      }
    }, {passive: false});
    stage.addEventListener('touchmove', function(e){
      e.preventDefault();
      if (e.touches.length === 2 && pinchDist > 0) {
        var d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        var cx = (e.touches[0].clientX + e.touches[1].clientX) / 2, cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        if (d > 4) { zoomAt(d / pinchDist, cx, cy); pinchDist = d; }
      } else if (e.touches.length === 1 && dragging) {
        var dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
        if (scale > 1.02) { tx = stx + dx; ty = sty + dy; apply(); }
      }
    }, {passive: false});
    stage.addEventListener('touchend', function(e){
      if (e.touches.length < 2) pinchDist = 0;
      if (!e.touches.length) {
        if (dragging && !moved && scale <= 1.04 && e.target === stage) setTimeout(function(){ if (!moved && scale <= 1.04) closeViewer(); }, 290);
        dragging = false;
      }
    });

    ov.querySelector('.ht-mv-bar').addEventListener('click', function(e){
      var b = e.target && e.target.closest ? e.target.closest('[data-a]') : null;
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      var a = b.getAttribute('data-a'), r = stage.getBoundingClientRect();
      var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (a === 'in') zoomAt(1.4, cx, cy);
      else if (a === 'out') zoomAt(1 / 1.4, cx, cy);
      else if (a === 'reset') reset();
      else if (a === 'save') post({kind: 'save', src: src, title: ttl});
      else if (a === 'close') closeViewer();
    });

    (document.body || document.documentElement).appendChild(ov);
    overlay = ov;
    post({kind: 'viewer', open: true});
  }

  function scanChips(){
    try {
      ensureStyle();
      var list = document.querySelectorAll('code:not(pre code):not(.ht-file-checked)');
      for (var i = 0; i < list.length; i++) {
        var el = list[i];
        el.classList.add('ht-file-checked');
        var t = (el.textContent || '').trim();
        if (isFileToken(t)) el.classList.add('ht-file-chip');
      }
    } catch (e) {}
  }

  var scanTimer = 0;
  function queueScan(){
    if (scanTimer) return;
    scanTimer = setTimeout(function(){ scanTimer = 0; scanChips(); }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scanChips, {once: true});
  else scanChips();
  try { new MutationObserver(queueScan).observe(document.documentElement, {childList: true, subtree: true}); } catch (e) {}

  document.addEventListener('click', function(e){
    var t = e.target;
    if (!t || !t.closest || t.closest('.ht-mv-ov')) return;
    var img = t.closest('img');
    if (img && !img.closest('button,[role="button"],nav,header')) {
      var rect = img.getBoundingClientRect();
      var inChat = !!img.closest('[data-bubble-id],article,main,[role="log"],[data-entry-kind]');
      if (inChat && rect.width >= 56 && rect.height >= 40 && (img.currentSrc || img.src)) {
        e.preventDefault(); e.stopPropagation();
        openImage(img.currentSrc || img.src, img.alt || '聊天图片');
        return;
      }
    }
    var fileA = t.closest('a[href^="file://"]');
    if (fileA) {
      e.preventDefault(); e.stopPropagation();
      post({kind: 'preview', path: fileA.getAttribute('href') || ''});
      return;
    }
    var code = t.closest('code.ht-file-chip');
    if (code && !code.closest('a,button,pre')) {
      var sel = window.getSelection && String(window.getSelection());
      if (sel) return;
      var raw = (code.textContent || '').trim();
      if (isFileToken(raw)) {
        e.preventDefault(); e.stopPropagation();
        post({kind: 'preview', path: raw});
      }
    }
  }, true);
})();
"""
