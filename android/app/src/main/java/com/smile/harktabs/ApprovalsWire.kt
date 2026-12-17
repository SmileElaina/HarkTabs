package com.smile.harktabs

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.net.URL

/**
 * 批准卡片的网络层（只用 JDK 的类，不用 Android API，方便在电脑上跑单元测试 / 对着电脑版的服务测）。
 *
 * 电脑版 pc/phone-sync.js 的两个接口：
 *   GET  /harktabs/approvals[?v=<上次的版本号>]  长轮询（电脑最多等 10 秒），返回加密的 {nonce, version, now, items}
 *   POST /harktabs/approvals/answer              请求体是加密的 {id, choice[, trustMs]}，返回加密的 {ok, id, nonce}；409 = 已经回答过 / 过期了
 *     trustMs：同时限时信任这张卡片的账号（只能 15 / 60 / 240 分钟，choice 必须是「允许一次」= 1），电脑那边同样校验，别的值 400
 * 不用 Bearer（局域网是明文 http，Bearer 会把配对密钥发出去），用 X-HarkTabs-Auth 签名头（见 SyncCrypto.approvalsAuthHeader）。
 * 返回里的 nonce 必须等于这次请求的随机数，防止旧的返回被重放。
 */
object ApprovalsWire {
    const val PATH = "/harktabs/approvals"
    const val ANSWER_PATH = "/harktabs/approvals/answer"
    private const val MAX_BYTES = 2 * 1024 * 1024

    data class Route(val lan: String, val remote: String, val key: String)
    class HttpResult(val code: Int, val body: String, val via: String)

    /** 局域网只连私有 IPv4（和 PhoneSync 一样）；allowLoopback 只给单元测试用 */
    fun isPrivateIPv4(h: String?, allowLoopback: Boolean = false): Boolean {
        val m = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").find(h ?: return false) ?: return false
        val p = m.groupValues.drop(1).map { it.toInt() }
        if (p.any { it > 255 }) return false
        if (allowLoopback && p[0] == 127) return true
        return p[0] == 10 || (p[0] == 172 && p[1] in 16..31) || (p[0] == 192 && p[1] == 168)
    }

    /** JSON 字符串转义（只用来拼很小的回答包） */
    fun jsonString(s: String): String {
        val sb = StringBuilder("\"")
        for (ch in s) when {
            ch == '"' -> sb.append("\\\"")
            ch == '\\' -> sb.append("\\\\")
            ch.code < 0x20 -> sb.append(String.format("\\u%04x", ch.code))
            else -> sb.append(ch)
        }
        return sb.append('"').toString()
    }

    /** 加密包 {app,kind,v,alg,iv,ct} → (iv, ct)。只认批准卡片的包；iv / ct 是标准 Base64，不会有转义字符 */
    fun envelope(json: String): Pair<String, String> {
        fun field(k: String) = Regex("\"$k\"\\s*:\\s*\"([A-Za-z0-9+/=]*)\"").find(json)?.groupValues?.get(1)
        require(Regex("\"app\"\\s*:\\s*\"HarkTabs\"").containsMatchIn(json) && Regex("\"kind\"\\s*:\\s*\"approvals\"").containsMatchIn(json) &&
            Regex("\"alg\"\\s*:\\s*\"A256GCM\"").containsMatchIn(json) && Regex("\"v\"\\s*:\\s*1[,}\\s]").containsMatchIn(json)) { "格式不对" }
        return (field("iv") ?: throw IllegalArgumentException("格式不对")) to (field("ct") ?: throw IllegalArgumentException("格式不对"))
    }

    /** 按账号限时信任的三档（分钟），和电脑版 approvals.js 的 TRUST_MINUTES 一致；1 = 「允许一次」 */
    val TRUST_MINUTES = listOf(15, 60, 240)
    const val ALLOW_ONCE = 1
    fun validTrustMs(ms: Long) = TRUST_MINUTES.any { it * 60_000L == ms }
    /** 这张卡片能不能「信任此账号」：要有「允许一次」按钮，且它不是拒绝；
     *  noTrust = 电脑标明这张卡片不吃信任期（例如统筹中心删除不干净 / 未合入 main 的 worktree），也不能在它上面开信任（电脑那边同样拒绝） */
    fun canTrust(buttons: Int, cancelId: Int, noTrust: Boolean = false) = !noTrust && buttons > ALLOW_ONCE && cancelId != ALLOW_ONCE

    /** 回答的明文；trustMs = 0 表示不信任（和旧版完全一样），否则必须是三档之一且 choice = 1 */
    fun answerPlain(id: String, choice: Int, trustMs: Long = 0L): String {
        if (trustMs == 0L) return "{\"id\":${jsonString(id)},\"choice\":$choice}"
        require(validTrustMs(trustMs) && choice == ALLOW_ONCE) { "信任时长不对" }
        return "{\"id\":${jsonString(id)},\"choice\":$choice,\"trustMs\":$trustMs}"
    }

    fun answerBody(secret: String, id: String, choice: Int, iv: ByteArray? = null, trustMs: Long = 0L): String {
        val plain = answerPlain(id, choice, trustMs)
        val (i, c) = if (iv == null) SyncCrypto.encryptApprovals(secret, plain) else SyncCrypto.encryptApprovals(secret, plain, iv)
        return "{\"app\":\"HarkTabs\",\"kind\":\"approvals\",\"v\":1,\"alg\":\"A256GCM\",\"iv\":\"$i\",\"ct\":\"$c\"}"
    }

    /** 解开电脑的返回并核对 nonce；不对就抛异常 */
    fun openReply(secret: String, body: String, nonce: String): String {
        val (iv, ct) = envelope(body)
        val plain = SyncCrypto.decryptApprovals(secret, iv, ct)
        val got = Regex("\"nonce\"\\s*:\\s*\"([A-Za-z0-9_-]{16,64})\"").find(plain)?.groupValues?.get(1)
        require(got == nonce) { "返回和请求对不上" }
        return plain
    }

    /**
     * 发一个签名请求：preferLan=true 时先局域网（短连接超时）再远程，否则反过来。
     * 返回 (结果, 用的是哪条路)；两条路都连不上时抛最后一个异常。
     */
    fun send(r: Route, method: String, path: String, body: ByteArray, nonce: String, preferLan: Boolean = true,
             readTimeoutMs: Int = 15000, allowLoopback: Boolean = false, nowSec: Long = System.currentTimeMillis() / 1000,
             authHeader: String? = null, maxBytes: Int = MAX_BYTES): HttpResult {
        // authHeader：Codex 远控用自己的签名头（派生标签不同），其他照旧
        val auth = authHeader ?: SyncCrypto.approvalsAuthHeader(r.key, method, path, body, nowSec, nonce)
        val order = if (preferLan) listOf("lan", "remote") else listOf("remote", "lan")
        var last: Exception? = null
        for (via in order) {
            try {
                if (via == "lan" && r.lan.isNotEmpty()) return lan(r.lan, method, path, auth, body, readTimeoutMs, allowLoopback, maxBytes)
                if (via == "remote" && r.remote.isNotEmpty()) return remote(r.remote, method, path, auth, body, readTimeoutMs, maxBytes)
            } catch (e: Exception) { last = e }
        }
        throw last ?: IllegalStateException("没有可用的地址")
    }

    /** 局域网：Socket 发一个 HTTP/1.1 请求（服务端总是带 Content-Length 并关闭连接） */
    private fun lan(base: String, method: String, path: String, auth: String, body: ByteArray, readTimeoutMs: Int, allowLoopback: Boolean, maxBytes: Int): HttpResult {
        val u = URI(base)
        val host = u.host ?: throw IllegalArgumentException("地址不对")
        if (u.scheme != "http" || !isPrivateIPv4(host, allowLoopback) || u.port !in 1..65535) throw IllegalArgumentException("局域网地址只能是私有 IP")
        Socket().use { s ->
            s.connect(InetSocketAddress(host, u.port), 2000)
            s.soTimeout = readTimeoutMs
            val head = StringBuilder("$method $path HTTP/1.1\r\nHost: $host:${u.port}\r\nX-HarkTabs-Auth: $auth\r\nAccept: application/json\r\nConnection: close\r\n")
            if (method == "POST") head.append("Content-Type: application/json\r\nContent-Length: ${body.size}\r\n")
            head.append("\r\n")
            s.getOutputStream().apply { write(head.toString().toByteArray(Charsets.US_ASCII)); if (method == "POST") write(body); flush() }
            val buf = ByteArrayOutputStream()
            val inp = s.getInputStream(); val chunk = ByteArray(16 * 1024)
            var headEnd = -1; var need = -1
            while (true) {
                val n = inp.read(chunk); if (n < 0) break
                buf.write(chunk, 0, n)
                if (buf.size() > maxBytes) throw IllegalStateException("数据太大")
                if (headEnd < 0) {
                    headEnd = headEnd(buf.toByteArray())
                    if (headEnd >= 0) {
                        val h = String(buf.toByteArray(), 0, headEnd, Charsets.ISO_8859_1)
                        Regex("(?im)^content-length:\\s*(\\d+)\\s*$").find(h)?.let { need = it.groupValues[1].toInt() }
                    }
                }
                if (headEnd >= 0 && need >= 0 && buf.size() >= headEnd + 4 + need) break
            }
            val all = buf.toByteArray()
            if (headEnd < 0) throw IllegalStateException("没有响应")
            val h = String(all, 0, headEnd, Charsets.ISO_8859_1)
            val code = Regex("^HTTP/1\\.[01] (\\d{3})").find(h)?.groupValues?.get(1)?.toInt() ?: throw IllegalStateException("响应格式不对")
            if (Regex("(?im)^transfer-encoding:\\s*chunked").containsMatchIn(h)) throw IllegalStateException("不支持的响应格式")
            val start = headEnd + 4
            val len = if (need >= 0) minOf(need, all.size - start) else all.size - start
            return HttpResult(code, String(all, start, len, Charsets.UTF_8), "局域网")
        }
    }

    private fun headEnd(b: ByteArray): Int {
        for (i in 0..b.size - 4) if (b[i] == 13.toByte() && b[i + 1] == 10.toByte() && b[i + 2] == 13.toByte() && b[i + 3] == 10.toByte()) return i
        return -1
    }

    /** 远程（Cloudflare 隧道）：只走 https */
    private fun remote(base: String, method: String, path: String, auth: String, body: ByteArray, readTimeoutMs: Int, maxBytes: Int): HttpResult {
        val url = URL(base.trimEnd('/') + path)
        if (url.protocol != "https") throw IllegalArgumentException("远程地址只能是 https")
        val c = url.openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 8000; c.readTimeout = readTimeoutMs; c.instanceFollowRedirects = false; c.useCaches = false
            c.requestMethod = method
            c.setRequestProperty("X-HarkTabs-Auth", auth); c.setRequestProperty("Accept", "application/json")
            if (method == "POST") {
                c.doOutput = true; c.setRequestProperty("Content-Type", "application/json"); c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            val code = c.responseCode
            val stream = if (code in 200..299) c.inputStream else c.errorStream
            val out = ByteArrayOutputStream()
            stream?.use { inp ->
                val chunk = ByteArray(16 * 1024)
                while (true) { val n = inp.read(chunk); if (n < 0) break; out.write(chunk, 0, n); if (out.size() > maxBytes) throw IllegalStateException("数据太大") }
            }
            return HttpResult(code, out.toString("UTF-8"), "远程")
        } finally { c.disconnect() }
    }

    /** 长轮询一次：200 时返回解开、核对过的明文；其他状态码返回 (code, null) */
    fun poll(r: Route, version: Long?, preferLan: Boolean = true, allowLoopback: Boolean = false): Pair<HttpResult, String?> {
        val path = if (version == null) PATH else "$PATH?v=$version"
        val nonce = SyncCrypto.newNonce()
        val res = send(r, "GET", path, ByteArray(0), nonce, preferLan, 15000, allowLoopback)
        if (res.code != 200) return res to null
        return res to openReply(r.key, res.body, nonce)
    }

    /** 回答一张卡片：返回状态码（200 = 电脑收到了并核对过；409 = 已经回答过 / 过期 / 没有这张卡片） */
    fun answer(r: Route, id: String, choice: Int, preferLan: Boolean = true, allowLoopback: Boolean = false, trustMs: Long = 0L): Int {
        val body = answerBody(r.key, id, choice, trustMs = trustMs).toByteArray(Charsets.UTF_8)
        val nonce = SyncCrypto.newNonce()
        val res = send(r, "POST", ANSWER_PATH, body, nonce, preferLan, 10000, allowLoopback)
        if (res.code == 200) openReply(r.key, res.body, nonce)
        return res.code
    }
}
