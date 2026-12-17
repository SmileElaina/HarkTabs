package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64

/** 和电脑版 pc/test/phone-sync.test.js 用同一组固定测试向量：电脑（Node）加密的登录包手机能解开 */
class SyncCryptoTest {
    private val secret = "HarkTabsTestVectorSecret_0123456789abcdefXYZ"
    private val iv = "AAECAwQFBgcICQoL"
    private val ct = "pXxIy1cmO3wLOPqf+YIj/L0n2fSS1AVLwRNjWVdNz8grKGO3HiSNbxhBx3xG75SNbdpg0/ngrwVBfu05Q3NFr6UDnEu8PrY78p9i64t+a2DE277oXL4+hL5y7i7ifGLsywrDtiLlOVgHNeuITx+gfA8jMsuaIGNdqgksaHIuoxAxL36Y/RE4MSjEQBE1w5GuNtkA153SJPzPbqiPsoIEXMRa4pNBf1Pb3fSOSp2F5BjBBdEADpqTgEz4KZJD3Riy+fMOFhV7rWZV+uvO5DCQh7a6dj6DOUJI/0hV6WjFScokdzVXWviVQEdJPM+/U6uX+vHJ/So8C9HdjvhjAofJA32TnfvTEYs+9DpCcVm8YFieV7Yk9VSrPawG"
    private val plain = """{"app":"HarkTabs","kind":"logins","accounts":[{"id":"a1","cookies":[{"name":"__Secure-better-auth.session_token","value":"tok.123","domain":"hark.com","hostOnly":true,"path":"/","secure":true,"httpOnly":true,"sameSite":"Lax","expires":1900000000}]}],"note":"中文"}"""

    @Test fun keyMatchesNode() {
        assertEquals("9fec8f0e8f6bbc492eaed3ed3f7b44e5642458861519f22195f98fd44ce89c41",
            SyncCrypto.deriveKey(secret, SyncCrypto.LOGINS_INFO).joinToString("") { "%02x".format(it) })
    }

    @Test fun hkdfRfc5869Case1() {
        fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val okm = SyncCrypto.hkdf(hex("0b".repeat(22)), hex("000102030405060708090a0b0c"), hex("f0f1f2f3f4f5f6f7f8f9"), 42)
        assertEquals("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865", okm.joinToString("") { "%02x".format(it) })
    }

    @Test fun decryptsNodeOutput() {
        assertEquals(plain, SyncCrypto.decryptLogins(secret, iv, ct))
    }

    @Test fun rejectsTamperedOrWrongKey() {
        val bad = Base64.getDecoder().decode(ct); bad[3] = (bad[3].toInt() xor 1).toByte()
        try { SyncCrypto.decryptLogins(secret, iv, Base64.getEncoder().encodeToString(bad)); fail("tampered") } catch (_: Exception) {}
        try { SyncCrypto.decryptLogins(secret.replace('X', 'Y'), iv, ct); fail("wrong key") } catch (_: Exception) {}
    }

    @Test fun identityMatchesNode() {
        assertEquals(listOf("fdcd016b1cf37b9265fb81528963f27c", "1643c4d4d7a2be108e7878115fae161a"),
            SyncCrypto.identityHashes(secret, "user_42", "  Smile@Example.COM "))
        assertEquals(emptyList<String>(), SyncCrypto.identityHashes(secret, "", null))
    }

    @Test fun cookieStrings() {
        val now = 1_800_000_000L
        val c = SyncCrypto.LoginCookie("__Secure-better-auth.session_token", "tok.123", "hark.com", true, "/", true, true, "Lax", 1_900_000_000L)
        assertEquals("__Secure-better-auth.session_token=tok.123; Path=/; Expires=Sun, 17 Mar 2030 17:46:40 GMT; Secure; HttpOnly; SameSite=Lax", SyncCrypto.setCookieString(c, now))
        assertEquals("https://hark.com/", SyncCrypto.cookieUrl(c))
        val d = c.copy(name = "w", domain = ".hark.com", hostOnly = false, path = "/api", httpOnly = false, sameSite = "None", expires = 0, secure = false)
        assertEquals("w=tok.123; Domain=hark.com; Path=/api; Secure; SameSite=None", SyncCrypto.setCookieString(d, now))
        val h = c.copy(name = "__Host-x", domain = "www.hark.com", hostOnly = false, path = "/a")
        assertTrue(SyncCrypto.setCookieString(h, now)!!.startsWith("__Host-x=tok.123; Path=/;"))
        // 不是 Hark 的域名、过期、名字或值不合法的都不写
        assertNull(SyncCrypto.setCookieString(c.copy(domain = "evil.com"), now))
        assertNull(SyncCrypto.setCookieString(c.copy(domain = "nothark.com"), now))
        assertNull(SyncCrypto.setCookieString(c.copy(expires = 1_700_000_000L), now))
        assertNull(SyncCrypto.setCookieString(c.copy(name = "a b"), now))
        assertNull(SyncCrypto.setCookieString(c.copy(value = "x; Domain=evil.com"), now))
        assertNotNull(SyncCrypto.setCookieString(c.copy(domain = "app.hark.com"), now))
    }

    // ---------- 批准卡片：和 pc/test/phone-sync.test.js 里的 TA 是同一组固定测试向量 ----------
    private val ts = 1800000000L
    private val nonce = "nonce_ABCDEFGHIJKLMNOP"
    private val pcIv = "AAECAwQFBgcICQoL"
    private val pcCt = "AXXhm6UjrCF8S15WcKRwl5YJmo5rOIBbcgUcd32OHz3+AkYSk8jTj396i5uGmQ7o+hTSfD3bw1FC35ET/OUb0rUGOskvgGhQga3EBWkhu8vQkENr/8qB91VXVPQc0q4Nfh1js+QNR82pb5Rxiaec6Ah+qLV3RKCYhBX2EfZ1Jr81mKQX37tbSqWmuSMgh+KNRJhy+g/XQu5sUndUMSsBZdngvYCFsi8nQb3KRxLqbN5R7VppRj4YbZnjfJCsVMjjuQpJYqFL8crZXwBTyKzHCt9/MO1PW8UAsA8mM67PpNB9DTHM0lptab0K6NY4FTf+01VmroNfgxDU0bqwkO/RcXcF7rc59R8E5zPLiFvBJyifLe5dEEX3RyYQF2fWj4w+L6z3YXYiGwHfyHLC5WlqT8Zu4Vb20zgwE69ThZuxcmBOjB41Od6z2Ur8cVtIeH8wKRY="
    private val pcPlain = """{"nonce":"nonce_ABCDEFGHIJKLMNOP","version":3,"now":1800000000000,"items":[{"id":"card_1","accountId":"a1","kind":"file_write","message":"Hark 请求在工作区外写入文件","detail":"连接：手机","buttons":["拒绝","允许一次"],"defaultId":0,"cancelId":0,"createdAt":1800000000000,"expiresAt":1800000120000}]}"""
    private val answerPlain = """{"id":"card_1","choice":1}"""
    private val answerBody = """{"app":"HarkTabs","kind":"approvals","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"PkNsQsJjLnJoxEFjj0nnMdDS5t0gnxn4YvfokXeRkhfwf1IucMDHORZI"}"""
    private fun hexOf(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    @Test fun approvalsKeysMatchNode() {
        assertEquals("4d6e887108bbfcb62a0ea4540e1997954a52886c1541a63729092187bce83e5d", hexOf(SyncCrypto.deriveKey(secret, SyncCrypto.APPROVALS_AUTH_INFO)))
        assertEquals("591f3ecde4f2901ade5fb7308ab8746a8fffd1e14b4b31baec9aa3bb15572168", hexOf(SyncCrypto.deriveKey(secret, SyncCrypto.APPROVALS_INFO)))
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", SyncCrypto.sha256Hex(ByteArray(0)))
    }

    @Test fun approvalsAuthMatchesNode() {
        assertEquals("88c1c9cfa60359ca3a746b2c831d2393cdb98f68fd5fd228b0304a14759ebd3e",
            SyncCrypto.approvalsMac(secret, "GET", "/harktabs/approvals?v=3", ts, nonce, ByteArray(0)))
        assertEquals("9002503f2c5ffcee547a3ba0983b6acb279bec7c2479a049e8c67d90e50328f9",
            SyncCrypto.approvalsMac(secret, "post", "/harktabs/approvals/answer", ts, nonce, answerBody.toByteArray(Charsets.UTF_8)))
        assertEquals("$ts.$nonce.88c1c9cfa60359ca3a746b2c831d2393cdb98f68fd5fd228b0304a14759ebd3e",
            SyncCrypto.approvalsAuthHeader(secret, "GET", "/harktabs/approvals?v=3", ByteArray(0), ts, nonce))
        val n = SyncCrypto.newNonce()
        assertTrue(Regex("^[A-Za-z0-9_-]{16,64}$").matches(n))
    }

    @Test fun approvalsEnvelopesMatchNode() {
        assertEquals(pcPlain, SyncCrypto.decryptApprovals(secret, pcIv, pcCt))
        val (iv2, ct2) = SyncCrypto.encryptApprovals(secret, answerPlain, hexToBytes("0c0d0e0f1011121314151617"))
        assertEquals("DA0ODxAREhMUFRYX", iv2)
        assertEquals("PkNsQsJjLnJoxEFjj0nnMdDS5t0gnxn4YvfokXeRkhfwf1IucMDHORZI", ct2)
        // 手机发出的包（附加数据是 phone）不能被当成电脑发来的包解开；登录包的密钥也解不开
        try { SyncCrypto.decryptApprovals(secret, iv2, ct2); fail("direction") } catch (_: Exception) {}
        try { SyncCrypto.decryptApprovals(secret.replace('X', 'Y'), pcIv, pcCt); fail("wrong key") } catch (_: Exception) {}
        try { SyncCrypto.decryptLogins(secret, pcIv, pcCt); fail("logins key") } catch (_: Exception) {}
        val (iv3, _) = SyncCrypto.encryptApprovals(secret, answerPlain)
        assertTrue(iv3 != "DA0ODxAREhMUFRYX")
    }

    @Test fun previewWireAndLogicMatchNode() {
        assertEquals("79398fa9cab8d019d7d3aa55b84f7872189c8673e55bc564d94368c4537bc1b2", hexOf(SyncCrypto.deriveKey(secret, SyncCrypto.PREVIEW_AUTH_INFO)))
        assertEquals("09312d91195fc782089bc140b00d010e5d27423959d2b3219c19920f79eb1a82", hexOf(SyncCrypto.deriveKey(secret, SyncCrypto.PREVIEW_INFO)))
        val reqPlain = """{"op":"file.preview","args":{"path":"preview-compare-r5-dark.png"}}"""
        val reqBody = PreviewWire.sealBody(secret, reqPlain, hexToBytes("0c0d0e0f1011121314151617"))
        assertEquals("""{"app":"HarkTabs","kind":"preview","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"aBLrRaXh6Qu8PV+rQxCJO2HP89QTWEh7mVo5YB347Bgyc2NYNKHK7biuRDtCOrli1ow3GNr9wWYQlawPcss+kRgCW1xA/iAppPWjy/tCd7iATPs="}""", reqBody)
        assertEquals(
            "1800000000.nonce_ABCDEFGHIJKLMNOP.f2f1a0d3468bbc00ce8ae7ed64f7f1eaa8edd88abb440f82b322d085e2737f30",
            SyncCrypto.previewAuthHeader(secret, "POST", PreviewWire.RPC_PATH, reqBody.toByteArray(Charsets.UTF_8), ts, nonce)
        )
        val resEnv = """{"app":"HarkTabs","kind":"preview","v":1,"alg":"A256GCM","iv":"AAECAwQFBgcICQoL","ct":"rnuvl+uhkouQKHhlour0yZ7X9tU5Tb5hUOqVWnYmGH9GCJsMXX3CFnMDahPVHef7FUAuJGdBLNWejbq8FcG/rlUKguxFJ3HeKwk1iPqhNDeLuaNtapKHc7q7aMfJg2Tgp/ljYVs33YBMoP1144Qtnpw+/csYGIeZsayG9jtMQNL9Us3FoJ2dJzVGNeKJy6COJ6bsJBGRiyWc5nN4KH9eKw72NmQMyIXCq/8yjqiOoYVscKHm6BJXc4uV19rbvv0vPAwY1In+kA=="}"""
        val opened = PreviewWire.openReply(secret, resEnv, nonce)
        val parsed = PreviewLogic.parseReply(opened) as PreviewLogic.Item.Text
        assertEquals("build_r5.py", parsed.name)
        assertEquals(3, parsed.line)
        assertEquals("print(\"ok\")\n", parsed.text)

        assertTrue(PreviewLogic.looksLikeFileToken("preview-compare-r5-dark.png"))
        assertTrue(PreviewLogic.looksLikeFileToken("build_r5.py"))
        assertTrue(PreviewLogic.looksLikeFileToken("file:///e:/proj/build_r5.py#L12"))
        assertTrue(!PreviewLogic.looksLikeFileToken("https://hark.com/a.png"))
        assertTrue(!PreviewLogic.looksLikeFileToken("npm run build"))

        val spans = CxMd.spans("看 [build_r5.py](file:///e:/proj/build_r5.py#L12) 和 [网页](https://x.y)")
        assertEquals("file:///e:/proj/build_r5.py#L12", spans.firstOrNull { it.text == "build_r5.py" }?.file)
    }

    private fun hexToBytes(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
}
