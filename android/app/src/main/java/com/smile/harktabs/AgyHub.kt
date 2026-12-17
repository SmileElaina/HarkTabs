package com.smile.harktabs

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 「轻量」远控（Antigravity / ZCode）的本地缓存（只在本机，不进备份导出），name = "agy" / "zcode"：
 *   files/<name>/cache.json   会话列表、看过的会话的回合、事件编号、桌面版项目（和 Codex 一样用 CodexState）
 *   SharedPreferences <name>  权限档（默认批准授权）、最近用过的文件夹、折叠的分组、最近打开的会话
 */
open class LiteStore(val name: String) {
    private var sp: SharedPreferences? = null
    private var dir: File? = null
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var loaded = false
    val state = CodexState()
    private val saveTask = Runnable { flush() }

    fun load(c: Context) {
        if (loaded) return
        val app = c.applicationContext
        sp = app.getSharedPreferences(name, Context.MODE_PRIVATE)
        dir = File(app.filesDir, name).apply { mkdirs() }
        try {
            val f = File(dir, "cache.json")
            if (f.exists() && f.length() in 1..(16L * 1024 * 1024)) state.loadJson(JSONObject(f.readText(Charsets.UTF_8)))
        } catch (_: Exception) {}
        loaded = true
    }

    fun saveSoon() { main.removeCallbacks(saveTask); main.postDelayed(saveTask, 1000) }

    fun flush() {
        main.removeCallbacks(saveTask)
        val d = dir ?: return
        val text = try { state.toJson().toString() } catch (_: Exception) { return }
        Thread {
            try {
                val tmp = File(d, "cache.json.tmp"); tmp.writeText(text, Charsets.UTF_8)
                if (!tmp.renameTo(File(d, "cache.json"))) { File(d, "cache.json").writeText(text, Charsets.UTF_8); tmp.delete() }
            } catch (_: Exception) {}
        }.apply { this.name = "harktabs-${this@LiteStore.name}-save"; isDaemon = true }.start()
    }

    fun clear() {
        state.loadJson(CodexState().toJson())
        try { File(dir ?: return, "cache.json").delete() } catch (_: Exception) {}
    }

    var mode: String
        get() = sp?.getString("mode", CodexStore.MODE_APPROVE)?.takeIf { it == CodexStore.MODE_FULL } ?: CodexStore.MODE_APPROVE
        set(v) { sp?.edit()?.putString("mode", if (v == CodexStore.MODE_FULL) CodexStore.MODE_FULL else CodexStore.MODE_APPROVE)?.apply() }

    private fun strings(key: String): List<String> =
        try { val a = JSONArray(sp?.getString(key, "[]") ?: "[]"); (0 until a.length()).map { a.optString(it) }.filter { it.isNotBlank() } } catch (_: Exception) { emptyList() }

    var recentCwds: List<String>
        get() = strings("cwds")
        set(v) { sp?.edit()?.putString("cwds", JSONArray(v.filter { it.isNotBlank() }.distinct().take(8)).toString())?.apply() }

    fun rememberCwd(cwd: String) { if (cwd.isNotBlank()) recentCwds = listOf(cwd.trim()) + recentCwds.filter { it != cwd.trim() } }

    /** 点过折叠 / 展开的分组（和默认状态相反；默认只有「已归档」折叠，见 CxGroups.collapsed） */
    var collapsedGroups: Set<String>
        get() = strings("groups").toSet()
        set(v) { sp?.edit()?.putString("groups", JSONArray(v.filter { it.isNotBlank() }.take(200)).toString())?.apply() }

    fun toggleGroup(g: String) { val cur = collapsedGroups; collapsedGroups = if (g in cur) cur - g else cur + g }

    var lastThread: String?
        get() = sp?.getString("last", null)?.ifEmpty { null }
        set(v) { sp?.edit()?.putString("last", v ?: "")?.apply() }

    fun defaultCwd(): String = recentCwds.firstOrNull() ?: state.threads.firstOrNull { it.cwd.isNotBlank() }?.cwd ?: ""

    fun cwdChoices(): List<String> = (recentCwds + state.threads.map { it.cwd }).filter { it.isNotBlank() }.distinct().take(6)
}

object AgyStore : LiteStore("agy")

/**
 * 「轻量」远控（手机这边，Antigravity / ZCode 共用）：和 CodexHub 一样的长轮询 + RPC，只是走 /harktabs/<kind>/ 下的两个接口，
 * op 是 Antigravity 桥 / ZCode 桥共同的那一套：
 *   sessions.list / session.open / session.new / session.prompt / session.cancel / approval.answer / config.set / status
 * 只在用户打开过列表 / 会话之后才开始轮询；离开 30 分钟、没有运行中的会话时自己停。
 */
open class LiteHub(
    override val kind: String,
    override val brand: String,
    val store: LiteStore,
    val wire: LiteWire,
    private val notifBase: Int,
    override val supportsImages: Boolean,
) : CxRemote {
    private val main = Handler(Looper.getMainLooper())
    private var app: Context? = null
    @Volatile private var thread: Thread? = null
    @Volatile private var gen = 0
    private val wake = Object()
    private val listeners = LinkedHashSet<CodexHub.Listener>()
    private val notified = HashSet<String>()
    private val missing = HashSet<String>()
    /** 每个对话的 configOptions（模型 / 思考强度…，只在内存；打开对话 / 电脑事件时更新） */
    private val configs = HashMap<String, List<AgyConfig>>()
    /** 电脑说「被重置为默认，没能恢复」：会话页取走后 toast 一次 */
    private val configNotices = HashMap<String, String>()

    fun configsOf(threadId: String?): List<AgyConfig>? = threadId?.let { configs[it] }
    fun configChip(threadId: String?): String = AgyLogic.configChip(configsOf(threadId), threadId?.let { state.thread(it) })
    fun takeConfigNotice(threadId: String?): String? = threadId?.let { configNotices.remove(it) }

    /** 切换模型 / 思考强度（Antigravity：电脑记住，重开后自动恢复；ZCode：session/setModel 等） */
    fun setConfig(threadId: String, configId: String, value: String, done: (CodexWire.CodexError?) -> Unit) {
        rpc("config.set", JSONObject().put("sessionId", threadId).put("configId", configId).put("value", value), 60_000) { res, err ->
            val a = (res as? JSONObject)?.optJSONArray("configOptions")
            if (err == null) { configs[threadId] = if (a != null) AgyLogic.parseConfigs(a) else AgyLogic.withValue(configs[threadId] ?: emptyList(), configId, value); fire(setOf(threadId)) }
            done(err)
        }
    }

    private fun applyConfigEvents(evs: List<CxEvent>): Set<String> {
        val touched = HashSet<String>()
        for (e in evs) {
            if (e.threadId.isEmpty() || (e.type != "config.updated" && e.type != "config.reset")) continue
            e.data.optJSONArray("configOptions")?.let { configs[e.threadId] = AgyLogic.parseConfigs(it) }
            if (e.type == "config.reset") configNotices[e.threadId] = e.data.optString("text", "模型 / 模式被 $brand 重置为默认").take(200)
            touched.add(e.threadId)
        }
        return touched
    }

    final override var blocked: CodexWire.CodexError? = null; private set
    var status: JSONObject? = null; private set

    @Volatile var visibleThread: String? = null
    @Volatile private var visibleCount = 0
    @Volatile private var lastVisibleAt = 0L

    override val state: CodexState get() = store.state
    override var mode: String
        get() = store.mode
        set(v) { store.mode = v }
    override var lastThread: String?
        get() = store.lastThread
        set(v) { store.lastThread = v }
    override fun rememberCwd(cwd: String) = store.rememberCwd(cwd)
    override fun flush() = store.flush()
    override fun historyMissing(threadId: String): Boolean = threadId in missing && state.turnsOf(threadId)?.turns.isNullOrEmpty()

    fun route(): ApprovalsWire.Route? = PhoneSync.current()?.let { ApprovalsWire.Route(it.lan, it.remote, it.key) }

    override fun addListener(l: CodexHub.Listener) { listeners.add(l) }
    override fun removeListener(l: CodexHub.Listener) { listeners.remove(l) }

    override fun pageVisible(c: Context, threadId: String?) {
        visibleCount++; lastVisibleAt = System.currentTimeMillis(); visibleThread = threadId
        if (threadId != null) cancelNotify(c, threadId)
        start(c); poke()
    }

    override fun pageHidden(threadId: String?) {
        visibleCount = maxOf(0, visibleCount - 1); lastVisibleAt = System.currentTimeMillis()
        if (visibleThread == threadId) visibleThread = null
    }

    private fun fire(changed: Set<String>) { if (changed.isEmpty()) return; for (l in listeners.toList()) l.onCodex(changed) }

    // ---------- 后台轮询 ----------
    @Synchronized fun start(c: Context) {
        app = c.applicationContext
        store.load(c)
        if (!Store.paired()) return
        if (thread?.isAlive == true) return
        val my = ++gen
        thread = Thread { loop(my) }.apply { name = "harktabs-$kind-events"; isDaemon = true; start() }
    }

    @Synchronized fun stop() { gen++; thread?.interrupt(); thread = null }

    fun poke() { synchronized(wake) { (wake as Object).notifyAll() } }

    private fun sleep(ms: Long): Boolean = try { synchronized(wake) { (wake as Object).wait(ms) }; true } catch (_: InterruptedException) { false }

    private fun idleTooLong(): Boolean =
        visibleCount == 0 && System.currentTimeMillis() - lastVisibleAt > 30 * 60_000L && state.threads.none { it.isRunning } && state.approvals.isEmpty()

    private fun setBlocked(e: CodexWire.CodexError?) {
        main.post { if (blocked?.code != e?.code || blocked?.message != e?.message) { blocked = e; fire(setOf("!")) } }
    }

    private fun loop(my: Int) {
        var after = -1L
        var knownEpoch = state.epoch
        var fails = 0
        while (my == gen && Store.paired() && !idleTooLong()) {
            val r = route() ?: break
            var wait = 0L
            try {
                if (after < 0) {
                    if (knownEpoch.isEmpty()) {
                        val st = JSONObject(wire.rpc(r, "status")).optJSONObject("result") ?: JSONObject()
                        after = st.optLong("lastSeq", 0L)
                        main.post { status = st; state.seq = maxOf(state.seq, st.optLong("lastSeq", 0L)) }
                    } else after = state.seq
                }
                val o = JSONObject(wire.events(r, after, 10))
                val epoch = o.optString("epoch", "")
                val seq = o.optLong("seq", after)
                val reset = o.optBoolean("reset", false) || (knownEpoch.isNotEmpty() && epoch.isNotEmpty() && epoch != knownEpoch)
                val arr = o.optJSONArray("events") ?: JSONArray()
                val evs = (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.let { x -> CxParse.event(x) } }
                if (my != gen) break
                if (reset) {
                    main.post { state.reset(epoch, seq); store.saveSoon(); fire(setOf("reset", "*")); refetchAfterReset() }
                } else {
                    val ep = epoch
                    main.post {
                        if (state.epoch.isEmpty() && ep.isNotEmpty()) state.epoch = ep
                        val before = state.approvals.map { it.requestId }.toSet()
                        val cfg = applyConfigEvents(evs.filter { it.seq !in 1..state.seq })
                        val touched = state.applyEvents(evs, System.currentTimeMillis()) + cfg
                        if (seq > state.seq) state.seq = seq
                        if (touched.isNotEmpty() || evs.isNotEmpty()) store.saveSoon()
                        notifyApprovals(before)
                        fire(touched)
                    }
                }
                if (epoch.isNotEmpty()) knownEpoch = epoch
                after = maxOf(if (reset) seq else after, seq)
                if (blocked != null) setBlocked(null)
                fails = 0
            } catch (_: InterruptedException) { break
            } catch (e: CodexWire.CodexError) {
                setBlocked(e)
                wait = when (e.code) {
                    "disabled" -> 60_000L
                    "old" -> 5 * 60_000L
                    "auth", "locked" -> 10 * 60_000L
                    else -> { fails++; minOf(30_000L, 1_000L shl minOf(fails, 5)) }
                }
            } catch (e: Exception) {
                fails++; wait = minOf(30_000L, 1_000L shl minOf(fails, 5))
                setBlocked(CodexWire.CodexError("bad", "电脑的返回看不懂（${e.javaClass.simpleName}）"))
            }
            if (wait > 0 && !sleep(wait)) break
        }
        synchronized(this) { if (my == gen) thread = null }
    }

    private fun refetchAfterReset() {
        loadThreads(false) { _ -> }
        visibleThread?.let { loadTurns(it, false) { _ -> } }
    }

    // ---------- RPC ----------
    fun rpc(op: String, args: JSONObject = JSONObject(), timeoutMs: Int = 30000, done: (Any?, CodexWire.CodexError?) -> Unit) {
        val r = route()
        if (r == null) { done(null, CodexWire.CodexError("unpaired", "还没有和电脑配对")); return }
        Thread {
            var res: Any? = null; var err: CodexWire.CodexError? = null
            try {
                val o = JSONObject(wire.rpc(r, op, args.toString(), timeoutMs))
                res = if (o.isNull("result")) null else o.opt("result")
            } catch (e: CodexWire.CodexError) { err = e
            } catch (e: Exception) { err = CodexWire.CodexError("bad", "电脑的返回看不懂（${e.javaClass.simpleName}）") }
            main.post {
                val whole = err?.code in setOf("disabled", "auth", "old", "locked")
                if (whole) setBlockedNow(err) else if (err == null && blocked != null && blocked?.code != "net") setBlockedNow(null)
                done(res, err)
            }
        }.apply { name = "harktabs-$kind-rpc"; isDaemon = true }.start()
    }

    private fun setBlockedNow(e: CodexWire.CodexError?) { if (blocked?.code != e?.code) { blocked = e; fire(setOf("!")) } }

    fun refreshStatus(done: (CodexWire.CodexError?) -> Unit) {
        rpc("status") { res, err -> (res as? JSONObject)?.let { status = it; fire(setOf("*")) }; done(err) }
    }

    /** 对话列表（电脑上已经翻完所有页；append 没有意义，忽略） */
    override fun loadThreads(append: Boolean, done: (CodexWire.CodexError?) -> Unit) {
        if (append) { done(null); return }
        rpc("sessions.list") { res, err ->
            val o = res as? JSONObject
            if (o != null) {
                val (list, _) = CodexHub.parseThreads(o)
                state.projects = CxParse.projects(o)   // 桌面版项目（电脑拿不到 → null，全部放「最近」）
                state.setThreads(list, null, false, System.currentTimeMillis())
                store.saveSoon(); fire(setOf("*"))
            }
            done(err)
        }
    }

    override fun ensureThreadSlot(threadId: String) {
        if (state.turnsOf(threadId) == null) state.setTurns(threadId, emptyList(), null, false, 0L)
    }

    /** 打开对话：session.open（电脑在本进程里第一次打开时 session/load，回放什么就给什么）；没有「更早的」可翻 */
    override fun loadTurns(threadId: String, older: Boolean, done: (CodexWire.CodexError?) -> Unit) {
        if (older) { done(null); return }
        rpc("session.open", JSONObject().put("sessionId", threadId), 150_000) { res, err ->
            val o = res as? JSONObject
            if (o != null) {
                val open = AgyLogic.parseOpen(o)
                open.thread?.let { t -> state.upsertThread(t.copy(updatedAt = maxOf(t.updatedAt, state.thread(t.id)?.updatedAt ?: 0L))) }
                if (open.historyMissing) missing.add(threadId) else missing.remove(threadId)
                if (open.configs.isNotEmpty()) configs[threadId] = open.configs
                state.setTurns(threadId, open.turns, null, false, System.currentTimeMillis())
                store.saveSoon(); fire(setOf(threadId, "*"))
            }
            done(err)
        }
    }

    override fun send(threadId: String?, cwd: String?, text: String, images: List<CxImage>, mode: String, opts: CxSendOpts, done: (String?, CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("text", text).put("mode", if (mode == CodexStore.MODE_FULL) "full" else "approve")
        if (images.isNotEmpty()) args.put("images", JSONArray().also { a -> images.forEach { a.put(JSONObject().put("mimeType", it.mimeType).put("data", it.data)) } })
        if (!threadId.isNullOrEmpty()) args.put("sessionId", threadId) else {
            args.put("cwd", cwd ?: "")
            opts.projectId?.takeIf { it.isNotEmpty() }?.let { args.put("projectId", it) }   // 在桌面版项目里新建（电脑按项目的主目录开）
        }
        rpc("session.prompt", args, 180_000) { res, err ->
            val tid = (res as? JSONObject)?.optString("threadId")?.ifEmpty { null } ?: threadId
            if (err == null && tid != null) { ensureThreadSlot(tid); missing.remove(tid) }
            done(if (err == null) tid else null, err)
        }
    }

    override fun interrupt(threadId: String, done: (CodexWire.CodexError?) -> Unit) {
        rpc("session.cancel", JSONObject().put("sessionId", threadId)) { _, err -> done(err) }
    }

    override fun answer(a: CxApproval, decision: String, done: (CodexWire.CodexError?) -> Unit) {
        rpc("approval.answer", JSONObject().put("requestId", a.requestId).put("decision", decision)) { _, err ->
            if (err == null || err.code == "gone" || err.code == "not_found") {
                state.removeApproval(a.requestId); app?.let { cancelApprovalNotify(it, a.requestId) }; fire(setOf(a.threadId.ifEmpty { "*" }))
            }
            done(err)
        }
    }

    // ---------- 通知 ----------
    private fun notifyApprovals(before: Set<String>) {
        val c = app ?: return
        val live = state.approvals.map { it.requestId }.toSet()
        for (id in before - live) cancelApprovalNotify(c, id)
        notified.retainAll(live)
        for (a in state.approvals) {
            if (a.requestId in notified) continue
            notified.add(a.requestId)
            if (!(visibleCount > 0 && visibleThread == a.threadId)) postApproval(c, a)
        }
    }

    private fun notifIdFor(requestId: String) = notifBase + (requestId.hashCode() and 0x3ff)

    private fun postApproval(c: Context, a: CxApproval) {
        if (!TaskNotify.canPost(c)) return
        TaskNotify.ensureChannels(c)
        val t = state.thread(a.threadId)
        val text = when {
            a.command.isNotBlank() -> a.command
            a.files.isNotEmpty() -> a.files.joinToString("、") { it.substringAfterLast('\\').substringAfterLast('/') }
            a.reason.isNotBlank() -> a.reason
            else -> "点这里打开查看"
        }.take(300)
        val i = Intent(c, CodexThreadActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(CodexThreadActivity.EXTRA_THREAD, a.threadId)
            putExtra(CodexThreadActivity.EXTRA_BACKEND, kind)
        }
        val pi = PendingIntent.getActivity(c, notifIdFor(a.requestId), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(c, TaskNotify.CH_INPUT)
            .setSmallIcon(R.drawable.ic_stat_task)
            .setContentTitle("$brand 请求批准：" + CodexHub.approvalKindLabel(a.kind))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text + (t?.let { "\n${if (kind == "agy") "对话" else "会话"}：" + it.title } ?: "")))
            .setColor(TaskNotify.color(TaskNotify.LV_INPUT))
            .setSubText(brand)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setTimeoutAfter(10 * 60_000L)
            .setContentIntent(pi)
            .build()
        try { NotificationManagerCompat.from(c).notify(notifIdFor(a.requestId), n) } catch (_: SecurityException) {}
    }

    private fun cancelApprovalNotify(c: Context, requestId: String) {
        try { NotificationManagerCompat.from(c).cancel(notifIdFor(requestId)) } catch (_: Exception) {}
    }

    fun cancelNotify(c: Context, threadId: String) {
        for (a in state.approvals) if (a.threadId == threadId) cancelApprovalNotify(c, a.requestId)
    }
}

/** Antigravity：可以带图片 */
object AgyHub : LiteHub("agy", "Antigravity", AgyStore, AgyWire, 9900, true)
