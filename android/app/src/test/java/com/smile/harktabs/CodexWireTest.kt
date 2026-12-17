package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Codex 远控的网络层：固定测试向量是用 Node 的 crypto 按 pc/phone-sync.js 同一套算法（codex 派生标签）算出来的 */
class CodexWireTest {
    private val secret = "HarkTabsTestVectorSecret_0123456789abcdefXYZ"
    private val nonce = "nonce_ABCDEFGHIJKLMNOP"
    private val pcEnv = """{"app":"HarkTabs","kind":"codex","v":1,"alg":"A256GCM","iv":"AAECAwQFBgcICQoL","ct":"4QNPx5thudAf1nPCvmc7c1Z6iXbZS8Dfy9jjIResdZrjE9qyUOM6whLR64DHuLgNgxLa5nnid79zdhRjfech4ho/rQWjQlhlCtjdgyhTddUSbiNakO36QKDnC4V6DVXM3xf2GwY2uB6yuSPa+I0y20Jvvaj/Bs5DDzGU7eqMw0gB9JAjh5Li6be4KKTBLuOYHcpXorYa6J1ccncgWTSux5Nil2sfJLPeXKSSUvm87uM8lNO1Rjtm1zxVHc7NQ5vmdfRR3ucZ+U6B1vDA87QeJ1hW9FHgBNbbjlNxa9R8Hpsd02TJBHa88lEMQuT5"}"""
    private val phoneEnv = """{"app":"HarkTabs","kind":"codex","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"Hv3vNNuMGe0Rk5IsPKShu8MeOGTA/HjolbVa2rD204xgeOtiu6YgigHhut1OoElsZXXre9AEfwywkdhrWh4TPAdy"}"""
    private fun hexToBytes(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test fun rpcBodyMatchesNode() {
        val plain = CodexWire.rpcPlain("thread.interrupt", """{"threadId":"t1"}""")
        assertEquals("""{"op":"thread.interrupt","args":{"threadId":"t1"}}""", plain)
        assertEquals(phoneEnv, CodexWire.sealBody(secret, plain, hexToBytes("0c0d0e0f1011121314151617")))
    }

    @Test fun authHeaderMatchesNode() {
        val get = SyncCrypto.codexAuthHeader(secret, "GET", CodexWire.eventsPath(5, 10), ByteArray(0), 1700000000L, nonce)
        assertEquals("1700000000.$nonce.c4706127ba5663a0e49c3363c98891a0ea7635aede23659d9afe8d75d1537454", get)
        val post = SyncCrypto.codexAuthHeader(secret, "post", CodexWire.RPC_PATH, phoneEnv.toByteArray(Charsets.UTF_8), 1700000000L, nonce)
        assertEquals("1700000000.$nonce.58e2d29093aadb61c643ec4c384846576fb2fb98c8bac68e44d21dc31ace43d0", post)
        // 和批准卡片的签名不一样（派生标签独立）
        assertTrue(get != SyncCrypto.approvalsAuthHeader(secret, "GET", CodexWire.eventsPath(5, 10), ByteArray(0), 1700000000L, nonce))
        assertTrue(Regex("^\\d+\\.[A-Za-z0-9_-]{16,64}\\.[0-9a-f]{64}$").matches(get))
    }

    @Test fun openReplyChecksNonceKindAndDirection() {
        val plain = CodexWire.openReply(secret, pcEnv, nonce)
        assertTrue(plain.contains("\"threads\"") && plain.contains("修复登录"))
        try { CodexWire.openReply(secret, pcEnv, "another_nonce_123456"); fail("nonce") } catch (_: Exception) {}
        try { CodexWire.openReply(secret, pcEnv.replace("\"codex\"", "\"approvals\""), nonce); fail("kind") } catch (_: Exception) {}
        try { CodexWire.openReply(secret, phoneEnv, nonce); fail("direction") } catch (_: Exception) {}
        try { CodexWire.openReply(secret + "x", pcEnv, nonce); fail("key") } catch (_: Exception) {}
    }

    @Test fun roundTripPhoneToPhoneIsRejectedButPcSideDecrypts() {
        // 手机加密的包只能用「手机 → 电脑」的附加数据解开：这里模拟电脑那边，用 javax 直接解
        val (iv, ct) = CodexWire.envelope(CodexWire.sealBody(secret, "{\"op\":\"status\",\"args\":{}}"))
        val c = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
        c.init(javax.crypto.Cipher.DECRYPT_MODE, javax.crypto.spec.SecretKeySpec(SyncCrypto.deriveKey(secret, SyncCrypto.CODEX_INFO), "AES"),
            javax.crypto.spec.GCMParameterSpec(128, java.util.Base64.getDecoder().decode(iv)))
        c.updateAAD(SyncCrypto.CODEX_AAD_PHONE.toByteArray(Charsets.UTF_8))
        assertEquals("{\"op\":\"status\",\"args\":{}}", String(c.doFinal(java.util.Base64.getDecoder().decode(ct)), Charsets.UTF_8))
        try { SyncCrypto.decryptCodex(secret, iv, ct); fail("phone→pc 的包不能当 pc→phone 解开") } catch (_: Exception) {}
    }

    @Test fun pathsAndErrors() {
        assertEquals("/harktabs/codex/events?after=0&wait=10", CodexWire.eventsPath(-3, 99))
        assertEquals("disabled", CodexWire.httpError(403).code)
        assertEquals("auth", CodexWire.httpError(401).code)
        assertEquals("old", CodexWire.httpError(404).code)
        assertEquals("会话被占用\n\"x\"", CodexWire.errorText("""{"ok":false,"error":"会话被占用\n\"x\"","code":"busy"}"""))
        try { CodexWire.rpcPlain("x", "[1]"); fail("args") } catch (_: Exception) {}
    }
}
