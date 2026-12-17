package com.smile.harktabs

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Codex 远控（手机这边的大管家）：
 *   - 后台线程长轮询电脑的 /harktabs/codex/events，把事件合并进 CodexStore.state（合并在主线程做）
 *   - 各种 RPC（会话列表、回合、发送、停止、回答审批、额度）都在后台线程发，结果回到主线程
 *   - 审批请求：用户没在看那个会话时发通知
 * 只在用户打开过 Codex 页面之后才开始轮询（免得一打开 HarkTabs 就让电脑拉起 codex app-server）；
 * 离开 Codex 页面 30 分钟、且没有运行中的会话时自己停下，下次打开页面再开始。
 */
object CodexHub {
    /** 监听：参数是变了的会话 ID；"*" = 列表 / 额度这类全局的；"!" = 连接状态变了；"reset" = 需要整页重拉；"sections" = 分组变了 */
    fun interface Listener { fun onCodex(changed: Set<String>) }

    private val main = Handler(Looper.getMainLooper())
    private var app: Context? = null
    @Volatile private var thread: Thread? = null
    @Volatile private var gen = 0
    private val wake = Object()
    private val listeners = LinkedHashSet<Listener>()
    private val notified = HashSet<String>()

    /** 现在不能用的原因（null = 正常）：disabled / auth / old / locked / net … */
    var blocked: CodexWire.CodexError? = null; private set
    /** 最近一次 status 的结果（codexVersion、account 等） */
    var status: JSONObject? = null; private set

    /** 正在看的会话（Codex 页面不在前台时为 null） */
    @Volatile var visibleThread: String? = null
    @Volatile private var visibleCount = 0
    @Volatile private var lastVisibleAt = 0L

    val state: CodexState get() = CodexStore.state

    fun route(): ApprovalsWire.Route? = PhoneSync.current()?.let { ApprovalsWire.Route(it.lan, it.remote, it.key) }

    // ---------- 页面挂上 / 摘下 ----------
    fun addListener(l: Listener) { listeners.add(l) }
    fun removeListener(l: Listener) { listeners.remove(l) }

    /** Codex 页面 onStart：开始（或叫醒）轮询 */
    fun pageVisible(c: Context, threadId: String?) {
        visibleCount++; lastVisibleAt = System.currentTimeMillis(); visibleThread = threadId
        if (threadId != null) cancelNotify(c, threadId)
        start(c); poke()
    }

    fun pageHidden(threadId: String?) {
        visibleCount = maxOf(0, visibleCount - 1); lastVisibleAt = System.currentTimeMillis()
        if (visibleThread == threadId) visibleThread = null
    }

    private fun fire(changed: Set<String>) { if (changed.isEmpty()) return; for (l in listeners.toList()) l.onCodex(changed) }

    // ---------- 后台轮询 ----------
    @Synchronized fun start(c: Context) {
        app = c.applicationContext
        CodexStore.load(c)
        if (!Store.paired()) return
        if (thread?.isAlive == true) return
        val my = ++gen
        thread = Thread { loop(my) }.apply { name = "harktabs-codex-events"; isDaemon = true; start() }
    }

    @Synchronized fun stop() { gen++; thread?.interrupt(); thread = null }

    /** 叫醒正在等待（失败退避 / 电脑没开开关）的轮询，马上再试 */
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
                        // 第一次：从电脑现在的编号开始，不要把缓存里几千条旧事件全拉一遍
                        val st = JSONObject(CodexWire.rpc(r, "status")).optJSONObject("result") ?: JSONObject()
                        after = st.optLong("lastSeq", 0L)
                        main.post { applyStatus(st); state.seq = maxOf(state.seq, st.optLong("lastSeq", 0L)) }
                    } else after = state.seq
                }
                val o = JSONObject(CodexWire.events(r, after, 10))
                val epoch = o.optString("epoch", "")
                val seq = o.optLong("seq", after)
                val reset = o.optBoolean("reset", false) || (knownEpoch.isNotEmpty() && epoch.isNotEmpty() && epoch != knownEpoch)
                val arr = o.optJSONArray("events") ?: JSONArray()
                val evs = (0 until arr.length()).mapNotNull { arr.optJSONObject(it)?.let { x -> CxParse.event(x) } }
                if (my != gen) break
                if (reset) {
                    main.post { state.reset(epoch, seq); CodexStore.saveSoon(); fire(setOf("reset", "*")); refetchAfterReset() }
                } else {
                    val ep = epoch
                    main.post {
                        if (state.epoch.isEmpty() && ep.isNotEmpty()) state.epoch = ep
                        val before = state.approvals.map { it.requestId }.toSet()
                        val touched = state.applyEvents(evs, System.currentTimeMillis())
                        if (seq > state.seq) state.seq = seq
                        if (touched.isNotEmpty() || evs.isNotEmpty()) CodexStore.saveSoon()
                        notifyApprovals(before)
                        if ("sections" in touched || "projects" in touched) refetchSectionsSoon()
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
                    // 401 / 429：电脑 10 分钟内失败 5 次会锁住（连账号同步一起），所以等久一点
                    "auth", "locked" -> 10 * 60_000L
                    else -> { fails++; backoff(fails) }
                }
            } catch (e: Exception) {
                fails++; wait = backoff(fails)
                setBlocked(CodexWire.CodexError("bad", "电脑的返回看不懂（${e.javaClass.simpleName}）"))
            }
            if (wait > 0 && !sleep(wait)) break
        }
        synchronized(this) { if (my == gen) thread = null }
    }

    private fun backoff(fails: Int) = minOf(30_000L, 1_000L shl minOf(fails, 5))

    /** 主线程：分组变了（别的设备 / 电脑上改的），过一会儿重拉分组和列表（短时间内多次只拉一次） */
    private val sectionsTask = Runnable { loadSections { _ -> }; loadThreads(false) { _ -> } }
    private fun refetchSectionsSoon() { main.removeCallbacks(sectionsTask); main.postDelayed(sectionsTask, 400) }

    /** 主线程：桥重启或编号跟不上，重拉列表和正在看的会话 */
    private fun refetchAfterReset() {
        loadSections { _ -> }
        loadThreads(false) { _ -> }
        visibleThread?.let { loadTurns(it, false) { _ -> } }
        refreshStatus { _ -> }
    }

    private fun applyStatus(st: JSONObject) {
        status = st
        state.noteCodexVersion(st.optString("codexVersion", ""))
        CxParse.limits(st.optJSONObject("limits"))?.let { state.limits = it }
        if (st.has("running")) state.bridgeRunning = st.optBoolean("running")
    }

    // ---------- RPC ----------
    /** 后台调用一个 op；done 在主线程，成功时给 result（可能是 JSONObject / JSONArray / null），失败给错误 */
    fun rpc(op: String, args: JSONObject = JSONObject(), timeoutMs: Int = 30000, done: (Any?, CodexWire.CodexError?) -> Unit) {
        val r = route()
        if (r == null) { done(null, CodexWire.CodexError("unpaired", "还没有和电脑配对")); return }
        Thread {
            var res: Any? = null; var err: CodexWire.CodexError? = null
            try {
                val o = JSONObject(CodexWire.rpc(r, op, args.toString(), timeoutMs))
                res = if (o.isNull("result")) null else o.opt("result")
            } catch (e: CodexWire.CodexError) { err = e
            } catch (e: Exception) { err = CodexWire.CodexError("bad", "电脑的返回看不懂（${e.javaClass.simpleName}）") }
            main.post {
                val whole = err?.code in setOf("disabled", "auth", "old", "locked")
                if (whole) setBlockedNow(err) else if (err == null && blocked != null && blocked?.code != "net") setBlockedNow(null)
                done(res, err)
            }
        }.apply { name = "harktabs-codex-rpc"; isDaemon = true }.start()
    }

    private fun setBlockedNow(e: CodexWire.CodexError?) { if (blocked?.code != e?.code) { blocked = e; fire(setOf("!")) } }

    fun refreshStatus(done: (CodexWire.CodexError?) -> Unit) {
        rpc("status") { res, err ->
            (res as? JSONObject)?.let { applyStatus(it); CodexStore.saveSoon(); fire(setOf("*")) }
            done(err)
        }
    }

    fun refreshLimits(done: (CodexWire.CodexError?) -> Unit) {
        rpc("limits") { res, err ->
            CxParse.limits(res as? JSONObject)?.let { state.limits = it; CodexStore.saveSoon(); fire(setOf("*")) }
            done(err)
        }
    }

    /** 会话列表：append=false 拉第一页（整页换掉），true 接着 nextCursor 往后拉 */
    fun loadThreads(append: Boolean, done: (CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("limit", 50)
        if (append) { val c = state.threadsCursor ?: run { done(null); return }; args.put("cursor", c) }
        rpc("threads.list", args) { res, err ->
            val o = res as? JSONObject
            if (o != null) {
                val (list, cursor) = parseThreads(o)
                state.setThreads(list, cursor, append, System.currentTimeMillis())
                // 第一页带桌面版项目列表（老电脑版不带 → null，全部放「最近」）
                if (!append) state.projects = CxParse.projects(o)
                CodexStore.saveSoon(); fire(setOf("*"))
            }
            done(err)
        }
    }

    /** 搜索（不改本地缓存的列表） */
    fun search(q: String, done: (List<CxThread>?, CodexWire.CodexError?) -> Unit) {
        rpc("threads.list", JSONObject().put("limit", 50).put("search", q)) { res, err ->
            done((res as? JSONObject)?.let { parseThreads(it).first }, err)
        }
    }

    fun parseThreads(o: JSONObject): Pair<List<CxThread>, String?> {
        val a = o.optJSONArray("threads") ?: JSONArray()
        val list = (0 until a.length()).mapNotNull { a.optJSONObject(it)?.let { x -> CxParse.thread(x) } }
        val cursor = if (o.isNull("nextCursor")) null else o.optString("nextCursor").ifEmpty { null }
        return list to cursor
    }

    // ---------- P1.1：分组 / 重命名 / 移动 / 归档 / 分叉（电脑桥走 Codex app-server 官方接口） ----------
    /** 电脑说不支持（老版本 Codex：unsupported；老版本电脑 HarkTabs：unknown_op）→ 记下来，对应菜单项隐藏 */
    fun manage(op: String, args: JSONObject, done: (Any?, CodexWire.CodexError?) -> Unit) {
        rpc(op, args) { res, err ->
            if (err?.code == "unsupported" || err?.code == "unknown_op") { state.markUnsupported(op); CodexStore.saveSoon(); fire(setOf("*")) }
            done(res, err)
        }
    }

    fun loadSections(done: (CodexWire.CodexError?) -> Unit) {
        if (!state.supports("sections.list")) { done(null); return }
        manage("sections.list", JSONObject()) { res, err ->
            val a = (res as? JSONObject)?.optJSONArray("sections")
            if (a != null) {
                state.setSections((0 until a.length()).mapNotNull { CxParse.section(a.optJSONObject(it)) }, System.currentTimeMillis())
                CodexStore.saveSoon(); fire(setOf("*"))
            }
            done(err)
        }
    }

    /** 「已归档」展开时才拉（最多 100 个） */
    fun loadArchived(done: (CodexWire.CodexError?) -> Unit) {
        rpc("threads.list", JSONObject().put("limit", 100).put("archived", true)) { res, err ->
            (res as? JSONObject)?.let { state.putArchived(parseThreads(it).first); fire(setOf("*")) }
            done(err)
        }
    }

    fun rename(t: CxThread, name: String, done: (CodexWire.CodexError?) -> Unit) {
        manage("thread.rename", JSONObject().put("threadId", t.id).put("name", name)) { _, err ->
            if (err == null) { state.thread(t.id)?.let { state.upsertThread(it.copy(name = name)) }; CodexStore.saveSoon(); fire(setOf("*", t.id)) }
            done(err)
        }
    }

    /** 移到分组：sectionId = null 是移出分组 */
    fun move(t: CxThread, sectionId: String?, done: (CodexWire.CodexError?) -> Unit) {
        manage("thread.move", JSONObject().put("threadId", t.id).put("sectionId", sectionId ?: JSONObject.NULL)) { _, err ->
            if (err == null) {
                state.thread(t.id)?.let { state.upsertThread(it.copy(section = state.section(sectionId) ?: sectionId?.let { x -> CxSection(x, "") })) }
                CodexStore.saveSoon(); fire(setOf("*", t.id))
            }
            done(err)
        }
    }

    fun archive(t: CxThread, on: Boolean, done: (CodexWire.CodexError?) -> Unit) {
        manage(if (on) "thread.archive" else "thread.unarchive", JSONObject().put("threadId", t.id)) { _, err ->
            if (err == null) { state.upsertThread((state.thread(t.id) ?: t).copy(archived = on)); CodexStore.saveSoon(); fire(setOf("*", t.id)) }
            done(err)
        }
    }

    /** 分叉：成功回调新会话 ID */
    fun fork(t: CxThread, done: (String?, CodexWire.CodexError?) -> Unit) {
        manage("thread.fork", JSONObject().put("threadId", t.id)) { res, err ->
            val id = (res as? JSONObject)?.optString("threadId")?.ifEmpty { null }
            if (err == null && id != null) { ensureThreadSlot(id); loadThreads(false) { _ -> } }
            done(if (err == null) id else null, err)
        }
    }

    /** 新建分组：成功回调新分组 */
    fun createSection(name: String, color: String?, done: (CxSection?, CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("name", name)
        if (!color.isNullOrEmpty()) args.put("color", color)
        manage("section.create", args) { res, err ->
            val sec = CxParse.section((res as? JSONObject)?.optJSONObject("section"))
            if (sec != null) { state.setSections(state.sections.filter { it.id != sec.id } + sec, System.currentTimeMillis()); CodexStore.saveSoon(); fire(setOf("*")) }
            done(sec, err)
        }
    }

    /** 改名 / 改色：color = null 表示不改颜色 */
    fun updateSection(sec: CxSection, name: String, color: String?, done: (CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("sectionId", sec.id).put("name", name)
        if (color != null) args.put("color", color)
        manage("section.update", args) { res, err ->
            CxParse.section((res as? JSONObject)?.optJSONObject("section"))?.let { n ->
                state.setSections(state.sections.map { if (it.id == n.id) n else it }, System.currentTimeMillis()); CodexStore.saveSoon(); fire(setOf("*"))
            }
            done(err)
        }
    }

    /** 删除分组：会话不删，只是移出分组 */
    fun deleteSection(sec: CxSection, done: (CodexWire.CodexError?) -> Unit) {
        manage("section.delete", JSONObject().put("sectionId", sec.id)) { _, err ->
            if (err == null) { state.setSections(state.sections.filter { it.id != sec.id }, System.currentTimeMillis()); CodexStore.saveSoon(); fire(setOf("*")) }
            done(err)
        }
    }

    /** 模型列表（选模型弹层打开时拉；电脑缓存 10 分钟） */
    fun loadModels(refresh: Boolean, done: (List<CxModel>?, CodexWire.CodexError?) -> Unit) {
        if (!state.supports("models.list")) { done(null, CodexWire.CodexError("unsupported", "电脑上的 Codex 或 HarkTabs 版本还不支持选模型")); return }
        manage("models.list", JSONObject().put("refresh", refresh)) { res, err ->
            val list = (res as? JSONObject)?.let { CxModels.parse(it) }
            if (list != null && err == null) { state.models = list; fire(setOf("*")) }
            done(list, err)
        }
    }

    /** 打开会话时先放一个空位，这样之后的事件会记进来 */
    fun ensureThreadSlot(threadId: String) {
        if (state.turnsOf(threadId) == null) state.setTurns(threadId, emptyList(), null, false, 0L)
    }

    /** 回合：older=false 拉最新一页（换掉本地的），true 接着往更早翻 */
    fun loadTurns(threadId: String, older: Boolean, done: (CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("threadId", threadId).put("limit", 20)
        if (older) { val c = state.turnsOf(threadId)?.nextCursor ?: run { done(null); return }; args.put("cursor", c) }
        rpc("thread.turns", args) { res, err ->
            val o = res as? JSONObject
            if (o != null) {
                val a = o.optJSONArray("turns") ?: JSONArray()
                val list = (0 until a.length()).mapNotNull { a.optJSONObject(it)?.let { x -> CxParse.turn(x) } }
                val cursor = if (o.isNull("nextCursor")) null else o.optString("nextCursor").ifEmpty { null }
                state.setTurns(threadId, list, cursor, older, System.currentTimeMillis())
                CodexStore.saveSoon(); fire(setOf(threadId))
            }
            done(err)
        }
    }

    /**
     * 发消息：threadId 为空 = 新开会话：给 projectId → 在该项目里开；给 cwd → 在这个文件夹；都不给 → 不属于任何项目
     * （电脑和桌面版一样在 文档\Codex\日期\ 下建文件夹）。model / effort 为空 = 用 Codex 的默认 / 会话当前的。
     */
    fun send(threadId: String?, cwd: String?, text: String, mode: String, done: (String?, CodexWire.CodexError?) -> Unit) =
        send(threadId, cwd, null, null, null, text, mode, done)

    fun send(threadId: String?, cwd: String?, projectId: String?, model: String?, effort: String?, text: String, mode: String,
             done: (String?, CodexWire.CodexError?) -> Unit) {
        val args = JSONObject().put("text", text).put("mode", if (mode == CodexStore.MODE_FULL) "full" else "approve")
        if (!threadId.isNullOrEmpty()) args.put("threadId", threadId)
        else if (!projectId.isNullOrEmpty()) args.put("projectId", projectId)
        else if (!cwd.isNullOrBlank()) args.put("cwd", cwd)
        if (!model.isNullOrEmpty()) args.put("model", model)
        if (!effort.isNullOrEmpty()) args.put("effort", effort)
        rpc("thread.send", args, 60000) { res, err ->
            val tid = (res as? JSONObject)?.optString("threadId")?.ifEmpty { null } ?: threadId
            if (err == null && tid != null) ensureThreadSlot(tid)
            done(if (err == null) tid else null, err)
        }
    }

    fun interrupt(threadId: String, done: (CodexWire.CodexError?) -> Unit) {
        rpc("thread.interrupt", JSONObject().put("threadId", threadId)) { _, err -> done(err) }
    }

    /** 回答审批：accept / acceptForSession / decline / cancel */
    fun answer(a: CxApproval, decision: String, done: (CodexWire.CodexError?) -> Unit) {
        rpc("approval.answer", JSONObject().put("requestId", a.requestId).put("decision", decision)) { _, err ->
            // 成功，或电脑说已经处理过了：都把卡片收起来
            if (err == null || err.code == "gone" || err.code == "not_found") {
                state.removeApproval(a.requestId); app?.let { cancelApprovalNotify(it, a.requestId) }; fire(setOf(a.threadId.ifEmpty { "*" }))
            }
            done(err)
        }
    }

    // ---------- 通知（审批请求，用户没在看那个会话时） ----------
    private fun notifyApprovals(before: Set<String>) {
        val c = app ?: return
        val live = state.approvals.map { it.requestId }.toSet()
        for (id in before - live) cancelApprovalNotify(c, id)
        notified.retainAll(live)
        for (a in state.approvals) {
            if (a.requestId in notified) continue
            notified.add(a.requestId)
            val watching = visibleCount > 0 && visibleThread == a.threadId
            if (!watching) postApproval(c, a)
        }
    }

    private fun notifIdFor(requestId: String) = 9500 + (requestId.hashCode() and 0x3ff)

    fun approvalKindLabel(kind: String) = when (kind) { "fileChange" -> "修改文件"; "permissions" -> "申请权限"; else -> "运行命令" }

    private fun postApproval(c: Context, a: CxApproval) {
        if (!TaskNotify.canPost(c)) return
        TaskNotify.ensureChannels(c)
        val t = state.thread(a.threadId)
        val title = "Codex 请求批准：" + approvalKindLabel(a.kind)
        val text = when {
            a.command.isNotBlank() -> a.command
            a.files.isNotEmpty() -> a.files.joinToString("、") { it.substringAfterLast('\\').substringAfterLast('/') }
            a.reason.isNotBlank() -> a.reason
            else -> "点这里打开查看"
        }.take(300)
        val i = Intent(c, CodexThreadActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(CodexThreadActivity.EXTRA_THREAD, a.threadId)
        }
        val pi = PendingIntent.getActivity(c, notifIdFor(a.requestId), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(c, TaskNotify.CH_INPUT)
            .setSmallIcon(R.drawable.ic_stat_task)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text + (t?.let { "\n会话：" + it.title } ?: "")))
            .setColor(TaskNotify.color(TaskNotify.LV_INPUT))
            .setSubText("Codex")
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setTimeoutAfter(10 * 60_000L)   // 电脑 10 分钟没人答就拒绝了
            .setContentIntent(pi)
            .build()
        try { NotificationManagerCompat.from(c).notify(notifIdFor(a.requestId), n) } catch (_: SecurityException) {}
    }

    private fun cancelApprovalNotify(c: Context, requestId: String) {
        try { NotificationManagerCompat.from(c).cancel(notifIdFor(requestId)) } catch (_: Exception) {}
    }

    /** 打开某个会话时，把它的审批通知都撤掉 */
    fun cancelNotify(c: Context, threadId: String) {
        for (a in state.approvals) if (a.threadId == threadId) cancelApprovalNotify(c, a.requestId)
    }
}
