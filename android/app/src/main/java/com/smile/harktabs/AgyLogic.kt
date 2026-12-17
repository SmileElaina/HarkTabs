package com.smile.harktabs

import org.json.JSONArray
import org.json.JSONObject

/**
 * Antigravity / ZCode 远控的纯逻辑（只用 Kotlin 标准库和 org.json，方便写 JVM 单元测试）：
 *   - Windows 路径规整
 *   - 会话列表：按桌面版分组（置顶 / 项目 / 最近 / 已归档；电脑给不出项目时全部放「最近」）
 *   - 模型 / 思考强度（configOptions）
 *   - session.open 的回放结果 → 会话页条目（回合，新 → 旧）+ 「历史没取回」提示
 *   - 审批卡片的按钮（Antigravity / ZCode 只有「允许一次」「拒绝」，永远不给「总是允许」）
 */
data class AgyOpen(val thread: CxThread?, val turns: List<CxTurn>, val historyMissing: Boolean, val modeId: String, val modes: List<Pair<String, String>>,
                   val configs: List<AgyConfig> = emptyList())

/** ACP configOptions 的一项（电脑桥已拍平）：category model / thought_level / mode…；options 是 (value, 显示名) */
data class AgyConfig(val id: String, val name: String, val category: String, val current: String, val options: List<Pair<String, String>>) {
    val currentName: String get() = options.firstOrNull { it.first == current }?.second ?: current
}

data class CxButton(val label: String, val decision: String, val style: Int)   // style：0 主按钮、1 普通、2 危险

object AgyLogic {
    const val HISTORY_MISSING = "这段对话的历史只能在电脑上看，可以直接接着聊"
    const val GROUP_PREFIX = "f:"

    /** Windows 路径规整：斜杠统一、去引号和 \\?\ 前缀、处理 . 和 ..、去结尾分隔符、转小写 */
    fun normPath(p: String?): String {
        var s = (p ?: "").trim().removeSurrounding("\"").replace('/', '\\')
        if (s.isEmpty()) return ""
        if (s.startsWith("\\\\?\\")) s = s.substring(4)
        val parts = ArrayList<String>()
        val head = Regex("^[A-Za-z]:").find(s)?.value ?: ""
        for (seg in s.substring(head.length).split('\\')) {
            when (seg) { "", "." -> {}; ".." -> if (parts.isNotEmpty()) parts.removeAt(parts.lastIndex); else -> parts.add(seg) }
        }
        return (head + "\\" + parts.joinToString("\\")).trimEnd('\\').lowercase()
    }

    /** 组名：文件夹最后一段（兼容 Windows / Unix 路径） */
    fun folderName(cwd: String): String {
        val n = cwd.trimEnd('\\', '/').substringAfterLast('\\').substringAfterLast('/')
        return if (Regex("^[A-Za-z]:$").matches(n)) "$n\\" else n.ifBlank { cwd.ifBlank { "未知文件夹" } }
    }

    /** 长路径省略中间：E:\work\…\app */
    fun shortPath(cwd: String, max: Int = 36): String {
        if (cwd.length <= max) return cwd
        val sep = if (cwd.contains('\\')) "\\" else "/"
        val parts = cwd.trimEnd('\\', '/').split('\\', '/')
        if (parts.size <= 2) return "…" + cwd.takeLast(max - 1)
        val tail = parts.last()
        val headPart = parts.first()
        val s = headPart + sep + "…" + sep + tail
        return if (s.length <= max) s else "…" + tail.takeLast(max - 1)
    }

    fun groupKey(cwd: String) = GROUP_PREFIX + normPath(cwd).ifEmpty { "?" }

    const val RECENT = "agy:recent"
    /** ZCode 桌面版「置顶」：电脑桥把置顶的会话标成这个分组 */
    const val PINNED_SECTION = "zcode:pinned"
    const val PINNED = "lite:pinned"

    /** 旧调用（没有项目列表）：全部放「最近」 */
    fun groupRows(threads: List<CxThread>, toggled: Set<String>, showAll: Set<String>, selected: String?, pending: Set<String>): List<CxListRow> =
        groupRows(threads, null, toggled, showAll, selected, pending)

    /**
     * Antigravity / ZCode 的会话列表，和桌面版一样分组：
     *   1. 「置顶」（只 ZCode：thread.section = zcode:pinned；Head.kind = 7）
     *   2. 桌面版项目（电脑桥给的顺序；会话归属电脑桥按桌面版规则算好放在 CxThread.project；Head.kind = 1）—— 空项目也显示
     *   3. 「最近」：不属于任何项目的（项目列表里没有的项目 id 也算；Head.kind = 6）
     *   4. 「已归档」（只 ZCode，有才显示，默认折叠；Head.kind = 2）
     * 电脑拿不到项目（projects == null，老电脑版 / 读不到）时只有「最近」（和置顶 / 已归档）。
     * 折叠用 toggled（点过的分组，和默认相反；默认只有「已归档」折叠）；每组默认前 5 条，「最近」15 条。
     */
    fun groupRows(threads: List<CxThread>, projects: List<CxProject>?, toggled: Set<String>, showAll: Set<String>, selected: String?, pending: Set<String>): List<CxListRow> {
        val out = ArrayList<CxListRow>()
        val sorted = threads.sortedByDescending { it.updatedAt }
        fun items(group: String, list: List<CxThread>, preview: Int) {
            val shown = if (group in showAll) list else list.take(preview)
            shown.forEach { out.add(CxListRow.Item(group, it, it.id == selected, it.id in pending)) }
            if (list.size > shown.size) out.add(CxListRow.More(group, list.size - shown.size))
        }
        val live = sorted.filter { !it.archived }
        val pinned = live.filter { it.section?.id == PINNED_SECTION }
        if (pinned.isNotEmpty()) {
            val col = CxGroups.collapsed(PINNED, toggled)
            out.add(CxListRow.Head(PINNED, "置顶", "", null, pinned.size, col, 7, null))
            if (!col) items(PINNED, pinned, CxGroups.PREVIEW)
        }
        val rest = live.filter { it.section?.id != PINNED_SECTION }
        val ids = projects?.map { it.id }?.toSet() ?: emptySet()
        for (p in projects ?: emptyList()) {
            val g = CxGroups.projectKey(p.id)
            val list = rest.filter { it.project == p.id }
            val col = CxGroups.collapsed(g, toggled)
            out.add(CxListRow.Head(g, p.title, p.roots.firstOrNull() ?: "", null, list.size, col, 1, null))
            if (!col) { if (list.isEmpty()) out.add(CxListRow.Note(g, "最近没有会话")) else items(g, list, CxGroups.PREVIEW) }
        }
        val recent = rest.filter { it.project == null || it.project !in ids }
        val rc = CxGroups.collapsed(RECENT, toggled)
        out.add(CxListRow.Head(RECENT, "最近", "", null, recent.size, rc, 6, null))
        if (!rc) { if (recent.isEmpty()) { if (!projects.isNullOrEmpty()) out.add(CxListRow.Note(RECENT, "没有项目以外的会话")) } else items(RECENT, recent, CxGroups.RECENT_PREVIEW) }
        val archived = sorted.filter { it.archived }
        if (archived.isNotEmpty()) {
            val col = CxGroups.collapsed(CxGroups.ARCHIVED, toggled)
            out.add(CxListRow.Head(CxGroups.ARCHIVED, "已归档", "", null, archived.size, col, 2, null))
            if (!col) items(CxGroups.ARCHIVED, archived, CxGroups.PREVIEW)
        }
        return out
    }

    /** 新会话的位置选项：桌面版项目（按顺序，用主目录）+ 自定义文件夹；返回 (projectId 或 null, 标题, 文件夹) */
    fun newChoices(projects: List<CxProject>?): List<Triple<String?, String, String>> =
        (projects ?: emptyList()).filter { it.roots.isNotEmpty() }.map { Triple(it.id, it.title, it.roots.first()) }

    /** 电脑桥的 configOptions → AgyConfig（只要有选项的） */
    fun parseConfigs(a: JSONArray?): List<AgyConfig> {
        if (a == null) return emptyList()
        return (0 until minOf(a.length(), 20)).mapNotNull { i ->
            val o = a.optJSONObject(i) ?: return@mapNotNull null
            val id = o.optString("id", "").take(100).ifEmpty { return@mapNotNull null }
            val opts = o.optJSONArray("options")?.let { x -> (0 until minOf(x.length(), 100)).mapNotNull { j ->
                x.optJSONObject(j)?.let { v -> v.optString("value", "").takeIf { it.isNotEmpty() }?.let { it to v.optString("name", "").ifEmpty { it } } } } } ?: emptyList()
            if (opts.isEmpty()) null else AgyConfig(id, o.optString("name", "").ifEmpty { id }, o.optString("category", ""), o.optString("currentValue", ""), opts)
        }
    }

    /** 选择框里的顺序：模型、思考强度在前，其余（模式等）照原顺序 */
    fun sortConfigs(list: List<AgyConfig>): List<AgyConfig> = list.sortedBy { when (it.category) { "model" -> 0; "thought_level" -> 1; else -> 2 } }

    /** 胶囊文字：「Gemini 3 Pro · 高」；没有 configOptions 时用会话上的 model / effort；都没有给空 */
    fun configChip(configs: List<AgyConfig>?, t: CxThread?): String {
        val m = configs?.firstOrNull { it.category == "model" }?.currentName ?: ""
        val e = configs?.firstOrNull { it.category == "thought_level" }?.currentName ?: ""
        val s = listOf(m, CxText.effortName(e)).filter { it.isNotBlank() }.joinToString(" · ")
        return s.ifEmpty { CxText.modelChip(t) }
    }

    /** 本地先改掉（等电脑回来再用电脑给的整份） */
    fun withValue(list: List<AgyConfig>, configId: String, value: String): List<AgyConfig> = list.map { if (it.id == configId) it.copy(current = value) else it }

    /** 列表「⋯」里的项：在此文件夹新对话；运行中才有「停止运行」 */
    fun rowActions(t: CxThread): List<String> = if (t.isRunning) listOf("new", "stop") else listOf("new")

    /** session.open 的结果 → 会话页要的数据 */
    fun parseOpen(o: JSONObject): AgyOpen {
        val turnsArr = o.optJSONArray("turns") ?: JSONArray()
        val turns = (0 until turnsArr.length()).mapNotNull { turnsArr.optJSONObject(it)?.let { x -> CxParse.turn(x) } }
        val thread = o.optJSONObject("thread")?.let { CxParse.thread(it) }
        val m = o.optJSONObject("modes")
        val av = m?.optJSONArray("available") ?: JSONArray()
        val modes = (0 until av.length()).mapNotNull { av.optJSONObject(it) }.map { it.optString("id") to it.optString("name").ifEmpty { it.optString("id") } }
            .filter { it.first.isNotEmpty() }
        val missing = o.optBoolean("historyMissing", false) && turns.isEmpty()
        return AgyOpen(thread, turns, missing, m?.optString("currentModeId", "") ?: "", modes, parseConfigs(o.optJSONArray("configOptions")))
    }

    /** 审批卡片的按钮：Codex 三个（允许 / 本会话都允许 / 拒绝）；Antigravity / ZCode 只有允许一次 / 拒绝，没有「允许一次」时只给拒绝 */
    fun approvalButtons(a: CxApproval): List<CxButton> {
        val out = ArrayList<CxButton>()
        if (a.canAccept) out.add(CxButton(if (a.allowSession) "允许" else "允许一次", "accept", 0))
        if (a.allowSession && a.canAccept) out.add(CxButton("本会话都允许", "acceptForSession", 1))
        out.add(CxButton("拒绝", "decline", 2))
        return out
    }

    /** 审批卡片标题 */
    fun approvalTitle(a: CxApproval, brand: String): String = when (a.kind) {
        "fileChange" -> "要修改这些文件吗？"
        "permissions" -> if (brand == "Codex") "要给 Codex 额外权限吗？" else "要让 $brand 执行这个操作吗？"
        else -> "要运行这条命令吗？"
    }
}
