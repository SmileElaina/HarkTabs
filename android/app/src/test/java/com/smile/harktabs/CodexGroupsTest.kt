package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDateTime
import java.time.ZoneId

/** 会话列表的分组侧栏、颜色、时间文字、外观设置（纯 JVM） */
class CodexGroupsTest {
    private val acc = CxColors.hex("#7b68ee")!!
    private fun t(id: String, cwd: String, at: Long, section: CxSection? = null, project: String? = null, running: Boolean = false) =
        CxThread(id, "会话$id", "", cwd, "vscode", at, if (running) "running" else "idle", running, section, project = project)

    private val pin = CxSection(CxGroups.PINNED_ID, "Pinned", "")
    private val cos = CxSection("sec-b", "cos 准备", "pink")
    private val projects = listOf(CxProject("proj-h", "HarkTabs", listOf("E:\\code\\harktabs")), CxProject("proj-q", "", listOf("E:\\code\\quant\\")))
    private val threads = listOf(
        t("1", "E:\\code\\harktabs", 100, pin, project = "proj-h", running = true),
        t("2", "E:\\code\\harktabs", 90, project = "proj-h"),
        t("3", "C:\\Users\\me\\Documents\\Codex\\2026-11-16\\ui", 80),
        t("4", "E:\\code\\harktabs", 70, project = "proj-h"),
        t("5", "D:\\Notes", 60),
        t("6", "D:\\gone", 55, project = "proj-deleted"),
    ) + (7..13).map { t("$it", "E:\\code\\harktabs", 50L - it, project = "proj-h") }

    @Test fun groupOrderLikeDesktop() {
        val rows = CxGroups.build(threads, listOf(cos, pin), projects, null, false, emptySet(), emptySet(), "2", setOf("4"), acc)
        val heads = rows.filterIsInstance<CxListRow.Head>()
        // 置顶在最前（Codex 内置 Pinned 显示成中文）→ 其他自定义分组 → 桌面版项目（按给的顺序，空项目也显示）→ 最近 → 已归档
        assertEquals(listOf("s:${CxGroups.PINNED_ID}", "s:sec-b", "p:proj-h", "p:proj-q", "recent", "archived"), heads.map { it.group })
        assertEquals(listOf("置顶", "cos 准备", "HarkTabs", "quant", "最近", "已归档"), heads.map { it.title })
        assertEquals(listOf(0, 0, 1, 1, 5, 2), heads.map { it.kind })
        assertEquals(acc, heads[0].color); assertEquals(CxColors.hex("#e05a92"), heads[1].color); assertNull(heads[2].color)
        assertEquals(1, heads[0].count); assertEquals(9, heads[2].count); assertEquals(0, heads[3].count)
        // 不属于项目的（无项目聊天、按 cwd 看像项目但电脑说不是、项目已经不在列表里）都进「最近」——不再按文件夹造项目
        assertEquals(3, heads[4].count)
        assertEquals(listOf("3", "5", "6"), rows.filter { it is CxListRow.Item && it.group == "recent" }.map { (it as CxListRow.Item).t.id })
        assertTrue(heads.last().collapsed)                      // 已归档默认折叠
        assertFalse(rows.any { it is CxListRow.Item && it.t.id == "1" && it.group != "s:${CxGroups.PINNED_ID}" })   // 分组里的不再出现在项目里
        assertEquals("最近没有会话", (rows[rows.indexOfFirst { it.key == "h:p:proj-q" } + 1] as CxListRow.Note).text)
        assertTrue(rows[rows.indexOfFirst { it.key == "h:s:sec-b" } + 1] is CxListRow.Note)
        // 每个项目先显示 5 条，多了「再显示 N 个」
        assertEquals(5, rows.count { it is CxListRow.Item && it.group == "p:proj-h" })
        assertEquals(4, (rows.first { it is CxListRow.More } as CxListRow.More).hidden)
        val items = rows.filterIsInstance<CxListRow.Item>()
        assertTrue(items.single { it.t.id == "2" }.selected)
        assertTrue(items.single { it.t.id == "4" }.pending)
        assertTrue(items.single { it.t.id == "1" }.t.isRunning)
    }

    @Test fun noProjectListMeansAllRecent() {
        val many = threads + (20..29).map { t("$it", "E:\\y", it.toLong()) }
        val rows = CxGroups.build(many, emptyList(), null, null, false, emptySet(), emptySet(), null, emptySet(), acc)
        val heads = rows.filterIsInstance<CxListRow.Head>()
        assertEquals(listOf("recent", "archived"), heads.map { it.group })
        assertEquals(many.size, heads[0].count)
        assertEquals(CxGroups.RECENT_PREVIEW, rows.count { it is CxListRow.Item })
        assertEquals(many.size - CxGroups.RECENT_PREVIEW, (rows.first { it is CxListRow.More } as CxListRow.More).hidden)
        // 分组名叫 Pinned（老版本没给固定 id）也显示成「置顶」
        assertEquals("置顶", CxGroups.sectionName(CxSection("x", "Pinned")))
        assertEquals("未命名分组", CxGroups.sectionName(CxSection("y", "")))
    }

    @Test fun collapseShowAllAndArchived() {
        val toggled = setOf("p:proj-h", "archived", "recent")
        val rows = CxGroups.build(threads, listOf(pin), projects, listOf(t("old", "E:\\x", 1)), false, toggled, emptySet(), null, emptySet(), acc)
        assertTrue(rows.none { it is CxListRow.Item && (it.group == "p:proj-h" || it.group == "recent") })
        val arch = rows.filterIsInstance<CxListRow.Head>().last()
        assertFalse(arch.collapsed); assertEquals(1, arch.count)
        assertTrue(rows.last() is CxListRow.Item)
        val loading = CxGroups.build(threads, emptyList(), projects, null, true, setOf("archived"), emptySet(), null, emptySet(), acc)
        assertEquals("正在读取…", (loading.last() as CxListRow.Note).text)
        // 分组被删了但会话还带着旧分组：放回它的项目 / 最近
        val orphan = CxGroups.build(listOf(t("z", "E:\\q", 1, CxSection("gone", "旧"))), emptyList(), projects, null, false, emptySet(), emptySet(), null, emptySet(), acc)
        assertTrue(orphan.any { it is CxListRow.Item && it.group == "recent" && it.t.id == "z" })
    }

    @Test fun searchIsFlat() {
        val rows = CxGroups.search(threads.take(2), "1", emptySet(), false)
        assertEquals("搜索结果", (rows[0] as CxListRow.Head).title)
        assertEquals(2, rows.count { it is CxListRow.Item })
        assertEquals("没有找到相关会话", (CxGroups.search(emptyList(), null, emptySet(), false)[1] as CxListRow.Note).text)
    }

    @Test fun colors() {
        assertEquals(0xFF7B68EE.toInt(), CxColors.hex("#7b68ee"))
        assertEquals(0xFFAABBCC.toInt(), CxColors.hex("abc"))
        assertNull(CxColors.hex("rgb(1,2,3)"))
        assertEquals(CxColors.hex("#2f7fd8"), CxColors.argb("Blue", 0))
        assertEquals(123, CxColors.argb("not-a-color", 123))
        assertEquals(123, CxColors.argb("", 123))
        assertEquals(0xFF808080.toInt(), CxColors.mix(0xFF000000.toInt(), 0xFFFFFFFF.toInt(), 0.5))
        assertEquals(6, CxColors.PRESETS.size)
    }

    @Test fun texts() {
        val z = ZoneId.of("Asia/Tokyo")
        val now = LocalDateTime.of(2026, 11, 16, 17, 32).atZone(z).toInstant().toEpochMilli()
        assertEquals("5 分钟前", CxText.ago(now - 5 * 60_000, now, z))
        assertEquals("刚刚", CxText.ago(now - 20_000, now, z))
        assertEquals("3 小时前", CxText.ago(now - 3 * 3_600_000, now, z))
        val nov3 = LocalDateTime.of(2026, 11, 3, 9, 0).atZone(z).toInstant().toEpochMilli()
        assertEquals("11月3日", CxText.day(nov3, now, z))
        assertEquals("2025年11月3日", CxText.day(LocalDateTime.of(2025, 11, 3, 9, 0).atZone(z).toInstant().toEpochMilli(), now, z))
        val th = CxThread("t", "", "", "E:\\code\\harktabs", "", now - 5 * 60_000, "idle", false, branch = "main", model = "gpt-5.5", effort = "high", createdAt = nov3)
        assertEquals("更新于 5 分钟前 · 创建于 11月3日", CxText.threadTimes(th, now, z))
        assertEquals("harktabs · main", CxText.folderBranch(th, ""))
        assertEquals("new-app", CxText.folderBranch(null, "E:\\code\\new-app\\"))
        assertEquals("gpt-5.5 · 高", CxText.modelChip(th))
        assertEquals("", CxText.modelChip(null))
        val w = CxWindow(55.0, 300, 0L)
        assertEquals(45, CxText.remaining(w)); assertEquals(1, CxText.level(45))
        assertEquals(0, CxText.level(60)); assertEquals(2, CxText.level(20))
        assertEquals("5 小时", CxText.windowName(300)); assertEquals("本周", CxText.windowName(10080))
    }

    @Test fun look() {
        assertEquals(CodexLook.CREAM, CodexLook.normTheme(null))
        assertEquals(CodexLook.DARK, CodexLook.normTheme("dark"))
        assertEquals(CodexLook.CREAM, CodexLook.normTheme("乱写"))
        assertEquals(85, CodexLook.normScale(10)); assertEquals(140, CodexLook.normScale(999)); assertEquals(105, CodexLook.normScale(103))
        assertEquals(11, CodexLook.STEPS)
        assertEquals(100, CodexLook.scaleOfStep(CodexLook.stepOfScale(100)))
        assertEquals(85, CodexLook.scaleOfStep(0)); assertEquals(140, CodexLook.scaleOfStep(11))
        val dark = CodexLook.palette(CodexLook.DARK)
        assertTrue(dark.dark)
        assertEquals(CxColors.hex("#1e1e1c"), dark.bg); assertEquals(CxColors.hex("#262624"), dark.side); assertEquals(CxColors.hex("#2c2c2a"), dark.card)
        assertEquals(CxColors.hex("#eceae4"), dark.txt); assertEquals(CxColors.hex("#a3a19a"), dark.sub); assertEquals(CxColors.hex("#3a3936"), dark.line)
        assertEquals(CxColors.hex("#34332f"), dark.bubble); assertEquals(CxColors.hex("#7b68ee"), dark.acc); assertEquals(CxColors.hex("#a99bf5"), dark.acctxt)
        val cream = CodexLook.palette(CodexLook.CREAM)
        assertFalse(cream.dark); assertEquals(CxColors.hex("#faf9f5"), cream.bg); assertEquals(CxColors.hex("#efeeea"), cream.bubble)
        assertEquals(CxColors.hex("#ffffff"), CodexLook.palette(CodexLook.WHITE).bg)
        // 跟随 HarkTabs：用传进来的主题底色；没给就按暖米白
        assertEquals(cream, CodexLook.palette(CodexLook.FOLLOW))
        val violet = CodexLook.palette(CodexLook.FOLLOW, Base("夜幕紫", true, "#11131a", "#0d0f15", "#161922", "#8b7cff", "#e8e9f0"))
        assertTrue(violet.dark); assertEquals(CxColors.hex("#11131a"), violet.bg)
    }
}
