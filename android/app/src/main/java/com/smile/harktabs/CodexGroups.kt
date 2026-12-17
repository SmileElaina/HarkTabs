package com.smile.harktabs

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * 会话列表（分组侧栏）的分组逻辑和文字（纯 Kotlin + java.time，方便写 JVM 单元测试）。
 *
 * 分组顺序和 Codex 桌面版一致：
 *   1. Codex 自定义分组（内置的 Pinned 显示成「置顶」放最前；其余按 sections.list 的顺序，带颜色圆点）—— 空分组也显示，方便往里移
 *   2. 桌面版的项目（电脑桥给的项目列表和顺序；会话归属由电脑桥按桌面版规则算好，CxThread.project）—— 空项目也显示
 *   3. 「最近」：不属于任何项目的会话（桌面版的无项目聊天），按最近更新排
 *   4. 「已归档」（默认折叠，展开时才请求 archived:true）
 * 电脑拿不到项目列表（projects == null，老电脑版 / 读不到）时，除自定义分组外全部放「最近」——不再按 cwd 文件夹自己造项目。
 * 已在自定义分组里的会话不再出现在项目 / 最近里。分组标题可折叠（记住状态），每组默认显示前 5 条（「最近」15 条），多了显示「再显示 N 个」。
 */
sealed class CxListRow(val key: String) {
    /** kind：0 自定义分组、1 项目、2 已归档、3 搜索结果、4 Antigravity 文件夹（旧）、5 最近、6 Antigravity / ZCode 最近、7 ZCode 置顶；color 是 ARGB（null = 不画圆点） */
    data class Head(val group: String, val title: String, val sub: String, val color: Int?, val count: Int, val collapsed: Boolean,
                    val kind: Int, val sectionId: String?) : CxListRow("h:$group")
    data class Item(val group: String, val t: CxThread, val selected: Boolean, val pending: Boolean) : CxListRow("t:$group:${t.id}")
    data class More(val group: String, val hidden: Int) : CxListRow("m:$group")
    data class Note(val group: String, val text: String) : CxListRow("n:$group")
}

object CxGroups {
    const val PREVIEW = 5
    const val RECENT_PREVIEW = 15
    const val ARCHIVED = "archived"
    const val RECENT = "recent"
    /** Codex 内置「Pinned」分组（codex-rs/state/src/lib.rs PINNED_THREAD_SECTION_ID），桌面版显示时本地化 */
    const val PINNED_ID = "01984de2-8f74-7c91-a3b2-5c5e937cf318"

    fun sectionKey(id: String) = "s:$id"
    fun projectKey(id: String) = "p:$id"

    fun isPinned(s: CxSection) = s.id == PINNED_ID || s.name == "Pinned"

    /** 分组显示名：内置 Pinned → 「置顶」 */
    fun sectionName(s: CxSection) = if (isPinned(s)) "置顶" else s.name.ifBlank { "未命名分组" }

    /** 默认折叠的只有「已归档」 */
    fun defaultCollapsed(group: String) = group == ARCHIVED

    /** toggled：用户点过的分组（和默认状态相反） */
    fun collapsed(group: String, toggled: Set<String>) = (group in toggled) != defaultCollapsed(group)

    fun build(threads: List<CxThread>, sections: List<CxSection>, projects: List<CxProject>?, archived: List<CxThread>?, archivedLoading: Boolean,
              toggled: Set<String>, showAll: Set<String>, selected: String?, pending: Set<String>, accent: Int): List<CxListRow> {
        val out = ArrayList<CxListRow>()
        val sectionIds = sections.map { it.id }.toSet()
        fun items(group: String, list: List<CxThread>, preview: Int = PREVIEW) {
            val all = group in showAll
            val shown = if (all) list else list.take(preview)
            shown.forEach { out.add(CxListRow.Item(group, it, it.id == selected, it.id in pending)) }
            if (list.size > shown.size) out.add(CxListRow.More(group, list.size - shown.size))
        }
        // 1. 自定义分组（置顶在最前）
        for (s in sections.filter { isPinned(it) } + sections.filter { !isPinned(it) }) {
            val g = sectionKey(s.id)
            val list = threads.filter { it.section?.id == s.id }.sortedByDescending { it.updatedAt }
            val col = collapsed(g, toggled)
            out.add(CxListRow.Head(g, sectionName(s), "", CxColors.argb(s.color, accent), list.size, col, 0, s.id))
            if (!col) { if (list.isEmpty()) out.add(CxListRow.Note(g, "还没有会话，可以从会话右边的「⋯」移进来")) else items(g, list) }
        }
        // 不在任何已知分组里的会话（分组被删了但列表还没刷新的也算）
        val rest = threads.filter { it.section == null || it.section.id !in sectionIds }.sortedByDescending { it.updatedAt }
        // 2. 桌面版项目（按给的顺序）
        val projectIds = projects?.map { it.id }?.toSet() ?: emptySet()
        for (p in projects ?: emptyList()) {
            val g = projectKey(p.id)
            val list = rest.filter { it.project == p.id }
            val col = collapsed(g, toggled)
            out.add(CxListRow.Head(g, p.title, p.roots.firstOrNull() ?: "", null, list.size, col, 1, null))
            if (!col) { if (list.isEmpty()) out.add(CxListRow.Note(g, "最近没有会话")) else items(g, list) }
        }
        // 3. 最近：其余全部（不属于任何项目；项目列表里没有的项目 id 也算）
        val recent = rest.filter { it.project == null || it.project !in projectIds }
        val rc = collapsed(RECENT, toggled)
        out.add(CxListRow.Head(RECENT, "最近", "", null, recent.size, rc, 5, null))
        if (!rc) { if (recent.isEmpty()) out.add(CxListRow.Note(RECENT, "没有项目以外的会话")) else items(RECENT, recent, RECENT_PREVIEW) }
        // 4. 已归档
        val col = collapsed(ARCHIVED, toggled)
        out.add(CxListRow.Head(ARCHIVED, "已归档", "", null, archived?.size ?: -1, col, 2, null))
        if (!col) when {
            archived == null || (archivedLoading && archived.isEmpty()) -> out.add(CxListRow.Note(ARCHIVED, "正在读取…"))
            archived.isEmpty() -> out.add(CxListRow.Note(ARCHIVED, "没有归档的会话"))
            else -> items(ARCHIVED, archived)
        }
        return out
    }

    /** 搜索时不分组，平铺 */
    fun search(found: List<CxThread>, selected: String?, pending: Set<String>, searching: Boolean): List<CxListRow> {
        val out = ArrayList<CxListRow>()
        out.add(CxListRow.Head("search", if (searching) "搜索中…" else "搜索结果", "", null, found.size, false, 3, null))
        if (found.isEmpty() && !searching) out.add(CxListRow.Note("search", "没有找到相关会话"))
        found.forEach { out.add(CxListRow.Item("search", it, it.id == selected, it.id in pending)) }
        return out
    }
}

/** 分组颜色：6 个预设（新建 / 改色用），以及把 Codex 存的颜色（#rrggbb、#rgb 或颜色名）变成 ARGB */
object CxColors {
    data class Preset(val name: String, val hex: String)
    val PRESETS = listOf(
        Preset("紫", "#7b68ee"), Preset("粉", "#e05a92"), Preset("蓝", "#2f7fd8"),
        Preset("绿", "#2f9e74"), Preset("橙", "#d9653f"), Preset("灰", "#8a8780"),
    )
    private val NAMED = mapOf(
        "purple" to "#7b68ee", "violet" to "#7b68ee", "indigo" to "#5b5bd6", "pink" to "#e05a92", "red" to "#d94a4a",
        "orange" to "#d9653f", "yellow" to "#d4a21a", "green" to "#2f9e74", "teal" to "#3b8f87", "cyan" to "#2aa1b3",
        "blue" to "#2f7fd8", "gray" to "#8a8780", "grey" to "#8a8780", "brown" to "#a0703c",
    )

    fun hex(s: String): Int? {
        val h = s.trim().removePrefix("#")
        val full = when {
            Regex("^[0-9a-fA-F]{6}$").matches(h) -> h
            Regex("^[0-9a-fA-F]{3}$").matches(h) -> h.map { "$it$it" }.joinToString("")
            else -> return null
        }
        return (0xFF000000L or full.toLong(16)).toInt()
    }

    /** 颜色字符串 → ARGB；空的用 fallback（强调色），认不出来也用 fallback */
    fun argb(color: String, fallback: Int): Int {
        if (color.isBlank()) return fallback
        return hex(color) ?: NAMED[color.trim().lowercase()]?.let { hex(it) } ?: fallback
    }

    /** 两个颜色按 t 混合（t=0 是 a，1 是 b），alpha 取不透明 */
    fun mix(a: Int, b: Int, t: Double): Int {
        fun ch(c: Int, sh: Int) = (c shr sh) and 0xff
        fun m(sh: Int) = Math.round(ch(a, sh) + (ch(b, sh) - ch(a, sh)) * t).toInt().coerceIn(0, 255)
        return (0xFF shl 24) or (m(16) shl 16) or (m(8) shl 8) or m(0)
    }
}

/** 列表 / 会话页上的文字 */
object CxText {
    /** 「5 分钟前」这种相对时间；超过两天给日期 */
    fun ago(ms: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        if (ms <= 0) return ""
        val m = (now - ms) / 60000
        return when {
            m < 1 -> "刚刚"
            m < 60 -> "$m 分钟前"
            m < 24 * 60 -> "${m / 60} 小时前"
            else -> day(ms, now, zone)
        }
    }

    /** 日期：今天 14:02 / 昨天 14:02 / 11月3日 / 2025年11月3日 */
    fun day(ms: Long, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        if (ms <= 0) return ""
        val d = Instant.ofEpochMilli(ms).atZone(zone); val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        return when {
            d.toLocalDate() == today -> "今天 " + d.format(DateTimeFormatter.ofPattern("HH:mm"))
            d.toLocalDate() == today.minusDays(1) -> "昨天 " + d.format(DateTimeFormatter.ofPattern("HH:mm"))
            d.year == today.year -> d.format(DateTimeFormatter.ofPattern("M月d日"))
            else -> d.format(DateTimeFormatter.ofPattern("yyyy年M月d日"))
        }
    }

    /** 会话页顶部那行灰字：「更新于 5 分钟前 · 创建于 11月3日」 */
    fun threadTimes(t: CxThread?, now: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        if (t == null) return ""
        val parts = ArrayList<String>()
        if (t.updatedAt > 0) parts.add("更新于 " + ago(t.updatedAt, now, zone))
        if (t.createdAt > 0) parts.add("创建于 " + day(t.createdAt, now, zone))
        return parts.joinToString(" · ")
    }

    /** 会话页标题下面：「文件夹 · 分支」 */
    fun folderBranch(t: CxThread?, cwd: String): String {
        val folder = t?.folder ?: cwd.trimEnd('\\', '/').substringAfterLast('\\').substringAfterLast('/')
        return listOf(folder, t?.branch ?: "").filter { it.isNotBlank() }.joinToString(" · ")
    }

    fun effortName(e: String): String = when (e.lowercase()) {
        "none" -> "无"; "minimal" -> "最低"; "low" -> "低"; "medium" -> "中"; "high" -> "高"; "xhigh" -> "超高"
        "" -> ""; else -> e
    }

    /** 输入框下面的「模型 · 推理强度」胶囊；都没有返回空 */
    fun modelChip(t: CxThread?): String = listOf(t?.model ?: "", effortName(t?.effort ?: "")).filter { it.isNotBlank() }.joinToString(" · ")

    fun planName(p: String): String = when (p.lowercase()) {
        "" -> ""
        "plus" -> "Plus"; "pro" -> "Pro"; "team" -> "Team"; "business" -> "Business"; "enterprise" -> "Enterprise"
        "free" -> "Free"; "edu" -> "Edu"
        else -> p.replaceFirstChar { it.uppercase() }
    }

    fun windowName(mins: Int): String = when {
        mins == 300 -> "5 小时"
        mins == 10080 -> "本周"
        mins in 1..1439 -> "${(mins + 30) / 60} 小时"
        mins >= 1440 -> "${mins / 1440} 天"
        else -> "额度"
    }

    /** 剩余百分比（0–100，四舍五入） */
    fun remaining(w: CxWindow): Int = Math.round(100 - w.usedPercent.coerceIn(0.0, 100.0)).toInt()

    /** 颜色等级（按剩余）：0 绿（>50%）、1 橙（>20%）、2 红 */
    fun level(remainingPercent: Int): Int = when { remainingPercent > 50 -> 0; remainingPercent > 20 -> 1; else -> 2 }
}
