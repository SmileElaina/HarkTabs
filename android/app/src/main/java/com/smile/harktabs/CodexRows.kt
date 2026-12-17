package com.smile.harktabs

/**
 * 会话详情页（类原版 Codex）要显示的行，以及 markdown / diff 这些纯文字处理。
 * 只用 Kotlin 标准库，不用 Android API，方便写纯 JVM 单元测试。
 *
 * 每个回合摊平成：用户消息 → 「已处理 2 分 14 秒 ›」（过程：思考 / 命令 / 工具 / 中间的说明，点开是竖线时间轴）
 * → 最后一条 AI 回复（全宽，markdown）→ 「N 个文件已更改 +18 −4」汇总卡。
 * 运行中的回合过程默认展开，标题是「正在处理 · 18 秒」。
 */
data class CxFileStat(val path: String, val kind: String, val add: Int, val del: Int, val diff: String) {
    val name: String get() = path.substringAfterLast('\\').substringAfterLast('/')
}

sealed class CxRow(val key: String) {
    data class Older(val text: String) : CxRow("older")
    data class User(val item: CxItem) : CxRow("i:${item.id}")
    data class Agent(val item: CxItem, val streaming: Boolean) : CxRow("i:${item.id}")
    /** 过程折叠行；startedAt / endedAt 是毫秒（运行中 endedAt = 0，标题里的秒数由界面按当前时间算） */
    data class Process(val turnId: String, val running: Boolean, val open: Boolean, val startedAt: Long, val endedAt: Long, val steps: Int) : CxRow("p:$turnId")
    /** 时间轴上的一步；last = 这个回合的最后一步（竖线到这里为止） */
    data class Step(val turnId: String, val item: CxItem, val open: Boolean, val last: Boolean) : CxRow("s:${item.id}")
    data class Files(val turnId: String, val files: List<CxFileStat>) : CxRow("files:$turnId") {
        val add: Int get() = files.sumOf { it.add }
        val del: Int get() = files.sumOf { it.del }
    }
    data class TurnFoot(val turnId: String, val text: String, val level: Int) : CxRow("f:$turnId")
    data class Approval(val a: CxApproval, val busy: Boolean) : CxRow("a:${a.requestId}")
    data class Empty(val text: String) : CxRow("empty")
}

object CxRows {
    /** 过程折叠行的开关 key（放在 toggled 集合里；运行中的回合默认展开，所以是「和默认相反」） */
    fun processKey(turnId: String) = "p:$turnId"

    /**
     * 回合（新 → 旧）→ 行（旧 → 新，最新的在最下面）。
     * toggled：用户点过的过程行（processKey）和步骤（条目 id）。
     */
    fun build(turns: List<CxTurn>, approvals: List<CxApproval>, toggled: Set<String>, olderText: String?, busyApprovals: Set<String>): List<CxRow> {
        val out = ArrayList<CxRow>()
        if (olderText != null) out.add(CxRow.Older(olderText))
        for (t in turns.asReversed()) {
            val lastAgent = t.items.indexOfLast { it.kind == "agent" }
            // 回合还在跑、最后一条又不是 AI 回复时，AI 前面说的话算过程的一部分
            val finalAgent = if (lastAgent >= 0 && (!t.running || lastAgent == t.items.lastIndex)) lastAgent else -1
            t.items.filter { it.kind == "user" }.forEach { out.add(CxRow.User(it)) }
            val steps = t.items.filterIndexed { i, it -> it.kind != "user" && i != finalAgent }
            if (steps.isNotEmpty() || t.running) {
                val open = (processKey(t.id) in toggled) != t.running
                out.add(CxRow.Process(t.id, t.running, open, t.startedAt, if (t.running) 0L else t.completedAt, steps.size))
                if (open) steps.forEachIndexed { i, it -> out.add(CxRow.Step(t.id, it, it.id in toggled, i == steps.lastIndex)) }
            }
            if (finalAgent >= 0) out.add(CxRow.Agent(t.items[finalAgent], t.running))
            val files = changedFiles(t.items)
            if (files.isNotEmpty()) out.add(CxRow.Files(t.id, files))
            when {
                t.running -> {}
                t.status == "interrupted" || t.status == "cancelled" -> out.add(CxRow.TurnFoot(t.id, "已停止", 0))
                t.status == "failed" || t.status == "error" -> out.add(CxRow.TurnFoot(t.id, "这一轮出错了", 2))
            }
        }
        for (a in approvals) out.add(CxRow.Approval(a, a.requestId in busyApprovals))
        return out
    }

    /** 一个回合里改过的文件（同一个文件改多次合并），被拒绝 / 失败的不算 */
    fun changedFiles(items: List<CxItem>): List<CxFileStat> {
        val m = LinkedHashMap<String, CxFileStat>()
        for (i in items) {
            if (i.kind != "fileChange" || i.status == "declined" || i.status == "failed") continue
            for (f in i.files) {
                val (a, d) = diffStat(f.diff)
                val old = m[f.path]
                m[f.path] = if (old == null) CxFileStat(f.path, f.kind, a, d, f.diff)
                    else CxFileStat(f.path, if (old.kind == "add") "add" else f.kind, old.add + a, old.del + d, (old.diff + "\n" + f.diff).trim())
            }
        }
        return m.values.toList()
    }

    /** diff 的增删行数（不算 +++ / --- 文件头）；没有 diff 的新文件按 0 */
    fun diffStat(diff: String): Pair<Int, Int> {
        var a = 0; var d = 0
        for (l in diff.lineSequence()) {
            if (l.startsWith("+++") || l.startsWith("---")) continue
            if (l.startsWith("+")) a++ else if (l.startsWith("-")) d++
        }
        return a to d
    }

    /** 秒数 → 「18 秒」「2 分 14 秒」「1 小时 3 分」 */
    fun duration(sec: Long): String = when {
        sec < 1 -> "不到 1 秒"
        sec < 60 -> "$sec 秒"
        sec < 3600 -> if (sec % 60 == 0L) "${sec / 60} 分钟" else "${sec / 60} 分 ${sec % 60} 秒"
        else -> "${sec / 3600} 小时 ${(sec % 3600) / 60} 分"
    }

    /** 过程行的标题 */
    fun processTitle(r: CxRow.Process, now: Long): String {
        val end = if (r.running) now else r.endedAt
        val sec = if (r.startedAt > 0 && end >= r.startedAt) (end - r.startedAt) / 1000 else -1
        return when {
            r.running -> if (sec >= 0) "正在处理 · ${duration(sec)}" else "正在处理"
            sec >= 0 -> "已处理 ${duration(sec)}"
            else -> "已处理 ${r.steps} 步"
        }
    }

    private fun firstLine(s: String) = s.lineSequence().map { it.trim().trim('*').trim() }.firstOrNull { it.isNotBlank() } ?: ""

    /** 时间轴上一步的一句话 */
    fun stepText(i: CxItem): String = when (i.kind) {
        "reasoning" -> firstLine(i.text).ifBlank { "思考中…" }
        "command" -> (if (i.inProgress) "正在运行 " else "已运行 ") + i.command.replace('\n', ' ').trim()
        "fileChange" -> (if (i.inProgress) "正在编辑 " else "已编辑 ") + if (i.files.isEmpty()) "文件" else
            i.files.joinToString("、") { it.path.substringAfterLast('\\').substringAfterLast('/') }
        "tool" -> "已调用 " + listOf(i.name, firstLine(i.summary)).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { "工具" }
        "agent" -> firstLine(i.text).ifBlank { "…" }
        else -> listOf(i.type.ifBlank { "其他" }, firstLine(i.summary)).filter { it.isNotBlank() }.joinToString(" · ")
    }

    /** 点开一步看到的详细内容（纯文字；diff 的上色在界面里做） */
    fun detail(i: CxItem): String = when (i.kind) {
        "reasoning", "agent" -> i.text
        "command" -> buildString {
            append("$ ").append(i.command)
            if (i.cwd.isNotBlank()) append("\n（在 ").append(i.cwd).append("）")
            if (i.output.isNotEmpty()) append("\n\n").append(i.output.trimEnd())
            if (i.exitCode != null) append("\n\n退出码 ").append(i.exitCode)
        }
        "fileChange" -> i.files.joinToString("\n\n") { f ->
            val k = when (f.kind) { "add" -> "新增"; "delete" -> "删除"; else -> "修改" }
            "【$k】${f.path}" + if (f.diff.isNotBlank()) "\n" + f.diff.trimEnd() else ""
        }
        else -> i.summary
    }

    /** 每行 diff 的颜色种类：1 增（绿）、2 删（红）、3 段落头 / 文件头（灰紫）、0 普通 */
    fun diffLineKind(line: String): Int = when {
        line.startsWith("+++") || line.startsWith("---") -> 3
        line.startsWith("+") -> 1
        line.startsWith("-") -> 2
        line.startsWith("@@") || line.startsWith("【") -> 3
        else -> 0
    }
}

/**
 * 基础 markdown（AI 回复用）：标题、无序 / 有序列表、代码块、引用、分隔线、段落；行内：**粗体**、`代码`、[文字](链接) → 文字。
 * 流式输出时代码块可能还没闭合：没闭合的当代码块一直到结尾。
 */
object CxMd {
    enum class Kind { HEADING, PARA, BULLET, CODE, QUOTE, RULE }
    /** level：标题级别 / 列表缩进层级；marker：列表符号（"•" 或 "1."） */
    data class Block(val kind: Kind, val text: String, val level: Int = 0, val marker: String = "", val lang: String = "")
    data class Span(val text: String, val bold: Boolean = false, val code: Boolean = false, val file: String = "")

    private val heading = Regex("^(#{1,6})\\s+(.*)$")
    private val bullet = Regex("^(\\s*)([-*+])\\s+(.*)$")
    private val ordered = Regex("^(\\s*)(\\d{1,3})[.)]\\s+(.*)$")
    private val rule = Regex("^\\s*([-*_])(\\s*\\1){2,}\\s*$")

    fun blocks(src: String): List<Block> {
        val out = ArrayList<Block>()
        val para = StringBuilder()
        fun flush() { if (para.isNotBlank()) out.add(Block(Kind.PARA, para.toString().trim())); para.setLength(0) }
        val lines = src.replace("\r\n", "\n").split('\n')
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val t = line.trim()
            if (t.startsWith("```") || t.startsWith("~~~")) {
                flush()
                val fence = t.take(3); val lang = t.drop(3).trim()
                val code = ArrayList<String>()
                i++
                while (i < lines.size && !lines[i].trim().startsWith(fence)) { code.add(lines[i]); i++ }
                out.add(Block(Kind.CODE, code.joinToString("\n").trimEnd(), lang = lang))
                i++; continue
            }
            if (t.isEmpty()) { flush(); i++; continue }
            val h = heading.find(t)
            val bl = bullet.find(line)
            val ol = ordered.find(line)
            when {
                h != null -> { flush(); out.add(Block(Kind.HEADING, h.groupValues[2].trim().trimEnd('#').trim(), h.groupValues[1].length)) }
                rule.matches(line) -> { flush(); out.add(Block(Kind.RULE, "")) }
                bl != null -> { flush(); out.add(Block(Kind.BULLET, bl.groupValues[3].trim(), indent(bl.groupValues[1]), "•")) }
                ol != null -> { flush(); out.add(Block(Kind.BULLET, ol.groupValues[3].trim(), indent(ol.groupValues[1]), ol.groupValues[2] + ".")) }
                t.startsWith(">") -> { flush(); out.add(Block(Kind.QUOTE, t.removePrefix(">").trim())) }
                else -> { if (para.isNotEmpty()) para.append('\n'); para.append(t) }
            }
            i++
        }
        flush()
        // 相邻的引用合成一块
        val merged = ArrayList<Block>()
        for (b in out) {
            val last = merged.lastOrNull()
            if (b.kind == Kind.QUOTE && last?.kind == Kind.QUOTE) merged[merged.size - 1] = last.copy(text = last.text + "\n" + b.text) else merged.add(b)
        }
        return merged
    }

    private fun indent(ws: String): Int = (ws.replace("\t", "    ").length / 2).coerceIn(0, 4)

    private val link = Regex("!?\\[([^\\]]*)]\\(([^)\\s]+)\\)")

    /** 行内样式：** 粗体 **、`代码`；本地文件链接保留路径供点击预览，普通网页链接只留文字 */
    fun spans(src: String): List<Span> {
        val fileSlots = ArrayList<Pair<String, String>>()
        val s = link.replace(src) { m ->
            val labelText = m.groupValues[1]
            val url = m.groupValues[2]
            if (PreviewLogic.looksLikeFileToken(url)) {
                val idx = fileSlots.size
                fileSlots.add(labelText.ifBlank { PreviewLogic.shortName(url) } to url)
                "\u0000$idx\u0000"
            } else labelText
        }
        val out = ArrayList<Span>()
        val buf = StringBuilder()
        var bold = false
        var i = 0
        fun push() { if (buf.isNotEmpty()) { out.add(Span(buf.toString(), bold)); buf.setLength(0) } }
        while (i < s.length) {
            val c = s[i]
            if (c == '\u0000') {
                val end = s.indexOf('\u0000', i + 1)
                val idx = if (end > i + 1) s.substring(i + 1, end).toIntOrNull() else null
                if (idx != null && idx in fileSlots.indices) {
                    push()
                    val (lbl, url) = fileSlots[idx]
                    out.add(Span(lbl, bold, code = true, file = url))
                    i = end + 1; continue
                }
            }
            if (c == '`') {
                val end = s.indexOf('`', i + 1)
                if (end > i) { push(); out.add(Span(s.substring(i + 1, end), bold, true)); i = end + 1; continue }
            }
            if ((c == '*' || c == '_') && i + 1 < s.length && s[i + 1] == c) {
                val close = s.indexOf("$c$c", i + 2)
                if (bold || close > i + 2) { push(); bold = !bold; i += 2; continue }
            }
            buf.append(c); i++
        }
        push()
        return out
    }

    /** 去掉 markdown 记号的纯文字（复制、无障碍朗读用） */
    fun plain(src: String): String = blocks(src).joinToString("\n") { b ->
        val t = spans(b.text).joinToString("") { it.text }
        when (b.kind) { Kind.BULLET -> "  ".repeat(b.level) + b.marker + " " + t; Kind.CODE -> b.text; Kind.RULE -> "———"; else -> t }
    }
}
