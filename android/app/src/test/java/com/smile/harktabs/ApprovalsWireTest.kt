package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** 批准卡片的网络层：和 pc/test/phone-sync.test.js 里的 TA 用同一组固定测试向量 */
class ApprovalsWireTest {
    private val secret = "HarkTabsTestVectorSecret_0123456789abcdefXYZ"
    private val nonce = "nonce_ABCDEFGHIJKLMNOP"
    private val pcEnv = """{"app":"HarkTabs","kind":"approvals","v":1,"alg":"A256GCM","iv":"AAECAwQFBgcICQoL","ct":"AXXhm6UjrCF8S15WcKRwl5YJmo5rOIBbcgUcd32OHz3+AkYSk8jTj396i5uGmQ7o+hTSfD3bw1FC35ET/OUb0rUGOskvgGhQga3EBWkhu8vQkENr/8qB91VXVPQc0q4Nfh1js+QNR82pb5Rxiaec6Ah+qLV3RKCYhBX2EfZ1Jr81mKQX37tbSqWmuSMgh+KNRJhy+g/XQu5sUndUMSsBZdngvYCFsi8nQb3KRxLqbN5R7VppRj4YbZnjfJCsVMjjuQpJYqFL8crZXwBTyKzHCt9/MO1PW8UAsA8mM67PpNB9DTHM0lptab0K6NY4FTf+01VmroNfgxDU0bqwkO/RcXcF7rc59R8E5zPLiFvBJyifLe5dEEX3RyYQF2fWj4w+L6z3YXYiGwHfyHLC5WlqT8Zu4Vb20zgwE69ThZuxcmBOjB41Od6z2Ur8cVtIeH8wKRY="}"""
    private val answerBody = """{"app":"HarkTabs","kind":"approvals","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"PkNsQsJjLnJoxEFjj0nnMdDS5t0gnxn4YvfokXeRkhfwf1IucMDHORZI"}"""
    private fun hexToBytes(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test fun answerBodyMatchesNode() {
        assertEquals(answerBody, ApprovalsWire.answerBody(secret, "card_1", 1, hexToBytes("0c0d0e0f1011121314151617")))
    }

    @Test fun openReplyChecksNonce() {
        assertTrue(ApprovalsWire.openReply(secret, pcEnv, nonce).contains("\"items\""))
        try { ApprovalsWire.openReply(secret, pcEnv, "another_nonce_123456"); fail("nonce") } catch (_: Exception) {}
        try { ApprovalsWire.openReply(secret, pcEnv.replace("\"approvals\"", "\"logins\""), nonce); fail("kind") } catch (_: Exception) {}
        try { ApprovalsWire.openReply(secret, answerBody, nonce); fail("direction") } catch (_: Exception) {}
    }

    @Test fun envelopeAndEscaping() {
        assertEquals("AAECAwQFBgcICQoL", ApprovalsWire.envelope(pcEnv).first)
        assertEquals("\"a\\\"b\\\\c\\u000a\"", ApprovalsWire.jsonString("a\"b\\c\n"))
        try { ApprovalsWire.envelope("{\"ok\":false,\"error\":\"gone\"}"); fail("not an envelope") } catch (_: Exception) {}
    }

    @Test fun lanOnlyPrivate() {
        assertTrue(ApprovalsWire.isPrivateIPv4("192.168.1.5"))
        assertTrue(ApprovalsWire.isPrivateIPv4("172.20.0.1"))
        assertFalse(ApprovalsWire.isPrivateIPv4("8.8.8.8"))
        assertFalse(ApprovalsWire.isPrivateIPv4("127.0.0.1"))
        assertTrue(ApprovalsWire.isPrivateIPv4("127.0.0.1", allowLoopback = true))
        assertFalse(ApprovalsWire.isPrivateIPv4("192.168.1.300"))
    }

    @Test fun answerWithTrust() {
        // 不信任时和旧版的包完全一样（上面的固定向量不变）
        assertEquals("{\"id\":\"card_1\",\"choice\":1}", ApprovalsWire.answerPlain("card_1", 1))
        assertEquals("{\"id\":\"card_1\",\"choice\":1,\"trustMs\":900000}", ApprovalsWire.answerPlain("card_1", 1, 900_000L))
        assertEquals("{\"id\":\"c\",\"choice\":1,\"trustMs\":14400000}", ApprovalsWire.answerPlain("c", 1, 240 * 60_000L))
        for (bad in listOf(1L, 60_000L, 30 * 60_000L, -900_000L, 24 * 3_600_000L)) {
            try { ApprovalsWire.answerPlain("c", 1, bad); fail("bad trust $bad") } catch (_: IllegalArgumentException) {}
        }
        try { ApprovalsWire.answerPlain("c", 2, 900_000L); fail("trust only with allow-once") } catch (_: IllegalArgumentException) {}
        assertEquals(listOf(15, 60, 240), ApprovalsWire.TRUST_MINUTES)
        assertTrue(ApprovalsWire.canTrust(3, 0)); assertFalse(ApprovalsWire.canTrust(2, 1)); assertFalse(ApprovalsWire.canTrust(1, 0))
        assertFalse("电脑标了 noTrust 的卡片不能开信任", ApprovalsWire.canTrust(3, 0, noTrust = true)); assertTrue(ApprovalsWire.canTrust(3, 0, noTrust = false))
        // 带信任的包能加密成批准卡片的信封
        val env = ApprovalsWire.answerBody(secret, "card_1", 1, hexToBytes("0c0d0e0f1011121314151617"), 900_000L)
        assertEquals("DA0ODxAREhMUFRYX", ApprovalsWire.envelope(env).first)
        assertTrue(env != answerBody)
    }
}
