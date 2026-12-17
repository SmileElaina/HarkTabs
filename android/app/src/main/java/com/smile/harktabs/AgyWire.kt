package com.smile.harktabs

/**
 * 「轻量」远控（Antigravity / ZCode）的网络层（只用 JDK 的类，方便写 JVM 单元测试）。和 CodexWire 同一套做法，只是路径、信封 kind 和派生标签不同：
 *   POST /harktabs/<kind>/rpc                     加密的 {op, args} → 加密的 {nonce, ok, result | error, code}
 *   GET  /harktabs/<kind>/events?after=&wait=     长轮询 → 加密的 {nonce, epoch, seq, reset, events}
 * 签名头和加解密由各自的对象给（SyncCrypto.agyAuthHeader / encryptAgy / decryptAgy，ZCode 同理）；错误沿用 CodexWire.CodexError。
 */
open class LiteWire(
    val kind: String,
    val brand: String,
    val rpcPath: String,
    val eventsPath: String,
    private val authHeader: (String, String, String, ByteArray, Long, String) -> String,
    private val encrypt: (String, String, ByteArray?) -> Pair<String, String>,
    private val decrypt: (String, String, String) -> String,
    /** 返回最多读多少字节 */
    private val maxBytes: Int = 8 * 1024 * 1024,
) {
    @Volatile var preferLan = true

    fun envelope(json: String): Pair<String, String> {
        fun field(k: String) = Regex("\"$k\"\\s*:\\s*\"([A-Za-z0-9+/=]*)\"").find(json)?.groupValues?.get(1)
        require(Regex("\"app\"\\s*:\\s*\"HarkTabs\"").containsMatchIn(json) && Regex("\"kind\"\\s*:\\s*\"${Regex.escape(kind)}\"").containsMatchIn(json) &&
            Regex("\"alg\"\\s*:\\s*\"A256GCM\"").containsMatchIn(json) && Regex("\"v\"\\s*:\\s*1[,}\\s]").containsMatchIn(json)) { "格式不对" }
        return (field("iv") ?: throw IllegalArgumentException("格式不对")) to (field("ct") ?: throw IllegalArgumentException("格式不对"))
    }

    fun sealBody(secret: String, plain: String, iv: ByteArray? = null): String {
        val (i, c) = encrypt(secret, plain, iv)
        return "{\"app\":\"HarkTabs\",\"kind\":\"$kind\",\"v\":1,\"alg\":\"A256GCM\",\"iv\":\"$i\",\"ct\":\"$c\"}"
    }

    fun openReply(secret: String, body: String, nonce: String): String {
        val (iv, ct) = envelope(body)
        val plain = decrypt(secret, iv, ct)
        val got = Regex("\"nonce\"\\s*:\\s*\"([A-Za-z0-9_-]{16,64})\"").find(plain)?.groupValues?.get(1)
        require(got == nonce) { "返回和请求对不上" }
        return plain
    }

    fun eventsPath(after: Long, wait: Int): String = "$eventsPath?after=${maxOf(0L, after)}&wait=${wait.coerceIn(0, 10)}"

    open fun httpError(code: Int): CodexWire.CodexError = when (code) {
        403 -> CodexWire.CodexError("disabled", "电脑上还没打开「允许手机远控 $brand」", code)
        404 -> CodexWire.CodexError("old", "电脑版 HarkTabs 太旧，还没有 $brand 远控，请先更新电脑版", code)
        413 -> CodexWire.CodexError("http", if (kind == "agy") "图片太大了，少选几张或换小一点的" else "消息太长了", code)
        else -> CodexWire.httpError(code)
    }

    private fun call(r: ApprovalsWire.Route, method: String, path: String, plainBody: String?, readTimeoutMs: Int, allowLoopback: Boolean): String {
        val body = if (plainBody == null) ByteArray(0) else sealBody(r.key, plainBody).toByteArray(Charsets.UTF_8)
        val nonce = SyncCrypto.newNonce()
        val now = System.currentTimeMillis() / 1000
        val auth = authHeader(r.key, method, path, body, now, nonce)
        val res = try {
            ApprovalsWire.send(r, method, path, body, nonce, preferLan, readTimeoutMs, allowLoopback, now, auth, maxBytes)
        } catch (e: InterruptedException) { throw e
        } catch (e: Exception) {
            preferLan = !preferLan
            throw CodexWire.CodexError("net", "连不上电脑（${e.javaClass.simpleName}）")
        }
        preferLan = res.via == "局域网"
        if (res.code != 200) throw httpError(res.code)
        return try { openReply(r.key, res.body, nonce) } catch (e: Exception) { throw CodexWire.CodexError("bad", "电脑的返回对不上（${e.message}）") }
    }

    fun rpc(r: ApprovalsWire.Route, op: String, argsJson: String = "{}", readTimeoutMs: Int = 30000, allowLoopback: Boolean = false): String {
        val plain = call(r, "POST", rpcPath, CodexWire.rpcPlain(op, argsJson), readTimeoutMs, allowLoopback)
        if (!Regex("\"ok\"\\s*:\\s*true").containsMatchIn(plain)) {
            val code = Regex("\"code\"\\s*:\\s*\"([^\"]{1,40})\"").find(plain)?.groupValues?.get(1) ?: "failed"
            throw CodexWire.CodexError(code, CodexWire.errorText(plain) ?: "电脑上的 $brand 没有完成这个操作")
        }
        return plain
    }

    fun events(r: ApprovalsWire.Route, after: Long, wait: Int = 10, allowLoopback: Boolean = false): String =
        call(r, "GET", eventsPath(after, wait), null, (wait.coerceIn(0, 10) + 8) * 1000, allowLoopback)
}

/** Antigravity：/harktabs/agy/ 下，信封 kind "agy" */
object AgyWire : LiteWire("agy", "Antigravity", "/harktabs/agy/rpc", "/harktabs/agy/events",
    { s, m, p, b, ts, n -> SyncCrypto.agyAuthHeader(s, m, p, b, ts, n) },
    { s, plain, iv -> if (iv == null) SyncCrypto.encryptAgy(s, plain) else SyncCrypto.encryptAgy(s, plain, iv) },
    { s, iv, ct -> SyncCrypto.decryptAgy(s, iv, ct) }) {
    const val RPC_PATH = "/harktabs/agy/rpc"
    const val EVENTS_PATH = "/harktabs/agy/events"
}
