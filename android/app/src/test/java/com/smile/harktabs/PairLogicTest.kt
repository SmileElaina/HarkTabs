package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairLogicTest {
    private val now = 1_700_000_000_000L

    @Test fun cleanLanOnlyPrivateIpv4WithPort() {
        assertEquals("http://192.168.1.5:47831", PairLogic.cleanLan(" http://192.168.1.5:47831 "))
        assertEquals("http://10.0.0.2:5000", PairLogic.cleanLan("http://10.0.0.2:5000"))
        assertEquals("http://172.16.3.4:47831", PairLogic.cleanLan("http://172.16.3.4:47831"))
        assertEquals("", PairLogic.cleanLan("http://172.32.3.4:47831"))
        assertEquals("", PairLogic.cleanLan("http://8.8.8.8:47831"))
        assertEquals("", PairLogic.cleanLan("https://192.168.1.5:47831"))
        assertEquals("", PairLogic.cleanLan("http://192.168.1.5"))
        assertEquals("", PairLogic.cleanLan("http://192.168.1.5:80"))
        assertEquals("", PairLogic.cleanLan("http://192.168.1.300:47831"))
        assertEquals("", PairLogic.cleanLan("http://u@192.168.1.5:47831"))
        assertEquals("", PairLogic.cleanLan(null))
    }

    @Test fun candidatesKeepPairedAddressFirstDedupAndCap() {
        val c = PairLogic.lanCandidates("http://192.168.1.5:47831",
            listOf("http://192.168.1.5:47831", "http://10.0.0.2:47831", "bad", "http://8.8.8.8:1", "http://10.0.0.3:47831", "http://10.0.0.4:47831", "http://10.0.0.5:47831"))
        assertEquals(listOf("http://192.168.1.5:47831", "http://10.0.0.2:47831", "http://10.0.0.3:47831", "http://10.0.0.4:47831"), c)
        assertEquals(emptyList<String>(), PairLogic.lanCandidates("", emptyList()))
    }

    @Test fun learnLanWhenPcIpChanged() {
        // 电脑换了 IP（从远程连上的）：用电脑列表里的第一个
        val (lan, alts) = PairLogic.learnLan("http://192.168.1.5:47831", listOf("http://192.168.1.9:47831", "http://10.0.0.2:47831"))
        assertEquals("http://192.168.1.9:47831", lan)
        assertEquals(listOf("http://10.0.0.2:47831"), alts)
    }

    @Test fun learnLanKeepsCurrentWhenStillValid() {
        val (lan, alts) = PairLogic.learnLan("http://192.168.1.5:47831", listOf("http://10.0.0.2:47831", "http://192.168.1.5:47831"))
        assertEquals("http://192.168.1.5:47831", lan)
        assertEquals(listOf("http://10.0.0.2:47831"), alts)
    }

    @Test fun learnLanPrefersTheAddressThatWorked() {
        val (lan, alts) = PairLogic.learnLan("http://192.168.1.5:47831", listOf("http://192.168.1.5:47831", "http://10.0.0.2:47831"), usedLan = "http://10.0.0.2:47831")
        assertEquals("http://10.0.0.2:47831", lan)
        assertEquals(listOf("http://192.168.1.5:47831"), alts)
    }

    @Test fun learnLanOldPcSendsNothing() {
        assertEquals("http://192.168.1.5:47831" to emptyList<String>(), PairLogic.learnLan("http://192.168.1.5:47831", emptyList()))
        assertEquals("http://192.168.1.5:47831" to emptyList<String>(), PairLogic.learnLan("http://192.168.1.5:47831", listOf("http://8.8.8.8:47831", "junk")))
        // 只有远程地址的配对：电脑发来局域网地址后记下来
        assertEquals("http://192.168.1.9:47831", PairLogic.learnLan("", listOf("http://192.168.1.9:47831")).first)
    }

    @Test fun failureAuthNeedsRescanNoRetry() {
        val st = PairLogic.failure(401, true, true, now)
        assertEquals(PairLogic.Phase.FAILED, st.phase)
        assertTrue(st.rescan); assertFalse(st.retry)
        assertNull(PairLogic.retryDelay(st, 1))
        assertFalse(PairLogic.shouldReconnectOnResume(st, now + 60_000))
    }

    @Test fun failureRateLimitedNoAutoRetry() {
        val st = PairLogic.failure(429, true, false, now)
        assertFalse(st.retry); assertFalse(st.rescan)
        assertTrue(st.reason.contains("10 分钟"))
        assertFalse(PairLogic.shouldReconnectOnResume(st, now + 60_000))
    }

    @Test fun networkFailureLanOnlySuggestsRescan() {
        val st = PairLogic.failure(null, true, false, now)
        assertTrue(st.retry); assertTrue(st.rescan)
        assertTrue(st.reason.contains("IP 变了"))
        assertEquals("连不上", st.title)
    }

    @Test fun networkFailureWithRemoteDoesNotSuggestRescan() {
        val st = PairLogic.failure(null, true, true, now, "局域网连不上")
        assertTrue(st.retry); assertFalse(st.rescan)
        assertTrue(st.reason.endsWith("（局域网连不上）"))
    }

    @Test fun retrySchedule() {
        val st = PairLogic.failure(null, true, false, now)
        assertEquals(4_000L, PairLogic.retryDelay(st, 1))
        assertEquals(12_000L, PairLogic.retryDelay(st, 2))
        assertNull(PairLogic.retryDelay(st, 3))
        assertNull(PairLogic.retryDelay(PairLogic.Status(PairLogic.Phase.CONNECTED, via = "局域网"), 1))
    }

    @Test fun reconnectOnResumeOnlyAfterNetworkFailureAndCooldown() {
        val st = PairLogic.failure(null, true, false, now)
        assertFalse(PairLogic.shouldReconnectOnResume(st, now + 10_000))
        assertTrue(PairLogic.shouldReconnectOnResume(st, now + 31_000))
        assertFalse(PairLogic.shouldReconnectOnResume(PairLogic.Status(PairLogic.Phase.CONNECTED, at = now), now + 99_000))
        assertFalse(PairLogic.shouldReconnectOnResume(PairLogic.Status(PairLogic.Phase.IDLE), now))
    }

    @Test fun titles() {
        assertEquals("已连接（局域网）", PairLogic.Status(PairLogic.Phase.CONNECTED, via = "局域网").title)
        assertEquals("连接中…", PairLogic.Status(PairLogic.Phase.CONNECTING).title)
        assertEquals("未配对", PairLogic.Status(PairLogic.Phase.UNPAIRED).title)
        assertEquals("192.168.1.5:47831", PairLogic.showAddr("http://192.168.1.5:47831"))
        assertEquals("pc.example.com", PairLogic.showAddr("https://pc.example.com"))
    }
}
