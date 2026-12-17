package com.smile.harktabs

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * v0.4.3 接口记录（诊断）：只在 设置 → 任务通知 → 接口记录（诊断）打开时才注入（默认关）。
 * 包一层 fetch / XMLHttpRequest / EventSource / WebSocket，只记“形状”，不记内容：
 *  - 方法、路径（去掉 ?query；uuid / ≥16 位且含数字的字母数字串 / 纯十六进制 ≥16 位 / ≥6 位纯数字 → ":id"，>40 字的段 → ":long"）
 *  - 状态码、耗时、content-type
 *  - JSON 响应：顶层键 + 一层嵌套键（数组取第一个元素的键），最多 40 个；
 *    名字以 status/state/phase/kind/type 结尾的字符串字段记“值”（≤24 字），名字像 running/active/busy/done… 的布尔字段记 true/false
 *  - SSE / 流式 fetch（event-stream / ndjson / jsonl / x-component）：事件名（最多 20 种）+ 每种事件第一条数据的键结构 + 枚举值
 *  - WebSocket：路径 + 前 20 条消息的键结构/枚举（之后只继续数事件名、收集新的枚举值）
 * 永远不记：消息文字、请求体、请求头、Cookie、令牌。
 * 同一个 方法+路径+状态 合并成一行（计数 + 最后时间）。每 3 秒批量发给本机一次。
 * 关掉开关时页面里设 __harkTabsNetOff=1，包装层直接透传。
 */
const val NETLOG_JS = """
(function(){
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function seg(s){
    if (!s) return s;
    var d; try { d = decodeURIComponent(s); } catch (e) { d = s; }
    if (UUID.test(d) || /^\d{6,}$/.test(d) || /^[0-9a-f]{16,}$/i.test(d) || (d.length >= 16 && /^[A-Za-z0-9_\-.]+$/.test(d) && /\d/.test(d))) return ':id';
    if (d.length > 40) return ':long';
    return s;
  }
  function normPath(p){ return String(p || '/').split('/').map(seg).join('/'); }
  function pagePath(){ try { return normPath(location.pathname); } catch (e) { return '?'; } }

  if (window.__harkTabsNet) {
    window.__harkTabsNetOff = 0;
    try { window.__harkTabsNetRec('PAGE', pagePath(), 'nav', {}); } catch (e) {}
    return;
  }
  window.__harkTabsNet = 1; window.__harkTabsNetOff = 0;
  function off(){ return window.__harkTabsNetOff === 1; }

  function parseUrl(u){
    try {
      var x = new URL(String(u), location.href);
      return (x.host === location.host ? '' : x.host) + normPath(x.pathname);
    } catch (e) { return '?'; }
  }
  function ctOf(h){ return String(h || '').split(';')[0].trim().toLowerCase(); }
  function isStream(ct){ return /event-stream|ndjson|jsonl|x-component/.test(ct) || (/stream/.test(ct) && ct.indexOf('octet') < 0); }

  var ENUM_RE = /(status|state|phase|kind|type)$/i;
  var BOOL_RE = /(running|active|busy|pending|streaming|generating|working|done|complete|completed|finished|loading|inprogress|in_progress)$/i;
  function shape(v){
    var c = {n: 0};
    function ks(o, deep){
      var a = [];
      for (var k in o) {
        if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
        if (c.n >= 40) { a.push('…'); break; }
        c.n++;
        var x = o[k], s = seg(k);
        if (k === 'statuses' && x && typeof x === 'object' && !Array.isArray(x)) {
          // v0.4.4：statuses 再展开一层：对话id → 值的类型 / 值对象的键
          var sub = [];
          for (var k2 in x) {
            if (!Object.prototype.hasOwnProperty.call(x, k2) || sub.length >= 6) continue;
            var y = x[k2];
            var t = (y && typeof y === 'object' && !Array.isArray(y)) ? '{' + Object.keys(y).slice(0, 20).map(seg).join(',') + '}' : ':' + (Array.isArray(y) ? 'array' : typeof y);
            if (sub.indexOf(seg(k2) + t) < 0) sub.push(seg(k2) + t);
          }
          s += '{' + sub.join(',') + '}';
          if (a.indexOf(s) < 0) a.push(s);
          continue;
        }
        if (deep) {
          if (Array.isArray(x)) s += (x.length && x[0] && typeof x[0] === 'object' && !Array.isArray(x[0])) ? '[{' + ks(x[0], false) + '}]' : '[]';
          else if (x && typeof x === 'object') s += '{' + ks(x, false) + '}';
        }
        if (a.indexOf(s) < 0) a.push(s);
      }
      return a.join(',');
    }
    if (Array.isArray(v)) return (v.length && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0])) ? '[{' + ks(v[0], true) + '}]' : '[' + v.length + ']';
    if (v && typeof v === 'object') return '{' + ks(v, true) + '}';
    return '(' + typeof v + ')';
  }
  function put(e, f, v){
    var a = e[f];
    if (!a) { if (Object.keys(e).length >= 30) return; a = e[f] = []; }
    if (a.length < 8 && a.indexOf(v) < 0) a.push(v);
  }
  // v0.4.4：statuses 里面（{对话id: 值}）再深一层，所有 ≤24 字的字符串 / 布尔 / 数字都记（all 层数）
  function walk(v, path, d, e, c, all){
    if (d > 8 || c.n > 3000 || !v || typeof v !== 'object') return;
    c.n++;
    if (Array.isArray(v)) { for (var i = 0; i < v.length && i < 30; i++) walk(v[i], path + '[]', d + 1, e, c, all); return; }
    for (var k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
      var x = v[k], p = path ? path + '.' + seg(k) : seg(k);
      if (typeof x === 'string') { if (all > 0 ? x.length <= 24 : ENUM_RE.test(k)) put(e, p, x.slice(0, 24)); }
      else if (typeof x === 'boolean') { if (all > 0 || BOOL_RE.test(k)) put(e, p, String(x)); }
      else if (typeof x === 'number') { if (all > 0 && ENUM_RE.test(k)) put(e, p, String(x)); }
      else if (x && typeof x === 'object') walk(x, p, d + 1, e, c, k === 'statuses' ? 2 : (all > 0 ? all - 1 : 0));
    }
  }
  function enums(o){ var e = {}; walk(o, '', 0, e, {n: 0}, 0); return e; }
  function jobj(o){ return {k: shape(o), e: enums(o)}; }
  function jinfo(t){
    if (typeof t !== 'string' || t.length > 1500000) return null;
    try { return jobj(JSON.parse(t)); } catch (e) { return null; }
  }

  var pend = {}, sentK = {}, sentE = {}, sentN = 0, evNames = {}, timer = 0;
  function sched(){ if (!timer) timer = setTimeout(flush, 3000); }
  function flush(){
    timer = 0;
    var arr = [];
    for (var k in pend) arr.push(pend[k]);
    pend = {};
    if (!arr.length || off()) return;
    try { var b = window.HarkTabsNet; if (b && b.postMessage) b.postMessage(JSON.stringify(arr)); } catch (e) {}
  }
  function entry(m, p, s){
    var k = m + ' ' + p + ' ' + s, a = pend[k];
    if (!a) a = pend[k] = {m: m, p: p, s: String(s), n: 0};
    a.t = Date.now(); a.pg = pagePath();
    return a;
  }
  function addE(prefix, target, e){
    for (var f in e) for (var i = 0; i < e[f].length; i++) {
      var id = prefix + '|' + f + '=' + e[f][i];
      if (sentE[id]) continue;
      if (sentN > 20000) { sentE = {}; sentN = 0; }
      sentE[id] = 1; sentN++;
      var t = target.e || (target.e = {});
      (t[f] || (t[f] = [])).push(e[f][i]);
    }
  }
  function rec(m, p, s, info, noCount){
    if (off()) return;
    var a = entry(m, p, s), k = m + ' ' + p + ' ' + s;
    if (!noCount) a.n++;
    if (info.d != null) a.d = info.d;
    if (info.sd != null) a.sd = info.sd;
    if (info.ct) a.ct = info.ct;
    if (info.k && sentK[k] !== info.k) { sentK[k] = info.k; a.k = info.k; }
    if (info.e) addE(k, a, info.e);
    sched();
  }
  window.__harkTabsNetRec = rec;
  /** 流里的一个事件：name 事件名；o 解析出的 JSON（可为 null）；full=false 时只数数和收新的枚举值 */
  function addEv(m, p, s, name, o, full){
    if (off()) return;
    var a = entry(m, p, s), k = m + ' ' + p + ' ' + s;
    var seen = evNames[k] || (evNames[k] = {}), cnt = Object.keys(seen).length;
    if (!seen[name]) { if (cnt >= 20) name = '(其他)'; seen[name] = 1; }
    var evs = a.ev || (a.ev = {}), x = evs[name] || (evs[name] = {n: 0});
    x.n++;
    var ik = k + '|' + name;
    if (full !== false && !sentK[ik]) { sentK[ik] = 1; x.k = (o && typeof o === 'object') ? shape(o) : '(非 JSON)'; }
    if (o && typeof o === 'object') addE(ik, x, enums(o));
    sched();
  }

  function parseData(d){
    if (typeof d !== 'string' || d.length > 20000) return null;
    try { var o = JSON.parse(d); return (o && typeof o === 'object') ? o : null; } catch (e) { return null; }
  }
  function typeName(o){
    if (!o || typeof o !== 'object' || Array.isArray(o)) return '';
    var t = o.type || o.event || o.kind || o.op || o.action;
    return typeof t === 'string' ? t.slice(0, 24) : '';
  }

  // ---- 流式 fetch（读克隆出来的那一份，原响应不受影响） ----
  function readStream(r, m, p, s, ct, t0){
    var rd = r.body.getReader(), dec = new TextDecoder(), buf = '', ev = '', data = null, parsed = 0;
    var sse = ct.indexOf('event-stream') >= 0, rsc = ct.indexOf('x-component') >= 0;
    function emit(name, body){
      var o = parsed < 5000 ? parseData(body) : null;
      if (o) parsed++;
      addEv(m, p, s, name, o);
    }
    function line(L){
      if (!sse) {
        L = L.trim(); if (!L) return;
        if (rsc) { var mm = /^([0-9a-zA-Z]+):(.*)$/.exec(L); emit('rsc', mm ? mm[2] : L); return; }
        var o = parsed < 5000 ? parseData(L) : null; if (o) parsed++;
        var tn = typeName(o);
        addEv(m, p, s, tn || '(line)', o); return;
      }
      if (L === '') {
        if (data !== null) {
          var o2 = parsed < 5000 ? parseData(data) : null; if (o2) parsed++;
          var nm = ev || 'message', t2 = typeName(o2);
          addEv(m, p, s, t2 ? nm + '/' + t2 : nm, o2);
        }
        ev = ''; data = null; return;
      }
      if (L.charAt(0) === ':') return;
      var i = L.indexOf(':'), f = i < 0 ? L : L.slice(0, i), v = i < 0 ? '' : L.slice(i + 1).replace(/^ /, '');
      if (f === 'event') ev = v.slice(0, 40);
      else if (f === 'data') data = data === null ? v : data + '\n' + v;
    }
    function done(st){ rec(m, p, s, {sd: Date.now() - t0}, true); if (st) addEv(m, p, s, st, null, false); }
    function pump(){
      rd.read().then(function(x){
        if (x.done) { if (buf) line(buf); if (sse) line(''); done(''); return; }
        if (off()) { try { rd.cancel(); } catch (e) {} return; }
        buf += dec.decode(x.value, {stream: true});
        var parts = buf.split(/\r\n|\r|\n/); buf = parts.pop();
        for (var i = 0; i < parts.length; i++) line(parts[i]);
        if (buf.length > 300000) buf = '';
        pump();
      }, function(){ done('(流中断)'); });
    }
    pump();
  }

  // ---- fetch ----
  var of = window.fetch;
  if (of) {
    window.fetch = function(input, init){
      if (off()) return of.apply(this, arguments);
      var t0 = Date.now(), m = 'GET', u = '';
      try {
        if (typeof input === 'string' || (window.URL && input instanceof URL)) u = String(input);
        else if (input && input.url) { u = input.url; m = input.method || m; }
        if (init && init.method) m = init.method;
        m = String(m).toUpperCase();
      } catch (e) {}
      var p = of.apply(this, arguments);
      try {
        var path = parseUrl(u);
        p.then(function(r){
          try {
            var ct = ctOf(r.headers && r.headers.get('content-type')), s = r.status, d = Date.now() - t0;
            if (isStream(ct) && r.body) { rec(m, path, s, {d: d, ct: ct}); readStream(r.clone(), m, path, s, ct, t0); }
            else if (ct.indexOf('json') >= 0) {
              r.clone().text().then(function(t){ var ji = jinfo(t) || {}; rec(m, path, s, {d: d, ct: ct, k: ji.k, e: ji.e}); },
                function(){ rec(m, path, s, {d: d, ct: ct}); });
            } else rec(m, path, s, {d: d, ct: ct});
          } catch (e) {}
        }, function(err){ rec(m, path, (err && err.name === 'AbortError') ? 'abort' : 'ERR', {d: Date.now() - t0}); });
      } catch (e) {}
      return p;
    };
  }

  // ---- XMLHttpRequest ----
  var X = window.XMLHttpRequest;
  if (X && X.prototype) {
    var oo = X.prototype.open, os = X.prototype.send;
    X.prototype.open = function(m, u){ try { this.__htNet = {m: String(m || 'GET').toUpperCase(), u: u}; } catch (e) {} return oo.apply(this, arguments); };
    X.prototype.send = function(){
      var me = this, h = this.__htNet;
      if (h && !off()) {
        h.t0 = Date.now();
        try {
          this.addEventListener('loadend', function(){
            try {
              var ct = ctOf(me.getResponseHeader('content-type')), info = {d: Date.now() - h.t0, ct: ct};
              if (ct.indexOf('json') >= 0) {
                var rt = me.responseType, ji = null;
                if (rt === '' || rt === 'text') ji = jinfo(me.responseText);
                else if (rt === 'json' && me.response) ji = jobj(me.response);
                if (ji) { info.k = ji.k; info.e = ji.e; }
              }
              rec(h.m, parseUrl(h.u), me.status || 'ERR', info);
            } catch (e) {}
          });
        } catch (e) {}
      }
      return os.apply(this, arguments);
    };
  }

  // ---- EventSource ----
  var OES = window.EventSource;
  if (OES) {
    var ES = function(u, c){
      var es = c === undefined ? new OES(u) : new OES(u, c);
      if (off()) return es;
      try {
        var path = parseUrl(u), t0 = Date.now(), hooked = {}, oadd = es.addEventListener;
        var hook = function(name){
          if (hooked[name]) return; hooked[name] = 1;
          oadd.call(es, name, function(ev){
            if (off()) return;
            var o = parseData(ev && ev.data), t = typeName(o);
            addEv('SSE', path, 'open', t ? name + '/' + t : name, o);
          });
        };
        es.addEventListener = function(t){
          try { if (typeof t === 'string' && t !== 'open' && t !== 'error') hook(t); } catch (e) {}
          return oadd.apply(es, arguments);
        };
        hook('message');
        oadd.call(es, 'open', function(){ rec('SSE', path, 'open', {d: Date.now() - t0, ct: 'text/event-stream'}); });
        oadd.call(es, 'error', function(){ rec('SSE', path, es.readyState === 2 ? 'closed' : 'error', {sd: Date.now() - t0}); });
      } catch (e) {}
      return es;
    };
    ES.prototype = OES.prototype; ES.CONNECTING = 0; ES.OPEN = 1; ES.CLOSED = 2;
    try { window.EventSource = ES; } catch (e) {}
  }

  // ---- WebSocket ----
  var OWS = window.WebSocket;
  if (OWS) {
    var WS = function(u, pr){
      var ws = pr === undefined ? new OWS(u) : new OWS(u, pr);
      if (off()) return ws;
      try {
        var path = parseUrl(u), t0 = Date.now(), cnt = 0;
        ws.addEventListener('open', function(){ rec('WS', path, 'open', {d: Date.now() - t0}); });
        ws.addEventListener('message', function(ev){
          if (off() || cnt >= 2020) return;
          cnt++;
          var d = ev.data, o = null, n = '(binary)';
          if (typeof d === 'string') {
            n = '(text)';
            var sio = /^\d+(\[[\s\S]*\])$/.exec(d.length < 20000 ? d : '');
            if (sio) { var arr = parseData(sio[1]); if (arr && typeof arr[0] === 'string') { n = 'sio:' + arr[0].slice(0, 24); o = (arr[1] && typeof arr[1] === 'object') ? arr[1] : null; } }
            else { o = parseData(d); if (o) n = typeName(o) || '(json)'; }
          }
          addEv('WS', path, 'open', n, o, cnt <= 20);
        });
        ws.addEventListener('close', function(ev){ rec('WS', path, 'close ' + (ev ? ev.code : ''), {sd: Date.now() - t0}); });
      } catch (e) {}
      return ws;
    };
    WS.prototype = OWS.prototype; WS.CONNECTING = 0; WS.OPEN = 1; WS.CLOSING = 2; WS.CLOSED = 3;
    try { window.WebSocket = WS; } catch (e) {}
  }

  rec('PAGE', pagePath(), 'load', {});
})();
"""

/** 关开关时发给已打开页面：包装层改为直接透传 */
const val NETLOG_OFF_JS = "window.__harkTabsNetOff=1;"

object NetLog {
    class Ev(var n: Int = 0, var k: String = "", val e: LinkedHashMap<String, LinkedHashSet<String>> = LinkedHashMap())
    class Entry(val m: String, val p: String, val s: String) {
        var n = 0; var first = 0L; var last = 0L; var d = -1L; var sd = -1L; var ct = ""; var k = ""
        val pg = LinkedHashSet<String>()
        val e = LinkedHashMap<String, LinkedHashSet<String>>()
        val ev = LinkedHashMap<String, Ev>()
        val key: String get() = "$m $p $s"
    }

    private const val PER_ACC = 300
    private val data = LinkedHashMap<String, LinkedHashMap<String, Entry>>()
    private var loaded = false
    private var dirty = false

    private fun mergeEnums(dst: LinkedHashMap<String, LinkedHashSet<String>>, src: JSONObject?) {
        if (src == null) return
        for (f in src.keys()) {
            val arr = src.optJSONArray(f) ?: continue
            val set = dst[f] ?: (if (dst.size >= 30) null else LinkedHashSet<String>().also { dst[f] = it }) ?: continue
            for (i in 0 until arr.length()) if (set.size < 12) set.add(arr.optString(i).take(24))
        }
    }

    /** 页面每 3 秒发来一批（JSON 数组） */
    @Synchronized fun ingest(acc: String, json: String?) {
        if (json == null || !Store.netLog) return
        ensureLoaded()
        val arr = try { JSONArray(json) } catch (_: Exception) { return }
        val map = data.getOrPut(acc) { LinkedHashMap() }
        val now = System.currentTimeMillis()
        for (i in 0 until minOf(arr.length(), 200)) {
            val o = arr.optJSONObject(i) ?: continue
            val m = o.optString("m").take(12); val p = o.optString("p").take(160); val s = o.optString("s").take(16)
            val key = "$m $p $s"
            val en = map[key] ?: Entry(m, p, s).also { it.first = now; map[key] = it }
            en.n += o.optInt("n", 0)
            en.last = now
            if (o.has("d")) en.d = o.optLong("d")
            if (o.has("sd")) en.sd = o.optLong("sd")
            o.optString("ct").takeIf { it.isNotEmpty() }?.let { en.ct = it.take(60) }
            o.optString("k").takeIf { it.isNotEmpty() }?.let { en.k = it.take(900) }
            o.optString("pg").takeIf { it.isNotEmpty() }?.let { if (en.pg.size < 6 || it in en.pg) { en.pg.remove(it); en.pg.add(it.take(80)) } }
            mergeEnums(en.e, o.optJSONObject("e"))
            o.optJSONObject("ev")?.let { evs ->
                for (name in evs.keys()) {
                    val x = evs.optJSONObject(name) ?: continue
                    val ev = en.ev[name] ?: (if (en.ev.size >= 21) null else Ev().also { en.ev[name] = it }) ?: continue
                    ev.n += x.optInt("n", 0)
                    x.optString("k").takeIf { it.isNotEmpty() && ev.k.isEmpty() }?.let { ev.k = it.take(600) }
                    mergeEnums(ev.e, x.optJSONObject("e"))
                }
            }
            // 移到末尾 = 最新
            map.remove(key); map[key] = en
        }
        while (map.size > PER_ACC) map.remove(map.keys.first())
        dirty = true
    }

    @Synchronized fun clear() { data.clear(); loaded = true; dirty = true; save() }

    @Synchronized fun count(): Int { ensureLoaded(); return data.values.sumOf { it.size } }

    /** 账号 id → 条目（新的在前） */
    @Synchronized fun snapshot(): List<Pair<String, List<Entry>>> {
        ensureLoaded()
        return data.entries.map { it.key to it.value.values.reversed() }.filter { it.second.isNotEmpty() }
    }

    @Synchronized private fun ensureLoaded() {
        if (loaded) return
        loaded = true
        try {
            val root = JSONObject(Store.netLogRaw.ifEmpty { "{}" })
            for (acc in root.keys()) {
                val arr = root.optJSONArray(acc) ?: continue
                val map = LinkedHashMap<String, Entry>()
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val en = Entry(o.optString("m"), o.optString("p"), o.optString("s"))
                    en.n = o.optInt("n"); en.first = o.optLong("f"); en.last = o.optLong("l"); en.d = o.optLong("d", -1); en.sd = o.optLong("sd", -1)
                    en.ct = o.optString("ct"); en.k = o.optString("k")
                    o.optJSONArray("pg")?.let { a -> for (j in 0 until a.length()) en.pg.add(a.optString(j)) }
                    mergeEnums(en.e, o.optJSONObject("e"))
                    o.optJSONObject("ev")?.let { evs ->
                        for (name in evs.keys()) {
                            val x = evs.optJSONObject(name) ?: continue
                            val ev = Ev(x.optInt("n"), x.optString("k")); mergeEnums(ev.e, x.optJSONObject("e")); en.ev[name] = ev
                        }
                    }
                    map[en.key] = en
                }
                data[acc] = map
            }
        } catch (_: Exception) {}
    }

    private fun enumsJson(e: Map<String, Set<String>>) = JSONObject().also { o -> e.forEach { (k, v) -> o.put(k, JSONArray(v.toList())) } }

    /** 主界面 onStop / 记录页关闭时写一次 */
    @Synchronized fun save() {
        if (!dirty) return
        dirty = false
        val root = JSONObject()
        for ((acc, map) in data) {
            val arr = JSONArray()
            for (en in map.values) {
                val o = JSONObject().put("m", en.m).put("p", en.p).put("s", en.s).put("n", en.n).put("f", en.first).put("l", en.last)
                    .put("d", en.d).put("sd", en.sd).put("ct", en.ct).put("k", en.k).put("pg", JSONArray(en.pg.toList())).put("e", enumsJson(en.e))
                val evs = JSONObject()
                en.ev.forEach { (name, ev) -> evs.put(name, JSONObject().put("n", ev.n).put("k", ev.k).put("e", enumsJson(ev.e))) }
                o.put("ev", evs)
                arr.put(o)
            }
            root.put(acc, arr)
        }
        Store.netLogRaw = root.toString()
    }

    fun fmt(at: Long): String = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(at))

    private fun enumLines(e: Map<String, Set<String>>, indent: String): String =
        e.entries.joinToString("") { (f, v) -> "\n$indent$f = ${v.joinToString(" | ")}" }

    fun fmtEntry(en: Entry): String = buildString {
        append(fmt(en.last)).append(" ×").append(en.n).append(' ').append(en.m).append(' ').append(en.p).append(' ').append(en.s)
        if (en.d >= 0) append(" · ").append(en.d).append("ms")
        if (en.sd >= 0) append(" · 流 ").append(en.sd / 1000).append("s")
        if (en.ct.isNotEmpty()) append(" · ").append(en.ct)
        if (en.pg.isNotEmpty()) append("\n  页 ").append(en.pg.joinToString(" , "))
        if (en.k.isNotEmpty()) append("\n  键 ").append(en.k)
        if (en.e.isNotEmpty()) append("\n  枚举").append(enumLines(en.e, "    "))
        for ((name, ev) in en.ev) {
            append("\n  事件 ").append(name).append(" ×").append(ev.n)
            if (ev.k.isNotEmpty()) append("  ").append(ev.k)
            append(enumLines(ev.e, "      "))
        }
    }

    /** 复制 / 分享用的全文 */
    fun fullText(version: String, maxChars: Int = 450_000): String {
        val names = Store.accounts.associate { it.id to it.name }
        val sb = StringBuilder()
        sb.append("HarkTabs v").append(version).append(" 接口记录（诊断）· 导出于 ").append(fmt(System.currentTimeMillis())).append('\n')
        sb.append("格式：最后时间 ×次数 方法 路径 状态 · 耗时 · 类型 / 页 = 发起时所在页面 / 键 = JSON 结构 / 枚举 = status/state/phase/kind/type 字段的值 / 事件 = 流里的事件名\n")
        for ((acc, list) in snapshot()) {
            sb.append("\n==== ").append(names[acc] ?: acc).append("（").append(list.size).append(" 条）====\n")
            for (en in list) {
                sb.append(fmtEntry(en)).append('\n')
                if (sb.length > maxChars) { sb.append("\n…（太长，已截断）\n"); return sb.toString() }
            }
        }
        return sb.toString()
    }
}
