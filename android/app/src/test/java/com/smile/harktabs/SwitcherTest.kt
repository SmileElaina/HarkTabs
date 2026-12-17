package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SwitcherTest {
    private fun acc(id: String, g: String = "", hidden: Boolean = false, flagged: Boolean = false) = Account(id, id, flagged = flagged, groupId = g, hidden = hidden)

    // 组顺序：gB 置顶（order 1）在前，然后 gA（order 0），未分组最后
    private val groups = listOf(Group("gA", "工作", order = 0), Group("gB", "常用", pinned = true, order = 1), Group("gEmpty", "空组", order = 2))
    private val accounts = listOf(
        acc("a1", "gA"), acc("a2", "gA", hidden = true), acc("a3", "gA"),
        acc("b1", "gB"), acc("b2", "gB"),
        acc("u1"), acc("u2", "gGone"), acc("u3", hidden = true))

    private fun ids(s: Switcher.Section) = s.accounts.map { it.id }

    @Test fun sectionsFollowGroupOrderAndSkipHiddenAndEmpty() {
        val secs = Switcher.sections(accounts, groups, showHidden = false)
        assertEquals(listOf("gB", "gA", ""), secs.map { it.gid })
        assertEquals(listOf("b1", "b2"), ids(secs[0]))
        assertEquals(listOf("a1", "a3"), ids(secs[1]))
        assertEquals("未分组", secs[2].name)
        assertEquals(listOf("u1", "u2"), ids(secs[2]))   // 指向不存在的组也算未分组
    }

    @Test fun showHiddenAndKeepCurrent() {
        assertEquals(listOf("a1", "a2", "a3"), ids(Switcher.sections(accounts, groups, showHidden = true)[1]))
        // 当前账号被隐藏了也留在底栏里
        assertEquals(listOf("a1", "a2", "a3"), ids(Switcher.sections(accounts, groups, showHidden = false, keep = "a2")[1]))
    }

    @Test fun noGroupsIsOneSection() {
        val secs = Switcher.sections(listOf(acc("x"), acc("y", hidden = true), acc("z")), emptyList(), showHidden = false)
        assertEquals(1, secs.size)
        assertEquals("全部", secs[0].name)
        assertEquals(listOf("x", "z"), ids(secs[0]))
    }

    @Test fun stepCyclesInsideGroupOnly() {
        val secs = Switcher.sections(accounts, groups, showHidden = false)
        assertEquals("a3", Switcher.step(secs, "a1", 1))      // 跳过隐藏的 a2
        assertEquals("a1", Switcher.step(secs, "a3", 1))      // 组尾回到组头，不跑到别的组
        assertEquals("a3", Switcher.step(secs, "a1", -1))
        assertEquals("b2", Switcher.step(secs, "b1", 1))
        assertEquals("u1", Switcher.step(secs, "u2", 1))
    }

    @Test fun stepSingleAccountGroupDoesNothing() {
        val secs = Switcher.sections(listOf(acc("a1", "gA"), acc("b1", "gB")), groups, showHidden = false)
        assertNull(Switcher.step(secs, "a1", 1))
    }

    @Test fun jumpGroupCyclesAndRemembersLast() {
        val secs = Switcher.sections(accounts, groups, showHidden = false)
        assertEquals("a1", Switcher.jumpGroup(secs, "b2", 1))
        assertEquals("a3", Switcher.jumpGroup(secs, "b2", 1, mapOf("gA" to "a3")))
        assertEquals("u1", Switcher.jumpGroup(secs, "b1", -1))   // 循环到最后一组
        assertEquals("b1", Switcher.jumpGroup(secs, "u1", 1))
        // 记住的账号现在被隐藏了：退回组里第一个
        assertEquals("a1", Switcher.jumpGroup(secs, "b1", 1, mapOf("gA" to "a2")))
        assertNull(Switcher.jumpGroup(Switcher.sections(listOf(acc("x")), emptyList(), false), "x", 1))
    }

    @Test fun reorderSubsetKeepsOthersInPlace() {
        val all = listOf(acc("a1", "gA"), acc("a2", "gA", hidden = true), acc("a3", "gA"), acc("b1", "gB"))
        val out = Switcher.reorderSubset(all, listOf(all[2], all[0], all[3]))
        assertEquals(listOf("a3", "a2", "a1", "b1"), out.map { it.id })
        // 不匹配时原样返回
        assertEquals(all, Switcher.reorderSubset(all, listOf(acc("zz"))))
    }

    @Test fun autoHideFlaggedTreatsFlaggedAsHidden() {
        val list = listOf(acc("a1", "gA"), acc("a2", "gA", flagged = true), acc("a3", "gA"),
            acc("b1", "gB", flagged = true), acc("u1"), acc("u2", hidden = true, flagged = true))
        // 开关关着：标记不可用照常显示，只有手动隐藏的不显示
        assertEquals(listOf("a1", "a2", "a3", "b1", "u1"), Switcher.visible(list, showHidden = false).map { it.id })
        // 开关打开：标记不可用的也收起
        val secs = Switcher.sections(list, groups, showHidden = false, autoHideFlagged = true)
        assertEquals(listOf("gA", ""), secs.map { it.gid })        // gB 里只有不可用账号：底栏不出现这个组
        assertEquals(listOf("a1", "a3"), ids(secs[0]))
        assertEquals(listOf("u1"), ids(secs[1]))
        assertEquals("a3", Switcher.step(secs, "a1", 1))         // 左右滑跳过不可用账号
        // 打开「显示已隐藏账号」：全部显示
        assertEquals(6, Switcher.visible(list, showHidden = true, autoHideFlagged = true).size)
        // 当前账号刚被标记：先留着
        assertEquals(listOf("a1", "a2", "a3"), ids(Switcher.sections(list, groups, false, keep = "a2", autoHideFlagged = true)[0]))
        // 取消标记后自动重新出现；手动隐藏的不受影响
        val un = list.map { if (it.id == "a2" || it.id == "u2") it.copy(flagged = false) else it }
        assertEquals(listOf("a1", "a2", "a3", "u1"), Switcher.visible(un, showHidden = false, autoHideFlagged = true).map { it.id })
        assertEquals(true, Switcher.isHidden(acc("x", hidden = true), autoHideFlagged = false))
        assertEquals(false, Switcher.isHidden(acc("x", flagged = true), autoHideFlagged = false))
        assertEquals(true, Switcher.isHidden(acc("x", flagged = true), autoHideFlagged = true))
    }

    @Test fun cornerButtonsRemoteLeftOfGithub() {
        assertEquals(emptyList<String>(), Switcher.cornerButtons(remote = false, gh = false))
        assertEquals(listOf("remote", "github"), Switcher.cornerButtons(remote = true, gh = true))
        assertEquals(listOf("remote"), Switcher.cornerButtons(remote = true, gh = false))
        assertEquals(listOf("github"), Switcher.cornerButtons(remote = false, gh = true))
    }

    @Test fun remoteTabDefaultsToCodexAndRemembersAgy() {
        assertEquals("codex", Switcher.remoteTab(null))
        assertEquals("codex", Switcher.remoteTab(""))
        assertEquals("codex", Switcher.remoteTab("codex"))
        assertEquals("agy", Switcher.remoteTab("agy"))
        assertEquals("zcode", Switcher.remoteTab("zcode"))
        assertEquals("codex", Switcher.remoteTab("别的"))
    }
}
