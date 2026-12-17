package com.smile.harktabs

/**
 * Codex 远控的网络层（只用 JDK 的类，不用 Android API，方便在电脑上跑单元测试）。
 *
 * 电脑版 pc/phone-sync.js 上的两个接口（协议见 codex-wire-spec v1）：
 *   POST /harktabs/codex/rpc                     请求体是加密的 {op, args}，返回加密的 {nonce, ok, result | error, code}
 *   GET  /harktabs/codex/events?after=&wait=     长轮询（电脑最多等 10 秒），返回加密的 {nonce, epoch, seq, reset, events}
 * 安全做法完全照抄批准卡片：X-HarkTabs-Auth 签名头 + AES-256-GCM 整包加密，只是派生标签换成 codex 的
 * （SyncCrypto.codexAuthHeader / encryptCodex / decryptCodex）；返回明文里的 nonce 必须等于这次请求的随机数。
 * 局域网优先、隧道回退：传输直接复用 ApprovalsWire.send（同一套 Socket / HttpURLConnection 代码）。
 */
object CodexWire {
    const val RPC_PATH = "/harktabs/codex/rpc"
    const val EVENTS_PATH = "/harktabs/codex/events"
    private const val MAX_BYTES = 8 * 1024 * 1024   // 一页回合可能带不少命令输出 / diff

    /**
     * 出错的原因（code）：
     *   disabled 电脑上没开「允许手机远控 Codex」(403)；auth 配对失效 / 手机时间不准 (401)；locked 失败太多被锁 (429)；
     *   old 电脑版太旧没有这个接口 (404)；http 其他状态码；net 连不上；bad 返回对不上 / 解不开；
     *   以及电脑返回 ok:false 时带的 code（如 busy）
     */
    class CodexError(val code: String, message: String, val http: Int = 0) : Exception(message)

    @Volatile var preferLan = true

    /** 加密包 {app,kind:"codex",v,alg,iv,ct} → (iv, ct)；不是 codex 的包一律拒绝 */
    fun envelope(json: String): Pair<String, String> {
        fun field(k: String) = Regex("\"$k\"\\s*:\\s*\"([A-Za-z0-9+/=]*)\"").find(json)?.groupValues?.get(1)
        require(Regex("\"app\"\\s*:\\s*\"HarkTabs\"").containsMatchIn(json) && Regex("\"kind\"\\s*:\\s*\"codex\"").containsMatchIn(json) &&
            Regex("\"alg\"\\s*:\\s*\"A256GCM\"").containsMatchIn(json) && Regex("\"v\"\\s*:\\s*1[,}\\s]").containsMatchIn(json)) { "格式不对" }
        return (field("iv") ?: throw IllegalArgumentException("格式不对")) to (field("ct") ?: throw IllegalArgumentException("格式不对"))
    }

    /** RPC 请求明文：{"op":..., "args":{...}}；argsJson 必须是一个 JSON 对象 */
    fun rpcPlain(op: String, argsJson: String): String {
        val a = argsJson.trim().ifEmpty { "{}" }
        require(a.startsWith("{") && a.endsWith("}")) { "args" }
        return "{\"op\":${ApprovalsWire.jsonString(op)},\"args\":$a}"
    }

    /** 手机 → 电脑的加密包（iv 只给测试用） */
    fun sealBody(secret: String, plain: String, iv: ByteArray? = null): String {
        val (i, c) = if (iv == null) SyncCrypto.encryptCodex(secret, plain) else SyncCrypto.encryptCodex(secret, plain, iv)
        return "{\"app\":\"HarkTabs\",\"kind\":\"codex\",\"v\":1,\"alg\":\"A256GCM\",\"iv\":\"$i\",\"ct\":\"$c\"}"
    }

    /** 解开电脑的返回并核对 nonce；不对就抛异常 */
    fun openReply(secret: String, body: String, nonce: String): String {
        val (iv, ct) = envelope(body)
        val plain = SyncCrypto.decryptCodex(secret, iv, ct)
        val got = Regex("\"nonce\"\\s*:\\s*\"([A-Za-z0-9_-]{16,64})\"").find(plain)?.groupValues?.get(1)
        require(got == nonce) { "返回和请求对不上" }
        return plain
    }

    fun eventsPath(after: Long, wait: Int): String = "$EVENTS_PATH?after=${maxOf(0L, after)}&wait=${wait.coerceIn(0, 10)}"

    /** HTTP 状态码 → 中文原因 */
    fun httpError(code: Int): CodexError = when (code) {
        403 -> CodexError("disabled", "电脑上还没打开「允许手机远控 Codex」", code)
        401 -> CodexError("auth", "配对已失效或手机时间不准，请在电脑上重新扫码配对", code)
        429 -> CodexError("locked", "失败次数太多，电脑暂时锁住了，过几分钟再试", code)
        404 -> CodexError("old", "电脑版 HarkTabs 太旧，还没有 Codex 远控，请先更新电脑版", code)
        else -> CodexError("http", "电脑没有正常回应（HTTP $code）", code)
    }

    /** 发一个签名、加密好的请求；返回解开并核对过 nonce 的明文。非 200 抛 CodexError */
    private fun call(r: ApprovalsWire.Route, method: String, path: String, plainBody: String?, readTimeoutMs: Int, allowLoopback: Boolean): String {
        val body = if (plainBody == null) ByteArray(0) else sealBody(r.key, plainBody).toByteArray(Charsets.UTF_8)
        val nonce = SyncCrypto.newNonce()
        val now = System.currentTimeMillis() / 1000
        val auth = SyncCrypto.codexAuthHeader(r.key, method, path, body, now, nonce)
        val res = try {
            ApprovalsWire.send(r, method, path, body, nonce, preferLan, readTimeoutMs, allowLoopback, now, auth, MAX_BYTES)
        } catch (e: InterruptedException) { throw e
        } catch (e: Exception) {
            preferLan = !preferLan   // 下次先试另一条路
            throw CodexError("net", "连不上电脑（${e.javaClass.simpleName}）")
        }
        preferLan = res.via == "局域网"
        if (res.code != 200) throw httpError(res.code)
        return try { openReply(r.key, res.body, nonce) } catch (e: Exception) { throw CodexError("bad", "电脑的返回对不上（${e.message}）") }
    }

    /**
     * 调一个 op，返回电脑的整段明文 {nonce, ok, result}（调用方用 JSON 解析 result）。
     * ok:false 时抛 CodexError(code = 电脑给的 code，message = 电脑给的中文说明)。
     */
    fun rpc(r: ApprovalsWire.Route, op: String, argsJson: String = "{}", readTimeoutMs: Int = 30000, allowLoopback: Boolean = false): String {
        val plain = call(r, "POST", RPC_PATH, rpcPlain(op, argsJson), readTimeoutMs, allowLoopback)
        if (!Regex("\"ok\"\\s*:\\s*true").containsMatchIn(plain)) {
            val code = Regex("\"code\"\\s*:\\s*\"([^\"]{1,40})\"").find(plain)?.groupValues?.get(1) ?: "failed"
            val msg = errorText(plain) ?: "电脑上的 Codex 没有完成这个操作"
            throw CodexError(code, msg)
        }
        return plain
    }

    /** 取 "error":"..." 的文字（简单反转义） */
    fun errorText(plain: String): String? {
        val m = Regex("\"error\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"").find(plain) ?: return null
        return m.groupValues[1].replace("\\n", "\n").replace("\\\"", "\"").replace("\\\\", "\\").take(300)
    }

    /** 长轮询一次事件：返回解开的明文 {nonce, epoch, seq, reset, events} */
    fun events(r: ApprovalsWire.Route, after: Long, wait: Int = 10, allowLoopback: Boolean = false): String =
        call(r, "GET", eventsPath(after, wait), null, (wait.coerceIn(0, 10) + 8) * 1000, allowLoopback)
}
