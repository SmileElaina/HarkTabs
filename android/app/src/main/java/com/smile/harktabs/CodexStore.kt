package com.smile.harktabs

import android.content.Context
import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Codex 远控的本地缓存（只在本机，不进备份导出）：
 *   files/codex/cache.json  会话列表、最近看过的会话的回合、额度、事件编号（epoch + seq）
 *   SharedPreferences "codex"  权限档（默认批准授权）、最近用过的文件夹
 * 打开页面先读缓存秒显示，再增量刷新。写文件在后台线程，1 秒内的多次修改合并成一次。
 */
object CodexStore {
    const val MODE_APPROVE = "approve"
    const val MODE_FULL = "full"

    private var sp: SharedPreferences? = null
    private var dir: File? = null
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var loaded = false
    val state = CodexState()

    private val saveTask = Runnable { flush() }

    /** 主线程调用；重复调用没关系 */
    fun load(c: Context) {
        if (loaded) return
        val app = c.applicationContext
        sp = app.getSharedPreferences("codex", Context.MODE_PRIVATE)
        dir = File(app.filesDir, "codex").apply { mkdirs() }
        try {
            val f = File(dir, "cache.json")
            if (f.exists() && f.length() in 1..(16L * 1024 * 1024)) state.loadJson(JSONObject(f.readText(Charsets.UTF_8)))
        } catch (_: Exception) { /* 缓存坏了就当没有 */ }
        loaded = true
    }

    /** 主线程：过一秒存一次 */
    fun saveSoon() { main.removeCallbacks(saveTask); main.postDelayed(saveTask, 1000) }

    /** 主线程：序列化，后台写文件（先写临时文件再改名，写一半不会坏） */
    fun flush() {
        main.removeCallbacks(saveTask)
        val d = dir ?: return
        val text = try { state.toJson().toString() } catch (_: Exception) { return }
        Thread {
            try {
                val tmp = File(d, "cache.json.tmp"); tmp.writeText(text, Charsets.UTF_8)
                if (!tmp.renameTo(File(d, "cache.json"))) { File(d, "cache.json").writeText(text, Charsets.UTF_8); tmp.delete() }
            } catch (_: Exception) {}
        }.apply { name = "harktabs-codex-save"; isDaemon = true }.start()
    }

    /** 取消配对时清掉 */
    fun clear() {
        state.loadJson(CodexState().toJson())
        try { File(dir ?: return, "cache.json").delete() } catch (_: Exception) {}
    }

    /** 权限档：approve 批准授权（默认） / full 完全访问 */
    var mode: String
        get() = sp?.getString("mode", MODE_APPROVE)?.takeIf { it == MODE_FULL } ?: MODE_APPROVE
        set(v) { sp?.edit()?.putString("mode", if (v == MODE_FULL) MODE_FULL else MODE_APPROVE)?.apply() }

    /** 最近用过的文件夹（新 → 旧，最多 8 个） */
    var recentCwds: List<String>
        get() = try { val a = JSONArray(sp?.getString("cwds", "[]") ?: "[]"); (0 until a.length()).map { a.optString(it) }.filter { it.isNotBlank() } } catch (_: Exception) { emptyList() }
        set(v) { sp?.edit()?.putString("cwds", JSONArray(v.filter { it.isNotBlank() }.distinct().take(8)).toString())?.apply() }

    fun rememberCwd(cwd: String) { if (cwd.isNotBlank()) recentCwds = listOf(cwd.trim()) + recentCwds.filter { it != cwd.trim() } }

    // ---------- P1.1：外观（只作用于 Codex 两个页面）、分组折叠状态、最近打开的会话 ----------
    /** 外观改了就加一，页面 onStart 时对比，不一样就重建界面 */
    private var lookBump = 0
    /** 跟随 HarkTabs 时，HarkTabs 换了配色 / 特效开关也要重建（以前要重进页面才变） */
    val lookVersion: Int get() = if (theme == CodexLook.FOLLOW) lookBump * 31 + (currentPalette().id + Store.fxWall + Store.fxText).hashCode() else lookBump

    var theme: String
        get() = CodexLook.normTheme(sp?.getString("theme", CodexLook.DEFAULT_THEME))
        set(v) { sp?.edit()?.putString("theme", CodexLook.normTheme(v))?.apply(); lookBump++ }

    /** 缩放百分比 85–140 */
    var scale: Int
        get() = CodexLook.normScale(sp?.getInt("scale", CodexLook.DEFAULT_SCALE) ?: CodexLook.DEFAULT_SCALE)
        set(v) { sp?.edit()?.putInt("scale", CodexLook.normScale(v))?.apply(); lookBump++ }

    fun resetLook() { sp?.edit()?.remove("theme")?.remove("scale")?.apply(); lookBump++ }

    /** 当前配色（跟随 HarkTabs 时取 HarkTabs 现在的主题，含每日轮换） */
    fun palette(): CxPalette = CodexLook.palette(theme, if (theme == CodexLook.FOLLOW) currentPalette().b else null)

    /** 用户点过的分组标题（和默认折叠状态相反；「已归档」默认折叠） */
    var toggledGroups: Set<String>
        get() = try { val a = JSONArray(sp?.getString("groups", "[]") ?: "[]"); (0 until a.length()).map { a.optString(it) }.filter { it.isNotBlank() }.toSet() } catch (_: Exception) { emptySet() }
        set(v) { sp?.edit()?.putString("groups", JSONArray(v.filter { it.isNotBlank() }.take(200)).toString())?.apply() }

    fun toggleGroup(g: String) { val cur = toggledGroups; toggledGroups = if (g in cur) cur - g else cur + g }

    /** 列表页顶部的切换：codex / agy（记住离开远控页时的页签，默认 codex） */
    var backend: String
        get() = Switcher.remoteTab(sp?.getString("backend", null))
        set(v) { sp?.edit()?.putString("backend", Switcher.remoteTab(v))?.apply() }

    /** 最近打开的会话（列表上高亮） */
    var lastThread: String?
        get() = sp?.getString("last", null)?.ifEmpty { null }
        set(v) { sp?.edit()?.putString("last", v ?: "")?.apply() }

    // ---------- P1.3：每个会话手机上选的模型 / 推理强度（新会话用 key ""，建好后挪到新 ID） ----------
    private fun picks(): JSONObject = try { JSONObject(sp?.getString("picks", "{}") ?: "{}") } catch (_: Exception) { JSONObject() }

    fun pick(threadId: String?): CxPick {
        val o = picks().optJSONObject(threadId ?: "") ?: return CxPick()
        return CxPick(o.optString("model", ""), o.optString("effort", ""))
    }

    fun setPick(threadId: String?, p: CxPick) {
        val all = picks(); val k = threadId ?: ""
        all.remove(k)
        if (!p.isEmpty) all.put(k, JSONObject().put("model", p.model).put("effort", p.effort))
        // 最多记 100 个会话（JSONObject 的键没有顺序，多了就整个清掉旧的，只留这一个）
        val out = if (all.length() > 100) JSONObject().also { n -> all.optJSONObject(k)?.let { n.put(k, it) } } else all
        sp?.edit()?.putString("picks", out.toString())?.apply()
    }

    /** 新会话建好了：把「新会话」上选的模型挪给它 */
    fun movePick(toThread: String) { val p = pick(null); if (!p.isEmpty) { setPick(toThread, p); setPick(null, CxPick()) } }

    /** 新会话默认文件夹：最近用过的，没有就用最近一个会话的 */
    fun defaultCwd(): String = recentCwds.firstOrNull() ?: state.threads.firstOrNull { it.cwd.isNotBlank() }?.cwd ?: ""

    /** 新会话对话框里列出来的文件夹：最近用过的 + 会话里出现过的 */
    fun cwdChoices(): List<String> = (recentCwds + state.threads.map { it.cwd }).filter { it.isNotBlank() }.distinct().take(6)
}
