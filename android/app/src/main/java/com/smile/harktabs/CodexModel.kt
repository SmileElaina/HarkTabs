package com.smile.harktabs

import org.json.JSONArray
import org.json.JSONObject

/**
 * Codex 远控的数据和本地状态（只用 org.json，不用其他 Android API，方便写纯 JVM 单元测试）。
 * 字段对应 codex-wire-spec v1：ThreadSummary / Turn / Item / Limits / Event。
 * 状态的修改都在主线程做（CodexHub 负责），这里不加锁。
 */
/** Codex 自定义分组（threadSection）：color 是 Codex 存的原样字符串（#rrggbb 或颜色名），icon 只保留不显示 */
data class CxSection(val id: String, val name: String, val color: String = "", val icon: String = "")

/** Codex 桌面版的项目（电脑桥 projects / threads.list 第一页带回来，顺序 = 桌面版侧栏顺序） */
data class CxProject(val id: String, val name: String, val roots: List<String>) {
    /** 显示名：没名字用第一个根目录的文件夹名 */
    val title: String get() = name.ifBlank { roots.firstOrNull()?.trimEnd('\\', '/')?.substringAfterLast('\\')?.substringAfterLast('/') ?: "" }.ifBlank { "未命名项目" }
}

data class CxThread(
    val id: String, val name: String, val preview: String, val cwd: String, val source: String,
    val updatedAt: Long, val status: String, val running: Boolean,
    // P1.1（老电脑版不带这些字段，按默认值）
    val section: CxSection? = null, val projectId: String? = null, val archived: Boolean = false,
    val branch: String = "", val model: String = "", val effort: String = "", val createdAt: Long = 0L,
    // P1.2：电脑桥按桌面版规则算出的项目 id（null = 不属于任何项目，放「最近」）
    val project: String? = null
) {
    val isRunning: Boolean get() = running || status == "running" || status == "active"
    /** 列表上显示的名字：没起名就用预览的第一行 */
    val title: String get() = name.ifBlank { preview.lineSequence().firstOrNull { it.isNotBlank() }?.trim()?.take(40) ?: "" }.ifBlank { "未命名会话" }
    /** 文件夹名（cwd 的最后一段，兼容 Windows 路径） */
    val folder: String get() = cwd.trimEnd('\\', '/').substringAfterLast('\\').substringAfterLast('/').ifBlank { cwd }
}

/** Codex 的一个可选模型（电脑桥 models.list ← app-server model/list） */
data class CxModel(val id: String, val model: String, val displayName: String, val isDefault: Boolean, val defaultEffort: String, val efforts: List<String>) {
    val title: String get() = displayName.ifBlank { model.ifBlank { id } }
}

/** 手机为一个会话选的模型 / 推理强度（空 = 不改，用会话当前的或 Codex 默认） */
data class CxPick(val model: String = "", val effort: String = "") { val isEmpty: Boolean get() = model.isEmpty() && effort.isEmpty() }

/** 新建会话时的额外参数：在哪个项目里开、用哪个模型 / 推理强度 */
data class CxSendOpts(val projectId: String? = null, val model: String? = null, val effort: String? = null)

object CxModels {
    private val EFFORTS = listOf("none", "minimal", "low", "medium", "high", "xhigh")

    fun parse(o: JSONObject?): List<CxModel> {
        val a = o?.optJSONArray("models") ?: return emptyList()
        return (0 until minOf(a.length(), 100)).mapNotNull { i ->
            val m = a.optJSONObject(i) ?: return@mapNotNull null
            val id = m.optString("id", "").take(100).ifEmpty { return@mapNotNull null }
            val ef = m.optJSONArray("efforts")?.let { e -> (0 until e.length()).map { e.optString(it) }.filter { it in EFFORTS }.distinct() } ?: emptyList()
            CxModel(id, m.optString("model", "").take(100), m.optString("displayName", "").take(100), m.optBoolean("isDefault", false),
                m.optString("defaultEffort", "").takeIf { it in EFFORTS } ?: "", ef)
        }
    }

    fun default(models: List<CxModel>?): CxModel? = models?.firstOrNull { it.isDefault } ?: models?.firstOrNull()

    fun find(models: List<CxModel>?, id: String): CxModel? = if (id.isEmpty()) null else models?.firstOrNull { it.id == id || it.model == id }

    /** 实际会用的模型 id：手机选的 > 会话当前的 > Codex 默认 */
    fun effectiveModel(t: CxThread?, pick: CxPick, models: List<CxModel>?): String =
        pick.model.ifEmpty { t?.model ?: "" }.ifEmpty { default(models)?.id ?: "" }

    /** 实际会用的推理强度：手机选的 > 会话当前的 > 该模型默认 */
    fun effectiveEffort(t: CxThread?, pick: CxPick, models: List<CxModel>?): String =
        pick.effort.ifEmpty { t?.effort ?: "" }.ifEmpty { find(models, effectiveModel(t, pick, models))?.defaultEffort ?: "" }

    /** 输入框下面的模型胶囊：「GPT-5.5 · 高」；什么都不知道时「默认模型」 */
    fun chip(t: CxThread?, pick: CxPick, models: List<CxModel>?): String {
        val id = effectiveModel(t, pick, models)
        val name = find(models, id)?.title ?: id
        val parts = listOf(name, CxText.effortName(effectiveEffort(t, pick, models))).filter { it.isNotBlank() }
        return if (parts.isEmpty()) "默认模型" else parts.joinToString(" · ")
    }

    /** 换了模型：推理强度如果新模型不支持就换成它的默认 */
    fun fixEffort(models: List<CxModel>?, modelId: String, effort: String): String {
        val m = find(models, modelId) ?: return effort
        return if (effort.isEmpty() || m.efforts.isEmpty() || effort in m.efforts) effort else m.defaultEffort.takeIf { it in m.efforts } ?: m.efforts.first()
    }
}

data class CxFile(val path: String, val kind: String, val diff: String)

data class CxItem(
    val id: String, val kind: String,
    val text: String = "",
    val command: String = "", val cwd: String = "", val status: String = "", val exitCode: Int? = null, val output: String = "",
    val files: List<CxFile> = emptyList(),
    val name: String = "", val summary: String = "", val type: String = ""
) {
    /** 用户消息、AI 回复正常显示；其他（思考、命令、改文件、工具）默认折叠成一行 */
    val foldable: Boolean get() = kind != "user" && kind != "agent"
    val inProgress: Boolean get() = status == "inProgress" || status == "in_progress" || status == "running" || status == "started"
    val failed: Boolean get() = status == "failed" || status == "declined" || status == "error" || (exitCode != null && exitCode != 0)
}

data class CxTurn(val id: String, val status: String, val startedAt: Long, val completedAt: Long, val items: List<CxItem>) {
    val running: Boolean get() = status == "inProgress" || status == "in_progress" || status == "running" || status == "started"
}

data class CxWindow(val usedPercent: Double, val windowMins: Int, val resetsAt: Long)
data class CxLimits(val planType: String, val primary: CxWindow?, val secondary: CxWindow?, val resetCredits: Double, val updatedAt: Long)

data class CxApproval(
    val requestId: String, val threadId: String, val turnId: String, val kind: String,
    val command: String, val cwd: String, val reason: String, val files: List<String>, val receivedAt: Long,
    // Antigravity / ZCode：没有「本会话都允许」（allowSession=false）；没有「允许一次」可选时 canAccept=false
    val allowSession: Boolean = true, val canAccept: Boolean = true
)

data class CxEvent(val seq: Long, val ts: Long, val type: String, val threadId: String, val turnId: String, val data: JSONObject)

/** 一个会话在本地记着的回合（新 → 旧）和「更早的」翻页位置 */
data class CxThreadTurns(val turns: List<CxTurn>, val nextCursor: String?, val fetchedAt: Long)

object CxParse {
    private const val MAX_TEXT = 200_000
    private const val MAX_OUT = 8_000

    private fun JSONObject.s(k: String): String = if (isNull(k)) "" else optString(k, "")
    /** 秒或毫秒都认，统一成毫秒 */
    fun ms(v: Long): Long = if (v in 1..99_999_999_999L) v * 1000 else v
    private fun JSONObject.t(k: String): Long {
        if (isNull(k)) return 0L
        val v = opt(k)
        return when (v) {
            is Number -> ms(v.toLong())
            is String -> v.toLongOrNull()?.let { ms(it) } ?: 0L
            else -> 0L
        }
    }

    fun section(o: JSONObject?): CxSection? {
        if (o == null) return null
        val id = o.s("id").takeIf { it.isNotEmpty() } ?: return null
        return CxSection(id, o.s("name").take(100), o.s("color").take(40), o.s("icon").take(60))
    }

    fun sectionJson(x: CxSection): JSONObject = JSONObject().put("id", x.id).put("name", x.name).also {
        if (x.color.isNotEmpty()) it.put("color", x.color); if (x.icon.isNotEmpty()) it.put("icon", x.icon)
    }

    fun thread(o: JSONObject): CxThread? {
        val id = o.s("id").takeIf { it.isNotEmpty() } ?: return null
        return CxThread(id, o.s("name").take(200), o.s("preview").take(400), o.s("cwd").take(500), o.s("source").take(40),
            o.t("updatedAt"), o.s("status").take(30), o.optBoolean("running", false),
            section(o.optJSONObject("section")), o.s("projectId").take(200).ifEmpty { null }, o.optBoolean("archived", false),
            o.s("branch").take(200), o.s("model").take(100), o.s("effort").take(20), o.t("createdAt"), o.s("project").take(200).ifEmpty { null })
    }

    fun project(o: JSONObject?): CxProject? {
        if (o == null) return null
        val id = o.s("id").takeIf { it.isNotEmpty() } ?: return null
        val roots = ArrayList<String>()
        o.optJSONArray("roots")?.let { a -> for (i in 0 until minOf(a.length(), 20)) a.optString(i, "").takeIf { it.isNotBlank() }?.let { roots.add(it.take(500)) } }
        return CxProject(id.take(200), o.s("name").take(200), roots)
    }

    fun projectJson(p: CxProject): JSONObject = JSONObject().put("id", p.id).put("name", p.name).put("roots", JSONArray(p.roots))

    /** threads.list 第一页 / projects.list 的项目：source 为 none 或没带 projects（老电脑版）→ null（拿不到，全部放「最近」） */
    fun projects(o: JSONObject, sourceKey: String = "projectsSource", listKey: String = "projects"): List<CxProject>? {
        val a = o.optJSONArray(listKey) ?: return null
        if (o.optString(sourceKey, "none") == "none") return null
        return (0 until minOf(a.length(), 500)).mapNotNull { project(a.optJSONObject(it)) }
    }

    /** 这个 JSON 有没有带 P1.1 的字段（老电脑版发来的 thread.updated 不带，合并时保留本地已知的） */
    fun hasV11(o: JSONObject): Boolean = o.has("section") || o.has("projectId") || o.has("archived")

    fun threadJson(t: CxThread): JSONObject = JSONObject().put("id", t.id).put("name", t.name).put("preview", t.preview).put("cwd", t.cwd)
        .put("source", t.source).put("updatedAt", t.updatedAt).put("status", t.status).put("running", t.running)
        .put("section", t.section?.let { sectionJson(it) } ?: JSONObject.NULL).put("projectId", t.projectId ?: JSONObject.NULL)
        .put("archived", t.archived).put("branch", t.branch).put("model", t.model).put("effort", t.effort).put("createdAt", t.createdAt)
        .put("project", t.project ?: JSONObject.NULL)

    fun item(o: JSONObject): CxItem? {
        val id = o.s("id").takeIf { it.isNotEmpty() } ?: return null
        val kind = o.s("kind").ifEmpty { "other" }
        val files = ArrayList<CxFile>()
        o.optJSONArray("files")?.let { a ->
            for (i in 0 until minOf(a.length(), 200)) {
                val f = a.optJSONObject(i) ?: continue
                files.add(CxFile(f.s("path").take(500), f.s("kind").ifEmpty { "update" }, f.s("diff").take(MAX_OUT)))
            }
        }
        val exit = if (o.has("exitCode") && !o.isNull("exitCode")) o.optInt("exitCode") else null
        return CxItem(id, kind, o.s("text").take(MAX_TEXT), o.s("command").take(4000), o.s("cwd").take(500), o.s("status").take(30), exit,
            o.s("output").takeLast(MAX_OUT), files, o.s("name").take(200), o.s("summary").take(2000), o.s("type").take(60))
    }

    fun itemJson(i: CxItem): JSONObject {
        val o = JSONObject().put("id", i.id).put("kind", i.kind)
        if (i.text.isNotEmpty()) o.put("text", i.text)
        if (i.command.isNotEmpty()) o.put("command", i.command)
        if (i.cwd.isNotEmpty()) o.put("cwd", i.cwd)
        if (i.status.isNotEmpty()) o.put("status", i.status)
        if (i.exitCode != null) o.put("exitCode", i.exitCode)
        if (i.output.isNotEmpty()) o.put("output", i.output)
        if (i.files.isNotEmpty()) o.put("files", JSONArray().also { a -> i.files.forEach { a.put(JSONObject().put("path", it.path).put("kind", it.kind).put("diff", it.diff)) } })
        if (i.name.isNotEmpty()) o.put("name", i.name)
        if (i.summary.isNotEmpty()) o.put("summary", i.summary)
        if (i.type.isNotEmpty()) o.put("type", i.type)
        return o
    }

    fun turn(o: JSONObject): CxTurn? {
        val id = o.s("id").takeIf { it.isNotEmpty() } ?: return null
        val items = ArrayList<CxItem>()
        o.optJSONArray("items")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { x -> item(x) }?.let { items.add(it) } }
        return CxTurn(id, o.s("status").take(30), o.t("startedAt"), o.t("completedAt"), items)
    }

    fun turnJson(t: CxTurn): JSONObject = JSONObject().put("id", t.id).put("status", t.status).put("startedAt", t.startedAt)
        .put("completedAt", t.completedAt).put("items", JSONArray().also { a -> t.items.forEach { a.put(itemJson(it)) } })

    private fun window(o: JSONObject?): CxWindow? {
        if (o == null) return null
        if (!o.has("usedPercent")) return null
        return CxWindow(o.optDouble("usedPercent", 0.0).coerceIn(0.0, 100.0), o.optInt("windowMins", 0), o.t("resetsAt"))
    }

    fun limits(o: JSONObject?): CxLimits? {
        if (o == null) return null
        val p = window(o.optJSONObject("primary")); val s = window(o.optJSONObject("secondary"))
        if (p == null && s == null) return null
        return CxLimits(o.s("planType").take(40), p, s, o.optDouble("resetCredits", 0.0).let { if (it.isNaN()) 0.0 else it }, o.t("updatedAt"))
    }

    fun limitsJson(l: CxLimits): JSONObject {
        fun w(x: CxWindow?) = if (x == null) null else JSONObject().put("usedPercent", x.usedPercent).put("windowMins", x.windowMins).put("resetsAt", x.resetsAt)
        return JSONObject().put("planType", l.planType).put("primary", w(l.primary) ?: JSONObject.NULL).put("secondary", w(l.secondary) ?: JSONObject.NULL)
            .put("resetCredits", l.resetCredits).put("updatedAt", l.updatedAt)
    }

    fun approval(d: JSONObject, threadId: String, turnId: String, now: Long): CxApproval? {
        val rid = d.s("requestId").takeIf { it.isNotEmpty() } ?: return null
        val files = ArrayList<String>()
        d.optJSONArray("files")?.let { a ->
            for (i in 0 until minOf(a.length(), 50)) {
                val x = a.opt(i)
                val p = when (x) { is JSONObject -> x.optString("path"); is String -> x; else -> "" }
                if (p.isNotBlank()) files.add(p.take(300))
            }
        }
        return CxApproval(rid, threadId, turnId, d.s("kind").ifEmpty { "command" }, d.s("command").take(4000), d.s("cwd").take(500),
            d.s("reason").take(1000), files, now, d.optBoolean("allowSession", true), d.optBoolean("canAccept", true))
    }

    fun approvalJson(a: CxApproval): JSONObject = JSONObject().put("requestId", a.requestId).put("threadId", a.threadId).put("turnId", a.turnId)
        .put("kind", a.kind).put("command", a.command).put("cwd", a.cwd).put("reason", a.reason).put("files", JSONArray(a.files)).put("receivedAt", a.receivedAt)
        .put("allowSession", a.allowSession).put("canAccept", a.canAccept)

    fun event(o: JSONObject): CxEvent? {
        val type = o.s("type").takeIf { it.isNotEmpty() } ?: return null
        return CxEvent(o.optLong("seq", 0L), o.optLong("ts", 0L), type, o.s("threadId"), o.s("turnId"), o.optJSONObject("data") ?: JSONObject())
    }
}

/**
 * 本地状态：会话列表、每个会话最近看过的回合、额度、待批准、事件编号（epoch + seq）。
 * 全部可以序列化成一段 JSON 存起来，下次打开先秒显示缓存，再增量刷新。
 */
class CodexState {
    var epoch: String = ""
    var seq: Long = 0L
    var threads: List<CxThread> = emptyList()          // 按 updatedAt 新 → 旧
    var threadsCursor: String? = null
    var threadsFetchedAt: Long = 0L
    val turns: LinkedHashMap<String, CxThreadTurns> = LinkedHashMap(16, 0.75f, true)   // 按访问顺序，最久没看的先丢
    var limits: CxLimits? = null
    var approvals: List<CxApproval> = emptyList()
    var bridgeRunning: Boolean? = null
    var bridgeError: String = ""
    /** Codex 自定义分组（保持 Codex 给的顺序） */
    var sections: List<CxSection> = emptyList()
    var sectionsFetchedAt: Long = 0L
    /** 已归档的会话：null = 还没拉过（「已归档」默认折叠，展开时才请求） */
    var archived: List<CxThread>? = null
    /** 电脑上的 Codex 不支持的操作（返回过 code:"unsupported"），对应菜单项隐藏 */
    var unsupported: Set<String> = emptySet()
    /** 电脑上 Codex 的版本：变了（升级了）就把「不支持」清掉重新试 */
    var codexVersion: String = ""
    /** 桌面版项目列表（顺序 = 桌面版侧栏）：null = 电脑拿不到（全部会话放「最近」） */
    var projects: List<CxProject>? = null
    /** 电脑上 Codex 的可选模型（null = 还没拉过；不存盘，打开选择框时再拉） */
    var models: List<CxModel>? = null

    companion object {
        const val MAX_CACHED_THREADS = 30       // 记住最近看过的 30 个会话的回合
        const val MAX_CACHED_TURNS = 20         // 每个会话最多记 20 个回合
        const val MAX_LIST = 200
    }

    fun thread(id: String): CxThread? = threads.firstOrNull { it.id == id } ?: archived?.firstOrNull { it.id == id }

    fun section(id: String?): CxSection? = if (id == null) null else sections.firstOrNull { it.id == id }

    fun setSections(list: List<CxSection>, now: Long) {
        sections = list
        sectionsFetchedAt = now
        // 会话上带的分组名 / 颜色以最新的分组列表为准；分组没了的会话移出分组
        val byId = list.associateBy { it.id }
        threads = threads.map { t -> t.section?.let { s0 -> t.copy(section = byId[s0.id]) } ?: t }
    }

    fun putArchived(list: List<CxThread>) { archived = list.map { it.copy(archived = true) }.take(MAX_LIST) }

    fun markUnsupported(op: String) { unsupported = unsupported + op }

    /** status 里的 codexVersion 变了：电脑上的 Codex 升级（或换了），之前不支持的操作重新试 */
    fun noteCodexVersion(v: String) {
        if (v.isEmpty() || v == codexVersion) return
        if (codexVersion.isNotEmpty()) unsupported = emptySet()
        codexVersion = v
    }
    fun supports(op: String): Boolean = op !in unsupported

    // ---------- 整页数据（RPC 拉回来的） ----------
    /** threads.list 的第一页：整页替换；append=true 是「加载更多」，接在后面（去重） */
    fun setThreads(list: List<CxThread>, cursor: String?, append: Boolean, now: Long) {
        threads = if (!append) list.take(MAX_LIST) else (threads + list.filter { n -> threads.none { it.id == n.id } }).take(MAX_LIST)
        threadsCursor = cursor
        threadsFetchedAt = now
    }

    /** thread.turns 的一页（新 → 旧）。older=false：最新一页，换掉本地的；older=true：更早的，接在后面 */
    fun setTurns(threadId: String, page: List<CxTurn>, cursor: String?, older: Boolean, now: Long) {
        val old = turns[threadId]
        val list = if (!older || old == null) page else old.turns + page.filter { n -> old.turns.none { it.id == n.id } }
        turns[threadId] = CxThreadTurns(list, cursor, now)
        trimCache()
    }

    fun turnsOf(threadId: String): CxThreadTurns? = turns[threadId]

    private fun trimCache() {
        while (turns.size > MAX_CACHED_THREADS) { val k = turns.keys.first(); turns.remove(k) }
    }

    // ---------- 事件合并 ----------
    /**
     * 合并一批事件。返回受影响的会话 ID 集合（"*" 表示列表 / 额度这类全局的）。
     * 只合并 seq 比当前大的（重复收到的忽略）；seq 为 0 的（测试 / 老格式）照样合并。
     */
    fun applyEvents(events: List<CxEvent>, now: Long): Set<String> {
        val touched = HashSet<String>()
        for (e in events) {
            if (e.seq in 1..seq) continue
            applyEvent(e, now)?.let { touched.add(it) }
            if (e.seq > seq) seq = e.seq
        }
        return touched
    }

    fun applyEvent(e: CxEvent, now: Long): String? {
        val d = e.data
        when (e.type) {
            "turn.started" -> {
                if (e.threadId.isEmpty() || e.turnId.isEmpty()) return null
                updateTurn(e.threadId, e.turnId) { it.copy(status = "inProgress", startedAt = if (it.startedAt > 0) it.startedAt else CxParse.ms(e.ts).takeIf { x -> x > 0 } ?: now) }
                markRunning(e.threadId, true, now)
                return e.threadId
            }
            "turn.completed" -> {
                if (e.threadId.isEmpty() || e.turnId.isEmpty()) return null
                val st = d.optString("status", "completed").ifEmpty { "completed" }
                updateTurn(e.threadId, e.turnId) { t ->
                    // 回合结束了，还挂着「进行中」的条目一并收尾
                    t.copy(status = st, completedAt = now, items = t.items.map { if (it.inProgress) it.copy(status = if (st == "completed") "completed" else st) else it })
                }
                markRunning(e.threadId, false, now)
                approvals = approvals.filter { it.threadId != e.threadId || it.turnId != e.turnId }
                return e.threadId
            }
            "item.started", "item.completed" -> {
                val it0 = d.optJSONObject("item")?.let { CxParse.item(it) } ?: return null
                if (e.threadId.isEmpty() || e.turnId.isEmpty()) return null
                updateTurn(e.threadId, e.turnId) { t -> t.copy(items = upsertItem(t.items, it0, e.type == "item.completed")) }
                return e.threadId
            }
            "item.delta" -> {
                val itemId = d.optString("itemId"); val text = d.optString("text")
                if (e.threadId.isEmpty() || e.turnId.isEmpty() || itemId.isEmpty() || text.isEmpty()) return null
                val kind = d.optString("kind", "agent").ifEmpty { "agent" }
                updateTurn(e.threadId, e.turnId) { t -> t.copy(items = appendDelta(t.items, itemId, kind, text)) }
                return e.threadId
            }
            "approval.request" -> {
                val a = CxParse.approval(d, e.threadId, e.turnId, now) ?: return null
                approvals = approvals.filter { it.requestId != a.requestId } + a
                return e.threadId.ifEmpty { "*" }
            }
            "approval.resolved" -> {
                val rid = d.optString("requestId")
                val had = approvals.firstOrNull { it.requestId == rid } ?: return null
                approvals = approvals.filter { it.requestId != rid }
                return had.threadId.ifEmpty { "*" }
            }
            "limits.updated" -> { CxParse.limits(d.optJSONObject("limits"))?.let { limits = it }; return "*" }
            "thread.updated" -> {
                val o = d.optJSONObject("thread") ?: return null
                var t = CxParse.thread(o) ?: return null
                val old = thread(t.id)
                if (old != null && !CxParse.hasV11(o)) t = t.copy(section = old.section, projectId = old.projectId, archived = old.archived,
                    branch = old.branch, model = old.model, effort = old.effort, createdAt = old.createdAt)
                if (old != null && !o.has("project")) t = t.copy(project = old.project)
                if (old != null && t.createdAt == 0L) t = t.copy(createdAt = old.createdAt)
                upsertThread(t); return "*"
            }
            "section.changed" -> {
                // 会话移动了分组：先就地改，分组列表本身由 CodexHub 重拉（返回 "sections"）
                val tid = d.optString("threadId").ifEmpty { e.threadId }
                if (tid.isNotEmpty() && d.has("sectionId")) {
                    val sid = if (d.isNull("sectionId")) null else d.optString("sectionId").ifEmpty { null }
                    thread(tid)?.let { t -> upsertThread(t.copy(section = sid?.let { x -> section(x) ?: t.section?.takeIf { it.id == x } ?: CxSection(x, "") })) }
                }
                return "sections"
            }
            // 桌面版的项目列表变了：CodexHub 重拉列表（第一页带项目）
            "projects.changed" -> return "projects"
            "bridge.status" -> {
                bridgeRunning = d.optBoolean("running", false)
                bridgeError = if (d.isNull("error")) "" else d.optString("error", "").take(300)
                return "*"
            }
        }
        return null
    }

    fun removeApproval(requestId: String) { approvals = approvals.filter { it.requestId != requestId } }

    /** 放进会话列表；归档了的放进「已归档」（拉过的话） */
    fun upsertThread(t: CxThread) {
        val rest = threads.filter { it.id != t.id }
        if (t.archived) {
            threads = rest
            archived?.let { a -> archived = (a.filter { it.id != t.id } + t).sortedByDescending { it.updatedAt }.take(MAX_LIST) }
        } else {
            threads = (rest + t).sortedByDescending { it.updatedAt }.take(MAX_LIST)
            archived?.let { a -> archived = a.filter { it.id != t.id } }
        }
    }

    fun removeThread(id: String) { threads = threads.filter { it.id != id }; archived = archived?.filter { it.id != id } }

    private fun markRunning(threadId: String, on: Boolean, now: Long) {
        val t = thread(threadId) ?: return
        upsertThread(t.copy(running = on, status = if (on) "running" else if (t.status == "running") "idle" else t.status,
            updatedAt = maxOf(t.updatedAt, now)))
    }

    /** 改一个回合；本地没有这个会话的回合就不记（打开会话时会整页拉）；有会话没这个回合就在最前面新建 */
    private fun updateTurn(threadId: String, turnId: String, f: (CxTurn) -> CxTurn) {
        val tt = turns[threadId] ?: return
        val i = tt.turns.indexOfFirst { it.id == turnId }
        val list = tt.turns.toMutableList()
        if (i >= 0) list[i] = f(list[i]) else list.add(0, f(CxTurn(turnId, "inProgress", 0L, 0L, emptyList())))
        turns[threadId] = tt.copy(turns = list.take(maxOf(MAX_CACHED_TURNS, tt.turns.size)))
    }

    private fun upsertItem(items: List<CxItem>, n: CxItem, completed: Boolean): List<CxItem> {
        val i = items.indexOfFirst { it.id == n.id }
        if (i < 0) return items + n
        val old = items[i]
        // item.started 可能晚于增量到达：别用空文字盖掉已经流式收到的内容
        val merged = if (completed) n else n.copy(
            text = if (n.text.length >= old.text.length) n.text else old.text,
            output = if (n.output.length >= old.output.length) n.output else old.output)
        return items.toMutableList().also { it[i] = merged }
    }

    private fun appendDelta(items: List<CxItem>, itemId: String, kind: String, text: String): List<CxItem> {
        val i = items.indexOfFirst { it.id == itemId }
        if (i < 0) {
            val k = when (kind) { "command" -> "command"; "reasoning" -> "reasoning"; else -> "agent" }
            val n = if (k == "command") CxItem(itemId, k, status = "inProgress", output = text.takeLast(8000))
                    else CxItem(itemId, k, text = text, status = "inProgress")
            return items + n
        }
        val old = items[i]
        val upd = if (kind == "command" || old.kind == "command") old.copy(output = (old.output + text).takeLast(8000))
                  else old.copy(text = (old.text + text).take(200_000))
        return items.toMutableList().also { it[i] = upd }
    }

    // ---------- 存 / 读 ----------
    fun toJson(): JSONObject {
        val o = JSONObject().put("v", 1).put("epoch", epoch).put("seq", seq).put("threadsFetchedAt", threadsFetchedAt)
        o.put("threadsCursor", threadsCursor ?: JSONObject.NULL)
        o.put("threads", JSONArray().also { a -> threads.forEach { a.put(CxParse.threadJson(it)) } })
        val tj = JSONObject()
        for ((k, v) in turns) {
            tj.put(k, JSONObject().put("nextCursor", v.nextCursor ?: JSONObject.NULL).put("fetchedAt", v.fetchedAt)
                .put("turns", JSONArray().also { a -> v.turns.take(MAX_CACHED_TURNS).forEach { a.put(CxParse.turnJson(it)) } }))
        }
        o.put("turns", tj)
        limits?.let { o.put("limits", CxParse.limitsJson(it)) }
        o.put("approvals", JSONArray().also { a -> approvals.forEach { a.put(CxParse.approvalJson(it)) } })
        o.put("sections", JSONArray().also { a -> sections.forEach { a.put(CxParse.sectionJson(it)) } }).put("sectionsFetchedAt", sectionsFetchedAt)
        o.put("unsupported", JSONArray(unsupported.sorted())).put("codexVersion", codexVersion)
        projects?.let { ps -> o.put("projects", JSONArray().also { a -> ps.forEach { a.put(CxParse.projectJson(it)) } }) }
        return o
    }

    fun loadJson(o: JSONObject) {
        if (o.optInt("v", 0) != 1) return
        epoch = o.optString("epoch", ""); seq = o.optLong("seq", 0L); threadsFetchedAt = o.optLong("threadsFetchedAt", 0L)
        threadsCursor = if (o.isNull("threadsCursor")) null else o.optString("threadsCursor").ifEmpty { null }
        val ta = o.optJSONArray("threads") ?: JSONArray()
        threads = (0 until ta.length()).mapNotNull { ta.optJSONObject(it)?.let { x -> CxParse.thread(x) } }
        turns.clear()
        val tj = o.optJSONObject("turns")
        if (tj != null) for (k in tj.keys()) {
            val x = tj.optJSONObject(k) ?: continue
            val arr = x.optJSONArray("turns") ?: continue
            val list = (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.let { y -> CxParse.turn(y) } }
            turns[k] = CxThreadTurns(list, if (x.isNull("nextCursor")) null else x.optString("nextCursor").ifEmpty { null }, x.optLong("fetchedAt", 0L))
        }
        limits = CxParse.limits(o.optJSONObject("limits"))
        val sa = o.optJSONArray("sections") ?: JSONArray()
        sections = (0 until sa.length()).mapNotNull { CxParse.section(sa.optJSONObject(it)) }
        sectionsFetchedAt = o.optLong("sectionsFetchedAt", 0L)
        val ua = o.optJSONArray("unsupported") ?: JSONArray()
        unsupported = (0 until ua.length()).map { ua.optString(it) }.filter { it.isNotEmpty() }.toSet()
        codexVersion = o.optString("codexVersion", "")
        projects = o.optJSONArray("projects")?.let { a -> (0 until a.length()).mapNotNull { CxParse.project(a.optJSONObject(it)) } }
        archived = null
        // 待批准不跨进程保留：电脑那边 10 分钟没人答就拒绝了，重新连上后以电脑为准
        approvals = emptyList()
    }

    /** 桥重启 / 编号跟不上：事件编号重置，等着整页重拉 */
    fun reset(newEpoch: String, newSeq: Long) {
        epoch = newEpoch; seq = newSeq
        approvals = emptyList()
        // 电脑桥重启过（可能电脑版 HarkTabs 升级了）：之前不支持的操作重新试
        unsupported = emptySet()
    }
}

