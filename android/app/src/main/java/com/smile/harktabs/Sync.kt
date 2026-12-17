package com.smile.harktabs

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import android.webkit.WebSettings
import androidx.webkit.ProfileStore

/**
 * v0.5.3 电脑同步：电脑版 HarkTabs「MCP 服务 → 手机同步」开一个只读小服务，手机扫码配对后从那里拉取账号列表。
 *
 * 配对链接：harktabs://pair?lan=http://<局域网IP>:<端口>&remote=<可选 https 地址>&key=<配对密钥>
 * 配对信息只存在本机（harktabs_local），不进备份导出。
 *
 * 合并规则：电脑是账号列表的准：名称、头像、标记、常驻、分组、顺序都跟电脑走。
 * 电脑和手机的账号 ID 往往不一样，所以先「对账号」（SyncMatch：上次的对应关系 → 同 ID → 同一个 Hark 用户 → 名称唯一相同），
 * 对上的账号保留手机原来的 ID 和配置文件，手机上已登录的就不会掉登录；对应关系记在 harktabs_local 的 syncMap 里。
 * 手机本机的东西不动：各账号的登录（WebView 配置文件）、额度记录、未读状态、分组的折叠状态。
 * 电脑上没有的账号从手机列表里移除，但它在手机上的登录数据保留（不删配置文件）；以后电脑上有同一个 Hark 账号时会按身份找回来。
 *
 * 登录状态（可选，两边都打开「同步登录状态」才有）：GET /harktabs/sync/logins，整包是用配对密钥派生的 AES-256-GCM 加密的
 * （SyncCrypto），只写进对上的那个账号的配置文件；默认只补手机上没登录的账号，「覆盖手机登录」才会覆盖已登录的。
 *
 * 局域网用 http（同一 Wi-Fi 下没有证书）：只对私有 IPv4 地址（10.x / 172.16–31.x / 192.168.x）直接用 Socket 发一个 GET，
 * 不放开整个应用的明文流量（WebView 等其他请求仍然只能 https）。远程地址只接受 https。
 */
object PhoneSync {
    const val PATH = "/harktabs/sync"
    const val LOGINS_PATH = "/harktabs/sync/logins"
    private val KEY_RE = Regex("^[A-Za-z0-9_-]{43,200}$")
    private val VALID_ID = Regex("^[A-Za-z0-9_-]{1,48}$")
    private val RESERVED = setOf("github", "gh", "chatgpt", "dashboard", "mcp", "settings", "brain", "local", "agent")
    private const val MAX_BYTES = 30 * 1024 * 1024
    private val running = AtomicBoolean(false)
    private val main = Handler(Looper.getMainLooper())

    data class Pairing(val lan: String, val remote: String, val key: String)

    /** 同步结果：ok=false 时 msg 是给用户看的原因 */
    data class Result(val ok: Boolean, val msg: String, val added: Int = 0, val removed: Int = 0, val total: Int = 0, val via: String = "",
                      val kept: Int = 0, val restored: Int = 0, val loginIds: List<String> = emptyList(),
                      val conn: PairLogic.Status? = null)

    fun isPrivateIPv4(h: String?): Boolean {
        val m = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").find(h ?: return false) ?: return false
        val p = m.groupValues.drop(1).map { it.toInt() }
        if (p.any { it > 255 }) return false
        return p[0] == 10 || (p[0] == 172 && p[1] in 16..31) || (p[0] == 192 && p[1] == 168)
    }

    /** 解析配对链接；不合法返回 null */
    fun parse(link: String?): Pairing? {
        val u = try { Uri.parse(link?.trim() ?: return null) } catch (_: Exception) { return null }
        if (!u.scheme.equals("harktabs", true) || !u.host.equals("pair", true)) return null
        val key = u.getQueryParameter("key")?.trim() ?: return null
        if (!KEY_RE.matches(key)) return null
        val lan = u.getQueryParameter("lan")?.let { cleanLan(it) } ?: ""
        val remote = u.getQueryParameter("remote")?.let { cleanRemote(it) } ?: ""
        if (lan.isEmpty() && remote.isEmpty()) return null
        return Pairing(lan, remote, key)
    }

    /** 文本里找出配对链接（粘贴时可能带别的字） */
    fun findLink(text: CharSequence?): String? {
        if (text == null) return null
        return Regex("harktabs://pair\\?\\S+", RegexOption.IGNORE_CASE).find(text)?.value
    }

    private fun cleanLan(s: String): String {
        val u = try { Uri.parse(s.trim()) } catch (_: Exception) { return "" }
        if (!u.scheme.equals("http", true) || !isPrivateIPv4(u.host) || !u.userInfo.isNullOrEmpty()) return ""
        val port = u.port
        if (port !in 1024..65535) return ""
        return "http://${u.host}:$port"
    }

    private fun cleanRemote(s: String): String {
        val u = try { Uri.parse(s.trim()) } catch (_: Exception) { return "" }
        if (!u.scheme.equals("https", true) || u.host.isNullOrEmpty() || !u.userInfo.isNullOrEmpty()) return ""
        return "https://${u.host}" + (if (u.port > 0) ":${u.port}" else "")
    }

    fun save(p: Pairing) {
        Store.syncLan = p.lan; Store.syncRemote = p.remote; Store.syncKey = p.key; Store.syncLanAlt = emptyList(); Store.syncAt = 0L; Store.syncMsg = ""
        setStatus(PairLogic.Status(PairLogic.Phase.IDLE))
    }

    // ---------- 连接状态（记住的电脑：已连接 / 连接中 / 连不上 + 原因），只在内存里，App 重开从「未连接」开始自动连 ----------
    @Volatile private var status = PairLogic.Status(PairLogic.Phase.IDLE)
    private val statusListeners = java.util.concurrent.CopyOnWriteArrayList<() -> Unit>()
    fun status(): PairLogic.Status = if (!Store.paired()) PairLogic.Status(PairLogic.Phase.UNPAIRED) else status
    fun addStatusListener(l: () -> Unit) { statusListeners.add(l) }
    fun removeStatusListener(l: () -> Unit) { statusListeners.remove(l) }
    private fun setStatus(st: PairLogic.Status) {
        status = st
        if (Looper.myLooper() == Looper.getMainLooper()) statusListeners.forEach { it() } else main.post { statusListeners.forEach { it() } }
    }
    fun isRunning(): Boolean = running.get()

    fun current(): Pairing? = if (Store.paired()) Pairing(Store.syncLan, Store.syncRemote, Store.syncKey) else null

    /** 后台拉取、主线程合并，结果在主线程回调。已有一次在进行时直接返回 false */

    /** code：电脑回的 HTTP 状态码（认证类），null = 网络连不上；usedLan = 从哪个局域网地址连上的 */
    private class Fetched(val body: String?, val err: String, val via: String, val code: Int? = null, val usedLan: String = "")
    private class HttpErr(val code: Int) : Exception("HTTP $code")

    /** 先局域网（超时短；配对时的地址 + 电脑后来告诉我们的其他地址），不通再走远程 */
    private fun fetch(p: Pairing, path: String = PATH): Fetched {
        val errs = ArrayList<String>()
        var lastCode: Int? = null
        val lans = PairLogic.lanCandidates(p.lan, if (p.lan.isEmpty()) emptyList() else Store.syncLanAlt)
        for (lan in lans) {
            try { return Fetched(getLan(lan, p.key, path), "", "局域网", usedLan = lan) }
            catch (e: HttpErr) { authMsg(e.code)?.let { return Fetched(null, it, "", e.code) }; lastCode = e.code; errs.add("局域网：HTTP ${e.code}") }
            catch (_: Exception) { if (lan == lans.first()) errs.add("局域网连不上") }
        }
        if (p.remote.isNotEmpty()) {
            try { return Fetched(getRemote(p.remote, p.key, path), "", "远程") }
            catch (e: HttpErr) { authMsg(e.code)?.let { return Fetched(null, it, "", e.code) }; lastCode = e.code; errs.add("远程：HTTP ${e.code}") }
            catch (e: Exception) { errs.add("远程连不上（${e.javaClass.simpleName}）") }
        }
        return Fetched(null, "连不上电脑（${errs.joinToString("；")}）。请确认电脑上「MCP 服务 → 手机同步」已启动" +
            (if (p.lan.isNotEmpty()) "，手机和电脑连在同一个 Wi-Fi" else "") + "。", "", lastCode)
    }

    private fun authMsg(code: Int): String? = when (code) {
        401 -> "配对已失效（电脑上可能重新生成了密钥），请在电脑上重新扫码配对"
        403 -> "电脑上没有打开「同步登录状态」"
        429 -> "认证失败次数太多，电脑暂时拒绝同步，请 10 分钟后再试"
        else -> null
    }

    /** 局域网：只连私有 IPv4，用 Socket 发一个最简单的 HTTP/1.1 GET（服务端总是带 Content-Length 并关闭连接） */
    private fun getLan(base: String, key: String, path: String): String {
        val u = Uri.parse(base)
        val host = u.host ?: throw IllegalArgumentException("地址不对")
        if (!isPrivateIPv4(host)) throw IllegalArgumentException("局域网地址只能是私有 IP")
        Socket().use { s ->
            s.connect(InetSocketAddress(host, u.port), 2000)
            s.soTimeout = 6000
            val req = "GET $path HTTP/1.1\r\nHost: $host:${u.port}\r\nAuthorization: Bearer $key\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
            s.getOutputStream().apply { write(req.toByteArray(Charsets.US_ASCII)); flush() }
            val buf = ByteArrayOutputStream()
            val inp = s.getInputStream(); val chunk = ByteArray(16 * 1024)
            var headEnd = -1; var need = -1
            while (true) {
                val n = inp.read(chunk); if (n < 0) break
                buf.write(chunk, 0, n)
                if (buf.size() > MAX_BYTES) throw IllegalStateException("数据太大")
                if (headEnd < 0) {
                    headEnd = indexOfHeadEnd(buf.toByteArray())
                    if (headEnd >= 0) {
                        val head = String(buf.toByteArray(), 0, headEnd, Charsets.ISO_8859_1)
                        Regex("(?im)^content-length:\\s*(\\d+)\\s*$").find(head)?.let { need = it.groupValues[1].toInt() }
                    }
                }
                if (headEnd >= 0 && need >= 0 && buf.size() >= headEnd + 4 + need) break
            }
            val all = buf.toByteArray()
            if (headEnd < 0) throw IllegalStateException("没有响应")
            val head = String(all, 0, headEnd, Charsets.ISO_8859_1)
            val code = Regex("^HTTP/1\\.[01] (\\d{3})").find(head)?.groupValues?.get(1)?.toInt() ?: throw IllegalStateException("响应格式不对")
            if (Regex("(?im)^transfer-encoding:\\s*chunked").containsMatchIn(head)) throw IllegalStateException("不支持的响应格式")
            if (code != 200) throw HttpErr(code)
            val start = headEnd + 4
            val len = if (need >= 0) minOf(need, all.size - start) else all.size - start
            return String(all, start, len, Charsets.UTF_8)
        }
    }

    private fun indexOfHeadEnd(b: ByteArray): Int {
        for (i in 0..b.size - 4) if (b[i] == 13.toByte() && b[i + 1] == 10.toByte() && b[i + 2] == 13.toByte() && b[i + 3] == 10.toByte()) return i
        return -1
    }

    /** 远程（Cloudflare 隧道）：只走 https */
    private fun getRemote(base: String, key: String, path: String): String {
        val url = URL(base.trimEnd('/') + path)
        if (url.protocol != "https") throw IllegalArgumentException("远程地址只能是 https")
        val c = url.openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 8000; c.readTimeout = 20000; c.instanceFollowRedirects = false
            c.setRequestProperty("Authorization", "Bearer $key"); c.setRequestProperty("Accept", "application/json")
            val code = c.responseCode
            if (code != 200) throw HttpErr(code)
            val out = ByteArrayOutputStream()
            c.inputStream.use { inp ->
                val chunk = ByteArray(16 * 1024)
                while (true) { val n = inp.read(chunk); if (n < 0) break; out.write(chunk, 0, n); if (out.size() > MAX_BYTES) throw IllegalStateException("数据太大") }
            }
            return out.toString("UTF-8")
        } finally { c.disconnect() }
    }



    /** 后台拉取、对账号、合并，结果在主线程回调。overwriteLogins = 「覆盖手机登录」。已有一次在进行时直接返回 false */
    fun start(ctx: Context, overwriteLogins: Boolean = false, done: (Result) -> Unit): Boolean {
        val p = current()
        if (p == null) { done(Result(false, "还没有和电脑配对")); return true }
        if (!running.compareAndSet(false, true)) return false
        val app = ctx.applicationContext
        setStatus(PairLogic.Status(PairLogic.Phase.CONNECTING, at = System.currentTimeMillis()))
        Thread {
            val res = try { run(app, p, overwriteLogins) } catch (e: Exception) { Result(false, "同步出错：${e.message}") }
            main.post {
                Store.syncMsg = res.msg
                if (res.ok) Store.syncAt = System.currentTimeMillis()
                running.set(false)
                // 连接状态：run 给了就用；没给（意外出错）按「连得上、同步出错」算
                setStatus(res.conn ?: PairLogic.Status(PairLogic.Phase.CONNECTED, reason = res.msg, at = System.currentTimeMillis()))
                done(res)
            }
        }.apply { name = "harktabs-sync"; isDaemon = true }.start()
        return true
    }

    /** 后台线程：整个同步流程。碰到 WebView 配置文件 / 账号列表的步骤切到主线程做 */
    private fun run(app: Context, p: Pairing, overwrite: Boolean): Result {
        val r = fetch(p)
        val now = System.currentTimeMillis()
        if (r.body == null) return Result(false, r.err, conn = PairLogic.failure(r.code, p.lan.isNotEmpty(), p.remote.isNotEmpty(), now))
        val conn = PairLogic.Status(PairLogic.Phase.CONNECTED, via = r.via, at = now)
        val root = try { JSONObject(r.body) } catch (e: Exception) { return Result(false, "电脑返回的数据看不懂：${e.message}", conn = conn) }
        rememberLan(p, root, r.usedLan)
        val res0 = runSynced(app, p, overwrite, root, r)
        return res0.copy(conn = conn)
    }

    /** 电脑发来的现在的局域网地址（新版电脑才有）：电脑换了 IP 时更新记住的地址，下次不用重新扫码 */
    private fun rememberLan(p: Pairing, root: JSONObject, usedLan: String) {
        val arr = root.optJSONArray("lan")
        val offered = if (arr == null) emptyList() else (0 until minOf(arr.length(), 8)).map { arr.optString(it) }
        if (offered.isEmpty() && usedLan.isEmpty()) return
        val (lan, alts) = PairLogic.learnLan(p.lan, offered, usedLan)
        if (lan.isNotEmpty() && lan != Store.syncLan) Store.syncLan = lan
        if (offered.isNotEmpty()) Store.syncLanAlt = alts
    }

    private fun runSynced(app: Context, p: Pairing, overwrite: Boolean, root: JSONObject, r: Fetched): Result {
        // 手机上各配置文件现在登录的是哪个 Hark 用户：主线程读 Cookie，后台查 get-session
        val cands = onMain { localCandidates(app) }
        val ids = identities(p.key, cands)
        var res = try { onMain { merge(app, root, cands, ids) }.copy(via = r.via) } catch (e: Exception) { Result(false, "电脑返回的数据看不懂：${e.message}") }
        if (!res.ok) return res
        if (!Store.syncLogins) return res
        if (!root.optBoolean("logins", false)) {
            return if (overwrite) res.copy(msg = res.msg + "；电脑上没有打开「同步登录状态」，登录没有同步") else res
        }
        val lr = fetch(current() ?: p, LOGINS_PATH) // 刚才可能更新了局域网地址
        if (lr.body == null) return res.copy(msg = res.msg + "；登录状态没拿到：" + lr.err)
        val plain = try {
            val env = JSONObject(lr.body)
            if (env.optString("alg") != "A256GCM" || env.optInt("v") != 1) throw IllegalStateException("格式不对")
            SyncCrypto.decryptLogins(p.key, env.getString("iv"), env.getString("ct"))
        } catch (e: Exception) { return res.copy(msg = res.msg + "；登录状态解不开（${e.javaClass.simpleName}），请重新扫码配对") }
        res = try { onMain { applyLogins(plain, ids, overwrite, res) } } catch (e: Exception) { res.copy(msg = res.msg + "；写入登录出错：${e.message}") }
        return res
    }

    /** 在主线程跑 block 并等结果（最多 20 秒） */
    private fun <T> onMain(block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) return block()
        val latch = CountDownLatch(1)
        var value: Any? = null; var err: Throwable? = null
        main.post { try { value = block() } catch (t: Throwable) { err = t } finally { latch.countDown() } }
        if (!latch.await(20, TimeUnit.SECONDS)) throw IllegalStateException("主线程忙")
        err?.let { throw it }
        @Suppress("UNCHECKED_CAST") return value as T
    }

    /** 手机这边参加对账号的候选：列表里的账号 + 列表外还留着配置文件的账号（以前被移出列表的） */
    private class Cand(val id: String, val name: String, val listed: Boolean, val cookie: String, val ua: String)

    private fun localCandidates(app: Context): List<Cand> {
        val ua = try { WebSettings.getDefaultUserAgent(app) } catch (_: Exception) { "" }
        val ps = try { ProfileStore.getInstance() } catch (_: Exception) { null }
        fun cookieOf(name: String) = try { ps?.getProfile(name)?.cookieManager?.getCookie(START_URL) ?: "" } catch (_: Exception) { "" }
        val out = ArrayList<Cand>()
        val listed = HashSet<String>()
        for (a in Store.accounts) if (!isWebId(a.id)) { listed.add(a.id); out.add(Cand(a.id, a.name, true, cookieOf(profileName(a.id)), ua)) }
        val names = try { ps?.allProfileNames ?: emptyList() } catch (_: Exception) { emptyList() }
        for (n in names) {
            if (!n.startsWith("acc-")) continue
            val id = n.removePrefix("acc-")
            if (id in listed || !VALID_ID.matches(id)) continue
            out.add(Cand(id, "", false, cookieOf(n), ua))
        }
        return out
    }

    /** 身份查询结果：who = 身份哈希（空 = 没登录）；checked = 确实问到了（网络失败时为 false，按「不知道」处理） */
    private class Ident(val who: Set<String>, val checked: Boolean)

    /** 后台：用各配置文件自己的 Cookie 查 https://hark.com/api/auth/get-session，算身份哈希。只在内存里用，不存、不写日志 */
    private fun identities(key: String, cands: List<Cand>): Map<String, Ident> {
        val out = java.util.concurrent.ConcurrentHashMap<String, Ident>()
        val pool = Executors.newFixedThreadPool(4)
        for (c in cands.take(60)) {
            if (c.cookie.isEmpty()) { out[c.id] = Ident(emptySet(), true); continue }
            pool.execute {
                out[c.id] = try {
                    val conn = URL("$START_URL/api/auth/get-session").openConnection() as HttpURLConnection
                    try {
                        conn.connectTimeout = 6000; conn.readTimeout = 8000; conn.instanceFollowRedirects = false
                        conn.setRequestProperty("Cookie", c.cookie); conn.setRequestProperty("Accept", "application/json")
                        if (c.ua.isNotEmpty()) conn.setRequestProperty("User-Agent", c.ua)
                        if (conn.responseCode != 200) Ident(emptySet(), conn.responseCode == 401)
                        else {
                            val body = conn.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
                            val u = if (body.trim() == "null") null else harkUser(JSONObject(body))
                            Ident(if (u == null) emptySet() else SyncCrypto.identityHashes(key, u.first, u.second).toSet(), true)
                        }
                    } finally { conn.disconnect() }
                } catch (_: Exception) { Ident(emptySet(), false) }
            }
        }
        pool.shutdown()
        pool.awaitTermination(25, TimeUnit.SECONDS)
        pool.shutdownNow()
        return out
    }

    /** get-session（better-auth）里找用户 ID 和邮箱，和电脑版 harkIdentity 一样 */
    private fun harkUser(j: JSONObject): Pair<String, String>? {
        val c = listOfNotNull(j.optJSONObject("user"), j.optJSONObject("data")?.optJSONObject("user"),
            j.optJSONObject("session")?.optJSONObject("user"), j.optJSONObject("data")?.optJSONObject("session")?.optJSONObject("user"))
        for (u in c) {
            val id = if (u.has("id") && !u.isNull("id")) u.opt("id")?.toString()?.trim() ?: "" else ""
            val email = u.optString("email", "").trim().lowercase()
            if (id.isNotEmpty() || email.isNotEmpty()) return id to email
        }
        return null
    }

    private fun whoOf(o: JSONObject): Set<String> {
        val a = o.optJSONArray("who") ?: return emptySet()
        return (0 until a.length()).map { a.optString(it) }.filter { Regex("^[0-9a-f]{32}$").matches(it) }.toSet()
    }

    /** 写进了登录、页面需要重新加载的账号（在设置页同步时，回到主界面再加载） */
    private val reload = HashSet<String>()
    fun takeReload(): List<String> = synchronized(reload) { reload.toList().also { reload.clear() } }

    private fun avatarBytes(o: JSONObject): ByteArray? {
        val png = o.optString("avatarPng", "")
        if (png.isNotEmpty()) return try { Base64.decode(png, Base64.DEFAULT) } catch (_: Exception) { null }
        val du = o.optString("avatar", "")
        if (du.startsWith("data:image/") && du.contains(";base64,")) return try { Base64.decode(du.substringAfter(";base64,"), Base64.DEFAULT) } catch (_: Exception) { null }
        return null
    }

    private fun genId(): String = "a" + java.lang.Long.toString(System.currentTimeMillis(), 36) + java.lang.Long.toString((Math.random() * 46656).toLong(), 36)

    /** 主线程：把电脑发来的账号列表合并进来（规则见文件开头）。从不删除任何配置文件（登录） */
    private fun merge(ctx: Context, root: JSONObject, cands: List<Cand>, ids: Map<String, Ident>): Result {
        if (root.optString("app") != "HarkTabs") return Result(false, "电脑返回的不是 HarkTabs 数据")
        val arr = root.optJSONArray("accounts") ?: JSONArray()
        val list = Store.accounts
        // 1. 读电脑的账号（不合法 / 重复的跳过）
        val remotes = ArrayList<Pair<JSONObject, SyncMatch.Remote>>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id")
            if (!VALID_ID.matches(id) || id in RESERVED || isWebId(id) || remotes.any { it.second.id == id }) continue
            remotes.add(o to SyncMatch.Remote(id, o.optString("name").trim(), whoOf(o)))
        }
        if (remotes.isEmpty()) return Result(false, "电脑上没有可同步的账号，手机上的列表没有改动")
        // 2. 对账号
        val prev = Store.syncMap
        val locals = cands.map { SyncMatch.Local(it.id, it.name, ids[it.id]?.who ?: emptySet(), it.listed, prev[it.id] ?: "") }
        val plan = SyncMatch.plan(remotes.map { it.second }, locals)
        val taken = HashSet<String>().apply { cands.forEach { add(it.id) }; list.forEach { add(it.id) }; addAll(RESERVED) }
        // 3. 生成新列表
        val incoming = ArrayList<Account>()
        val map = LinkedHashMap<String, String>()
        var added = 0; var kept = 0; var restored = 0
        for ((o, r) in remotes) {
            val phoneId = plan[r.id]
            val old = phoneId?.let { pid -> list.firstOrNull { it.id == pid } }
            val a = when {
                old != null -> old.also { kept++ }
                phoneId != null -> Account(phoneId, "账号").also { restored++ }   // 列表外的配置文件按身份找回来
                else -> Account(SyncMatch.freshId(r.id, taken) { genId() }, "账号").also { added++; taken.add(it.id) }
            }
            map[a.id] = r.id
            r.name.takeIf { it.isNotEmpty() }?.let { a.name = it.take(20) }
            val note = o.optString("note", "").trim().take(30)
            val fl = o.opt("flag")
            a.flagged = fl == true || (fl is String && fl.isNotEmpty())
            a.note = if (note.isNotEmpty()) note else if (fl is String) fl else ""
            a.pinned = o.optBoolean("pin", false)
            a.groupId = o.optString("groupId", "")
            // v0.5.5：hidden（隐藏）和分组折叠一样只在手机本机，这里不碰：原有账号保持手机上的设置，新账号默认不隐藏
            val bytes = avatarBytes(o)
            val cur = if (a.avatar.isEmpty()) null else File(a.avatar)
            if (bytes == null) {
                cur?.delete(); a.avatar = ""
            } else if (cur == null || !cur.exists() || !cur.readBytes().contentEquals(bytes)) {
                try {
                    val f = File(ctx.filesDir, "avatar_${a.id}_${System.currentTimeMillis()}.png")
                    f.writeBytes(bytes); cur?.delete(); a.avatar = f.absolutePath
                } catch (_: Exception) {}
            }
            incoming.add(a)
        }
        val keep = incoming.map { it.id }.toSet()
        val removed = list.filter { it.id !in keep }
        for (x in removed) {
            Store.removeAccountData(x.id)
            if (x.avatar.isNotEmpty()) File(x.avatar).delete()
            // 不删配置文件：这个账号在手机上的登录保留，以后还能按身份找回来
        }
        list.clear(); list.addAll(incoming)
        Store.syncMap = map
        Store.importGroups(root.optJSONArray("groups"), replace = true, keepCollapsed = true)
        Store.commitGroups()
        if (list.none { it.id == Store.current }) Store.current = list.first().id
        root.optJSONObject("settings")?.let { Store.applySettings(it) }
        val parts = ArrayList<String>()
        parts.add("共 ${list.size} 个账号")
        if (kept > 0) parts.add("手机原有 $kept 个（登录保留）")
        if (restored > 0) parts.add("找回 $restored 个之前移出列表的账号（登录还在）")
        if (added > 0) parts.add("新增 $added 个" + if (Store.syncLogins && root.optBoolean("logins", false)) "" else "（需要在手机上各登录一次）")
        if (removed.isNotEmpty()) parts.add("移除 ${removed.size} 个（登录数据仍留在手机上）")
        return Result(true, "已同步：" + parts.joinToString("，"), added, removed.size, list.size, kept = kept, restored = restored)
    }

    /**
     * 主线程：把解密后的登录包写进对上的账号的配置文件。
     * 只写：本次同步对上了的账号（syncMap 里有）、Hark 域名的 Cookie；
     * 跳过：手机上这个配置文件登录的是另一个 Hark 用户（身份哈希对不上）——覆盖模式也不写；
     * 默认只补手机上没登录的；手机已登录（或查不到是否登录）时保留，除非 overwrite。
     */
    private fun applyLogins(plain: String, ids: Map<String, Ident>, overwrite: Boolean, base: Result): Result {
        val o = JSONObject(plain)
        if (o.optString("app") != "HarkTabs" || o.optString("kind") != "logins") return base.copy(msg = base.msg + "；登录状态格式不对，没有写入")
        val rev = HashMap<String, String>(); Store.syncMap.forEach { (phone, pc) -> rev[pc] = phone }
        val ps = ProfileStore.getInstance()
        val now = System.currentTimeMillis() / 1000
        val written = ArrayList<String>(); var keptLogin = 0; var mismatch = 0
        val arr = o.optJSONArray("accounts") ?: JSONArray()
        for (i in 0 until arr.length()) {
            val a = arr.optJSONObject(i) ?: continue
            val phoneId = rev[a.optString("id")] ?: continue
            if (Store.accounts.none { it.id == phoneId } || isWebId(phoneId)) continue
            val pcWho = whoOf(a)
            val me = ids[phoneId]
            val myWho = me?.who ?: emptySet()
            if (myWho.isNotEmpty() && pcWho.isNotEmpty() && myWho.intersect(pcWho).isEmpty()) { mismatch++; continue }
            val cm = ps.getOrCreateProfile(profileName(phoneId)).cookieManager
            val hasCookie = !cm.getCookie(START_URL).isNullOrEmpty()
            val loggedIn = myWho.isNotEmpty() || (hasCookie && me?.checked != true)
            if (loggedIn && !overwrite) { keptLogin++; continue }
            val cs = a.optJSONArray("cookies") ?: continue
            var n = 0
            for (j in 0 until cs.length()) {
                val c = cs.optJSONObject(j) ?: continue
                val lc = SyncCrypto.LoginCookie(c.optString("name"), c.optString("value"), c.optString("domain"), c.optBoolean("hostOnly", false),
                    c.optString("path", "/"), c.optBoolean("secure", false), c.optBoolean("httpOnly", false), c.optString("sameSite", ""), c.optLong("expires", 0L))
                val str = SyncCrypto.setCookieString(lc, now) ?: continue
                cm.setCookie(SyncCrypto.cookieUrl(lc), str, null); n++
            }
            if (n > 0) { cm.flush(); written.add(phoneId) }
        }
        val parts = ArrayList<String>()
        if (written.isNotEmpty()) parts.add("写入 ${written.size} 个账号的登录")
        if (keptLogin > 0) parts.add("$keptLogin 个手机已登录，保留不动" + if (overwrite) "" else "（要用电脑的登录，点「覆盖手机登录」）")
        if (mismatch > 0) parts.add("$mismatch 个手机上登录的是另一个 Hark 账号，没有覆盖")
        if (parts.isEmpty()) parts.add("没有需要写入的登录")
        synchronized(reload) { reload.addAll(written) }
        return base.copy(msg = base.msg + "；登录状态：" + parts.joinToString("，"), loginIds = written)
    }
}
