package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Test
import com.smile.harktabs.SyncMatch.Local
import com.smile.harktabs.SyncMatch.Remote

class SyncMatchTest {
    private val A = setOf("hashA"); private val B = setOf("hashB")

    @Test fun sameHarkUserDifferentIdsKeepsPhoneAccount() {
        // 之前的 bug：电脑 ID 和手机 ID 不同 → 手机账号被删掉、换成新的空配置文件
        val plan = SyncMatch.plan(listOf(Remote("pc1", "主号", A), Remote("pc2", "小号", B)),
            listOf(Local("m1", "账号1", B, true), Local("m2", "账号2", A, true)))
        assertEquals(mapOf("pc1" to "m2", "pc2" to "m1"), plan)
    }

    @Test fun savedMappingThenSameId() {
        val plan = SyncMatch.plan(listOf(Remote("pc1", "x", emptySet()), Remote("same", "y", emptySet())),
            listOf(Local("m1", "z", emptySet(), true, pcId = "pc1"), Local("same", "w", emptySet(), true)))
        assertEquals(mapOf("pc1" to "m1", "same" to "same"), plan)
    }

    @Test fun nameMatchOnlyWhenUniqueAndNoIdentityConflict() {
        val plan = SyncMatch.plan(
            listOf(Remote("pc1", " 主 号 ", emptySet()), Remote("pc2", "重名", emptySet()), Remote("pc3", "重名", emptySet()), Remote("pc4", "别人", A)),
            listOf(Local("m1", "主号", B, true), Local("m2", "重名", emptySet(), true), Local("m4", "别人", B, true)))
        // pc1 名字一样、电脑没查到身份 → 对上；重名的两个都不对；pc4 名字一样但身份不同 → 不对
        assertEquals(mapOf("pc1" to "m1"), plan)
    }

    @Test fun identityConflictBlocksIdAndMapping() {
        val plan = SyncMatch.plan(listOf(Remote("a1", "x", A)), listOf(Local("a1", "x", B, true, pcId = "a1")))
        assertEquals(emptyMap<String, String>(), plan)
    }

    @Test fun orphanProfileRestoredByIdentity() {
        // 上次同步被移出列表、但登录还在的配置文件，按身份找回来；列表里的优先
        val plan = SyncMatch.plan(listOf(Remote("pc1", "x", A), Remote("pc2", "y", B)),
            listOf(Local("old1", "", A, false), Local("m9", "其他", emptySet(), true), Local("old2", "", B, false), Local("m2", "q", B, true)))
        assertEquals(mapOf("pc1" to "old1", "pc2" to "m2"), plan)
    }

    @Test fun eachPhoneAccountUsedOnce() {
        val plan = SyncMatch.plan(listOf(Remote("p1", "n", A), Remote("p2", "n2", A)), listOf(Local("m", "n", A, true)))
        assertEquals(mapOf("p1" to "m"), plan)
    }

    @Test fun freshIdAvoidsTakenAndOrphanIds() {
        assertEquals("pc1", SyncMatch.freshId("pc1", setOf("m1")) { "zz" })
        var n = 0
        assertEquals("g2", SyncMatch.freshId("m1", setOf("m1", "g1")) { "g${++n}" })
    }
}
