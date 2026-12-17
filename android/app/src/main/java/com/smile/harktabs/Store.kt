package com.smile.harktabs

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.TimeZone

const val START_URL = "https://hark.com"
val HARK_ORIGINS = setOf("https://hark.com", "https://*.hark.com")

fun isHarkHost(host: String?): Boolean {
    val h = host?.lowercase() ?: return false
    return h == "hark.com" || h.endsWith(".hark.com")
}

const val GH = "github"                       // GitHub 页面在页面表里的键，也是它的配置文件名
const val GH_START = "https://github.com/pulls"

fun isGithubHost(host: String?): Boolean {
    val h = host?.lowercase() ?: return false
    return h == "github.com" || h.endsWith(".github.com")
}

/** v0.5.0：GitHub 多账号，第 1 个沿用 "github"，之后是 "github-2"、"github-3"…（和桌面版一样） */
fun isGhId(id: String?) = id != null && (id == GH || Regex("^github-\\d+$").matches(id))
/** 不是 Hark 账号的网页（GitHub 各账号） */
fun isWebId(id: String?) = isGhId(id)

data class GhAcc(val id: String, var name: String)

/** 账号对应的 WebView 配置文件名（v0.1.0 起不变，改了会丢登录） */
fun profileName(id: String) = if (isWebId(id)) id else "acc-$id"

data class Account(
    val id: String, var name: String, var avatar: String = "",
    var flagged: Boolean = false, var note: String = "",
    /** 常驻：启动时加载、不占页面数量、不会被 LRU 挤掉（v0.3.0 新增，旧数据默认 false） */
    var pinned: Boolean = false,
    /** v0.5.3 分组（同电脑版 groupId）：空 = 未分组；旧数据默认空 */
    var groupId: String = "",
    /** v0.5.5 隐藏（不可用的账号收起来）：只在手机本机，电脑同步不会改它；备份里是可选字段 hidden，电脑版导入时忽略 */
    var hidden: Boolean = false
)

/** v0.5.3 侧边栏账号分组（同电脑版 cfg.groups）：只用于显示、排序和管理账号 */
data class Group(val id: String, var name: String, var collapsed: Boolean = false, var pinned: Boolean = false, var order: Int = 0)

val VALID_GID = Regex("^g[A-Za-z0-9_-]{1,40}$")

data class Quota(
    val dailyLimit: Double?, val dailyUsed: Double?, val dailyResetsAt: Any?,
    val poolLimit: Double?, val poolUsed: Double?, val poolResetsAt: Any?, val at: Long
) {
    /** 剩余比例 0..1，没有数据时为 null */
    fun dailyLeft(): Double? = left(dailyUsed, dailyLimit)
    fun poolLeft(): Double? = left(poolUsed, poolLimit)
    private fun left(u: Double?, l: Double?): Double? =
        if (u == null || l == null || l <= 0) null else (1 - u / l).coerceIn(0.0, 1.0)

    /** 剩余的绝对数量（token） */
    fun dailyLeftAbs(): Double? = if (dailyLimit == null || dailyLimit <= 0) null else maxOf(0.0, dailyLimit - (dailyUsed ?: 0.0))
    fun poolLeftAbs(): Double? = if (poolLimit == null || poolLimit <= 0) null else maxOf(0.0, poolLimit - (poolUsed ?: 0.0))
    /** 今天实际还能用多少：日剩余和池剩余取小；池未知时就是日剩余 */
    fun effective(): Double? {
        val d = dailyLeftAbs(); val p = poolLeftAbs()
        return when { d == null -> p; p == null -> d; else -> minOf(d, p) }
    }
    /** 实际可用占日额度的比例 0..1 */
    fun effRatio(): Double? {
        val e = effective() ?: return null
        val l = dailyLimit ?: return null
        return if (l <= 0) null else (e / l).coerceIn(0.0, 1.0)
    }
    fun poolExhausted() = poolLeftAbs()?.let { it <= 0.0 } ?: false
    fun dailyExhausted() = dailyLeftAbs()?.let { it <= 0.0 } ?: false
}

/** token 数格式化：2.7M / 850.0K / 120 */
fun fmtTok(v: Double?): String {
    if (v == null) return "—"
    val a = Math.abs(v)
    return when {
        a >= 1e6 -> String.format("%.1fM", v / 1e6)
        a >= 1e3 -> String.format("%.1fK", v / 1e3)
        else -> Math.round(v).toString()
    }
}

/**
 * 一个账号在界面上的额度状态：
 * primary   主行（百分比为主，如“今日可用 52%”）
 * secondary 副行（侧边栏用：“池剩 14% · 3分钟前”，不含 M 数量）
 * detail    额度总览用的次要绝对数量（“约 2.1M · 池剩 5.5M”）
 * bar       底栏小字
 */
class QuotaLook(val primary: String, val primaryColor: Int, val secondary: String, val bar: String, val barColor: Int,
                val detail: String = "")

fun quotaLook(a: Account, q: Quota?, p: Palette): QuotaLook {
    val ago = if (q == null) "" else fmtAgoShort(q.at)
    fun withAgo(s: String) = if (ago.isEmpty()) s else "$s · $ago"
    val sec = if (q == null) "" else {
        val pl = q.poolLeft()
        withAgo(if (pl == null) "池额度未知" else "池剩 ${pct(pl)}")
    }
    val detail = if (q == null) "" else {
        val parts = mutableListOf<String>()
        q.effective()?.let { parts.add("今日可用约 ${fmtTok(it)}") }
        q.poolLeftAbs()?.let { parts.add("池剩 ${fmtTok(it)}") }
        parts.joinToString(" · ")
    }
    if (a.flagged) {
        val t = if (a.note.isBlank()) "不可用" else "不可用 · ${a.note}"
        return QuotaLook(t, p.bad, sec, "✕", p.bad, detail)
    }
    if (q == null) return QuotaLook("还没读到额度", p.dim, "打开这个账号的页面后自动读取", "—", p.dim)
    if (q.poolExhausted()) {
        val r = q.poolResetsAt?.let { if (it == JSONObject.NULL) null else "池重置 ${fmtTime(it)}" } ?: "池剩 0%"
        return QuotaLook("池已用尽", p.bad, withAgo(r), "限额", p.bad, detail)
    }
    if (q.dailyExhausted()) {
        return QuotaLook("今日已用完 · ${fmtClock(q.dailyResetsAt)} 重置", p.bad, sec, "0%", p.bad, detail)
    }
    // 日额度未知时退回用池剩余比例
    val r = q.effRatio() ?: q.poolLeft()
    if (r == null) return QuotaLook("额度未知", p.dim, sec, "—", p.dim, detail)
    return QuotaLook("今日可用 ${pct(r)}", p.effLevel(r), sec, pct(r), p.effLevel(r), detail)
}

fun pct(v: Double?): String = if (v == null) "—" else "${Math.round(v * 100)}%"

private fun num(o: JSONObject, k: String): Double? =
    if (!o.has(k) || o.isNull(k)) null else o.opt(k).let { (it as? Number)?.toDouble() ?: it?.toString()?.toDoubleOrNull() }

/** 重置时间可能是 ISO 字符串、秒或毫秒，统一换成设备本地时间显示 */
fun fmtTime(v: Any?): String {
    if (v == null || v == JSONObject.NULL) return "—"
    val inst = toInstant(v) ?: return v.toString()
    return DateTimeFormatter.ofPattern("M月d日 HH:mm").withZone(ZoneId.systemDefault()).format(inst)
}
/** 24 小时内显示 HH:mm，更远显示 M月d日 HH:mm */
fun fmtClock(v: Any?): String {
    val inst = toInstant(v) ?: return if (v == null || v == JSONObject.NULL) "—" else v.toString()
    val pat = if (Math.abs(inst.toEpochMilli() - System.currentTimeMillis()) < 86_400_000L) "HH:mm" else "M月d日 HH:mm"
    return DateTimeFormatter.ofPattern(pat).withZone(ZoneId.systemDefault()).format(inst)
}

private fun toInstant(v: Any?): Instant? {
    if (v == null || v == JSONObject.NULL) return null
    val s = v.toString()
    return try {
        when {
            v is Number -> fmtTimeInstant(v.toDouble())
            s.toDoubleOrNull() != null -> fmtTimeInstant(s.toDouble())
            else -> try { Instant.parse(s) } catch (e: Exception) { OffsetDateTime.parse(s).toInstant() }
        }
    } catch (e: Exception) { null }
}

private fun fmtTimeInstant(d: Double) = if (d > 1e12) Instant.ofEpochMilli(d.toLong()) else Instant.ofEpochSecond(d.toLong())

/** 紧凑写法：3分钟前 / 2小时前 */
fun fmtAgoShort(at: Long): String = fmtAgo(at).replace(" ", "")

fun fmtAgo(at: Long): String {
    val m = (System.currentTimeMillis() - at) / 60000
    return when { m < 1 -> "刚刚"; m < 60 -> "${m} 分钟前"; m < 1440 -> "${m / 60} 小时前"; else -> "${m / 1440} 天前" }
}

object Store {
    private lateinit var sp: SharedPreferences
    /** 只留在本机、不进备份导出的数据（v0.4.0 新增）：后台保活开关、同步配对、诊断记录、界面偏好等 */
    private lateinit var local: SharedPreferences
    fun init(c: Context) {
        if (!::sp.isInitialized) sp = c.applicationContext.getSharedPreferences("harktabs", Context.MODE_PRIVATE)
        if (!::local.isInitialized) local = c.applicationContext.getSharedPreferences("harktabs_local", Context.MODE_PRIVATE)
    }

    var accounts: MutableList<Account> = mutableListOf()
        private set

    fun load(c: Context) {
        init(c)
        val arr = JSONArray(sp.getString("accounts", "[]"))
        accounts = (0 until arr.length()).map { arr.getJSONObject(it) }
            .map {
                Account(it.getString("id"), it.optString("name", "账号"), it.optString("avatar", ""),
                    it.optBoolean("flag", false), it.optString("note", ""), it.optBoolean("pin", false), it.optString("groupId", ""), it.optBoolean("hidden", false))
            }.toMutableList()
        if (accounts.isEmpty()) { accounts.add(Account(newId(), "账号1")); saveAccounts() }
        loadGroups()
        loadGh()
        cleanupUpdater(c)
    }

    /** v0.5.5：应用内更新已移除。清掉本机存的 GitHub 更新令牌、上次检查时间和下载过的安装包（每次启动检查一下，已清过就什么都不做） */
    private fun cleanupUpdater(c: Context) {
        if (local.contains("ghToken") || local.contains("updCheckAt")) local.edit().remove("ghToken").remove("updCheckAt").apply()
        try { File(c.cacheDir, "updates").takeIf { it.exists() }?.deleteRecursively() } catch (_: Exception) {}
    }

    fun saveAccounts() {
        val arr = JSONArray()
        accounts.forEach {
            arr.put(JSONObject().put("id", it.id).put("name", it.name).put("avatar", it.avatar).put("flag", it.flagged).put("note", it.note).put("pin", it.pinned).put("groupId", it.groupId).put("hidden", it.hidden))
        }
        sp.edit().putString("accounts", arr.toString()).apply()
    }

    // ---- v0.5.3：账号分组（规则同电脑版 account-groups.js） ----
    var groups: MutableList<Group> = mutableListOf()
        private set

    private fun loadGroups() {
        val arr = try { JSONArray(sp.getString("groups", "[]")) } catch (_: Exception) { JSONArray() }
        groups = parseGroups(arr).toMutableList()
        if (normalizeGroups()) saveAccounts()
    }

    /** 读备份 / 同步里的 groups 数组：不合法的 id 丢掉，同 id 只留第一个 */
    fun parseGroups(arr: JSONArray?): List<Group> {
        if (arr == null) return emptyList()
        val seen = HashSet<String>()
        val out = ArrayList<Pair<Group, Double>>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id")
            if (!VALID_GID.matches(id) || !seen.add(id)) continue
            val ord = o.optDouble("order", i.toDouble()).let { if (it.isNaN() || it.isInfinite()) i.toDouble() else it }
            out.add(Group(id, o.optString("name").trim().take(20).ifEmpty { "分组" }, o.optBoolean("collapsed", false), o.optBoolean("pinned", false)) to ord)
        }
        // 先按原 order 排（置顶在前），再重新编号 0..n-1
        return out.sortedWith(compareBy<Pair<Group, Double>>({ if (it.first.pinned) 0 else 1 }, { it.second })).mapIndexed { i, p -> p.first.also { it.order = i } }
    }

    fun saveGroups() {
        val arr = JSONArray()
        groups.forEach { arr.put(groupJson(it)) }
        sp.edit().putString("groups", arr.toString()).apply()
    }

    fun groupJson(g: Group): JSONObject = JSONObject().put("id", g.id).put("name", g.name).put("collapsed", g.collapsed).put("pinned", g.pinned).put("order", g.order)

    fun groupOf(id: String?): Group? = if (id.isNullOrEmpty()) null else groups.firstOrNull { it.id == id }

    /**
     * 分组按（置顶在前、order）排好并重新编号；账号上不存在的组清掉；
     * 账号列表按侧边栏显示顺序排（置顶的组 → 其他组 → 未分组），组内保持原顺序。返回账号是否有变化
     */
    fun normalizeGroups(): Boolean {
        groups = groups.sortedWith(compareBy<Group>({ if (it.pinned) 0 else 1 }, { it.order })).toMutableList()
        groups.forEachIndexed { i, g -> g.order = i }
        val rank = HashMap<String, Int>(); groups.forEachIndexed { i, g -> rank[g.id] = i }
        var changed = false
        for (a in accounts) if (a.groupId.isNotEmpty() && !rank.containsKey(a.groupId)) { a.groupId = ""; changed = true }
        val sorted = accounts.withIndex().sortedWith(compareBy({ rank[it.value.groupId] ?: groups.size }, { it.index })).map { it.value }
        if (sorted != accounts.toList()) { accounts.clear(); accounts.addAll(sorted); changed = true }
        saveGroups()
        return changed
    }

    /** 分组改动后统一调用：整理顺序并保存 */
    fun commitGroups() { normalizeGroups(); saveAccounts() }

    fun newGroupId(): String {
        var id: String
        do { id = "g" + java.lang.Long.toString(System.currentTimeMillis(), 36) + (100..999).random() } while (groupOf(id) != null)
        return id
    }

    fun createGroup(name: String): Group {
        var n = groups.size + 1; while (groups.any { it.name == "新分组 $n" }) n++
        val g = Group(newGroupId(), name.trim().take(20).ifEmpty { "新分组 $n" }, false, false, (groups.filter { !it.pinned }.maxOfOrNull { it.order } ?: -1) + 1)
        groups.add(g); commitGroups(); return g
    }

    fun deleteGroup(id: String) {
        for (a in accounts) if (a.groupId == id) a.groupId = ""
        groups.removeAll { it.id == id }; commitGroups()
    }

    /** 在同一类（置顶 / 不置顶）里上移(-1) / 下移(+1) */
    fun moveGroup(id: String, d: Int) {
        val list = groups.sortedWith(compareBy<Group>({ if (it.pinned) 0 else 1 }, { it.order }))
        val i = list.indexOfFirst { it.id == id }; val j = i + d
        if (i < 0 || j < 0 || j >= list.size || list[i].pinned != list[j].pinned) return
        val t = list[i].order; list[i].order = list[j].order; list[j].order = t
        commitGroups()
    }

    fun setPinned(id: String, on: Boolean) {
        val g = groupOf(id) ?: return
        g.pinned = on
        if (!on) g.order = (groups.maxOfOrNull { it.order } ?: -1) + 1
        commitGroups()
    }

    /** 备份 / 同步里的分组：同 id 更新，没有的加上；replace = 换成备份里的（顺序也用备份的）。keepCollapsed = 保留本机的折叠状态 */
    fun importGroups(arr: JSONArray?, replace: Boolean, keepCollapsed: Boolean = false) {
        val inc = parseGroups(arr)
        val old = groups.associateBy { it.id }
        if (replace) groups = mutableListOf()
        val base = groups.size
        inc.forEachIndexed { i, g ->
            val mine = groups.firstOrNull { it.id == g.id }
            val o = mine ?: Group(g.id, g.name, g.collapsed, g.pinned, base + i).also { groups.add(it) }
            o.name = g.name; o.pinned = g.pinned
            o.collapsed = if (keepCollapsed) old[g.id]?.collapsed ?: g.collapsed else g.collapsed
            if (replace) o.order = g.order
        }
    }

    // ---- v0.5.3：电脑同步配对（只在本机，不进备份导出） ----
    var syncLan: String get() = local.getString("syncLan", "") ?: ""; set(v) = local.edit().putString("syncLan", v).apply()
    var syncRemote: String get() = local.getString("syncRemote", "") ?: ""; set(v) = local.edit().putString("syncRemote", v).apply()
    /**
     * 配对密钥：用 Android Keystore 加密后存（syncKeyEnc，见 KeyVault）；旧版本存的明文 syncKey 第一次读到时自动改成加密保存。
     * Keystore 不能用的少数机型退回明文（和以前一样，只在本应用的私有目录）。解密结果只缓存在内存里。
     */
    @Volatile private var keyCache: String? = null
    var syncKey: String
        get() {
            keyCache?.let { return it }
            val enc = local.getString("syncKeyEnc", "") ?: ""
            val plain = local.getString("syncKey", "") ?: ""
            val v = when {
                enc.isNotEmpty() -> KeyVault.open(enc) ?: plain
                plain.isNotEmpty() -> { KeyVault.seal(plain)?.let { local.edit().putString("syncKeyEnc", it).remove("syncKey").apply() }; plain }
                else -> ""
            }
            keyCache = v; return v
        }
        set(v) {
            keyCache = v
            val enc = if (v.isEmpty()) null else KeyVault.seal(v)
            local.edit().apply { if (enc != null) putString("syncKeyEnc", enc).remove("syncKey") else putString("syncKey", v).remove("syncKeyEnc") }.apply()
        }
    /** 电脑后来告诉我们的其他局域网地址（换了 IP / 多块网卡时用），逗号分隔 */
    var syncLanAlt: List<String>
        get() = (local.getString("syncLanAlt", "") ?: "").split(",").map { it.trim() }.filter { it.isNotEmpty() }
        set(v) = local.edit().putString("syncLanAlt", v.joinToString(",")).apply()
    var syncAt: Long get() = local.getLong("syncAt", 0L); set(v) = local.edit().putLong("syncAt", v).apply()
    var syncMsg: String get() = local.getString("syncMsg", "") ?: ""; set(v) = local.edit().putString("syncMsg", v).apply()
    fun paired() = syncKey.isNotEmpty() && (syncLan.isNotEmpty() || syncRemote.isNotEmpty())
    fun unpair() {
        keyCache = null
        local.edit().remove("syncLan").remove("syncRemote").remove("syncKey").remove("syncKeyEnc").remove("syncLanAlt").remove("syncAt").remove("syncMsg").remove("syncMap").remove("syncLogins").apply()
        KeyVault.clear()
    }
    /** 手机账号 ID → 电脑账号 ID（两边 ID 不一样时记下来，下次同步直接对上） */
    var syncMap: Map<String, String>
        get() = try { val o = JSONObject(local.getString("syncMap", "{}") ?: "{}"); o.keys().asSequence().associateWith { o.optString(it) }.filterValues { it.isNotEmpty() } } catch (_: Exception) { emptyMap() }
        set(v) { val o = JSONObject(); v.forEach { (k, x) -> o.put(k, x) }; local.edit().putString("syncMap", o.toString()).apply() }
    /** 同步登录状态（手机这边的开关，默认关；电脑那边也要打开才会发） */
    var syncLogins: Boolean get() = local.getBoolean("syncLogins", false); set(v) = local.edit().putBoolean("syncLogins", v).apply()

    fun newId() = "a" + java.lang.Long.toString(System.currentTimeMillis(), 36)

    var current: String
        get() = sp.getString("current", "") ?: ""
        set(v) = sp.edit().putString("current", v).apply()

    // ---- 设置 ----
    var theme: String get() = sp.getString("theme", "violet")!!; set(v) = sp.edit().putString("theme", v).apply()
    var rotate: String get() = sp.getString("rotate", "off")!!; set(v) = sp.edit().putString("rotate", v).apply()
    var font: String get() = sp.getString("font", "wenkai")!!; set(v) = sp.edit().putString("font", v).apply()
    /** ✦ 特效风格的壁纸 / 彩字（和电脑端「主题特效」里的开关同名同义） */
    var fxWall: Boolean get() = sp.getBoolean("fxWall", true); set(v) = sp.edit().putBoolean("fxWall", v).apply()
    /** ★ 高级主题的动态壁纸（Hark 页面里的画布动画；页面不在前台时暂停）。关掉就是静态壁纸 */
    var fxLive: Boolean get() = sp.getBoolean("fxLive", true); set(v) = sp.edit().putBoolean("fxLive", v).apply()
    var fxText: Boolean get() = sp.getBoolean("fxText", true); set(v) = sp.edit().putBoolean("fxText", v).apply()
    var maxAlive: Int get() = sp.getInt("maxAlive", 2); set(v) = sp.edit().putInt("maxAlive", v).apply()
    var idleMin: Int get() = sp.getInt("idleMin", 15); set(v) = sp.edit().putInt("idleMin", v).apply()
    /** 常驻账号闲置多久后休眠（分钟），0 = 从不 */
    var pinIdleMin: Int get() = sp.getInt("pinIdleMin", 0); set(v) = sp.edit().putInt("pinIdleMin", v).apply()
    var textZoom: Int get() = sp.getInt("textZoom", 100); set(v) = sp.edit().putInt("textZoom", v).apply()
    var lite: Boolean get() = sp.getBoolean("lite", true); set(v) = sp.edit().putBoolean("lite", v).apply()
    var skin: Boolean get() = sp.getBoolean("skin", false); set(v) = sp.edit().putBoolean("skin", v).apply()
    /** v0.4.2：进行中（转圈）检测开关，默认开 */
    var runDetect: Boolean get() = sp.getBoolean("runDetect", true); set(v) = sp.edit().putBoolean("runDetect", v).apply()

    /** v0.5.2：上次提示过的剪贴板链接（只存哈希，不存链接本身——里面有令牌） */
    var lastClipHash: String get() = sp.getString("lastClipHash", "") ?: ""; set(v) = sp.edit().putString("lastClipHash", v).apply()

    /** v0.5.1：ChatGPT 页面已移除；第一次启动时返回 true（之后删旧配置文件），顺便清掉旧开关 */
    fun takeChatCleanup(): Boolean {
        if (sp.getBoolean("chatCleaned", false)) return false
        sp.edit().putBoolean("chatCleaned", true).remove("showChat").remove("chatDesktop").apply()
        return true
    }

    // ---- v0.5.0：GitHub 多账号（只存名字和顺序；登录在各自的配置文件里） ----
    var ghAccounts: MutableList<GhAcc> = mutableListOf()
        private set
    fun loadGh() {
        val arr = try { JSONArray(sp.getString("ghAccounts", "[]")) } catch (_: Exception) { JSONArray() }
        ghAccounts = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
            .filter { isGhId(it.optString("id")) }.map { GhAcc(it.getString("id"), it.optString("name", "GitHub")) }
            .distinctBy { it.id }.toMutableList()
        if (ghAccounts.isEmpty()) ghAccounts.add(GhAcc(GH, "GitHub 1"))
    }
    fun saveGh() {
        val arr = JSONArray(); ghAccounts.forEach { arr.put(JSONObject().put("id", it.id).put("name", it.name)) }
        sp.edit().putString("ghAccounts", arr.toString()).apply()
    }
    var ghCurrent: String get() = sp.getString("ghCurrent", GH) ?: GH; set(v) = sp.edit().putString("ghCurrent", v).apply()
    fun ghActive(): String = (ghAccounts.firstOrNull { it.id == ghCurrent } ?: ghAccounts.first()).id
    fun ghName(id: String) = ghAccounts.firstOrNull { it.id == id }?.name ?: "GitHub"
    fun newGhId(): String { var n = 2; while (ghAccounts.any { it.id == "github-$n" }) n++; return "github-$n" }
    /** 备份里的 GitHub 账号：同 id 改名，没有的加上，按备份顺序排；本机多出来的不删（同桌面版） */
    fun importGh(list: JSONArray) {
        val order = ArrayList<String>()
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            val id = o.optString("id"); if (!isGhId(id) || id in order) continue
            val g = ghAccounts.firstOrNull { it.id == id } ?: GhAcc(id, "GitHub").also { ghAccounts.add(it) }
            o.optString("name").trim().takeIf { it.isNotEmpty() }?.let { g.name = it.take(30) }
            order.add(id)
        }
        ghAccounts = (order.mapNotNull { id -> ghAccounts.firstOrNull { it.id == id } } + ghAccounts.filter { it.id !in order }).toMutableList()
        saveGh()
    }

    // ---- 额度 ----
    fun quota(id: String): Quota? {
        val s = sp.getString("q_$id", null) ?: return null
        return try {
            val o = JSONObject(s)
            Quota(num(o, "dailyLimit"), num(o, "dailyUsed"), o.opt("dailyResetsAt"),
                num(o, "poolLimit"), num(o, "poolUsed"), o.opt("poolResetsAt"), o.optLong("at"))
        } catch (e: Exception) { null }
    }

    fun saveQuota(id: String, json: String): Boolean = try {
        val m = JSONObject(json)
        val o = JSONObject()
        for (k in listOf("dailyLimit", "dailyUsed", "dailyResetsAt", "poolLimit", "poolUsed", "poolResetsAt")) o.put(k, m.opt(k) ?: JSONObject.NULL)
        o.put("at", System.currentTimeMillis())
        sp.edit().putString("q_$id", o.toString()).apply(); true
    } catch (e: Exception) { false }

    fun removeAccountData(id: String) { sp.edit().remove("q_$id").apply(); clearUnread(id); setInputSeen(id, 0) }

    // ---- 保活（本机专用，不导出） ----
    var keepAlive: Boolean get() = local.getBoolean("keepAlive", false); set(v) = local.edit().putBoolean("keepAlive", v).apply()

    // ---- v0.5.5 本机界面偏好（不导出、不随电脑同步） ----
    /** 侧边栏和底栏里显示已隐藏的账号（默认关） */
    var showHidden: Boolean get() = local.getBoolean("showHidden", false); set(v) = local.edit().putBoolean("showHidden", v).apply()
    /** 标记为不可用的账号自动当作隐藏（默认开；只是显示规则，不改 Account.hidden，取消标记后自动显示） */
    var autoHideFlagged: Boolean get() = local.getBoolean("autoHideFlagged", true); set(v) = local.edit().putBoolean("autoHideFlagged", v).apply()
    /** 这个账号现在算不算隐藏（手动隐藏，或自动隐藏的不可用账号） */
    fun isHidden(a: Account) = Switcher.isHidden(a, autoHideFlagged)
    /** 底栏右下角 GitHub 按钮（默认关；关着时不占宽度。开关在 侧边栏 ⋯ 和 设置 → 常规） */
    var showGhButton: Boolean get() = local.getBoolean("showGhButton", false); set(v) = local.edit().putBoolean("showGhButton", v).apply()
    /** 底栏右下角「远控」按钮（默认关；在 GitHub 按钮左边，点开远控页，停在上次的页签） */
    var showRemoteButton: Boolean get() = local.getBoolean("showRemoteButton", false); set(v) = local.edit().putBoolean("showRemoteButton", v).apply()
    /** 调试模式：打开后设置里多一个「调试」页（状态检测日志、接口记录等），默认关 */
    var debugMode: Boolean get() = local.getBoolean("debugMode", false); set(v) = local.edit().putBoolean("debugMode", v).apply()

    // ---- 未读任务状态（v0.4.0 新增键 "unread"：{账号id: 1 绿完成 / 2 橙待输入 / 3 红异常}） ----
    private fun unreadMap(): JSONObject = try { JSONObject(sp.getString("unread", "{}") ?: "{}") } catch (_: Exception) { JSONObject() }
    fun unread(id: String): Int = unreadMap().optInt(id, 0)
    /** 优先级（v0.4.1）：待输入 > 异常 > 完成。存的数值不变（1 绿 / 2 橙 / 3 红），只是比较时换算 */
    private fun rank(lv: Int) = when (lv) { TaskNotify.LV_INPUT -> 3; TaskNotify.LV_ERROR -> 2; TaskNotify.LV_DONE -> 1; else -> 0 }
    /** 记下一条未读；已有更高优先级的保持不变 */
    fun raiseUnread(id: String, lv: Int) {
        val m = unreadMap()
        if (rank(lv) > rank(m.optInt(id, 0))) { m.put(id, lv); sp.edit().putString("unread", m.toString()).apply() }
    }

    // ---- v0.4.1 本机专用：状态检测日志、各账号上次看到的“需要输入”数量（避免每次打开重复提醒） ----
    /** v0.4.3 接口记录（诊断）：开关和记录都只在本机，不进备份导出；默认关 */
    var netLog: Boolean get() = local.getBoolean("netLog", false); set(v) = local.edit().putBoolean("netLog", v).apply()
    var netLogRaw: String get() = local.getString("netLogData", "") ?: ""; set(v) = local.edit().putString("netLogData", v).apply()
    var statusLogRaw: String get() = local.getString("statusLog", "") ?: ""; set(v) = local.edit().putString("statusLog", v).apply()
    private fun inputMap(): JSONObject = try { JSONObject(local.getString("inputN", "{}") ?: "{}") } catch (_: Exception) { JSONObject() }
    fun inputSeen(id: String): Int = inputMap().optInt(id, 0)
    fun setInputSeen(id: String, n: Int) {
        val m = inputMap()
        if (m.optInt(id, 0) == n && (n != 0 || !m.has(id))) return
        if (n == 0) m.remove(id) else m.put(id, n)
        local.edit().putString("inputN", m.toString()).apply()
    }
    fun clearUnread(id: String): Boolean {
        val m = unreadMap()
        if (!m.has(id)) return false
        m.remove(id); sp.edit().putString("unread", m.toString()).apply(); return true
    }

    fun quotaRaw(id: String): String? = sp.getString("q_$id", null)
    fun putQuotaRaw(id: String, s: String) { sp.edit().putString("q_$id", s).apply() }

    /** 导入“替换”后要清掉的配置文件（交给主界面在安全时机删除） */
    var pendingDelete: Set<String>
        get() = sp.getStringSet("pendingDelete", emptySet()) ?: emptySet()
        set(v) = sp.edit().putStringSet("pendingDelete", HashSet(v)).apply()

    /** 设置项导出/导入 */
    fun settingsJson(): JSONObject = JSONObject().put("theme", theme).put("rotate", rotate).put("font", font)
        .put("maxAlive", maxAlive).put("idleMin", idleMin).put("pinIdleMin", pinIdleMin).put("textZoom", textZoom).put("lite", lite).put("skin", skin).put("runDetect", runDetect)

    fun applySettings(o: JSONObject) {
        o.optString("theme").takeIf { THEMES.containsKey(it) }?.let { theme = it }
        o.optString("rotate").takeIf { it in setOf("off", "dark", "light", "all") }?.let { rotate = it }
        o.optString("font").takeIf { it in setOf("wenkai", "system") }?.let { font = it }
        if (o.has("maxAlive")) maxAlive = o.optInt("maxAlive", maxAlive).coerceIn(1, 12)
        if (o.has("idleMin")) idleMin = o.optInt("idleMin", idleMin).coerceIn(0, 600)
        if (o.has("pinIdleMin")) pinIdleMin = o.optInt("pinIdleMin", pinIdleMin).coerceIn(0, 1440)
        if (o.has("textZoom")) textZoom = o.optInt("textZoom", textZoom).coerceIn(50, 200)
        if (o.has("lite")) lite = o.optBoolean("lite", lite)
        if (o.has("skin")) skin = o.optBoolean("skin", skin)
        if (o.has("runDetect")) runDetect = o.optBoolean("runDetect", runDetect)
    }

    /** v0.5.0 图标角标数：有“待输入”的账号数优先，否则“完成”的账号数 */
    fun badgeCount(): Int {
        val m = unreadMap()
        val ids = accounts.map { it.id }.toSet()
        val input = ids.count { m.optInt(it, 0) == TaskNotify.LV_INPUT || LiveStatus.live[it] == TaskNotify.LV_INPUT || PhoneApprovals.hasFor(it) }
        return if (input > 0) input else ids.count { m.optInt(it, 0) == TaskNotify.LV_DONE }
    }
}

// ---------------- 配色（移植自桌面版 themes.js） ----------------
data class Base(val name: String, val dark: Boolean, val bg: String, val side: String, val card: String, val acc: String, val txt: String, val fx: String = "")

val THEMES = linkedMapOf(
    "violet" to Base("夜幕紫", true, "#11131a", "#0d0f15", "#161922", "#8b7cff", "#e8e9f0"),
    "ocean" to Base("深海蓝", true, "#0c1328", "#08101f", "#111a33", "#5aa2ff", "#e4ecff"),
    "forest" to Base("森林墨绿", true, "#0f1613", "#0b110e", "#141d19", "#4fc38a", "#e3efe8"),
    "mocha" to Base("摩卡咖啡", true, "#17120f", "#120e0b", "#1e1814", "#e0975a", "#f1e7de"),
    "sakuraN" to Base("樱之夜", true, "#171017", "#120c12", "#1f1520", "#ff7eb6", "#f6e7f0"),
    "graphite" to Base("石墨灰", true, "#141414", "#0e0e0e", "#1b1b1b", "#7aa2ff", "#e9e9e9"),
    "cream" to Base("暖米白", false, "#faf9f5", "#f0eee6", "#ffffff", "#7b68ee", "#2b2a27"),
    "mint" to Base("薄荷", false, "#f4f9f6", "#e7f1ec", "#ffffff", "#2f9e74", "#1f2b26"),
    "sakura" to Base("樱花", false, "#fdf6f8", "#f6e8ee", "#ffffff", "#e05a92", "#33242b"),
    "sky" to Base("晴空", false, "#f3f8fd", "#e4eef8", "#ffffff", "#2f7fd8", "#1c2a3a"),
    "milktea" to Base("奶茶", false, "#f8f3ec", "#efe6da", "#fffdf9", "#b07842", "#3a2c20"),
    "lavender" to Base("薰衣草", false, "#f7f5fc", "#ece8f7", "#ffffff", "#8a63d2", "#2a2340"),
    "paper" to Base("宣纸", false, "#f7f5ef", "#ece8dc", "#fcfbf7", "#b5493a", "#2a2724"),
    "peach" to Base("蜜桃", false, "#fff6f2", "#fbe8e0", "#ffffff", "#d9653f", "#3a2621"),
    "celadon" to Base("青瓷", false, "#f2f7f6", "#e2eeec", "#ffffff", "#3b8f87", "#1f2e2c"),
    // 和桌面版一样：每个风格都有昼、夜两版
    "cloud" to Base("云灰", false, "#f5f5f4", "#eaeae8", "#ffffff", "#4f7be0", "#222222"),
    "creamN" to Base("暖米白·夜", true, "#1e1d1a", "#181714", "#262521", "#9a8af2", "#efebe3"),
    "celadonN" to Base("青瓷·夜", true, "#0f1817", "#0b1312", "#14201f", "#56b3a9", "#e2efed"),
    "paperN" to Base("宣纸·夜", true, "#171512", "#12100e", "#1e1b17", "#d8705f", "#efe9dd"),
    "peachN" to Base("蜜桃·夜", true, "#1a1311", "#140e0c", "#221916", "#f08a62", "#f6e8e2"),
    // 特效风格（星尘、魔女手账在设置页带壁纸）
    "auroraD" to Base("极光·昼", false, "#eef4f6", "#e3edf1", "#ffffff", "#11a07a", "#1b2a33", "aurora"),
    "auroraN" to Base("极光·夜", true, "#07101a", "#050b13", "#0e1a26", "#3fe6a6", "#e2f4ee", "aurora"),
    "glassD" to Base("液态玻璃·昼", false, "#eef1fb", "#e3e8f7", "#ffffff", "#4b7bff", "#1d2233", "glass"),
    "glassN" to Base("液态玻璃·夜", true, "#10131f", "#0c0f19", "#171b2a", "#7aa0ff", "#e8ecf7", "glass"),
    "witchD" to Base("魔女手账·昼", false, "#f3e7cf", "#efe0c2", "#fbf3e2", "#7a3b2e", "#3b2a1c", "witch"),
    "witchN" to Base("魔女手账·夜", true, "#211912", "#1a130d", "#2b2118", "#e0a95a", "#f0e2c6", "witch"),
    "starD" to Base("星尘·昼", false, "#f8eefa", "#f3e6f6", "#ffffff", "#b4689f", "#2e2440", "star"),
    "starN" to Base("星尘·夜", true, "#0a0f24", "#070b1b", "#141b3a", "#9fb4ff", "#e6e9ff", "star"),
    "meteorN" to Base("流星雨·夜", true, "#0b0d24", "#080a1c", "#131736", "#a9b8ff", "#e8ecff", "meteor"),
    "rainN" to Base("雨夜都市·夜", true, "#080b1a", "#060814", "#111528", "#ff6fc8", "#e9ecff", "rain"),
    "neonD" to Base("霓虹·昼", false, "#f7f7fb", "#ffffff", "#ffffff", "#ff2e93", "#1b1730", "neon"),
    "neonN" to Base("霓虹·夜", true, "#08070f", "#06050c", "#100e1c", "#ff3ea5", "#e9e6ff", "neon"),
    "fubukiD" to Base("樱吹雪·昼", false, "#fbf5ec", "#f4eadb", "#fffbf5", "#d6487e", "#3a2730", "fubuki"),
    "fubukiN" to Base("樱吹雪·夜", true, "#11142d", "#0c0f24", "#191c3b", "#ff8fb8", "#f4e9f1", "fubuki"),
    "abyssD" to Base("深海·昼", false, "#eaf8f2", "#dcf2ea", "#fffdf8", "#e0603a", "#14343a", "abyss"),
    "abyssN" to Base("深海·夜", true, "#04121c", "#030d15", "#0a1e2c", "#4ff0e0", "#dff6f7", "abyss"),
    "pixelD" to Base("像素·昼", false, "#e4f1df", "#d6e9cc", "#f7fbf2", "#3d7a2c", "#1f3318", "pixel"),
    "pixelN" to Base("像素·夜", true, "#10172a", "#0c1222", "#18213a", "#ffc861", "#eaf0fc", "pixel"),
)

/** ✦ 风格的壁纸（设置页、侧边栏、风格缩略图）：按目标宽高裁剪、半分辨率画一次并缓存。不是 ✦ 风格返回 null */
private val wallCache = android.util.LruCache<String, android.graphics.Bitmap>(4)
fun fxWallpaper(c: Context, p: Palette, w: Int, h: Int): android.graphics.drawable.Drawable? {
    val fx = p.b.fx
    if (fx.isEmpty() || w <= 0 || h <= 0) return null
    return try {
        val hw = maxOf(1, w / 2); val hh = maxOf(1, h / 2)
        val key = "$fx-${p.dark}-$hw-$hh"
        val bmp = wallCache.get(key) ?: CodexFx.drawWall(c, fx, p.dark, p.bg, hw, hh).also { wallCache.put(key, it) }
        android.graphics.drawable.BitmapDrawable(c.resources, bmp).apply { isFilterBitmap = true }
    } catch (e: Throwable) { null }
}

fun mix(a: String, b: String, t: Double): String {
    val x = Color.parseColor(a); val y = Color.parseColor(b)
    fun m(p: Int, q: Int) = Math.round(p + (q - p) * t).toInt()
    return String.format("#%02x%02x%02x", m(Color.red(x), Color.red(y)), m(Color.green(x), Color.green(y)), m(Color.blue(x), Color.blue(y)))
}

class Palette(val id: String) {
    val b = THEMES[id] ?: THEMES["violet"]!!
    val dark = b.dark
    val name = b.name
    val bgS = b.bg
    val scrollS = mix(b.card, b.txt, 0.16)
    private fun c(s: String) = Color.parseColor(s)
    val bg = c(b.bg); val side = c(b.side); val card = c(b.card); val acc = c(b.acc); val txt = c(b.txt)
    val title = c(if (dark) mix(b.side, "#000000", 0.45) else mix(b.side, b.txt, 0.13))
    val hover = c(mix(b.card, b.txt, if (dark) 0.06 else 0.04))
    val active = c(mix(b.card, b.acc, if (dark) 0.16 else 0.12))
    val line = c(mix(b.card, b.txt, if (dark) 0.09 else 0.1))
    val sub = c(mix(b.txt, b.bg, 0.42))
    val dim = c(mix(b.txt, b.bg, 0.62))
    val avfrom = c(mix(b.acc, b.bg, if (dark) 0.55 else 0.72))
    val avto = c(mix(b.acc, if (dark) "#2a3a66" else "#c8d8ff", 0.6))
    val avtxt = c(if (dark) mix(b.acc, "#ffffff", 0.6) else mix(b.acc, "#000000", 0.35))
    val acctxt = c(if (dark) mix(b.acc, "#ffffff", 0.45) else mix(b.acc, "#000000", 0.2))
    val ok = c(if (dark) "#3fd68a" else "#1fa866")
    val warn = c(if (dark) "#f0a43a" else "#d48a1a")
    val bad = c(if (dark) "#ef5a5a" else "#d94a4a")
    fun level(v: Double?) = when { v == null -> dim; v > 0.5 -> ok; v > 0.2 -> warn; else -> bad }
    /** 实际可用比例的颜色：>50% 绿，15–50% 橙，<15% 红 */
    fun effLevel(v: Double?) = when { v == null -> dim; v > 0.5 -> ok; v >= 0.15 -> warn; else -> bad }
}

/** 当前生效的配色：考虑每日轮换（按设备本地时间零点换） */
fun currentPalette(): Palette {
    val r = Store.rotate
    if (r != "off") {
        val ids = THEMES.keys.filter { r == "all" || (if (r == "light") !THEMES[it]!!.dark else THEMES[it]!!.dark) }
        val now = System.currentTimeMillis()
        val day = (now + TimeZone.getDefault().getOffset(now)) / 86_400_000L
        return Palette(ids[(day % ids.size).toInt()])
    }
    return Palette(if (THEMES.containsKey(Store.theme)) Store.theme else "violet")
}

// ---------------- 字体与小工具 ----------------
object Fonts {
    private var wenkai: Typeface? = null
    fun ui(c: Context): Typeface {
        if (Store.font != "wenkai") return Typeface.DEFAULT
        if (wenkai == null) wenkai = try { Typeface.createFromAsset(c.assets, "fonts/wenkai.ttf") } catch (e: Exception) { Typeface.DEFAULT }
        return wenkai!!
    }
}

fun Context.dp(v: Number): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

fun Context.label(text: String, sp: Float = 15f, color: Int = Color.WHITE, bold: Boolean = false): TextView = TextView(this).apply {
    this.text = text; textSize = sp; setTextColor(color)
    typeface = Typeface.create(Fonts.ui(this@label), if (bold) Typeface.BOLD else Typeface.NORMAL)
    gravity = Gravity.CENTER_VERTICAL
}

fun roundRect(color: Int, radius: Float, stroke: Int = 0, strokeColor: Int = 0) = GradientDrawable().apply {
    setColor(color); cornerRadius = radius; if (stroke > 0) setStroke(stroke, strokeColor)
}

/** 边到边显示：状态栏/导航栏区域涂成配色，内容按系统栏留白（含输入法） */
fun Activity.edgeToEdge(root: View, p: Palette, onIme: ((Boolean) -> Unit)? = null) {
    WindowCompat.setDecorFitsSystemWindows(window, false)
    @Suppress("DEPRECATION")
    if (android.os.Build.VERSION.SDK_INT < 35) { window.statusBarColor = p.side; window.navigationBarColor = p.side }
    window.decorView.setBackgroundColor(p.side)
    root.setBackgroundColor(p.side)
    WindowCompat.getInsetsController(window, root).apply {
        isAppearanceLightStatusBars = !p.dark; isAppearanceLightNavigationBars = !p.dark
    }
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, ins ->
        val sys = ins.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val ime = ins.getInsets(WindowInsetsCompat.Type.ime())
        val imeOn = ins.isVisible(WindowInsetsCompat.Type.ime())
        v.setPadding(sys.left, sys.top, sys.right, maxOf(sys.bottom, ime.bottom))
        onIme?.invoke(imeOn)
        WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(root)
}

/** ★ 高级主题（动态壁纸）：设置里单独一栏、金色描边（和电脑端 STYLES 的 tier: 'premium' 一致） */
val PREMIUM_FX = setOf("meteor", "rain")
