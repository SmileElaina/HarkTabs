package com.smile.harktabs

import android.Manifest
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.widget.EditText
import android.widget.FrameLayout
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

/** 设置、额度总览共用的页面骨架：顶栏 + 可滚动内容 */
abstract class PageActivity : AppCompatActivity() {
    protected lateinit var pal: Palette
    protected lateinit var body: LinearLayout
    abstract val pageTitle: String
    abstract fun fill()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Store.load(this)
        render()
    }

    protected fun render() {
        pal = currentPalette()
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; background = UiFx.bar(this@PageActivity, pal).also { if (it is android.graphics.drawable.LayerDrawable) it.setLayerGravity(1, Gravity.BOTTOM or Gravity.FILL_HORIZONTAL) } }
        top.addView(label("‹", 28f, pal.sub).apply { gravity = Gravity.CENTER; setOnClickListener { finish() } }, LinearLayout.LayoutParams(dp(52), -1))
        top.addView(label(pageTitle, 18f, pal.txt, true).apply { gravity = Gravity.CENTER_VERTICAL; UiFx.shade(this, pal) }, LinearLayout.LayoutParams(0, -1, 1f))
        root.addView(top, LinearLayout.LayoutParams(-1, dp(52)))
        body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(14), dp(8), dp(14), dp(24)) }
        val sv = ScrollView(this).apply { setBackgroundColor(pal.bg); addView(body) }
        val dm = resources.displayMetrics
        if (UiFx.wallOn(pal)) fxWallpaper(this, pal, dm.widthPixels, dm.heightPixels)?.let { sv.background = it } // ✦ 风格：设置页铺壁纸
        root.addView(sv, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        edgeToEdge(root, pal)
        fill()
    }

    protected fun section(t: String) = body.addView(label(t, 13f, if (UiFx.on(pal)) pal.sub else pal.dim, UiFx.on(pal)).apply { setPadding(dp(4), dp(14), 0, dp(6)); UiFx.shade(this, pal) })

    protected fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = UiFx.card(this@PageActivity, pal, dp(14).toFloat())
        setPadding(dp(14), dp(10), dp(14), dp(10))
    }.also { body.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) }) }

    /** 一行：左边标题+说明，右边当前值，点一下执行 */
    protected fun row(parent: LinearLayout, title: String, desc: String?, value: String, onClick: () -> Unit) {
        val r = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(8), 0, dp(8)); setOnClickListener { onClick() }
        }
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(label(title, 15f, pal.txt))
        if (desc != null) col.addView(label(desc, 12f, pal.dim))
        r.addView(col, LinearLayout.LayoutParams(0, -2, 1f))
        r.addView(label(value, 14f, pal.acctxt).apply { setPadding(dp(8), 0, 0, 0) })
        parent.addView(r)
    }

    protected fun choose(title: String, names: List<String>, cur: Int, pick: (Int) -> Unit) {
        AlertDialog.Builder(this).setTitle(title)
            .setSingleChoiceItems(names.toTypedArray(), cur) { d, i -> d.dismiss(); pick(i); render() }
            .setNegativeButton("取消", null).show()
    }
}

/**
 * v0.5.5：设置拆成几页。同一个 Activity，用 EXTRA_PAGE 区分：
 * 空 = 目录；general 常规、accounts 账号与分组、notify 任务通知、sync 电脑同步、backup 备份、about 关于、debug 调试（打开调试模式后才有）
 */
class SettingsActivity : PageActivity() {
    companion object {
        const val EXTRA_PAGE = "page"
        val PAGES = linkedMapOf(
            "general" to ("常规" to "外观、页面缩放、性能、底栏按钮、自动隐藏"),
            "accounts" to ("账号与分组" to "已隐藏的账号、分组说明"),
            "notify" to ("任务通知" to "通知权限、后台保活、进行中检测"),
            "sync" to ("电脑同步" to "扫码配对、连接状态、同步登录状态"),
            "backup" to ("备份与导入导出" to "导出 / 导入配置"),
            "about" to ("关于" to "版本、使用说明、调试模式"),
            "debug" to ("调试" to "状态检测日志、接口记录"))
    }
    private val page: String get() = intent?.getStringExtra(EXTRA_PAGE) ?: ""
    override val pageTitle: String get() = PAGES[page]?.first ?: "设置"

    private fun toast(t: String) = Toast.makeText(this, t, Toast.LENGTH_LONG).show()

    private val notifPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> render() }
    private var resumedOnce = false

    override fun onResume() {
        super.onResume()
        // 从系统设置（通知权限）或子页面回来时刷新显示
        if (resumedOnce) render() else resumedOnce = true
    }

    private fun openNotifSettings() {
        try {
            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        } catch (_: Exception) {
            try { startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) } catch (_: Exception) { toast("打不开系统设置") }
        }
    }

    private fun requestNotif() {
        if (Build.VERSION.SDK_INT >= 33 && !TaskNotify.canPost(this)) {
            try { notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS) } catch (_: Exception) { openNotifSettings() }
        }
    }

    private val exportLauncher = registerForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri != null) doExport(uri)
    }
    private val importLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) readImport(uri)
    }

    private fun appVersion(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "?"
    } catch (_: Exception) { "?" }

    // ---------- 导出 / 导入（v0.5.0：可勾选部分，和电脑版同一种 JSON：format 1 + parts） ----------
    /** 安卓版没有本地 Agent，所以少一项 */
    private val parts = listOf(
        "accounts" to "账号列表（名称、头像、标记、常驻、分组、隐藏，不含登录）",
        "quota" to "额度记录（每个账号最近一次读到的额度）",
        "settings" to "设置（配色、字体、休眠、缩放等）",
        "github" to "GitHub 账号名（只有名字和顺序，不含登录和令牌）")
    private var exportParts: Set<String> = emptySet()

    /** 勾选框对话框：avail 里为 false 的项不显示 */
    private fun pickParts(title: String, msg: String?, avail: Map<String, Boolean>, ok: (Set<String>) -> Unit) {
        val shown = parts.filter { avail[it.first] != false }
        val sel = BooleanArray(shown.size) { true }
        val b = AlertDialog.Builder(this).setTitle(title)
            .setMultiChoiceItems(shown.map { it.second }.toTypedArray(), sel) { _, i, on -> sel[i] = on }
            .setPositiveButton("下一步") { _, _ ->
                val chosen = shown.filterIndexed { i, _ -> sel[i] }.map { it.first }.toSet()
                if (chosen.isEmpty()) toast("没有选择任何部分") else ok(chosen)
            }
            .setNegativeButton("取消", null)
        if (msg != null) b.setMessage(msg)   // 注意：setMessage 和列表不能同时显示，所以说明放在标题里
        b.show()
    }

    private fun chooseExport() {
        pickParts("导出：选择部分（登录/Cookie/令牌不会导出）", null, emptyMap()) { chosen ->
            exportParts = chosen
            val name = "HarkTabs-备份-" + LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyyMMdd-HHmm")) + ".json"
            try { exportLauncher.launch(name) } catch (_: Exception) { toast("没有可用的文件管理器") }
        }
    }

    private fun doExport(uri: Uri) {
        try {
            val chosen = exportParts.ifEmpty { parts.map { it.first }.toSet() }
            fun has(k: String) = k in chosen
            val root = JSONObject()
                .put("app", "HarkTabs").put("format", 1).put("version", appVersion()).put("platform", "android")
                .put("exportedAt", System.currentTimeMillis())
                .put("parts", JSONArray(parts.map { it.first }.filter { has(it) }))
            val done = ArrayList<String>()
            if (has("accounts") || has("quota")) {
                val arr = JSONArray()
                for (a in Store.accounts) {
                    val o = JSONObject().put("id", a.id).put("name", a.name)
                    if (has("accounts")) {
                        o.put("flag", a.flagged).put("note", a.note).put("pin", a.pinned).put("groupId", a.groupId)
                        // v0.5.5：可选字段，电脑版导入时不认识、直接忽略
                        if (a.hidden) o.put("hidden", true)
                        val f = if (a.avatar.isEmpty()) null else File(a.avatar)
                        if (f != null && f.exists()) o.put("avatarPng", Base64.encodeToString(f.readBytes(), Base64.NO_WRAP))
                    }
                    if (has("quota")) Store.quotaRaw(a.id)?.let { q -> try { o.put("quota", JSONObject(q)) } catch (_: Exception) {} }
                    arr.put(o)
                }
                root.put("accounts", arr)
                if (has("accounts")) {
                    root.put("current", Store.current)
                    // v0.5.3：分组，格式同电脑版 { id, name, collapsed, pinned, order }
                    val ga = JSONArray(); Store.groups.forEach { ga.put(Store.groupJson(it)) }
                    root.put("groups", ga)
                    done.add("${arr.length()} 个账号" + if (Store.groups.isNotEmpty()) "（${Store.groups.size} 个分组）" else "")
                }
                if (has("quota")) done.add("额度记录")
            }
            if (has("settings")) { root.put("settings", Store.settingsJson()); done.add("设置") }
            if (has("github")) {
                val g = JSONArray(); Store.ghAccounts.forEach { g.put(JSONObject().put("id", it.id).put("name", it.name)) }
                root.put("github", g); done.add("GitHub 账号名")
            }
            val out = try { contentResolver.openOutputStream(uri, "wt") } catch (_: Exception) { contentResolver.openOutputStream(uri, "w") }
            (out ?: throw IllegalStateException("打不开要写入的文件")).use { it.write(root.toString(2).toByteArray(Charsets.UTF_8)) }
            toast("已导出：" + done.joinToString("、"))
        } catch (e: Exception) { toast("导出失败：${e.message}") }
    }

    private fun readImport(uri: Uri) {
        val root = try {
            val txt = contentResolver.openInputStream(uri)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: throw IllegalStateException("读不出文件")
            JSONObject(txt.removePrefix("\uFEFF"))
        } catch (e: Exception) { toast("这不是有效的 HarkTabs 备份文件"); return }
        if (root.optString("app") != "HarkTabs") { toast("这不是有效的 HarkTabs 备份文件"); return }
        val arr = root.optJSONArray("accounts") ?: JSONArray()
        // 旧备份没有 parts：账号对象里带了什么就算有什么
        val pa = root.optJSONArray("parts")
        val listed = if (pa == null) null else (0 until pa.length()).map { pa.optString(it) }.toSet()
        val avail = mapOf(
            "accounts" to (arr.length() > 0 && (listed == null || "accounts" in listed)),
            "quota" to (0 until arr.length()).any { arr.optJSONObject(it)?.optJSONObject("quota") != null },
            "settings" to (root.optJSONObject("settings") != null),
            "github" to ((root.optJSONArray("github")?.length() ?: 0) > 0))
        if (avail.values.none { it }) { toast("这个备份里没有可导入的内容"); return }
        val at = root.optLong("exportedAt", 0L)
        val whenStr = if (at > 0) fmtTime(at) else "未知时间"
        pickParts("导入：选择部分（备份导出于 $whenStr）", null, avail) { chosen ->
            if ("accounts" !in chosen) { doImport(root, chosen, false); return@pickParts }
            val names = (0 until arr.length()).joinToString("、") { arr.optJSONObject(it)?.optString("name", "账号") ?: "账号" }
            AlertDialog.Builder(this).setTitle("导入 ${arr.length()} 个账号")
                .setMessage("$names\n\n" +
                    "合并：保留本机现有账号，同一个账号用备份里的名称/头像/标记更新，备份里多出来的账号加到末尾。\n\n" +
                    "替换：账号列表完全换成备份里的；本机有、备份里没有的账号会被删除（连同它在本机的登录状态）。\n\n" +
                    "注意：登录状态不会被导出，换设备导入后需要在每个账号页面各自登录一次。")
                .setPositiveButton("合并") { _, _ -> doImport(root, chosen, false) }
                .setNeutralButton("替换") { _, _ ->
                    AlertDialog.Builder(this).setTitle("确定替换？")
                        .setMessage("本机有、备份里没有的账号会被删除，登录状态无法恢复。")
                        .setPositiveButton("替换") { _, _ -> doImport(root, chosen, true) }
                        .setNegativeButton("取消", null).show()
                }
                .setNegativeButton("取消", null).show()
        }
    }

    private fun writeAvatar(id: String, b64: String): String? = try {
        val bytes = Base64.decode(b64, Base64.DEFAULT)
        val f = File(filesDir, "avatar_${id}_${System.currentTimeMillis()}.png")
        f.writeBytes(bytes); f.absolutePath
    } catch (_: Exception) { null }

    private val validId = Regex("^[A-Za-z0-9_-]{1,48}$")
    private val reserved = setOf("github", "gh", "chatgpt", "dashboard", "mcp", "settings", "brain", "local", "agent")

    private fun mergeQuota(id: String, q: JSONObject?): Boolean {
        if (q == null) return false
        val localAt = Store.quota(id)?.at ?: 0L
        if (q.optLong("at", 0L) <= localAt) return false
        Store.putQuotaRaw(id, q.toString()); return true
    }

    private fun doImport(root: JSONObject, chosen: Set<String>, replace: Boolean) {
        try {
            fun has(k: String) = k in chosen
            val arr = root.optJSONArray("accounts") ?: JSONArray()
            val list = Store.accounts
            val done = ArrayList<String>()
            if (!has("accounts") && has("quota")) {   // 只导入额度：按 id 更新已有账号，不增删账号
                var n = 0
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val id = o.optString("id")
                    if (list.any { it.id == id } && mergeQuota(id, o.optJSONObject("quota"))) n++
                }
                done.add("$n 个账号的额度记录")
            }
            if (has("accounts")) {
                val incoming = ArrayList<Account>()
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    var id = o.optString("id")
                    // 不能当配置文件名的 id（或和 GitHub 冲突的、旧版 ChatGPT 用过的 "chatgpt"）换成新的（需要重新登录）
                    if (!validId.matches(id) || id in reserved || isWebId(id)) id = ""
                    if (id.isNotEmpty() && incoming.any { it.id == id }) continue
                    if (id.isEmpty()) id = Store.newId() + i
                    val old = list.firstOrNull { it.id == id }
                    val a = old ?: Account(id, "账号")
                    o.optString("name").trim().takeIf { it.isNotEmpty() }?.let { a.name = it.take(20) }
                    val note = o.optString("note", "").trim().take(30)
                    val fl = o.opt("flag")
                    a.flagged = fl == true || (fl is String && fl.isNotEmpty())
                    a.note = if (note.isNotEmpty()) note else if (fl is String) fl else ""
                    if (o.has("pin")) a.pinned = o.optBoolean("pin", false)   // 旧备份没有这个字段：保持本机现状
                    if (o.has("groupId")) a.groupId = o.optString("groupId", "")   // 同上；不存在的组在 commitGroups 里清掉
                    if (o.has("hidden")) a.hidden = o.optBoolean("hidden", false)   // v0.5.5；电脑版备份没有这个字段：保持本机现状
                    val b64 = o.optString("avatarPng", "")
                    if (b64.isNotEmpty()) writeAvatar(id, b64)?.let { path ->
                        if (a.avatar.isNotEmpty()) File(a.avatar).delete()
                        a.avatar = path
                    }
                    if (has("quota")) mergeQuota(id, o.optJSONObject("quota"))
                    incoming.add(a)
                }
                if (incoming.isEmpty()) { toast("备份里没有可用的账号"); return }
                root.optJSONArray("groups")?.let { Store.importGroups(it, replace) }   // 同电脑版：备份里有分组才导入
                if (replace) {
                    val keep = incoming.map { it.id }.toSet()
                    val removed = list.filter { it.id !in keep }
                    for (r in removed) {
                        Store.removeAccountData(r.id)
                        if (r.avatar.isNotEmpty()) File(r.avatar).delete()
                    }
                    Store.pendingDelete = Store.pendingDelete + removed.map { it.id }
                    list.clear(); list.addAll(incoming)
                    if (list.none { it.id == Store.current }) Store.current = list.first().id
                } else {
                    for (a in incoming) if (list.none { it.id == a.id }) list.add(a)
                }
                Store.commitGroups()
                done.add("账号（现在共 ${list.size} 个）")
                if (has("quota")) done.add("额度记录")
            }
            if (has("settings")) { root.optJSONObject("settings")?.let { Store.applySettings(it) }; done.add("设置") }
            if (has("github")) { root.optJSONArray("github")?.let { Store.importGh(it) }; done.add("GitHub 账号名") }
            toast("已导入：" + done.joinToString("、") + if (has("accounts")) "。没登录过的账号需要在页面里登录一次" else "")
            render()
        } catch (e: Exception) { toast("导入失败：${e.message}") }
    }

    private fun pastePairDialog() {
        val clip = try {
            val cm = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
            cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)
        } catch (_: Exception) { null }
        val pre = PhoneSync.findLink(clip) ?: ""
        val et = EditText(this).apply {
            setText(pre); hint = "harktabs://pair?..."; isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        val wrap = FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(et) }
        AlertDialog.Builder(this).setTitle("粘贴配对链接").setView(wrap)
            .setPositiveButton("配对") { _, _ ->
                val p = PhoneSync.parse(PhoneSync.findLink(et.text) ?: et.text.toString())
                if (p == null) toast("配对链接不对，请在电脑上重新复制") else confirmPair(this, p) { render() }
            }
            .setNegativeButton("取消", null).show()
    }

    private fun openPage(k: String) = startActivity(Intent(this, SettingsActivity::class.java).putExtra(EXTRA_PAGE, k))

    override fun fill() {
        when (page) {
            "general" -> fillGeneral()
            "accounts" -> fillAccounts()
            "notify" -> fillNotify()
            "sync" -> fillSync()
            "backup" -> fillBackup()
            "about" -> fillAbout()
            "debug" -> if (Store.debugMode) fillDebug() else body.addView(label("调试模式已关闭（设置 → 关于 → 调试模式）", 13f, pal.dim))
            else -> fillIndex()
        }
    }

    private fun fillIndex() {
        val c = card()
        for ((k, v) in PAGES) {
            if (k == "debug" && !Store.debugMode) continue
            row(c, v.first, v.second, "›") { openPage(k) }
        }
    }

    private fun fillGeneral() {
        section("外观")
        val c1 = card()
        // 昼 / 夜 分段 + 三列风格卡（每张卡是它自己的底色、壁纸和强调色的缩略图），点一下就换
        val ids = THEMES.keys.toList()
        var showDark = THEMES[Store.theme]?.dark ?: true
        val seg = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; background = roundRect(pal.hover, dp(10).toFloat()); setPadding(dp(3), dp(3), dp(3), dp(3)) }
        val grid = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(10), 0, dp(2)) }
        fun tile(id: String): View {
            val b = THEMES[id]!!; val tp = Palette(id)
            val box = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                val on = id == Store.theme
                val gold = Color.parseColor("#e6b85c")
                background = roundRect(tp.card, dp(12).toFloat(), dp(if (on) 2 else 1), if (b.fx in PREMIUM_FX) gold else if (on) pal.acc else pal.line)
                setPadding(dp(if (on) 2 else 1), dp(if (on) 2 else 1), dp(if (on) 2 else 1), 0)
                setOnClickListener { Store.theme = id; render() }
            }
            val pv = android.widget.FrameLayout(this)
            val w = resources.displayMetrics.widthPixels / 3
            pv.background = fxWallpaper(this, tp, w, dp(58)) ?: when (b.fx) {
                "aurora" -> GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(Color.parseColor(mix(b.bg, "#8c64ff", 0.45)), tp.bg, Color.parseColor(mix(b.bg, "#50dcc8", 0.35))))
                "glass" -> GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(Color.parseColor(mix(b.bg, "#ff5aaa", 0.45)), tp.bg, Color.parseColor(mix(b.bg, "#468cff", 0.5))))
                "neon" -> GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(tp.bg, Color.parseColor(mix(b.bg, b.acc, 0.25))))
                else -> GradientDrawable().apply { setColor(tp.bg) }
            }.apply { if (this is GradientDrawable) cornerRadii = floatArrayOf(dp(11).toFloat(), dp(11).toFloat(), dp(11).toFloat(), dp(11).toFloat(), 0f, 0f, 0f, 0f) }
            val bars = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.BOTTOM; setPadding(dp(8), 0, dp(8), dp(8)) }
            bars.addView(View(this).apply { background = roundRect(tp.sub, dp(3).toFloat()) }, LinearLayout.LayoutParams(-1, dp(6)).apply { rightMargin = dp(18); bottomMargin = dp(5) })
            bars.addView(View(this).apply { background = roundRect(tp.acc, dp(3).toFloat()) }, LinearLayout.LayoutParams(-1, dp(6)))
            pv.addView(bars, android.widget.FrameLayout.LayoutParams(-1, -1))
            if (b.fx.isNotEmpty()) pv.addView(label(if (b.fx in PREMIUM_FX) "★ 动态" else "✦", 11f, if (b.fx in PREMIUM_FX) Color.parseColor("#ffd98a") else Color.WHITE).apply { setPadding(dp(6), dp(1), dp(6), dp(1)); background = roundRect(0x59000000, dp(8).toFloat()) },
                android.widget.FrameLayout.LayoutParams(-2, -2).apply { leftMargin = dp(6); topMargin = dp(5) })
            box.addView(pv, LinearLayout.LayoutParams(-1, dp(58)))
            box.addView(label(b.name.substringBefore("·"), 12.5f, tp.txt).apply { maxLines = 1; setPadding(dp(8), dp(5), dp(6), dp(6)) })
            return box
        }
        fun fillGrid() {
            grid.removeAllViews()
            // ★ 高级主题（动态）单独一栏放在最后；只有夜版的也在「昼」里显示
            val pro = ids.filter { THEMES[it]!!.fx in PREMIUM_FX }
            val list = ids.filter { THEMES[it]!!.dark == showDark && it !in pro }.sortedBy { if (THEMES[it]!!.fx.isNotEmpty()) 0 else 1 }
            fun rows(l: List<String>) { for (rowIds in l.chunked(3)) {
                val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
                for (k in 0 until 3) {
                    val lp = LinearLayout.LayoutParams(0, -2, 1f).apply { if (k < 2) rightMargin = dp(8) }
                    r.addView(if (k < rowIds.size) tile(rowIds[k]) else View(this), lp)
                }
                grid.addView(r, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })
            } }
            rows(list)
            if (pro.isNotEmpty()) {
                grid.addView(label("★ 高级主题 · 动态壁纸", 13.5f, Color.parseColor("#e6b85c")).apply { setTypeface(typeface, android.graphics.Typeface.BOLD); setPadding(dp(2), dp(10), 0, dp(8)) })
                rows(pro)
            }
        }
        val segViews = listOf("昼" to false, "夜" to true).map { (t, dk) -> label(t, 14f, pal.sub).apply { gravity = Gravity.CENTER; setPadding(0, dp(7), 0, dp(7)) } to dk }
        fun paintSeg() = segViews.forEach { (v, dk) -> val on = dk == showDark; v.setTextColor(if (on) Color.WHITE else pal.sub); v.background = if (on) roundRect(pal.acc, dp(8).toFloat()) else null }
        segViews.forEach { (v, dk) -> v.setOnClickListener { showDark = dk; paintSeg(); fillGrid() }; seg.addView(v, LinearLayout.LayoutParams(0, -2, 1f)) }
        paintSeg(); fillGrid()
        c1.addView(seg, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(4) })
        c1.addView(grid)
        val rot = listOf("off" to "关闭", "dark" to "只换深色", "light" to "只换浅色", "all" to "全部配色轮换")
        row(c1, "每日自动换配色", "开启后上面的选择不生效", (rot.firstOrNull { it.first == Store.rotate } ?: rot[0]).second) {
            choose("每日自动换配色", rot.map { it.second }, rot.indexOfFirst { it.first == Store.rotate }) { Store.rotate = rot[it].first }
        }
        val fonts = listOf("wenkai" to "霞鹜文楷", "system" to "系统默认")
        row(c1, "界面字体", "只影响 HarkTabs 自己的界面", fonts.firstOrNull { it.first == Store.font }?.second ?: "霞鹜文楷") {
            choose("界面字体", fonts.map { it.second }, fonts.indexOfFirst { it.first == Store.font }) { Store.font = fonts[it].first }
        }

        section("✦ 主题特效（只对 ✦ 风格生效）")
        val cf = card()
        row(cf, "Hark 页面跟随主题", "Hark 对话页换成当前配色；✦ 风格还会铺壁纸、Agent 回复彩字。只改颜色变量，卡片层次保留", if (Store.skin) "开" else "关") { Store.skin = !Store.skin; render() }
        row(cf, "壁纸 / 背景", "Hark 页面、Codex 远控对话和会话列表、设置页", if (Store.fxWall) "开" else "关") { Store.fxWall = !Store.fxWall; render() }
        row(cf, "动态壁纸", "★ 高级主题在 Hark 页面里动起来（流星、雨珠等）；只有正在看的页面在动，关掉就是静态壁纸", if (Store.fxLive) "开" else "关") { Store.fxLive = !Store.fxLive; render() }
        row(cf, "彩字", "Agent 回复正文渐变，代码块和链接不变色", if (Store.fxText) "开" else "关") { Store.fxText = !Store.fxText; render() }
        cf.addView(label("Codex 远控要在它的外观里选「跟随 HarkTabs」才会带上特效。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })

        section("Hark 页面")
        val c2 = card()
        val zooms = listOf(80, 90, 100, 110, 120, 135, 150)
        row(c2, "页面文字缩放", null, "${Store.textZoom}%") {
            choose("页面文字缩放", zooms.map { "$it%" }, zooms.indexOf(Store.textZoom)) { Store.textZoom = zooms[it] }
        }
        row(c2, "精简动效", "关掉页面里的动画、过渡和毛玻璃，更流畅省电", if (Store.lite) "开" else "关") { Store.lite = !Store.lite; render() }

        section("性能")
        val c3 = card()
        val alive = listOf(1, 2, 3, 4, 5, 6, 8, 10, 12)
        row(c3, "最多同时保持几个页面", "超出的账号会休眠，再点它时重新加载（登录状态不会丢）；常驻账号不算在内", "${Store.maxAlive} 个") {
            choose("最多同时保持几个页面", alive.map { if (it > 6) "$it 个（占内存多）" else "$it 个" }, alive.indexOf(Store.maxAlive)) {
                Store.maxAlive = alive[it]
                if (alive[it] > 6) toast(MEM_HINT)
            }
        }
        if (Store.maxAlive > 6) c3.addView(label(MEM_HINT, 12f, pal.warn).apply { setPadding(0, 0, 0, dp(4)) })
        val idles = listOf(0, 5, 10, 15, 30, 60)
        row(c3, "后台闲置多久后休眠", null, if (Store.idleMin == 0) "不自动休眠" else "${Store.idleMin} 分钟") {
            choose("后台闲置多久后休眠", idles.map { if (it == 0) "不自动休眠" else "$it 分钟" }, idles.indexOf(Store.idleMin)) { Store.idleMin = idles[it] }
        }
        val pinIdles = listOf(0, 30, 60, 120, 240, 480)
        fun pinIdleName(m: Int) = when { m == 0 -> "从不"; m < 60 -> "$m 分钟"; else -> "${m / 60} 小时" }
        row(c3, "常驻账号闲置多久后休眠", "只对常驻账号生效；休眠后再点它会重新加载", pinIdleName(Store.pinIdleMin)) {
            choose("常驻账号闲置多久后休眠", pinIdles.map { pinIdleName(it) }, pinIdles.indexOf(Store.pinIdleMin).coerceAtLeast(0)) { Store.pinIdleMin = pinIdles[it] }
        }
        c3.addView(label("常驻账号：长按账号选“设为常驻”。常驻账号在打开 HarkTabs 时就加载并一直保留，不占上面的页面数量，也不会被挤掉休眠；会多占一些内存和电量，建议只设 1–2 个。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })

        section("底栏")
        val cb = card()
        row(cb, "在底栏右下角显示 GitHub", "默认关，关着时不占底栏位置。打开后点右下角按钮打开 GitHub，长按管理 GitHub 账号；关着时侧边栏 ⋯ 里有「打开远控」，也有同一个开关", if (Store.showGhButton) "开" else "关") {
            Store.showGhButton = !Store.showGhButton; render()
        }
        row(cb, "在底栏右下角显示远控", "默认关，关着时不占底栏位置。打开后点右下角按钮打开远控（Codex / Antigravity / ZCode），停在上次离开时的页签；要先和电脑配对；关着时侧边栏 ⋯ 里有「打开远控」，也有同一个开关", if (Store.showRemoteButton) "开" else "关") {
            Store.showRemoteButton = !Store.showRemoteButton; render()
        }

        section("账号")
        val ck = card()
        row(ck, "标记不可用的账号自动隐藏", "默认开。打开后，标记为不可用的账号和隐藏的账号一样不在侧边栏、底栏和额度总览里出现（打开「显示已隐藏账号」时照常显示）；取消标记后自动重新显示", if (Store.autoHideFlagged) "开" else "关") {
            Store.autoHideFlagged = !Store.autoHideFlagged; render()
        }
    }

    private fun fillAccounts() {
        section("隐藏的账号")
        val ca = card()
        row(ca, "显示已隐藏账号", "打开后，隐藏的账号会变淡显示在侧边栏和底栏里", if (Store.showHidden) "开" else "关") {
            Store.showHidden = !Store.showHidden; render()
        }
        val hid = Store.accounts.filter { it.hidden }
        if (hid.isEmpty()) ca.addView(label("还没有隐藏的账号。在侧边栏或底栏长按账号 →「隐藏」，可以把暂时用不了的账号收起来。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })
        else {
            ca.addView(label("点一下取消隐藏：", 12f, pal.dim).apply { setPadding(0, dp(6), 0, 0) })
            for (a in hid) row(ca, a.name, Store.groupOf(a.groupId)?.name?.let { "分组：$it" }, "取消隐藏") {
                a.hidden = false; Store.saveAccounts(); toast("已取消隐藏“${a.name}”"); render()
            }
        }
        val autoN = Store.accounts.count { !it.hidden && Store.isHidden(it) }
        if (autoN > 0) ca.addView(label("另有 $autoN 个标记为不可用的账号被自动隐藏：取消标记后自动显示；开关在 设置 → 常规「标记不可用的账号自动隐藏」。", 12f, pal.dim).apply { setPadding(0, dp(6), 0, dp(2)) })
        ca.addView(label("隐藏只在这台手机上生效：电脑同步不会改它，导出备份时会带上（电脑版导入时忽略）。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })

        section("分组")
        val cg = card()
        cg.addView(label("分组在侧边栏里管理：右上角 ⋯ →「分组管理」，或长按分组标题。底栏只显示当前分组的账号，左右滑在组内切换；☰ 下面的小字是当前分组，长按 ☰ 选分组，从 ☰ 开始左右滑换到上一个/下一个分组。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })
        row(cg, "分组数量", null, "${Store.groups.size} 个") {}
    }

    private fun fillNotify() {
        section("任务通知")
        val c6 = card()
        val canN = TaskNotify.canPost(this)
        row(c6, "通知权限", "账号页面里的 Hark 任务完成、等你输入或出错时发通知；点通知直接切到那个账号", if (canN) "已开启" else "未开启") {
            if (!canN && Build.VERSION.SDK_INT >= 33) requestNotif() else openNotifSettings()
        }
        row(c6, "后台保活（常驻通知）", "启动一个前台服务，尽量让 HarkTabs 在后台不被系统回收，账号页面才能继续收到任务结束的信号；会多耗一些电", if (Store.keepAlive) "开" else "关") {
            Store.keepAlive = !Store.keepAlive
            if (Store.keepAlive) { KeepAliveService.start(this); requestNotif(); toast("已开启后台保活。建议在系统设置里允许 HarkTabs 后台运行、关闭电池优化") }
            else KeepAliveService.stop(this)
            render()
        }
        row(c6, "进行中检测", "头像上的“转圈”。关掉后只是不转圈；完成/待输入/异常的提醒照常", if (Store.runDetect) "开" else "关") {
            Store.runDetect = !Store.runDetect
            if (!Store.runDetect) LiveStatus.running.clear()
            render()
        }
        c6.addView(label("头像右上角：转圈 = 任务进行中；橙色圆底白三角 = 需要输入；红 ✕ = 出错或中止；绿 ✓ = 完成。结果角标在切到那个账号后消失。\n只有“活着”的账号页面能检测：想在后台收通知，请把账号设为常驻（长按账号 → 设为常驻），并打开上面的后台保活。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })
    }

    private fun fillSync() {
        section("电脑同步")
        val c8 = card()
        val pr = PhoneSync.current()
        if (pr == null) {
            row(c8, "扫码配对", "电脑版：MCP 服务 → 手机同步 → 启动，用手机系统相机扫二维码，选“用 HarkTabs 打开”", "未配对") {
                toast("请用手机系统相机扫电脑上的二维码")
            }
        } else {
            fillPairedPc(c8, pr)
            if (Store.syncMsg.isNotEmpty() && PhoneSync.status().phase != PairLogic.Phase.FAILED) c8.addView(label(Store.syncMsg, 12f, if (Store.syncMsg.startsWith("已同步")) pal.sub else pal.warn).apply { setPadding(0, 0, 0, dp(4)) })
            row(c8, "同步登录状态", "打开后，电脑上也打开了这一项时，会把电脑上各账号的 Hark 登录同步过来，不用一个个登录（默认只补手机上没登录的账号）", if (Store.syncLogins) "开" else "关") {
                if (Store.syncLogins) { Store.syncLogins = false; toast("已关闭同步登录状态"); render() }
                else AlertDialog.Builder(this).setTitle("打开「同步登录状态」？")
                    .setMessage("打开后，电脑上各账号的 Hark 登录会同步到这台手机。\n\n· 拿到配对密钥的人可以直接使用这些账号，配对链接不要发给别人；\n· 这台手机丢了，请马上在电脑上点「重新生成密钥」（以后就同步不到了），已经同步到这台手机的登录不会因此失效；\n· 登录内容用配对密钥加密传输，局域网和远程线路上都看不到明文；\n· 只写进对上的同一个账号，手机上登录的是别的 Hark 账号时不会覆盖。\n\n电脑上也要在「MCP 服务 → 手机同步」里勾选「同步登录状态」。")
                    .setPositiveButton("打开") { _, _ -> Store.syncLogins = true; toast("已打开，下次同步时生效"); render() }
                    .setNegativeButton("取消", null).show()
            }
            if (Store.syncLogins) row(c8, "覆盖手机登录", "用电脑上的登录覆盖手机上已登录的同一个账号（登录的是别的 Hark 账号时仍然不覆盖）", "覆盖") {
                AlertDialog.Builder(this).setTitle("用电脑的登录覆盖手机？")
                    .setMessage("会从电脑重新同步一次，并把电脑上各账号的登录写进手机上对应的账号，手机原来的登录会被替换。")
                    .setPositiveButton("覆盖") { _, _ ->
                        val started = PhoneSync.start(this, overwriteLogins = true) { r -> toast(r.msg); if (!isFinishing && !isDestroyed) render() }
                        toast(if (started) "正在同步…" else "已经在同步了，请稍等")
                    }
                    .setNegativeButton("取消", null).show()
            }
        }
        row(c8, "粘贴配对链接", "扫不了码时：在电脑上点「复制配对链接」，发到手机后粘贴", "粘贴") { pastePairDialog() }
        c8.addView(label("电脑是账号列表的准：名称、头像、标记、常驻、分组跟电脑一致。手机上已登录的同一个 Hark 账号会自动对上，登录保留（两边账号 ID 不同也没关系）。电脑上新加的账号，没打开「同步登录状态」时需要在手机上各登录一次。电脑上删掉的账号会从手机列表移除，但它在手机上的登录数据会保留，以后电脑上再有这个账号时会自动找回。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })

    }

    /** 记住的电脑：连接状态 + 「连接」按钮（手动重连）+ 「忘记这台电脑」 */
    private fun fillPairedPc(c8: LinearLayout, pr: PhoneSync.Pairing) {
        val st = PhoneSync.status()
        val color = when (st.phase) { PairLogic.Phase.CONNECTED -> pal.ok; PairLogic.Phase.FAILED -> pal.bad; PairLogic.Phase.CONNECTING -> pal.warn; else -> pal.dim }
        val head = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, dp(8), 0, dp(2)) }
        head.addView(View(this).apply { background = roundRect(color, dp(5).toFloat()) }, LinearLayout.LayoutParams(dp(10), dp(10)).apply { rightMargin = dp(8) })
        head.addView(label("已配对的电脑", 15f, pal.txt, true), LinearLayout.LayoutParams(0, -2, 1f))
        head.addView(label(st.title, 14f, color, true))
        c8.addView(head)
        val addr = ArrayList<String>()
        if (pr.lan.isNotEmpty()) addr += "局域网 " + PairLogic.showAddr(pr.lan)
        if (pr.remote.isNotEmpty()) addr += "远程 " + PairLogic.showAddr(pr.remote)
        addr += if (Store.syncAt > 0) "上次连上：" + fmtAgo(Store.syncAt) else "还没连上过"
        c8.addView(label(addr.joinToString("\n"), 12f, pal.dim).apply { setPadding(dp(18), 0, 0, dp(4)) })
        if (st.phase == PairLogic.Phase.FAILED && st.reason.isNotEmpty()) {
            val tip = st.reason + if (st.rescan) "\n要重新扫码：电脑上打开「MCP 服务 → 手机同步」，用手机系统相机扫二维码。" else ""
            c8.addView(label(tip, 12f, pal.bad).apply { setPadding(dp(18), 0, 0, dp(6)) })
        }
        val busy = st.phase == PairLogic.Phase.CONNECTING || PhoneSync.isRunning()
        val bt = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(6), 0, dp(6)) }
        bt.addView(label(if (busy) "连接中…" else if (st.phase == PairLogic.Phase.CONNECTED) "重新连接" else "连接", 15f, Color.WHITE, true).apply {
            gravity = Gravity.CENTER; background = roundRect(pal.acc, dp(12).toFloat()); alpha = if (busy) 0.6f else 1f
            setOnClickListener { connectPc() }
        }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { rightMargin = dp(8) })
        bt.addView(label("忘记这台电脑", 14f, pal.bad).apply {
            gravity = Gravity.CENTER; background = roundRect(pal.hover, dp(12).toFloat(), dp(1), pal.line)
            setOnClickListener { forgetPc() }
        }, LinearLayout.LayoutParams(dp(120), dp(44)))
        c8.addView(bt)
        c8.addView(label("打开 App 时会自动连接记住的电脑；连不上会过几秒再试，回到前台也会再试。配对密钥用 Android Keystore 加密保存在本机。", 12f, pal.dim).apply { setPadding(0, 0, 0, dp(4)) })
    }

    /** 「连接」：马上连一次记住的电脑（同时同步账号列表）。不会放宽认证：仍然用配对密钥 */
    private fun connectPc() {
        val started = PhoneSync.start(this) { r ->
            if (isFinishing || isDestroyed) return@start
            if (r.conn?.phase == PairLogic.Phase.CONNECTED) { PhoneApprovals.stop(); PhoneApprovals.start(this) }
            toast(if (r.conn?.phase == PairLogic.Phase.FAILED) "连不上电脑" else r.msg)
            render()
        }
        if (!started) toast("正在连接，请稍等")
        render()
    }

    private fun forgetPc() {
        AlertDialog.Builder(this).setTitle("忘记这台电脑？")
            .setMessage("手机上记住的电脑地址和配对密钥会被删掉，之后不会再自动连接；手机上现有的账号和登录都保留。以后要再用，在电脑上重新扫码配对。\n\n要让这个配对在电脑那边也彻底作废，请在电脑上点「重新生成密钥」。")
            .setPositiveButton("忘记") { _, _ -> Store.unpair(); PhoneApprovals.stop(); CodexHub.stop(); CodexStore.clear(); AgyHub.stop(); AgyStore.load(applicationContext); AgyStore.clear(); ZcodeHub.stop(); ZcodeStore.load(applicationContext); ZcodeStore.clear(); toast("已忘记这台电脑"); render() }
            .setNegativeButton("返回", null).show()
    }

    private val pairListener: () -> Unit = { if (page == "sync" && !isFinishing && !isDestroyed) render() }
    override fun onStart() { super.onStart(); PhoneSync.addStatusListener(pairListener) }
    override fun onStop() { PhoneSync.removeStatusListener(pairListener); super.onStop() }

    private fun fillBackup() {
        section("备份")
        val c5 = card()
        row(c5, "导出配置", "可勾选部分：账号列表、额度记录、设置、GitHub 账号名（和电脑版同一种格式）", "导出") { chooseExport() }
        row(c5, "导入配置", "从备份文件恢复（电脑版和旧版的备份也能导入），可勾选要导入的部分", "导入") {
            try { importLauncher.launch(arrayOf("application/json", "text/plain", "application/octet-stream", "*/*")) } catch (_: Exception) { toast("没有可用的文件管理器") }
        }
        c5.addView(label("登录状态、Cookie 和令牌始终不会导出（保存在各账号的 WebView 配置文件里）；在新手机上导入后，需要在每个账号页面重新登录一次。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })

    }

    private fun fillAbout() {
        section("关于")
        val c4 = card()
        row(c4, "版本", null, "v${appVersion()}") {}
        row(c4, "使用说明", "侧边栏、底栏、角标、隐藏怎么用", "查看") {
            AlertDialog.Builder(this).setTitle("使用说明").setMessage(HELP_TEXT).setPositiveButton("知道了", null).show()
        }
        c4.addView(label("每个账号各用一个独立的浏览器配置文件，互不串号；只做手动切换，不做跨账号的自动操作。\nGitHub 各账号各用单独的配置文件，不算在 Hark 账号里。\n字体：霞鹜文楷 屏幕阅读版（SIL OFL 1.1）；GitHub 图标来自 Octicons（MIT）。", 13f, pal.sub))

        section("开发者")
        val cx = card()
        row(cx, "调试模式", "打开后设置里多一个「调试」页：状态检测日志、测试角标、接口记录。关掉时会顺便关掉接口记录", if (Store.debugMode) "开" else "关") {
            Store.debugMode = !Store.debugMode
            if (!Store.debugMode && Store.netLog) Store.netLog = false
            render()
        }
    }

    private fun fillDebug() {
        section("诊断")
        val cd = card()
        row(cd, "状态检测日志", "每个账号最近 30 条检测记录，并可测试角标；用来分辨是没检测到，还是角标没显示", "查看") {
            startActivity(Intent(this, StatusLogActivity::class.java))
        }
        row(cd, "接口记录（诊断）", "记录 Hark 页面发出的请求的路径、状态码和 JSON 结构（只记键名和 status/state 之类的取值，不记消息内容、请求体、Cookie、令牌），用来找出哪个接口能反映任务状态。默认关；只存本机，不进备份", if (Store.netLog) "开" else "关") {
            Store.netLog = !Store.netLog
            if (Store.netLog) toast("已开启接口记录。回到主界面后生效；开启前已建立的长连接（SSE/WebSocket）要刷新页面才记得到。跑一次任务后到“接口记录”里复制/分享")
            render()
        }
        row(cd, "接口记录", "按账号列出记录（新的在上），可复制全部、分享、清空", "${NetLog.count()} 条") {
            startActivity(Intent(this, NetLogActivity::class.java))
        }
        cd.addView(label("检测方式（v0.4.4）：每个活着的账号页面定时查 Hark 的任务状态接口（/api/conversations/status，前台 8 秒、后台 15 秒，有推送时立即查）：列表里有对话 = 进行中，对话从列表消失 = 完成；值里出现 input/ask/wait 等 = 待输入，error/fail 等 = 异常。页面上的“需要输入”标签也算待输入。状态检测日志里会记下每次变化和接口原始值，判断不对时请截图反馈。", 12f, pal.dim).apply { setPadding(0, dp(4), 0, dp(2)) })
    }
}

/** 配对确认（扫码打开的链接、设置里粘贴的链接共用）：确认后保存并立刻同步一次，done 在主线程回调 */
fun confirmPair(act: AppCompatActivity, p: PhoneSync.Pairing, done: (PhoneSync.Result?) -> Unit) {
    val where = listOfNotNull(p.lan.takeIf { it.isNotEmpty() }?.let { "局域网：" + it.removePrefix("http://") },
        p.remote.takeIf { it.isNotEmpty() }?.let { "远程：" + it.removePrefix("https://") }).joinToString("\n")
    AlertDialog.Builder(act).setTitle("和电脑配对？")
        .setMessage("$where\n\n配对后，手机的账号列表会跟电脑一致（名称、头像、标记、常驻、分组）。\n" +
            "· 手机上已登录的同一个 Hark 账号会自动对上，保持登录；\n· 电脑上新加的账号需要在手机上各登录一次（打开「同步登录状态」后可以从电脑同步登录）；\n" +
            "· 手机上有、电脑上没有的账号会从列表移除（它的登录数据保留在手机上）。\n\n登录状态默认不同步。")
        .setPositiveButton("配对并同步") { _, _ ->
            PhoneSync.save(p)
            PhoneApprovals.stop(); PhoneApprovals.start(act)   // 换了配对：批准卡片用新的密钥重新开始
            Toast.makeText(act, "已配对，正在同步…", Toast.LENGTH_SHORT).show()
            PhoneSync.start(act) { r -> Toast.makeText(act.applicationContext, r.msg, Toast.LENGTH_LONG).show(); done(r) }
        }
        .setNegativeButton("取消") { _, _ -> done(null) }.show()
}

const val MEM_HINT = "每个活跃页约占 150–300MB 内存，太多可能被系统杀后台"

/** v0.4.1：状态检测日志 + 测试角标 */
class StatusLogActivity : PageActivity() {
    override val pageTitle = "状态检测日志"

    override fun onResume() { super.onResume(); render() }

    override fun fill() {
        val acc = Store.accounts.firstOrNull { it.id == Store.current } ?: Store.accounts.firstOrNull()
        section("测试角标" + if (acc != null) "（当前账号：${acc.name}）" else "")
        val c = card()
        c.addView(label("点一下给当前账号显示对应角标（60 秒后自动消失），返回主界面看底栏头像右上角。角标能显示、日志里却没有检测记录，说明是检测的问题；反之是显示的问题。", 12f, pal.dim).apply { setPadding(0, 0, 0, dp(6)) })
        val row1 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        fun btn(t: String, f: () -> Unit) = label(t, 13f, pal.txt).apply {
            gravity = Gravity.CENTER; background = roundRect(pal.hover, dp(10).toFloat(), dp(1), pal.line)
            setOnClickListener { f() }
        }
        val tests = listOf(LiveStatus.B_RUN, TaskNotify.LV_INPUT, TaskNotify.LV_ERROR, TaskNotify.LV_DONE)
        for (b in tests) row1.addView(btn(LiveStatus.label(b)) {
            if (acc == null) return@btn
            LiveStatus.test[acc.id] = b to (System.currentTimeMillis() + 60_000L)
            StatusLog.add(acc.id, "测试", "测试角标：${LiveStatus.label(b)}")
            Toast.makeText(this, "已设置测试角标：${LiveStatus.label(b)}，返回主界面查看", Toast.LENGTH_SHORT).show()
            render()
        }, LinearLayout.LayoutParams(0, dp(40), 1f).apply { rightMargin = dp(6) })
        c.addView(row1)
        val row2 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(6), 0, 0) }
        row2.addView(btn("清除测试") {
            if (acc != null) LiveStatus.test.remove(acc.id); render()
        }, LinearLayout.LayoutParams(0, dp(40), 1f).apply { rightMargin = dp(6) })
        row2.addView(btn("测试通知") {
            if (acc == null) return@btn
            if (!TaskNotify.canPost(this)) { Toast.makeText(this, "没有通知权限，请先在设置里开启", Toast.LENGTH_SHORT).show(); return@btn }
            TaskNotify.post(this, acc, TaskNotify.LV_DONE, "测试通知", "这是一条测试通知")
            StatusLog.add(acc.id, "测试", "发送测试通知")
            render()
        }, LinearLayout.LayoutParams(0, dp(40), 1f).apply { rightMargin = dp(6) })
        row2.addView(btn("清空日志") { StatusLog.clear(); render() }, LinearLayout.LayoutParams(0, dp(40), 1f))
        c.addView(row2)
        val row3 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(6), 0, 0) }
        row3.addView(btn("当前检测快照") {
            if (acc == null) return@btn
            val hook = LiveStatus.snapHook
            if (hook == null) { Toast.makeText(this, "主界面没在运行", Toast.LENGTH_SHORT).show(); return@btn }
            hook(acc.id) { s ->
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    if (s == null) Toast.makeText(this, "这个账号的页面没加载（休眠中？），先切到它再试", Toast.LENGTH_LONG).show()
                    else { StatusLog.add(acc.id, "快照", s.lines().take(26).joinToString("\n")); render() }
                }
            }
        }, LinearLayout.LayoutParams(0, dp(40), 1f))
        c.addView(row3)
        c.addView(label("快照会把当前账号输入框附近所有按钮（aria-label / title / 文字、是否隐藏/禁用）和“运行中”类标签写进下面的日志，截图发给开发者即可调整规则。", 12f, pal.dim).apply { setPadding(0, dp(6), 0, 0) })

        val evs = StatusLog.all()
        section(if (evs.isEmpty()) "还没有检测记录" else "最近事件（新的在上）")
        if (evs.isEmpty()) {
            body.addView(label("打开某个账号的 Hark 页面后，这里应该很快出现“页面 · 创建页面”和“注入 · 检测脚本已运行”。如果连“检测脚本已运行”都没有，说明脚本没注入进去。", 12f, pal.dim))
            return
        }
        val names = Store.accounts.associate { it.id to it.name }
        val lc = card()
        for (e in evs.take(150)) {
            val r = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(4), 0, dp(4)) }
            r.addView(label("${StatusLog.fmt(e.at)} · ${names[e.acc] ?: e.acc} · ${e.src}", 11f, pal.dim))
            r.addView(label(e.state, 13f, pal.txt))
            lc.addView(r)
        }
    }
}

class QuotaActivity : PageActivity() {
    override val pageTitle = "额度总览"

    override fun onResume() { super.onResume(); render() }

    override fun fill() {
        // 标记为不可用的账号排到最后（排序稳定，其余保持侧边栏顺序）
        // v0.5.5：隐藏的账号不列出（打开「显示已隐藏账号」时照常列出）
        // 「标记不可用的账号自动隐藏」打开时，标记为不可用的账号也算隐藏
        val hiddenN = if (Store.showHidden) 0 else Store.accounts.count { Store.isHidden(it) }
        val autoN = if (Store.showHidden) 0 else Store.accounts.count { !it.hidden && Store.isHidden(it) }
        val list = Switcher.visible(Store.accounts, Store.showHidden, autoHideFlagged = Store.autoHideFlagged).map { it to Store.quota(it.id) }.sortedBy { if (it.first.flagged) 1 else 0 }
        val usable = list.filter { !it.first.flagged }
        val effs = usable.mapNotNull { it.second?.effective() }
        val flaggedN = list.size - usable.size
        val head = if (effs.isEmpty()) "还没有读到可用账号的额度"
            else "可用账号今日合计可用 ${fmtTok(effs.sum())} · 共 ${list.size} 个账号"
        section(head + (if (flaggedN > 0) "（$flaggedN 个已标记不可用）" else "") + if (hiddenN > 0) "，另有 $hiddenN 个已隐藏" + (if (autoN > 0) "（含 $autoN 个标记不可用）" else "") else "")
        for ((a, q) in list) {
            val c = card()
            val look = quotaLook(a, q, pal)
            val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
            top.addView(label(a.name, 16f, if (a.flagged) pal.dim else pal.txt, true).apply {
                maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
            }, LinearLayout.LayoutParams(0, -2, 1f))
            if (a.flagged) top.addView(label("已标记不可用", 11f, pal.bad, true).apply {
                background = roundRect(pal.hover, dp(8).toFloat(), dp(1), pal.bad); setPadding(dp(8), dp(2), dp(8), dp(2))
            })
            c.addView(top)
            c.addView(label(look.primary, 15f, look.primaryColor, true).apply { setPadding(0, dp(4), 0, 0) })
            if (q == null) {
                c.addView(label("还没读到额度。打开这个账号的 Hark 页面后会自动读取。", 13f, pal.dim))
                continue
            }
            if (look.secondary.isNotEmpty()) c.addView(label(look.secondary, 12f, pal.sub))
            if (look.detail.isNotEmpty()) c.addView(label(look.detail, 12f, pal.dim))
            c.addView(meter("日额度", q.dailyLeft(), q.dailyUsed, q.dailyLimit, q.dailyResetsAt))
            c.addView(meter("额度池", q.poolLeft(), q.poolUsed, q.poolLimit, q.poolResetsAt))
        }
        body.addView(label("\n额度来自 Hark 页面自己的请求，HarkTabs 只读取不修改；时间按手机本地时区显示。", 12f, pal.dim))
    }


    private fun meter(title: String, left: Double?, used: Double?, limit: Double?, reset: Any?): View {
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(8), 0, 0) }
        val head = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        head.addView(label("$title 剩 ${pct(left)}", 14f, pal.effLevel(left), true), LinearLayout.LayoutParams(0, -2, 1f))
        head.addView(label("已用 ${fmtTok(used)} / ${fmtTok(limit)}", 12f, pal.sub))
        box.addView(head)
        val track = LinearLayout(this).apply { background = roundRect(pal.line, dp(4).toFloat()) }
        val fill = View(this).apply { background = roundRect(pal.effLevel(left), dp(4).toFloat()) }
        val f = (left ?: 0.0).toFloat()
        track.addView(fill, LinearLayout.LayoutParams(0, -1, f))
        track.addView(View(this), LinearLayout.LayoutParams(0, -1, 1f - f))
        box.addView(track, LinearLayout.LayoutParams(-1, dp(8)).apply { topMargin = dp(4); bottomMargin = dp(2) })
        box.addView(label("重置时间：${fmtTime(reset)}", 12f, pal.dim))
        return box
    }
}


/** v0.4.3：接口记录（诊断） */
class NetLogActivity : PageActivity() {
    override val pageTitle = "接口记录"

    override fun onResume() { super.onResume(); render() }
    override fun onPause() { NetLog.save(); super.onPause() }

    private fun version(): String = try { packageManager.getPackageInfo(packageName, 0).versionName ?: "?" } catch (_: Exception) { "?" }

    override fun fill() {
        section("接口记录（诊断）· " + (if (Store.netLog) "记录中" else "已关闭"))
        val c = card()
        c.addView(label(if (Store.netLog) "正在记录各账号 Hark 页面的请求。建议：在一个账号里发起一次任务，等它跑完，再回来点“复制全部”或“分享”发给开发者。"
            else "开关在 设置 → 调试 → 接口记录（诊断）（要先在 设置 → 关于 里打开调试模式）。关闭时不记录、几乎没有额外开销。", 12f, pal.dim).apply { setPadding(0, 0, 0, dp(6)) })
        val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        fun btn(t: String, f: () -> Unit) = label(t, 13f, pal.txt).apply {
            gravity = Gravity.CENTER; background = roundRect(pal.hover, dp(10).toFloat(), dp(1), pal.line)
            setOnClickListener { f() }
        }
        r.addView(btn("复制全部") {
            val text = NetLog.fullText(version())
            val cm = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
            cm.setPrimaryClip(android.content.ClipData.newPlainText("HarkTabs 接口记录", text))
            Toast.makeText(this, "已复制（${text.length} 字）", Toast.LENGTH_SHORT).show()
        }, LinearLayout.LayoutParams(0, dp(40), 1f).apply { rightMargin = dp(6) })
        r.addView(btn("分享") {
            val text = NetLog.fullText(version())
            val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_SUBJECT, "HarkTabs 接口记录")
                .putExtra(Intent.EXTRA_TEXT, text)
            try { startActivity(Intent.createChooser(send, "分享接口记录")) } catch (_: Exception) { Toast.makeText(this, "没有可分享的应用", Toast.LENGTH_SHORT).show() }
        }, LinearLayout.LayoutParams(0, dp(40), 1f).apply { rightMargin = dp(6) })
        r.addView(btn("清空") {
            AlertDialog.Builder(this).setTitle("清空接口记录？")
                .setPositiveButton("清空") { _, _ -> NetLog.clear(); render() }
                .setNegativeButton("取消", null).show()
        }, LinearLayout.LayoutParams(0, dp(40), 1f))
        c.addView(r)
        c.addView(label("每行：最后时间 ×次数 方法 路径 状态 · 耗时 · 类型。“页”= 发起请求时所在的页面；“键”= JSON 结构；“枚举”= status/state/phase/kind/type 字段的值；“事件”= SSE/流/WebSocket 里的事件名。路径里的 id 已替换成 :id，查询参数已去掉。", 11f, pal.dim).apply { setPadding(0, dp(6), 0, 0) })

        val all = NetLog.snapshot()
        if (all.isEmpty()) { section("还没有记录"); return }
        val names = Store.accounts.associate { it.id to it.name }
        val mono = android.graphics.Typeface.MONOSPACE
        for ((acc, list) in all) {
            section("${names[acc] ?: acc} · ${list.size} 条（新的在上）")
            val lc = card()
            for (en in list) {
                lc.addView(label(NetLog.fmtEntry(en), 11f, pal.txt).apply {
                    typeface = mono; setTextIsSelectable(true); setPadding(0, dp(4), 0, dp(4))
                })
            }
        }
    }
}
