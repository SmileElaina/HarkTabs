package com.smile.harktabs

import java.text.SimpleDateFormat
import java.util.Base64
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * 电脑同步的加密和身份哈希（和电脑版 pc/phone-sync.js 完全同一套算法，有固定测试向量两边对照）。
 * 这里只用 JDK 自带的类（不用 Android API），方便在电脑上跑单元测试。
 *
 * 密钥都从配对密钥派生：HKDF-SHA256（盐 "HarkTabs-sync-v1"），不同用途用不同 info：
 *   登录状态：AES-256-GCM，info "harktabs/logins/aes-256-gcm/v1"，附加数据 "HarkTabs logins v1"
 *   账号身份：HMAC-SHA256，info "harktabs/identity/hmac/v1"（只比较哈希，不传邮箱 / 用户 ID 原文）
 *   批准卡片认证：HMAC-SHA256，info "harktabs/approvals/auth/v1"（X-HarkTabs-Auth 签名头，线上不出现配对密钥本身）
 *   批准卡片加密：AES-256-GCM，info "harktabs/approvals/aes-256-gcm/v1"，
 *     附加数据 电脑 → 手机 "HarkTabs approvals v1 pc"，手机 → 电脑 "HarkTabs approvals v1 phone"
 *   Codex 远控认证：HMAC-SHA256，info "harktabs/codex/auth/v1"（签名头格式和批准卡片一样，只是派生密钥不同）
 *   Codex 远控加密：AES-256-GCM，info "harktabs/codex/aes-256-gcm/v1"，
 *     附加数据 电脑 → 手机 "HarkTabs codex v1 pc"，手机 → 电脑 "HarkTabs codex v1 phone"
 *   Antigravity 远控：同 Codex，标签换成 "harktabs/agy/auth/v1" / "harktabs/agy/aes-256-gcm/v1"，附加数据 "HarkTabs agy v1 pc" / "HarkTabs agy v1 phone"
 *   ZCode 远控：同 Codex，标签换成 "harktabs/zcode/auth/v1" / "harktabs/zcode/aes-256-gcm/v1"，附加数据 "HarkTabs zcode v1 pc" / "HarkTabs zcode v1 phone"
 */
object SyncCrypto {
    const val HKDF_SALT = "HarkTabs-sync-v1"
    const val LOGINS_INFO = "harktabs/logins/aes-256-gcm/v1"
    const val IDENTITY_INFO = "harktabs/identity/hmac/v1"
    const val LOGINS_AAD = "HarkTabs logins v1"
    const val APPROVALS_AUTH_INFO = "harktabs/approvals/auth/v1"
    const val APPROVALS_INFO = "harktabs/approvals/aes-256-gcm/v1"
    const val APPROVALS_AAD_PC = "HarkTabs approvals v1 pc"
    const val APPROVALS_AAD_PHONE = "HarkTabs approvals v1 phone"
    const val CODEX_AUTH_INFO = "harktabs/codex/auth/v1"
    const val CODEX_INFO = "harktabs/codex/aes-256-gcm/v1"
    const val CODEX_AAD_PC = "HarkTabs codex v1 pc"
    const val CODEX_AAD_PHONE = "HarkTabs codex v1 phone"
    const val AGY_AUTH_INFO = "harktabs/agy/auth/v1"
    const val AGY_INFO = "harktabs/agy/aes-256-gcm/v1"
    const val AGY_AAD_PC = "HarkTabs agy v1 pc"
    const val AGY_AAD_PHONE = "HarkTabs agy v1 phone"
    const val ZCODE_AUTH_INFO = "harktabs/zcode/auth/v1"
    const val ZCODE_INFO = "harktabs/zcode/aes-256-gcm/v1"
    const val ZCODE_AAD_PC = "HarkTabs zcode v1 pc"
    const val ZCODE_AAD_PHONE = "HarkTabs zcode v1 phone"
    const val PREVIEW_AUTH_INFO = "harktabs/preview/auth/v1"
    const val PREVIEW_INFO = "harktabs/preview/aes-256-gcm/v1"
    const val PREVIEW_AAD_PC = "HarkTabs preview v1 pc"
    const val PREVIEW_AAD_PHONE = "HarkTabs preview v1 phone"

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    /** RFC 5869 HKDF-SHA256 */
    fun hkdf(ikm: ByteArray, salt: ByteArray, info: ByteArray, len: Int = 32): ByteArray {
        val prk = hmac(salt, ikm)
        val out = java.io.ByteArrayOutputStream()
        var t = ByteArray(0); var i = 1
        while (out.size() < len) { t = hmac(prk, t + info + byteArrayOf(i.toByte())); out.write(t); i++ }
        return out.toByteArray().copyOf(len)
    }

    fun deriveKey(secret: String, info: String): ByteArray =
        hkdf(secret.toByteArray(Charsets.UTF_8), HKDF_SALT.toByteArray(Charsets.UTF_8), info.toByteArray(Charsets.UTF_8))

    /** 解开电脑发来的登录包（iv、ct 都是标准 Base64；ct = 密文 + 16 字节校验）。密钥不对或被改过会抛异常 */
    fun decryptLogins(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(deriveKey(secret, LOGINS_INFO), "AES"), GCMParameterSpec(128, iv))
        c.updateAAD(LOGINS_AAD.toByteArray(Charsets.UTF_8))
        return String(c.doFinal(ct), Charsets.UTF_8)
    }

    // ---------- 批准卡片（电脑 MCP 请求批准，手机上也能批准；和 pc/phone-sync.js 同一套算法） ----------
    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
    fun sha256Hex(b: ByteArray): String = hex(java.security.MessageDigest.getInstance("SHA-256").digest(b))

    /** HMAC(派生密钥, METHOD\n路径（含查询参数）\n秒\n随机数\nsha256hex(请求体)) 的十六进制 */
    fun approvalsMac(secret: String, method: String, path: String, ts: Long, nonce: String, body: ByteArray): String =
        authMac(APPROVALS_AUTH_INFO, secret, method, path, ts, nonce, body)

    private fun authMac(info: String, secret: String, method: String, path: String, ts: Long, nonce: String, body: ByteArray): String {
        val msg = "${method.uppercase(Locale.ROOT)}\n$path\n$ts\n$nonce\n${sha256Hex(body)}"
        return hex(hmac(deriveKey(secret, info), msg.toByteArray(Charsets.UTF_8)))
    }

    /** 随机数：18 个随机字节的 base64url（24 个字符，[A-Za-z0-9_-]） */
    fun newNonce(): String {
        val b = ByteArray(18); java.security.SecureRandom().nextBytes(b)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(b)
    }

    /** X-HarkTabs-Auth 的值：<秒>.<随机数>.<hex HMAC> */
    fun approvalsAuthHeader(secret: String, method: String, path: String, body: ByteArray, ts: Long, nonce: String): String =
        "$ts.$nonce.${approvalsMac(secret, method, path, ts, nonce, body)}"

    private fun gcm(mode: Int, secret: String, iv: ByteArray, aad: String, info: String = APPROVALS_INFO): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(deriveKey(secret, info), "AES"), GCMParameterSpec(128, iv))
            updateAAD(aad.toByteArray(Charsets.UTF_8))
        }

    /** 手机 → 电脑：加密回答，返回 (iv, ct)（标准 Base64） */
    fun encryptApprovals(secret: String, plain: String, iv: ByteArray = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }): Pair<String, String> {
        require(iv.size == 12) { "iv" }
        val ct = gcm(Cipher.ENCRYPT_MODE, secret, iv, APPROVALS_AAD_PHONE).doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv) to Base64.getEncoder().encodeToString(ct)
    }

    /** 电脑 → 手机：解开卡片列表 / 回答结果。密钥不对、被改过、方向不对都会抛异常 */
    fun decryptApprovals(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        return String(gcm(Cipher.DECRYPT_MODE, secret, iv, APPROVALS_AAD_PC).doFinal(ct), Charsets.UTF_8)
    }

    // ---------- Codex 远控（手机看 / 续接电脑上的 Codex 会话；和批准卡片同一套做法，派生标签独立） ----------
    /** Codex 远控的 HMAC：消息格式同 approvalsMac，密钥用 harktabs/codex/auth/v1 派生 */
    fun codexMac(secret: String, method: String, path: String, ts: Long, nonce: String, body: ByteArray): String =
        authMac(CODEX_AUTH_INFO, secret, method, path, ts, nonce, body)

    /** Codex 远控的 X-HarkTabs-Auth：<秒>.<随机数>.<hex HMAC> */
    fun codexAuthHeader(secret: String, method: String, path: String, body: ByteArray, ts: Long, nonce: String): String =
        "$ts.$nonce.${codexMac(secret, method, path, ts, nonce, body)}"

    /** 手机 → 电脑：加密 Codex 请求，返回 (iv, ct)（标准 Base64） */
    fun encryptCodex(secret: String, plain: String, iv: ByteArray = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }): Pair<String, String> {
        require(iv.size == 12) { "iv" }
        val ct = gcm(Cipher.ENCRYPT_MODE, secret, iv, CODEX_AAD_PHONE, CODEX_INFO).doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv) to Base64.getEncoder().encodeToString(ct)
    }

    /** 电脑 → 手机：解开 Codex 返回。密钥不对、被改过、方向不对、拿批准卡片的包来冒充都会抛异常 */
    fun decryptCodex(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        return String(gcm(Cipher.DECRYPT_MODE, secret, iv, CODEX_AAD_PC, CODEX_INFO).doFinal(ct), Charsets.UTF_8)
    }

    // ---------- Antigravity 远控（和 Codex 远控同一套做法，派生标签再独立一套） ----------
    fun agyAuthHeader(secret: String, method: String, path: String, body: ByteArray, ts: Long, nonce: String): String =
        "$ts.$nonce.${authMac(AGY_AUTH_INFO, secret, method, path, ts, nonce, body)}"

    fun encryptAgy(secret: String, plain: String, iv: ByteArray = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }): Pair<String, String> {
        require(iv.size == 12) { "iv" }
        val ct = gcm(Cipher.ENCRYPT_MODE, secret, iv, AGY_AAD_PHONE, AGY_INFO).doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv) to Base64.getEncoder().encodeToString(ct)
    }

    fun decryptAgy(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        return String(gcm(Cipher.DECRYPT_MODE, secret, iv, AGY_AAD_PC, AGY_INFO).doFinal(ct), Charsets.UTF_8)
    }

    // ---------- ZCode 远控（同上，派生标签再独立一套） ----------
    fun zcodeAuthHeader(secret: String, method: String, path: String, body: ByteArray, ts: Long, nonce: String): String =
        "$ts.$nonce.${authMac(ZCODE_AUTH_INFO, secret, method, path, ts, nonce, body)}"

    fun encryptZcode(secret: String, plain: String, iv: ByteArray = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }): Pair<String, String> {
        require(iv.size == 12) { "iv" }
        val ct = gcm(Cipher.ENCRYPT_MODE, secret, iv, ZCODE_AAD_PHONE, ZCODE_INFO).doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv) to Base64.getEncoder().encodeToString(ct)
    }

    fun decryptZcode(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        return String(gcm(Cipher.DECRYPT_MODE, secret, iv, ZCODE_AAD_PC, ZCODE_INFO).doFinal(ct), Charsets.UTF_8)
    }

    // ---------- 远程文件与图片预览（只读，派生标签再独立一套） ----------
    fun previewAuthHeader(secret: String, method: String, path: String, body: ByteArray, ts: Long, nonce: String): String =
        "$ts.$nonce.${authMac(PREVIEW_AUTH_INFO, secret, method, path, ts, nonce, body)}"

    fun encryptPreview(secret: String, plain: String, iv: ByteArray = ByteArray(12).also { java.security.SecureRandom().nextBytes(it) }): Pair<String, String> {
        require(iv.size == 12) { "iv" }
        val ct = gcm(Cipher.ENCRYPT_MODE, secret, iv, PREVIEW_AAD_PHONE, PREVIEW_INFO).doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(iv) to Base64.getEncoder().encodeToString(ct)
    }

    fun decryptPreview(secret: String, ivB64: String, ctB64: String): String {
        val iv = Base64.getDecoder().decode(ivB64)
        val ct = Base64.getDecoder().decode(ctB64)
        require(iv.size == 12 && ct.size > 16) { "格式不对" }
        return String(gcm(Cipher.DECRYPT_MODE, secret, iv, PREVIEW_AAD_PC, PREVIEW_INFO).doFinal(ct), Charsets.UTF_8)
    }

    /** 账号身份哈希：用户 ID、邮箱（去空格、小写）各一个，取 HMAC 前 32 个十六进制字符 */
    fun identityHashes(secret: String, userId: String?, email: String?): List<String> {
        val k = deriveKey(secret, IDENTITY_INFO)
        fun h(s: String) = hmac(k, s.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }.take(32)
        val out = ArrayList<String>()
        userId?.trim()?.takeIf { it.isNotEmpty() }?.let { out.add(h("uid:$it")) }
        email?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }?.let { out.add(h("email:$it")) }
        return out
    }

    // ---------- Cookie ----------
    data class LoginCookie(
        val name: String, val value: String, val domain: String, val hostOnly: Boolean, val path: String,
        val secure: Boolean, val httpOnly: Boolean, val sameSite: String, val expires: Long
    )

    fun isHarkDomain(domain: String): Boolean {
        val h = domain.lowercase(Locale.ROOT).trimStart('.').trimEnd('.')
        return h == "hark.com" || h.endsWith(".hark.com")
    }

    private val TOKEN = Regex("^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$")
    private val HOST = Regex("^[a-z0-9.-]{1,253}$")

    /** 写这个 Cookie 用的网址（CookieManager.setCookie 的第一个参数） */
    fun cookieUrl(c: LoginCookie): String = "https://" + c.domain.lowercase(Locale.ROOT).trimStart('.') + "/"

    /**
     * 拼成 Set-Cookie 字符串；不合法、过期、不是 Hark 域名的返回 null（这个 Cookie 就不写）。
     * 只写 https（Secure 的）或 hark.com 的；__Host- 前缀按规则不带 Domain、Path=/。
     */
    fun setCookieString(c: LoginCookie, nowSec: Long): String? {
        val dom = c.domain.lowercase(Locale.ROOT)
        if (!isHarkDomain(dom) || !HOST.matches(dom.trimStart('.'))) return null
        if (!TOKEN.matches(c.name)) return null
        if (c.value.length > 4096 || c.value.any { it.code < 0x21 || it.code > 0x7e || it == ';' || it == ',' || it == '"' || it == '\\' }) return null
        if (c.expires in 1..nowSec) return null
        val path = c.path.takeIf { it.startsWith("/") && it.length <= 512 && !it.contains(';') && it.none { ch -> ch.code < 0x20 } } ?: "/"
        val sb = StringBuilder("${c.name}=${c.value}")
        val hostPrefix = c.name.startsWith("__Host-")
        if (!c.hostOnly && !hostPrefix) sb.append("; Domain=").append(dom.trimStart('.'))
        sb.append("; Path=").append(if (hostPrefix) "/" else path)
        if (c.expires > 0) {
            val f = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }
            sb.append("; Expires=").append(f.format(Date(c.expires * 1000)))
        }
        val secure = c.secure || hostPrefix || c.name.startsWith("__Secure-") || c.sameSite == "None"
        if (secure) sb.append("; Secure")
        if (c.httpOnly) sb.append("; HttpOnly")
        when (c.sameSite) { "Lax", "Strict", "None" -> sb.append("; SameSite=").append(c.sameSite) }
        return sb.toString()
    }
}
