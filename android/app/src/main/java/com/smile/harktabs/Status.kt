package com.smile.harktabs

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * v0.4.1：头像角标的实时状态（只在内存里，不持久化）。
 * 角标显示：测试角标 > 进行中 > 未读结果（Store 里的 "unread"）。
 */
object LiveStatus {
    const val B_RUN = 4                                      // 进行中（不写进 unread）

    /** 正在运行任务的账号（v0.4.4 起由 /api/conversations/status 判断） */
    val running = HashSet<String>()

    /** v0.4.4：状态接口里此刻“待输入/异常”的账号 → TaskNotify.LV_INPUT / LV_ERROR（实时，不持久化） */
    val live = HashMap<String, Int>()

    /** v0.4.2：主界面挂上的“当前检测快照”入口：(账号 id, 回调(快照文本或 null)) */
    var snapHook: ((String, (String?) -> Unit) -> Unit)? = null

    /** 设置 → 状态检测日志 → 测试角标：账号 id → (角标, 到期时间) */
    val test = HashMap<String, Pair<Int, Long>>()

    fun badge(id: String): Int {
        val t = test[id]
        if (t != null) {
            if (System.currentTimeMillis() < t.second) return t.first
            test.remove(id)
        }
        if (PhoneApprovals.hasFor(id)) return TaskNotify.LV_INPUT   // 电脑 MCP 的批准卡片在等你（橙色）
        live[id]?.let { return it }
        return if (Store.runDetect && id in running) B_RUN else Store.unread(id)
    }

    fun label(b: Int) = when (b) {
        B_RUN -> "进行中"; TaskNotify.LV_INPUT -> "待输入"; TaskNotify.LV_ERROR -> "异常终止"; TaskNotify.LV_DONE -> "完成"; else -> "无"
    }
}

/** 状态检测日志：每个账号最近 30 条，供设置里排查“是没检测到，还是角标没画出来” */
object StatusLog {
    class Ev(val at: Long, val acc: String, val src: String, val state: String)

    private const val PER_ACC = 30
    private const val MAX_ALL = 300
    private val evs = ArrayList<Ev>()                        // 旧 → 新
    private var loaded = false
    private var dirty = false

    @Synchronized fun add(acc: String, src: String, state: String) {
        ensureLoaded()
        evs.add(Ev(System.currentTimeMillis(), acc, src, state))
        // 每个账号只留最近 30 条
        var n = 0
        for (i in evs.indices.reversed()) if (evs[i].acc == acc && ++n > PER_ACC) { evs.removeAt(i); break }
        while (evs.size > MAX_ALL) evs.removeAt(0)
        dirty = true
    }

    @Synchronized fun all(): List<Ev> { ensureLoaded(); return evs.reversed() }

    @Synchronized fun clear() { evs.clear(); loaded = true; dirty = true; save() }

    @Synchronized private fun ensureLoaded() {
        if (loaded) return
        loaded = true
        try {
            val arr = JSONArray(Store.statusLogRaw.ifEmpty { "[]" })
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                evs.add(Ev(o.optLong("t"), o.optString("a"), o.optString("s"), o.optString("v")))
            }
        } catch (_: Exception) {}
    }

    /** 只在主界面 onStop 时写一次，平时不碰磁盘 */
    @Synchronized fun save() {
        if (!dirty) return
        dirty = false
        val arr = JSONArray()
        for (e in evs) arr.put(JSONObject().put("t", e.at).put("a", e.acc).put("s", e.src).put("v", e.state))
        Store.statusLogRaw = arr.toString()
    }

    fun fmt(at: Long): String = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(at))
}

/**
 * v0.4.4：解读 GET /api/conversations/status 返回的 {statuses:{对话id: 值}}。
 * 值是字符串就直接用；是对象就先看“待输入”类布尔（needsInput / awaitingInput …为 true），
 * 再取 status / state / phase / kind / type 第一个有值的字段，最后看 running / active 这类布尔。
 * 映射：含 input/ask/await/wait/question/approval/confirm/needs → 待输入；
 *       含 error/fail/abort/cancel/crash/timeout → 异常；
 *       正好是 done/completed/finished/idle/success… → 已结束（等同于从列表消失）；
 *       其它（running/working/pending/queued/未知…）→ 进行中。
 */
object TaskState {
    const val FINISHED = -1

    private val FIELDS = listOf("status", "state", "phase", "kind", "type")
    private val INPUT_BOOL = Regex("input|await|approv|confirm|question|(?<![a-z])ask", RegexOption.IGNORE_CASE)
    private val RUN_BOOL = Regex("running|active|busy|working|streaming|generating|inprogress", RegexOption.IGNORE_CASE)
    private val INPUT = Regex("input|(?<![a-z])ask|await|wait|question|approv|confirm|needs", RegexOption.IGNORE_CASE)
    private val ERROR = Regex("error|fail|abort|cancel|crash|timeout|timed_out", RegexOption.IGNORE_CASE)
    // v0.4.6：真实值 unread = 任务已结束、结果还没看（看过后条目才消失）
    private val UNREAD = Regex("^(unread|has_unread|new_result|result_ready)$", RegexOption.IGNORE_CASE)
    private val DONE = Regex("^(done|complete|completed|finished|succeeded|success|idle|ended|closed)$", RegexOption.IGNORE_CASE)

    private fun lastSeg(k: String) = k.substringAfterLast('.')
    private fun truthy(x: Any?) = x == true || x == "true"

    fun extract(v: Any?): String {
        when (v) {
            null, JSONObject.NULL -> return ""
            is String -> return v
            is Boolean, is Number -> return v.toString()
            is JSONObject -> {
                val keys = v.keys().asSequence().toList()
                keys.firstOrNull { INPUT_BOOL.containsMatchIn(lastSeg(it)) && truthy(v.opt(it)) }?.let { return lastSeg(it) }
                for (f in FIELDS) {
                    val k = keys.firstOrNull { it.equals(f, true) } ?: keys.firstOrNull { lastSeg(it).equals(f, true) } ?: continue
                    val x = v.opt(k)
                    if (x is String && x.isNotBlank()) return x
                }
                keys.firstOrNull { RUN_BOOL.containsMatchIn(lastSeg(it)) && truthy(v.opt(it)) }?.let { return lastSeg(it) }
                return ""
            }
            else -> return v.toString()
        }
    }

    fun map(st: String): Int = when {
        st.isEmpty() -> LiveStatus.B_RUN
        UNREAD.matches(st.trim()) -> TaskNotify.LV_DONE
        INPUT.containsMatchIn(st) -> TaskNotify.LV_INPUT
        ERROR.containsMatchIn(st) -> TaskNotify.LV_ERROR
        DONE.matches(st.trim()) -> FINISHED
        else -> LiveStatus.B_RUN
    }

    fun label(lv: Int) = when (lv) {
        TaskNotify.LV_INPUT -> "待输入"; TaskNotify.LV_ERROR -> "异常"; TaskNotify.LV_DONE -> "完成未读"; LiveStatus.B_RUN -> "进行中"; FINISHED -> "已结束"; else -> "?"
    }

    fun mask(id: String) = if (id.length > 6) id.take(6) + "…" else id

    /** 原始值摘要：字符串 / 对象的短字段（脚本里已把长文字去掉），最多 160 字 */
    fun describe(v: Any?): String {
        val s = when (v) {
            null, JSONObject.NULL -> "null"
            is String -> "\"${v.take(24)}\""
            is JSONObject -> v.keys().asSequence().take(16).joinToString(", ", "{", "}") { k ->
                val x = v.opt(k)
                "$k=" + when (x) { is String -> x.take(24); JSONObject.NULL -> "null"; else -> x.toString().take(24) }
            }
            else -> v.toString().take(24)
        }
        return if (s.length > 160) s.take(159) + "…" else s
    }
}
