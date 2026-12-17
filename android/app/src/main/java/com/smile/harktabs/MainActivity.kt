package com.smile.harktabs

import android.Manifest
import android.annotation.SuppressLint
import android.app.Dialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.CornerPathEffect
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.text.InputType
import android.text.TextUtils
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.ItemTouchHelper
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import java.io.File
import java.util.Collections
import kotlin.math.abs
import kotlin.math.min

class MainActivity : AppCompatActivity() {

    private val handler = Handler(Looper.getMainLooper())
    private val pages = LinkedHashMap<String, WebView>()     // 活着的账号页面
    private val lastUsed = HashMap<String, Long>()           // 上次在前台的时间
    private var current = ""
    private lateinit var pal: Palette
    private var styleKey = ""

    private lateinit var root: LinearLayout
    private lateinit var container: FrameLayout
    private lateinit var bar: BarLayout
    private lateinit var menuBtn: TextView
    private lateinit var hsv: HorizontalScrollView
    private lateinit var avatarRow: LinearLayout
    private lateinit var ghBtn: ImageView
    private lateinit var remoteBtn: ImageView
    /** 分组名只作为 ☰ 按钮里的小字显示，不再单独占底栏宽度 */
    private lateinit var menuBox: FrameLayout
    private lateinit var groupTag: TextView
    /** 刚在 ☰ 上左右滑换了组：吞掉这次抬手可能触发的“点击打开侧边栏” */
    private var menuSwiped = false
    /** 每个分组上次用的账号（本次运行内），换组时回到它 */
    private val lastInGroup = HashMap<String, String>()
    private var sheet: BottomSheetDialog? = null
    private var sheetAdapter: AccAdapter? = null
    private var supported = true
    private val avatarCache = HashMap<String, Bitmap?>()

    // ---------- v0.4.0：任务通知 ----------
    private var visible = false                              // 主界面是否在前台可见
    private var askedNotif = false                           // 本次运行已问过通知权限
    private var needAskNotif = false                         // 在后台时需要通知权限，回到前台再问
    private val lastNotifyAt = HashMap<String, Long>()
    private val lastNotifyKey = HashMap<String, String>()
    // ---------- v0.4.1：任务状态检测 ----------
    private val lastExplicitAt = HashMap<String, Long>()     // 网页自己发通知/标题信号的时间
    private val lastErrN = HashMap<String, Int>()
    private val barAvatars = HashMap<String, AvatarView>()   // 底栏头像，状态变化时只重画角标
    private val notifPerm = registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }
    // ---------- v0.4.3：接口记录（诊断） ----------
    private var docStartOk = false
    private val netHandlers = HashMap<String, androidx.webkit.ScriptHandler>()   // 账号 id → 文档起始注入句柄（关开关时移除）
    // ---------- v0.4.4：任务状态接口 /api/conversations/status ----------
    private val taskConv = HashMap<String, LinkedHashMap<String, Int>>()     // 账号 → (对话 id → 进行中/待输入/异常)
    private val taskRaw = HashMap<String, HashMap<String, String>>()         // 账号 → (对话 id → 原始值摘要)，只在变化时记日志
    private val taskNotified = HashMap<String, HashSet<String>>()            // 账号 → 已提醒过的 "对话id|级别"
    // ---------- 图片缩放浮层与远程文件即时预览 ----------
    private val mediaOpenPages = HashSet<String>()                           // 当前打开了网页内图片缩放浮层的账号
    @Volatile private var lastWebTouchMs = 0L                                // 最近一次真实手指触摸网页的时间戳（防网页静默探测本地文件）

    // ---------- 文件选择 / 权限 / 头像 ----------
    private var fileCb: ValueCallback<Array<Uri>>? = null
    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val d = r.data
        val uris: Array<Uri>? = if (r.resultCode != RESULT_OK || d == null) null
        else d.clipData?.let { c -> Array(c.itemCount) { c.getItemAt(it).uri } } ?: d.data?.let { arrayOf(it) }
        fileCb?.onReceiveValue(uris); fileCb = null
    }
    private var pendingPerm: PermissionRequest? = null
    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { _ ->
        val req = pendingPerm ?: return@registerForActivityResult
        pendingPerm = null
        val ok = req.resources.filter {
            (it == PermissionRequest.RESOURCE_VIDEO_CAPTURE && has(Manifest.permission.CAMERA)) ||
                (it == PermissionRequest.RESOURCE_AUDIO_CAPTURE && has(Manifest.permission.RECORD_AUDIO))
        }
        if (ok.isEmpty()) req.deny() else req.grant(ok.toTypedArray())
    }
    private var avatarFor: String? = null
    private val pickImage = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        val id = avatarFor; avatarFor = null
        if (id != null && uri != null) saveAvatar(id, uri)
    }

    private fun has(p: String) = ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_SHORT).show()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Store.load(this)
        LiveStatus.snapHook = { id, cb -> snapshot(id, cb) }
        TaskNotify.ensureChannels(this)
        pal = currentPalette()
        styleKey = styleSig()
        supported = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)

        root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        container = FrameLayout(this)
        root.addView(container, LinearLayout.LayoutParams(-1, 0, 1f))
        buildBar()
        root.addView(bar, LinearLayout.LayoutParams(-1, dp(58)))
        setContentView(root)
        edgeToEdge(root, pal) { imeOn -> bar.visibility = if (imeOn) View.GONE else View.VISIBLE }
        applyTheme()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = pages[current]
                when {
                    sheet?.isShowing == true -> sheet?.dismiss()
                    wv != null && mediaOpenPages.remove(current) -> wv.evaluateJavascript("window.__htCloseMedia&&window.__htCloseMedia()", null)
                    wv != null && wv.canGoBack() -> wv.goBack()
                    else -> { isEnabled = false; onBackPressedDispatcher.onBackPressed(); isEnabled = true }
                }
            }
        })

        if (!supported) { showUnsupported(); return }
        if (Store.keepAlive) KeepAliveService.start(this)
        // 电脑 MCP 的批准卡片：已配对就在后台长轮询电脑（进程活着就一直在，取消配对后停）
        PhoneApprovals.listener = approvalListener
        PhoneApprovals.start(this)
        // v0.5.1：移除了 ChatGPT 页面，悄悄删掉旧的 "chatgpt" 配置文件（只做一次，失败也不管）
        if (Store.takeChatCleanup()) handler.postDelayed({ try { ProfileStore.getInstance().deleteProfile("chatgpt") } catch (_: Exception) {} }, 3000)
        val fromNotif = intent?.getStringExtra(TaskNotify.EXTRA_ACC)
        val start = Store.accounts.firstOrNull { it.id == fromNotif } ?: Store.accounts.firstOrNull { it.id == Store.current } ?: Store.accounts.first()
        switchTo(start.id)
        val pairing = intent?.data?.scheme.equals("harktabs", true)
        handleViewIntent(intent)
        preloadPinned()
        // v0.5.3：已和电脑配对 → 启动时同步一次（扫码启动的这次由配对确认后同步）
        if (Store.paired() && !pairing) handler.postDelayed({ if (!isFinishing && !isDestroyed) syncNow(true) }, 1500)
        handler.postDelayed(idleTick, 60_000)
        handler.postDelayed(taskTick, 5_000)
    }

    /** 点通知回来：切到那个账号 */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (handleViewIntent(intent)) return
        val id = intent.getStringExtra(TaskNotify.EXTRA_ACC) ?: return
        if (supported && Store.accounts.any { it.id == id }) { sheet?.dismiss(); switchTo(id) }
    }

    override fun onStart() { super.onStart(); visible = true; PhoneApprovals.shownFor = current; refreshBadges(); renderApproval(); liveVis() }
    override fun onStop() { visible = false; liveVis(); PhoneApprovals.shownFor = ""; handler.removeCallbacks(approvalTick); StatusLog.save(); NetLog.save(); super.onStop() }

    private fun styleSig() = "${currentPalette().id}|${Store.font}|${Store.lite}|${Store.skin}|${Store.textZoom}|${Store.fxWall}|${Store.fxLive}|${Store.fxText}"

    override fun onResume() {
        super.onResume()
        val sig = styleSig()
        if (sig != styleKey) {
            styleKey = sig
            pal = currentPalette()
            edgeToEdge(root, pal) { imeOn -> bar.visibility = if (imeOn) View.GONE else View.VISIBLE }
            applyTheme()
            pages.values.forEach { it.settings.textZoom = Store.textZoom; it.evaluateJavascript(cssInjectJs(this@MainActivity), null) }
        }
        if (supported) { reconcile(); for (id in PhoneSync.takeReload()) pages[id]?.reload(); PhoneApprovals.start(this); renderApproval() }
        // 记住的电脑上次连不上（网络原因）：回到前台时自动再连一次
        if (Store.paired() && !PhoneSync.isRunning() && PairLogic.shouldReconnectOnResume(PhoneSync.status(), System.currentTimeMillis())) syncNow(true)
        // 回到前台、正看着当前账号：它的未读点和通知就算看过了
        if (current.isNotEmpty() && !isWebId(current)) { Store.clearUnread(current); TaskNotify.cancel(this, current) }
        rebuildAvatars()
        TaskNotify.updateAppBadge(this)
        // 测试角标 60 秒后到期，到时候重画一次
        if (LiveStatus.test.isNotEmpty()) handler.postDelayed({ refreshBadges() }, 61_000)
        if (supported) enforceAlive()
        if (supported) syncNetLog()
        if (needAskNotif) { needAskNotif = false; askNotifPermission() }
    }

    /** 导入配置后：账号列表可能变了。关掉已不存在账号的页面，必要时切到第一个账号，并删除“替换”时去掉的账号的配置文件 */
    private fun reconcile() {
        val ids = Store.accounts.map { it.id }.toSet()
        val gone = pages.keys.filter { !isWebId(it) && it !in ids }
        gone.forEach { sleep(it) }
        if (current.isNotEmpty() && !isWebId(current) && current !in ids) { current = ""; switchTo(Store.accounts.first().id) }
        val del = Store.pendingDelete.filter { it !in ids }
        if (del.isNotEmpty()) {
            Store.pendingDelete = emptySet()
            handler.postDelayed({
                for (id in del) try { ProfileStore.getInstance().deleteProfile(profileName(id)) } catch (_: Exception) {}
            }, 2500)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Android 10+ 只允许有焦点的前台应用读剪贴板，所以放在拿到焦点时检查
        if (hasFocus && supported) handler.postDelayed({ if (!isFinishing && !isDestroyed && hasWindowFocus()) checkClipboard() }, 300)
    }

    override fun onPause() {
        super.onPause()
        if (supported) for (id in pages.keys) try { ProfileStore.getInstance().getProfile(profileName(id))?.cookieManager?.flush() } catch (_: Exception) {}
    }

    override fun onDestroy() {
        LiveStatus.snapHook = null
        if (PhoneApprovals.listener === approvalListener) PhoneApprovals.listener = null
        // 页面都要销毁了，保活服务也没意义了
        KeepAliveService.stop(this)
        handler.removeCallbacksAndMessages(null)
        pages.values.forEach { try { container.removeView(it); it.destroy() } catch (_: Exception) {} }
        pages.clear()
        super.onDestroy()
    }

    // ---------- 底栏 ----------
    @SuppressLint("ClickableViewAccessibility")
    private fun buildBar() {
        bar = BarLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        // ☰：点一下开半屏侧栏（顶部分组标签切组，往上拖到全屏）；长按 = 管理分组；从 ☰ 开始左右滑 = 上一个/下一个分组。宽度 52dp
        menuBox = FrameLayout(this).apply {
            contentDescription = "打开侧边栏"
            setOnClickListener { if (menuSwiped) menuSwiped = false else openSheet() }
            setOnLongClickListener { if (Store.groups.isNotEmpty()) groupsDialog() else openSheet(full = true); true }
        }
        menuBtn = label("☰", 22f).apply { gravity = Gravity.CENTER; includeFontPadding = false }
        menuBox.addView(menuBtn, FrameLayout.LayoutParams(-1, -1).apply { bottomMargin = dp(8) })
        groupTag = label("", 9f).apply {
            gravity = Gravity.CENTER; maxLines = 1; ellipsize = TextUtils.TruncateAt.END
            includeFontPadding = false; setPadding(dp(2), 0, dp(2), 0)
            visibility = View.GONE
        }
        menuBox.addView(groupTag, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = dp(5) })
        bar.addView(menuBox, LinearLayout.LayoutParams(dp(52), -1))
        hsv = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; overScrollMode = View.OVER_SCROLL_NEVER }
        avatarRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        hsv.addView(avatarRow, ViewGroup.LayoutParams(-2, -1))
        bar.addView(hsv, LinearLayout.LayoutParams(0, -1, 1f))
        // 底栏右下角「远控」（在 GitHub 左边）：打开远控页，停在上次离开时的页签
        remoteBtn = ImageView(this).apply {
            setImageResource(R.drawable.ic_remote)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(13), dp(15), dp(13), dp(15))
            contentDescription = "远控"
            setOnClickListener {
                if (!Store.paired()) toast("远控要先和电脑配对：设置 → 电脑同步")
                else startActivity(Intent(this@MainActivity, CodexActivity::class.java))
            }
        }
        bar.addView(remoteBtn, LinearLayout.LayoutParams(dp(48), -1))
        ghBtn = ImageView(this).apply {
            setImageResource(R.drawable.ic_github)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(13), dp(15), dp(13), dp(15))
            contentDescription = "GitHub"
            // 已在 GitHub 且有多个 GitHub 账号：再点一下换到下一个
            setOnClickListener {
                val gs = Store.ghAccounts
                if (isGhId(current) && gs.size > 1) {
                    val i = gs.indexOfFirst { it.id == current }.coerceAtLeast(0)
                    switchTo(gs[(i + 1) % gs.size].id); toast(Store.ghName(current))
                } else switchTo(Store.ghActive())
            }
            setOnLongClickListener { githubMenu(); true }
        }
        bar.addView(ghBtn, LinearLayout.LayoutParams(dp(48), -1))
        showCornerButtons()

        var canLeft = false; var canRight = false
        val gd = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean {
                menuSwiped = false
                canLeft = hsv.canScrollHorizontally(-1); canRight = hsv.canScrollHorizontally(1); return false
            }
            override fun onFling(e1: MotionEvent?, e2: MotionEvent, vx: Float, vy: Float): Boolean {
                if (e1 == null) return false
                val dx = e2.x - e1.x; val dy = e2.y - e1.y
                if (-dy > dp(28) && abs(dy) > abs(dx)) { openSheet(full = true); return true }
                // 从 ☰ 开始左右滑 = 换到上一个 / 下一个分组（没有分组时不处理）
                if (Store.groups.isNotEmpty() && e1.x <= menuBox.right + dp(4) &&
                    abs(dx) > dp(40) && abs(dx) > abs(dy) * 1.5f) { menuSwiped = true; jumpGroup(if (dx < 0) 1 else -1); return true }
                if (abs(dx) > dp(56) && abs(dx) > abs(dy) * 1.5f) {
                    if (dx < 0 && !canRight) { step(1); return true }
                    if (dx > 0 && !canLeft) { step(-1); return true }
                }
                return false
            }
        })
        bar.detector = gd
    }

    class BarLayout(c: android.content.Context) : LinearLayout(c) {
        var detector: GestureDetector? = null
        override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
            detector?.onTouchEvent(ev)
            super.dispatchTouchEvent(ev)
            return true
        }
    }

    // ---------- v0.5.5：底栏按分组切换 ----------
    /** 底栏以哪个 Hark 账号为准：在 GitHub 页时用上次的 Hark 账号 */
    private fun anchor(): String = if (isWebId(current)) Store.current else current

    private fun barSections() = Switcher.sections(Store.accounts, Store.groups, Store.showHidden, keep = anchor(), autoHideFlagged = Store.autoHideFlagged)

    /** 底栏左右滑：只在当前账号所在的分组里循环（跳过隐藏的账号） */
    private fun step(d: Int) {
        val secs = barSections()
        // 滑到分组尽头再滑：进入上一个 / 下一个分组（往后到第一个账号，往前到最后一个）
        val si = Switcher.sectionIndex(secs, anchor())
        if (secs.size > 1 && si >= 0) {
            val l = secs[si].accounts; val j = l.indexOfFirst { it.id == anchor() }
            if ((d > 0 && j == l.size - 1) || (d < 0 && j == 0)) {
                val t = secs[((si + d) % secs.size + secs.size) % secs.size]
                val id = (if (d > 0) t.accounts.first() else t.accounts.last()).id
                switchTo(id); toast(t.name); return
            }
        }
        val id = Switcher.step(secs, anchor(), d) ?: return
        if (id != current) switchTo(id)
    }

    /** 换到上一个 / 下一个分组（回到那个组里上次用的账号） */
    private fun jumpGroup(d: Int) {
        val secs = barSections()
        val id = Switcher.jumpGroup(secs, anchor(), d, lastInGroup) ?: return
        switchTo(id)
        secs.getOrNull(Switcher.sectionIndex(secs, id))?.let { toast(it.name) }
    }

    private fun applyTheme() {
        bar.background = UiFx.bar(this, pal)
        tintGh()
        groupTag.typeface = Fonts.ui(this)
        menuBtn.setTextColor(pal.sub)
        menuBtn.typeface = Fonts.ui(this)
        container.setBackgroundColor(pal.bg)
        rebuildAvatars()
        sheet?.dismiss()
        approvalBox?.let { container.removeView(it) }; approvalBox = null; approvalShown = ""
        renderApproval()
    }

    private fun tintGh() {
        if (!::ghBtn.isInitialized) return
        ghBtn.setColorFilter(if (isGhId(current)) pal.acc else pal.sub)
        ghBtn.background = if (isGhId(current)) roundRect(pal.active, dp(12).toFloat()) else null
    }

    /** 底栏右下角按钮的显示/隐藏（关着的不占宽度） */
    private fun showCornerButtons() {
        if (!::ghBtn.isInitialized) return
        val on = Switcher.cornerButtons(Store.showRemoteButton, Store.showGhButton)
        remoteBtn.visibility = if ("remote" in on) View.VISIBLE else View.GONE
        ghBtn.visibility = if ("github" in on) View.VISIBLE else View.GONE
        remoteBtn.setColorFilter(pal.sub)
    }

    private fun rebuildAvatars() {
        if (!::avatarRow.isInitialized) return
        tintGh()
        showCornerButtons()
        avatarRow.removeAllViews()
        barAvatars.clear()
        var curView: View? = null
        // 底栏只放当前账号所在分组的账号；有分组时 ☰ 下面用小字写分组名（不占额外宽度）
        val secs = barSections()
        val si = Switcher.sectionIndex(secs, anchor()).let { if (it < 0) 0 else it }
        val sec = secs.getOrNull(si)
        if (Store.groups.isNotEmpty() && sec != null) {
            groupTag.visibility = View.VISIBLE
            groupTag.text = shortName(sec.name)
            groupTag.setTextColor(pal.sub)
            menuBox.contentDescription = "打开侧边栏；当前分组：${sec.name}（左右滑切组，长按管理分组）"
        } else {
            groupTag.visibility = View.GONE
            menuBox.contentDescription = "打开侧边栏"
        }
        for (a in sec?.accounts ?: emptyList()) {
            val look = quotaLook(a, Store.quota(a.id), pal)
            val col = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
                setPadding(dp(4), dp(3), dp(4), dp(2))
                setOnClickListener { switchTo(a.id) }
                setOnLongClickListener { accountMenu(a); true }
            }
            val av = AvatarView(this).apply { set(a, a.id == current, pinned = a.pinned, badge = LiveStatus.badge(a.id)) }
            if (Store.isHidden(a)) col.alpha = 0.5f
            barAvatars[a.id] = av
            col.addView(av, LinearLayout.LayoutParams(dp(36), dp(36)))
            col.addView(label(look.bar, 10f, look.barColor, a.id == current).apply {
                gravity = Gravity.CENTER; includeFontPadding = false
            }, LinearLayout.LayoutParams(dp(48), -2))
            avatarRow.addView(col, LinearLayout.LayoutParams(-2, -1))
            if (a.id == current) curView = col
        }
        curView?.let { v -> hsv.post { hsv.smoothScrollTo((v.left - (hsv.width - v.width) / 2).coerceAtLeast(0), 0) } }
        sheetAdapter?.reload()
    }

    /** 分组名取前 4 个字，长了加 … */
    private fun shortName(n: String): String {
        val t = n.trim()
        val cps = t.codePointCount(0, t.length)
        return if (cps <= 4) t else t.substring(0, t.offsetByCodePoints(0, 4)) + "…"
    }

    /** 只更新角标（不重建底栏、不滚动） */
    private fun refreshBadges() {
        for ((id, v) in barAvatars) v.setBadge(LiveStatus.badge(id))
        sheetAdapter?.let { it.notifyItemRangeChanged(0, it.itemCount) }
        TaskNotify.updateAppBadge(this)
    }

    inner class AvatarView(c: android.content.Context) : View(c) {
        private var letter = ""; private var bmp: Bitmap? = null; private var ring = false; private var dim = false; private var pin = false
        private var badge = 0
        private val p = Paint(Paint.ANTI_ALIAS_FLAG)
        private val bp = Paint(Paint.ANTI_ALIAS_FLAG)
        private val path = Path()
        private val arc = RectF()
        private val grey = ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(0f) })
        /** pinned：左上角 📌；badge：右上角状态图标（进行中 / 待输入 / 异常 / 完成） */
        fun set(a: Account, highlighted: Boolean, pinned: Boolean = false, badge: Int = 0) {
            pin = pinned; this.badge = badge
            letter = a.name.trim().let { if (it.isEmpty()) "?" else String(Character.toChars(it.codePointAt(0))).uppercase() }
            bmp = loadAvatar(a); ring = highlighted; dim = a.flagged; invalidate()
        }
        fun setBadge(b: Int) { if (b != badge) { badge = b; invalidate() } }

        /** 只有在屏幕上、App 在前台时才转圈 */
        private fun canAnimate() = visible && isAttachedToWindow && isShown && windowVisibility == View.VISIBLE
        override fun onWindowVisibilityChanged(v: Int) { super.onWindowVisibilityChanged(v); if (v == View.VISIBLE && badge == LiveStatus.B_RUN) invalidate() }
        override fun onAttachedToWindow() { super.onAttachedToWindow(); if (badge == LiveStatus.B_RUN) invalidate() }

        override fun onDraw(canvas: Canvas) {
            val r = min(width, height) / 2f; val cx = width / 2f; val cy = height / 2f
            val inner = r - dp(3)
            // 标记为不可用的账号：头像变灰、变淡
            val layer = if (dim) canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(),
                Paint().apply { colorFilter = grey; alpha = 110 }) else -1
            p.style = Paint.Style.FILL; p.shader = null
            val b = bmp
            if (b != null) {
                val s = inner * 2 / min(b.width, b.height)
                val m = Matrix().apply { setScale(s, s); postTranslate(cx - b.width * s / 2, cy - b.height * s / 2) }
                p.shader = BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply { setLocalMatrix(m) }
                canvas.drawCircle(cx, cy, inner, p)
            } else {
                p.shader = LinearGradient(cx - inner, cy - inner, cx + inner, cy + inner, pal.avfrom, pal.avto, Shader.TileMode.CLAMP)
                canvas.drawCircle(cx, cy, inner, p)
                p.shader = null; p.color = pal.avtxt; p.textAlign = Paint.Align.CENTER
                p.textSize = inner * 0.95f; p.typeface = Typeface.create(Fonts.ui(context), Typeface.BOLD)
                canvas.drawText(letter, cx, cy - (p.descent() + p.ascent()) / 2, p)
            }
            if (layer >= 0) canvas.restoreToCount(layer)
            if (ring) {
                p.shader = null; p.style = Paint.Style.STROKE; p.strokeWidth = dp(2).toFloat(); p.color = pal.acc
                canvas.drawCircle(cx, cy, r - dp(1), p)
            }
            // 常驻账号：左上角一个小图钉
            if (pin) {
                val br = r * 0.36f; val dx = cx - r * 0.70f; val dy = cy - r * 0.70f
                p.shader = null; p.style = Paint.Style.FILL
                p.color = pal.side; canvas.drawCircle(dx, dy, br, p)
                p.textAlign = Paint.Align.CENTER; p.typeface = Typeface.DEFAULT; p.textSize = br * 1.35f
                p.color = Color.BLACK
                canvas.drawText("📌", dx, dy - (p.descent() + p.ascent()) / 2, p)
            }
            if (badge > 0) drawBadge(canvas, r)
        }

        /** 右上角状态图标：实心圆 + 白色图形，外面一圈底色描边，放在任何头像上都看得清 */
        private fun drawBadge(canvas: Canvas, r: Float) {
            val dr = maxOf(dp(6).toFloat(), r * 0.36f)
            val edge = dp(1.5f).toFloat()
            val bx = width - dr - edge; val by = dr + edge
            bp.pathEffect = null; bp.shader = null
            bp.style = Paint.Style.FILL; bp.color = pal.side
            canvas.drawCircle(bx, by, dr + edge, bp)
            bp.strokeCap = Paint.Cap.ROUND; bp.strokeJoin = Paint.Join.ROUND
            when (badge) {
                LiveStatus.B_RUN -> {
                    bp.color = Color.WHITE; canvas.drawCircle(bx, by, dr, bp)
                    val ar = dr * 0.56f
                    bp.style = Paint.Style.STROKE; bp.strokeWidth = dr * 0.26f
                    bp.color = BADGE_TRACK; canvas.drawCircle(bx, by, ar, bp)
                    arc.set(bx - ar, by - ar, bx + ar, by + ar)
                    val ang = (SystemClock.uptimeMillis() % 1000L) * 0.36f
                    bp.color = pal.acc; canvas.drawArc(arc, ang, 110f, false, bp)
                    // 约 30 帧/秒，只重画角标这一小块
                    if (canAnimate()) postInvalidateDelayed(33, (bx - dr - edge).toInt(), (by - dr - edge).toInt(), (bx + dr + edge + 1).toInt(), (by + dr + edge + 1).toInt())
                }
                TaskNotify.LV_INPUT -> {
                    bp.color = BADGE_INPUT; canvas.drawCircle(bx, by, dr, bp)
                    // 白色空心圆角三角形（和 Hark “需要输入”标签一致，里面不画感叹号）
                    path.reset()
                    val oy = by - dr * 0.05f
                    path.moveTo(bx, oy - dr * 0.46f)
                    path.lineTo(bx + dr * 0.50f, oy + dr * 0.38f)
                    path.lineTo(bx - dr * 0.50f, oy + dr * 0.38f)
                    path.close()
                    bp.style = Paint.Style.STROKE; bp.strokeWidth = dr * 0.17f; bp.color = Color.WHITE
                    bp.pathEffect = CornerPathEffect(dr * 0.16f)
                    canvas.drawPath(path, bp)
                    bp.pathEffect = null
                }
                TaskNotify.LV_ERROR -> {
                    bp.color = BADGE_ERROR; canvas.drawCircle(bx, by, dr, bp)
                    val k = dr * 0.32f
                    bp.style = Paint.Style.STROKE; bp.strokeWidth = dr * 0.24f; bp.color = Color.WHITE
                    canvas.drawLine(bx - k, by - k, bx + k, by + k, bp)
                    canvas.drawLine(bx - k, by + k, bx + k, by - k, bp)
                }
                else -> {
                    bp.color = BADGE_DONE; canvas.drawCircle(bx, by, dr, bp)
                    path.reset()
                    path.moveTo(bx - dr * 0.42f, by + dr * 0.02f)
                    path.lineTo(bx - dr * 0.12f, by + dr * 0.32f)
                    path.lineTo(bx + dr * 0.44f, by - dr * 0.30f)
                    bp.style = Paint.Style.STROKE; bp.strokeWidth = dr * 0.24f; bp.color = Color.WHITE
                    canvas.drawPath(path, bp)
                }
            }
        }
    }

    private fun loadAvatar(a: Account): Bitmap? {
        if (a.avatar.isEmpty()) return null
        return avatarCache.getOrPut(a.avatar) { try { BitmapFactory.decodeFile(a.avatar) } catch (_: Exception) { null } }
    }

    private fun saveAvatar(id: String, uri: Uri) {
        try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= 256 && bounds.outHeight / (sample * 2) >= 256) sample *= 2
            val src = contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample }) }
                ?: return toast("读不出这张图片")
            val side = min(src.width, src.height)
            val crop = Bitmap.createBitmap(src, (src.width - side) / 2, (src.height - side) / 2, side, side)
            val out = Bitmap.createScaledBitmap(crop, 192, 192, true)
            val f = File(filesDir, "avatar_${id}_${System.currentTimeMillis()}.png")
            f.outputStream().use { out.compress(Bitmap.CompressFormat.PNG, 100, it) }
            val a = Store.accounts.firstOrNull { it.id == id } ?: return
            if (a.avatar.isNotEmpty()) File(a.avatar).delete()
            a.avatar = f.absolutePath; Store.saveAccounts(); rebuildAvatars()
        } catch (e: Exception) { toast("设置头像失败：${e.message}") }
    }

    /** ★ 动态壁纸：只有前台正看着的那一页在动，其它页（和 App 退到后台时）暂停 */
    private fun liveVis() {
        for ((k, v) in pages) try { v.evaluateJavascript("window.FxLive&&window.FxLive.pause(${!(visible && k == current)})", null) } catch (_: Exception) {}
    }

    // ---------- 页面管理 ----------
    private fun switchTo(id: String) {
        if (!supported) return
        if (isGhId(id) && Store.ghAccounts.none { it.id == id }) return
        val acc = if (isWebId(id)) null else (Store.accounts.firstOrNull { it.id == id } ?: return)
        val now = System.currentTimeMillis()
        if (current.isNotEmpty()) lastUsed[current] = now
        current = id
        if (isGhId(id)) Store.ghCurrent = id
        if (!isWebId(id)) {
            Store.current = id   // GitHub 不记成“上次的账号”
            acc?.let { lastInGroup[Store.groupOf(it.groupId)?.id ?: ""] = it.id }
            Store.clearUnread(id); TaskNotify.cancel(this, id)
        }
        val wv = pages[id] ?: (if (acc != null) createPage(acc) else createGithubPage(id)).also {
            pages[id] = it
            container.addView(it, FrameLayout.LayoutParams(-1, -1))
        }
        for ((k, v) in pages) {
            if (k == id) { v.visibility = View.VISIBLE; v.onResume() } else { v.visibility = View.INVISIBLE; v.onPause() }
        }
        liveVis()
        wv.requestFocus()
        lastUsed[id] = now
        if (!isWebId(id)) try { wv.evaluateJavascript("window.__harkTabsTaskTick&&window.__harkTabsTaskTick(true)", null) } catch (_: Exception) {}
        handler.post { enforceAlive() }
        rebuildAvatars()
        if (visible) PhoneApprovals.shownFor = id
        PhoneApprovals.cancelNotify(this, id)
        renderApproval()
    }

    /** 最多保留 N 个页面；先从界面上拿掉，稍后再销毁，避免卡顿 */
    private fun isPinned(id: String) = !isWebId(id) && Store.accounts.firstOrNull { it.id == id }?.pinned == true

    /** 常驻账号不算在 N 个里，也不会被挤掉 */
    private fun enforceAlive() {
        val max = Store.maxAlive.coerceAtLeast(1)
        val normal = pages.keys.filter { !isPinned(it) }
        var excess = normal.size - max
        if (excess <= 0) return
        for (id in normal.filter { it != current }.sortedBy { lastUsed[it] ?: 0L }) {
            if (excess-- <= 0) break
            sleep(id)
        }
    }

    private fun sleep(id: String) {
        val wv = pages.remove(id) ?: return
        netHandlers.remove(id)
        mediaOpenPages.remove(id)
        clearTask(id)
        container.removeView(wv)
        handler.postDelayed({
            try { wv.stopLoading(); wv.webChromeClient = null; wv.removeAllViews(); wv.destroy() } catch (_: Exception) {}
        }, 800)
        rebuildAvatars()
    }

    private val idleTick = object : Runnable {
        override fun run() {
            val now = System.currentTimeMillis()
            lastUsed[current] = now
            val idle = Store.idleMin; val pinIdle = Store.pinIdleMin
            pages.keys.filter { id ->
                if (id == current) return@filter false
                val lim = if (isPinned(id)) pinIdle else idle
                lim > 0 && now - (lastUsed[id] ?: 0L) > lim * 60_000L
            }.forEach { sleep(it) }
            handler.postDelayed(this, 60_000)
        }
    }

    /** 启动时在后台依次加载常驻账号（错开，避免一起加载卡顿） */
    private fun preloadPinned() {
        var delay = 1200L
        for (id in Store.accounts.filter { it.pinned && it.id != current }.map { it.id }) {
            handler.postDelayed({ if (isPinned(id)) loadInBackground(id) }, delay)
            delay += 1500L
        }
    }

    /** 在后台创建页面（不可见、不切过去） */
    private fun loadInBackground(id: String) {
        if (!supported || isFinishing || isDestroyed || pages.containsKey(id) || id == current) return
        val a = Store.accounts.firstOrNull { it.id == id } ?: return
        val wv = createPage(a)
        wv.visibility = View.INVISIBLE
        pages[id] = wv
        container.addView(wv, 0, FrameLayout.LayoutParams(-1, -1))
        wv.onPause()
        lastUsed[id] = System.currentTimeMillis()
        rebuildAvatars()
    }

    // ---------- 任务通知 ----------
    private val countRe = Regex("^\\s*[(\\[](\\d+)\\+?[)\\]]\\s*")
    private val titleKw = Regex("已完成|完成了|任务完成|失败|出错|需要你|待确认|待输入|等待你|done|complete|finished|failed|needs your|waiting for you", RegexOption.IGNORE_CASE)

    /** 标题兜底：未读数变多，或新标题里出现完成/失败/待确认之类的词 */
    private fun titleSignal(old: String, new: String): String? {
        val cn = countRe.find(new)?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val co = countRe.find(old)?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val clean = new.replace(countRe, "").trim()
        if (cn > co) return clean
        if (titleKw.containsMatchIn(new) && !titleKw.containsMatchIn(old)) return clean
        return null
    }

    private fun onPageNotify(id: String, data: String?) {
        if (data == null || isFinishing || isDestroyed) return
        val o = try { org.json.JSONObject(data) } catch (_: Exception) { return }
        val kind = o.optString("kind"); val t = o.optString("title").trim(); val b = o.optString("body").trim()
        val now = System.currentTimeMillis()
        val webTitle: String; val webBody: String
        if (kind == "title") {
            // 网页刚发过通知就不再用标题重复提醒
            if (now - (lastNotifyAt[id] ?: 0L) < 15_000L) return
            webTitle = titleSignal(b, t) ?: return
            webBody = ""
        } else {
            val key = "$t|$b"
            if (lastNotifyKey[id] == key && now - (lastNotifyAt[id] ?: 0L) < 5_000L) return
            lastNotifyKey[id] = key
            webTitle = t; webBody = b
        }
        lastNotifyAt[id] = now
        lastExplicitAt[id] = now
        val lv = TaskNotify.classify("$webTitle\n$webBody")
        StatusLog.add(id, if (kind == "title") "页面标题" else "网页通知", "${TaskNotify.label(lv)} · ${webTitle.take(40)}")
        deliver(id, lv, webTitle, webBody)
    }

    /** 状态检测脚本的上报（只在变化时发来） */
    private fun onStatus(id: String, data: String?) {
        if (data == null || isFinishing || isDestroyed) return
        val o = try { org.json.JSONObject(data) } catch (_: Exception) { return }
        if (Store.accounts.none { it.id == id }) return
        if (o.optString("kind") == "hello") {
            StatusLog.add(id, "注入", "检测脚本已运行（${if (o.optString("how") == "docstart") "文档起始注入" else "补注入"}）· ${o.optString("host")}${o.optString("path").take(30)}")
            return
        }
        if (o.optString("kind") != "status") return
        val rawRun = o.optBoolean("run"); val input = o.optInt("input", 0); val err = o.optInt("err", 0)
        val src = o.optString("src"); val dur = o.optLong("dur", 0L); val snip = o.optString("snip")
        // v0.4.4：进行中改由状态接口判断（onTask），这里只剩“需要输入”标签和异常标签两条 DOM 提示
        val prevIn = Store.inputSeen(id); Store.setInputSeen(id, input)
        val prevErr = lastErrN[id] ?: 0; lastErrN[id] = err
        val state = buildString {
            append("页面标签")
            if (rawRun) append(" · （旧 DOM 进行中规则命中，已不再使用）")
            if (dur > 0) append(" · 持续 ${dur / 1000} 秒")
            append(if (input > 0) " · 需要输入 ×$input" else " · 没有需要输入")
            if (err > 0) append(" · 异常标签 +$err")
            if (snip.isNotBlank()) append("\n命中：").append(snip.take(80))
        }
        StatusLog.add(id, srcName(src), state)
        when {
            input > prevIn -> deliver(id, TaskNotify.LV_INPUT, "需要输入", "页面上出现了“需要输入”标签")
            err > prevErr -> deliver(id, TaskNotify.LV_ERROR, "任务异常", "页面上出现了失败/出错标记")
        }
        refreshBadges()
    }

    // ---------- v0.4.4：从 /api/conversations/status 判断任务状态 ----------
    private val taskTick = object : Runnable {
        override fun run() {
            for ((id, wv) in pages) {
                if (isWebId(id)) continue
                try { wv.evaluateJavascript("window.__harkTabsTaskTick&&window.__harkTabsTaskTick(${visible && id == current})", null) } catch (_: Exception) {}
            }
            handler.postDelayed(this, 5_000)
        }
    }

    private fun clearTask(id: String) {
        taskConv.remove(id); taskRaw.remove(id); taskNotified.remove(id)
        LiveStatus.running.remove(id); LiveStatus.live.remove(id)
    }

    private fun taskRank(lv: Int) = when (lv) { TaskNotify.LV_INPUT -> 3; TaskNotify.LV_ERROR -> 2; LiveStatus.B_RUN -> 1; else -> 0 }

    private fun onTask(id: String, data: String?) {
        if (data == null || isFinishing || isDestroyed) return
        if (Store.accounts.none { it.id == id } || !pages.containsKey(id)) return
        val o = try { org.json.JSONObject(data) } catch (_: Exception) { return }
        when (o.optString("kind")) {
            "err" -> {
                val code = o.optString("code")
                val why = when (code) {
                    "401", "403" -> "（$code，可能没登录）"; "net" -> "（网络错误）"; "shape" -> "（返回格式不认识：${o.optString("keys").take(60)}）"; else -> "（$code）"
                }
                StatusLog.add(id, "状态接口", "请求失败$why · 改为 60 秒查一次")
                return
            }
            "ok" -> { StatusLog.add(id, "状态接口", "恢复正常 · 恢复 8/15 秒查一次"); return }
            "st" -> {}
            else -> return
        }
        val s = o.optJSONObject("s") ?: return
        val first = o.optInt("first") == 1
        val prev = taskConv[id] ?: LinkedHashMap()
        val prevRaw = taskRaw[id] ?: HashMap()
        val notified = taskNotified.getOrPut(id) { HashSet() }
        if (first) notified.clear()
        val now = LinkedHashMap<String, Int>(); val nowRaw = HashMap<String, String>()
        val lines = ArrayList<String>()
        var newInput = 0; var newErr = 0; var doneN = 0
        for (cid in s.keys()) {
            val v = s.opt(cid)
            val st = TaskState.extract(v)
            val desc = TaskState.describe(v)
            val lv = TaskState.map(st)
            val pl = prev[cid]
            if (lv == TaskState.FINISHED) {
                // 列表里直接给了“完成/空闲”之类的值：当作已结束（等同于从列表里消失）
                if (prevRaw[cid] != desc) lines.add("${TaskState.mask(cid)} 已结束值 ← $desc" + if (pl == LiveStatus.B_RUN && !first) " → 完成" else "")
                if (pl == LiveStatus.B_RUN && !first) doneN++
                notified.removeAll { it.startsWith("$cid|") }
                nowRaw[cid] = desc
                continue
            }
            now[cid] = lv; nowRaw[cid] = desc
            if (first || pl != lv || prevRaw[cid] != desc)
                lines.add("${TaskState.mask(cid)} ${TaskState.label(lv)} ← $desc" + if (first) "（页面加载时已有，不提醒）" else "")
            if (lv == TaskNotify.LV_INPUT || lv == TaskNotify.LV_ERROR || lv == TaskNotify.LV_DONE) {
                val key = "$cid|$lv"
                if (first) notified.add(key)
                else if (notified.add(key)) when (lv) { TaskNotify.LV_INPUT -> newInput++; TaskNotify.LV_ERROR -> newErr++; else -> doneN++ }
            }
        }
        for ((cid, pl) in prev) {
            if (cid in now || nowRaw.containsKey(cid)) continue
            if (first) lines.add("${TaskState.mask(cid)} 页面重新加载后不在列表里（之前 ${TaskState.label(pl)}，不判断）")
            else {
                lines.add("${TaskState.mask(cid)} 从列表消失（之前 ${TaskState.label(pl)}）" + if (pl == LiveStatus.B_RUN) " → 完成" else "")
                if (pl == LiveStatus.B_RUN) doneN++
            }
            notified.removeAll { it.startsWith("$cid|") }
        }
        taskConv[id] = now; taskRaw[id] = nowRaw
        val top = now.values.maxByOrNull { taskRank(it) } ?: 0
        if (top == LiveStatus.B_RUN) LiveStatus.running.add(id) else LiveStatus.running.remove(id)
        if (top == TaskNotify.LV_INPUT || top == TaskNotify.LV_ERROR) LiveStatus.live[id] = top else LiveStatus.live.remove(id)
        if (lines.isNotEmpty() || first) {
            val acc = if (now.isEmpty()) "空闲" else TaskState.label(top) + (if (now.size > 1) "（${now.size} 个对话）" else "")
            val why = when (o.optString("why")) { "event" -> " · 推送触发"; "send" -> " · 发送后"; "load", "show" -> " · 页面加载"; "fg" -> " · 切到前台"; else -> "" }
            StatusLog.add(id, "状态接口$why", (if (lines.isEmpty()) "没有进行中的对话" else lines.joinToString("\n")) +
                "\n账号：$acc" + if (top == LiveStatus.B_RUN && !Store.runDetect) "（进行中检测已关闭，不转圈）" else "")
        }
        when {
            newInput > 0 -> deliver(id, TaskNotify.LV_INPUT, "需要输入", if (newInput > 1) "$newInput 个对话在等你输入/确认" else "有对话在等你输入/确认")
            newErr > 0 -> deliver(id, TaskNotify.LV_ERROR, "任务异常", if (newErr > 1) "$newErr 个对话出错或被中止" else "有对话出错或被中止")
            doneN > 0 -> deliver(id, TaskNotify.LV_DONE, "任务完成", if (doneN > 1) "$doneN 个对话已结束" else "对话已结束")
        }
        refreshBadges()
    }

    /** v0.4.3：按开关给已打开的账号页面装上/停用接口记录（回到主界面时调用） */
    private fun syncNetLog() {
        val on = Store.netLog
        for ((id, wv) in pages) {
            if (isWebId(id)) continue
            try {
                if (on) {
                    if (docStartOk && netHandlers[id] == null) netHandlers[id] = WebViewCompat.addDocumentStartJavaScript(wv, NETLOG_JS, HARK_ORIGINS)
                    if (isHarkHost(Uri.parse(wv.url ?: "").host)) wv.evaluateJavascript(NETLOG_JS, null)
                } else {
                    netHandlers.remove(id)?.remove()
                    wv.evaluateJavascript(NETLOG_OFF_JS, null)
                }
            } catch (_: Exception) {}
        }
    }

    /** v0.4.2：当前检测快照（输入框附近的按钮 + 运行中标签候选，最多 15 行） */
    private fun snapshot(id: String, cb: (String?) -> Unit) {
        val wv = pages[id] ?: return cb(null)
        try {
            wv.evaluateJavascript("(function(){try{return window.__harkTabsSnap?window.__harkTabsSnap():'检测脚本还没装上（页面没加载完？）'}catch(e){return '快照出错：'+e}})()") { r ->
                val s = try { if (r == null || r == "null") null else org.json.JSONArray("[$r]").getString(0) } catch (_: Exception) { r }
                cb(s)
            }
        } catch (_: Exception) { cb(null) }
    }

    private fun srcName(s: String) = when (s) {
        "stop-btn" -> "规则 停止按钮"; "run-chip" -> "规则 运行中标签"
        "idle" -> "信号消失"; "chip-input" -> "需要输入标签"; "chip-error" -> "异常标签"; else -> s.ifEmpty { "初始状态" }
    }

    /** 记未读、亮角标、发通知；正在看的账号不提醒也不留标 */
    private fun deliver(id: String, lv: Int, title: String, body: String) {
        val acc = Store.accounts.firstOrNull { it.id == id } ?: return
        lastNotifyAt[id] = System.currentTimeMillis()
        if (visible && id == current) { StatusLog.add(id, "结果", "${TaskNotify.label(lv)} · 正在看这个账号，不提醒"); refreshBadges(); return }
        Store.raiseUnread(id, lv)
        refreshBadges()
        if (!TaskNotify.canPost(this)) {
            askNotifPermission()
            if (!TaskNotify.canPost(this)) { StatusLog.add(id, "结果", "${TaskNotify.label(lv)} · 已亮角标，没有通知权限"); return }
        }
        TaskNotify.post(this, acc, lv, title, body)
        StatusLog.add(id, "结果", "${TaskNotify.label(lv)} · 已亮角标并发通知")
    }

    /** 第一次需要时才问通知权限（Android 13+）；在后台时等回到前台再问 */
    private fun askNotifPermission() {
        if (android.os.Build.VERSION.SDK_INT < 33 || askedNotif || TaskNotify.canPost(this)) return
        if (!visible) { needAskNotif = true; return }
        askedNotif = true
        try { notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS) } catch (_: Exception) {}
    }

    private fun onQuota(id: String, json: String?) {
        if (json == null) return
        if (Store.saveQuota(id, json)) rebuildAvatars()
    }

    private fun onPreviewMsg(id: String, view: WebView, profile: androidx.webkit.Profile, json: String?) {
        if (json == null || isFinishing || isDestroyed) return
        val o = try { org.json.JSONObject(json) } catch (_: Exception) { return }
        when (o.optString("kind")) {
            "viewer" -> if (o.optBoolean("open")) mediaOpenPages.add(id) else mediaOpenPages.remove(id)
            "preview" -> {
                if (!visible || id != current || SystemClock.uptimeMillis() - lastWebTouchMs > 2000L) return
                val path = o.optString("path").trim()
                if (path.isNotEmpty()) PreviewViewer.openRemoteFile(this, path)
            }
            "save" -> {
                if (!visible || id != current || SystemClock.uptimeMillis() - lastWebTouchMs > 2000L) return
                val src = o.optString("src").trim()
                val title = o.optString("title").trim().ifEmpty { "image.png" }
                if (src.startsWith("blob:") || src.startsWith("data:")) {
                    val name = URLUtil.guessFileName(if (src.startsWith("data:")) title else src, null, "image/png")
                    view.evaluateJavascript(blobFetchJs(src, name, "image/png"), null)
                    toast("正在保存图片…")
                } else if (src.startsWith("http")) {
                    try {
                        val name = URLUtil.guessFileName(src, null, "image/*")
                        val r = DownloadManager.Request(Uri.parse(src)).apply {
                            setTitle(name); setMimeType("image/*")
                            profile.cookieManager.getCookie(src)?.let { addRequestHeader("Cookie", it) }
                            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                            setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                        }
                        (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(r)
                        toast("开始保存：$name")
                    } catch (e: Exception) { toast("保存失败：${e.message}") }
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface", "ClickableViewAccessibility")
    private fun createPage(a: Account): WebView {
        val pn = profileName(a.id)
        val profile = ProfileStore.getInstance().getOrCreateProfile(pn)
        val wv = WebView(this)
        WebViewCompat.setProfile(wv, pn)
        wv.setBackgroundColor(pal.bg)
        profile.cookieManager.apply { setAcceptCookie(true); setAcceptThirdPartyCookies(wv, true) }
        setupSettings(wv)
        clearTask(a.id)
        wv.setOnTouchListener { _, ev ->
            if (ev.actionMasked == MotionEvent.ACTION_DOWN || ev.actionMasked == MotionEvent.ACTION_UP) lastWebTouchMs = SystemClock.uptimeMillis()
            false
        }

        // 先挂好本机接口，再注入脚本，最后才 loadUrl
        val wml = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        if (wml) {
            WebViewCompat.addWebMessageListener(wv, "HarkTabsNative", HARK_ORIGINS) { _, msg, _, _, _ -> onQuota(a.id, msg.data) }
            WebViewCompat.addWebMessageListener(wv, "HarkTabsNotify", HARK_ORIGINS) { _, msg, _, _, _ -> onPageNotify(a.id, msg.data) }
            WebViewCompat.addWebMessageListener(wv, "HarkTabsStatus", HARK_ORIGINS) { _, msg, _, _, _ -> onStatus(a.id, msg.data) }
            WebViewCompat.addWebMessageListener(wv, "HarkTabsNet", HARK_ORIGINS) { _, msg, _, _, _ -> NetLog.ingest(a.id, msg.data) }
            WebViewCompat.addWebMessageListener(wv, "HarkTabsTask", HARK_ORIGINS) { _, msg, _, _, _ -> onTask(a.id, msg.data) }
            WebViewCompat.addWebMessageListener(wv, "HarkTabsPreview", HARK_ORIGINS) { _, msg, _, _, _ -> onPreviewMsg(a.id, wv, profile, msg.data) }
        } else {
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { onQuota(a.id, s) } }, "HarkTabsNative")
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { onPageNotify(a.id, s) } }, "HarkTabsNotify")
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { onStatus(a.id, s) } }, "HarkTabsStatus")
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { NetLog.ingest(a.id, s) } }, "HarkTabsNet")
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { onTask(a.id, s) } }, "HarkTabsTask")
            wv.addJavascriptInterface(Bridge { s -> runOnUiThread { onPreviewMsg(a.id, wv, profile, s) } }, "HarkTabsPreview")
        }
        val docStart = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        docStartOk = docStart
        if (docStart) {
            try {
                WebViewCompat.addDocumentStartJavaScript(wv, QUOTA_JS, HARK_ORIGINS)
                WebViewCompat.addDocumentStartJavaScript(wv, NOTIFY_JS, HARK_ORIGINS)
                WebViewCompat.addDocumentStartJavaScript(wv, statusJs("docstart"), HARK_ORIGINS)
                WebViewCompat.addDocumentStartJavaScript(wv, TASK_JS, HARK_ORIGINS)
                WebViewCompat.addDocumentStartJavaScript(wv, MEDIA_JS, HARK_ORIGINS)
                // 接口记录：只有打开开关时才装（关掉时移除，见 syncNetLog）
                if (Store.netLog) netHandlers[a.id] = WebViewCompat.addDocumentStartJavaScript(wv, NETLOG_JS, HARK_ORIGINS)
            } catch (e: Exception) { StatusLog.add(a.id, "注入", "文档起始注入失败：${e.message}") }
        }
        StatusLog.add(a.id, "页面", "创建页面 · 文档起始注入${if (docStart) "可用" else "不可用"} · 通道 ${if (wml) "WebMessageListener" else "JavascriptInterface"}")
        // 补注入：脚本自带“已装过就跳过”，重复执行没有副作用
        fun reinject(view: WebView, url: String?) {
            if (!isHarkHost(Uri.parse(url ?: "").host)) return
            view.evaluateJavascript(QUOTA_JS, null); view.evaluateJavascript(NOTIFY_JS, null); view.evaluateJavascript(statusJs("eval"), null)
            view.evaluateJavascript(TASK_JS, null); view.evaluateJavascript(MEDIA_JS, null)
            if (Store.netLog) view.evaluateJavascript(NETLOG_JS, null)
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val u = req.url
                if (u.scheme == "http" || u.scheme == "https") return false
                openOutside(u); return true
            }
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                mediaOpenPages.remove(a.id)
                if (!docStart) reinject(view, url)
            }
            override fun onPageFinished(view: WebView, url: String?) {
                reinject(view, url)
                if (isHarkHost(Uri.parse(url ?: "").host)) view.evaluateJavascript(cssInjectJs(this@MainActivity), null)
            }
            // 单页应用切换地址（pushState）时也补一次
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                reinject(view, url)
            }
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                // 页面进程崩了或被系统回收：把这个页面当作休眠，下次点它再重新打开
                val id = pages.entries.firstOrNull { it.value === view }?.key
                if (id != null) { pages.remove(id); mediaOpenPages.remove(id); container.removeView(view); clearTask(id) }
                try { view.destroy() } catch (_: Exception) {}
                if (id == current) { current = ""; switchTo(id) }
                return true
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(w: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCb?.onReceiveValue(null); fileCb = cb
                return try { fileLauncher.launch(params.createIntent()); true } catch (e: Exception) {
                    fileCb = null; toast("没有可用的文件选择器"); false
                }
            }
            override fun onPermissionRequest(req: PermissionRequest) {
                if (!isHarkHost(req.origin.host)) { req.deny(); return }
                val need = ArrayList<String>()
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in req.resources) need += Manifest.permission.CAMERA
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in req.resources) need += Manifest.permission.RECORD_AUDIO
                if (need.isEmpty()) { req.deny(); return }
                pendingPerm?.deny(); pendingPerm = req
                permLauncher.launch(need.toTypedArray())
            }
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val hit = view.hitTestResult
                val link = if (hit.type == WebView.HitTestResult.SRC_ANCHOR_TYPE) hit.extra else null
                if (link != null && link.startsWith("http")) {
                    val u = Uri.parse(link)
                    if (isHarkHost(u.host)) view.loadUrl(link) else openOutside(u)
                    return false
                }
                return openPopup(a.id, resultMsg) { isHarkHost(it) }
            }
        }
        setDownloads(wv, profile)
        wv.loadUrl(START_URL)
        return wv
    }

    private fun setDownloads(wv: WebView, profile: androidx.webkit.Profile) {
        // blob: / data: 链接（如 Hark 生成的图片、文件）：在页面里读出内容，分段交给本机写进「下载」文件夹
        wv.addJavascriptInterface(BlobSaver(this), "HarkTabsDl")
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try { WebViewCompat.addDocumentStartJavaScript(wv, DL_HOOK_JS, setOf("*")) } catch (_: Exception) {}
        }
        wv.setDownloadListener { url, ua, cd, mime, _ ->
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                val fallback = URLUtil.guessFileName(if (url.startsWith("data:")) "file" else url, cd, mime)
                wv.evaluateJavascript(blobFetchJs(url, fallback, mime ?: ""), null)
                toast("正在保存…")
                return@setDownloadListener
            }
            if (!url.startsWith("http")) { toast("这种下载链接暂不支持"); return@setDownloadListener }
            try {
                val name = URLUtil.guessFileName(url, cd, mime)
                val r = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mime); addRequestHeader("User-Agent", ua); setTitle(name)
                    profile.cookieManager.getCookie(url)?.let { addRequestHeader("Cookie", it) }
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                }
                (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(r)
                toast("开始下载：$name")
            } catch (e: Exception) { toast("下载失败：${e.message}") }
        }
    }

    /** GitHub 页面：独立配置文件 "github"，不算在账号列表里；github.com 以内的链接留在这里，其他网站交给系统浏览器 */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createGithubPage(gid: String): WebView {
        val profile = ProfileStore.getInstance().getOrCreateProfile(profileName(gid))
        val wv = WebView(this)
        WebViewCompat.setProfile(wv, profileName(gid))
        wv.setBackgroundColor(pal.bg)
        profile.cookieManager.apply { setAcceptCookie(true); setAcceptThirdPartyCookies(wv, true) }
        setupSettings(wv)
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val u = req.url
                if ((u.scheme == "http" || u.scheme == "https") && isGithubHost(u.host)) return false
                openOutside(u); return true
            }
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                if (pages[gid] === view) { pages.remove(gid); container.removeView(view) }
                try { view.destroy() } catch (_: Exception) {}
                if (current == gid) { current = ""; switchTo(gid) }
                return true
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(w: WebView, cb: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCb?.onReceiveValue(null); fileCb = cb
                return try { fileLauncher.launch(params.createIntent()); true } catch (e: Exception) {
                    fileCb = null; toast("没有可用的文件选择器"); false
                }
            }
            override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean {
                val hit = view.hitTestResult
                val link = if (hit.type == WebView.HitTestResult.SRC_ANCHOR_TYPE) hit.extra else null
                if (link != null && link.startsWith("http")) {
                    val u = Uri.parse(link)
                    if (isGithubHost(u.host)) view.loadUrl(link) else openOutside(u)
                    return false
                }
                return openPopup(gid, resultMsg) { isGithubHost(it) }
            }
        }
        setDownloads(wv, profile)
        wv.loadUrl(GH_START)
        return wv
    }

    private fun openGithub(url: String) {
        val gid = Store.ghActive()
        switchTo(gid)
        pages[gid]?.loadUrl(url)
    }

    /** 关掉一个网页页面（GitHub 某账号）并在稍后删掉它的配置文件（登录、Cookie、缓存） */
    private fun dropWebProfile(id: String) {
        if (current == id) { current = ""; switchTo(Store.accounts.firstOrNull { it.id == Store.current }?.id ?: Store.accounts.first().id) }
        sleep(id)
        handler.postDelayed({ try { ProfileStore.getInstance().deleteProfile(profileName(id)) } catch (_: Exception) {} }, 2500)
    }

    /** v0.5.0：GitHub 多账号（同桌面版 ghAccounts）：每个 GitHub 账号一个独立配置文件 */
    private fun githubMenu() {
        sheet?.dismiss()
        val act = Store.ghActive()
        val gs = Store.ghAccounts.toList()
        val items = ArrayList<Pair<String, () -> Unit>>()
        for (g in gs) items += ((if (g.id == act) "● " else "○ ") + g.name + (if (pages.containsKey(g.id)) "" else "（休眠）")) to { switchTo(g.id) }
        items += "＋ 添加 GitHub 账号" to {
            val id = Store.newGhId()
            Store.ghAccounts.add(GhAcc(id, "GitHub ${Store.ghAccounts.size + 1}")); Store.saveGh()
            switchTo(id); toast("已添加，在新页面里登录另一个 GitHub 账号")
        }
        items += "重命名「${Store.ghName(act)}」" to {
            input("重命名 GitHub 账号", Store.ghName(act)) { n -> Store.ghAccounts.firstOrNull { it.id == act }?.name = n.take(30); Store.saveGh() }
        }
        if (gs.size > 1) items += "删除「${Store.ghName(act)}」…" to {
            AlertDialog.Builder(this).setTitle("删除“${Store.ghName(act)}”？")
                .setMessage("会清除这个 GitHub 账号在本机的登录状态和缓存，GitHub 上的数据不受影响。")
                .setPositiveButton("删除") { _, _ ->
                    Store.ghAccounts.removeAll { it.id == act }; Store.saveGh()
                    if (Store.ghCurrent == act) Store.ghCurrent = Store.ghAccounts.first().id
                    dropWebProfile(act); tintGh()
                }.setNegativeButton("取消", null).show()
        }
        items += "我的 PR" to { openGithub("https://github.com/pulls") }
        items += "SE-MCRPG 组织" to { openGithub("https://github.com/SE-MCRPG") }
        items += "令牌设置" to { openGithub("https://github.com/settings/personal-access-tokens") }
        items += "刷新" to { val w = pages[act]; switchTo(act); w?.reload() }
        AlertDialog.Builder(this).setTitle("GitHub").setItems(items.map { it.first }.toTypedArray()) { _, which -> items[which].second() }.show()
    }

    // ---------- v0.5.0：账号批量管理 ----------
    private fun batchManage() {
        val list = Store.accounts.toList()
        val names = list.map { a -> a.name + (if (a.pinned) " 📌" else "") + (if (a.flagged) " ✕" else "") + (if (a.hidden) " · 隐藏" else if (Store.isHidden(a)) " · 自动隐藏" else "") + (if (pages.containsKey(a.id)) " · 运行" else "") }.toTypedArray()
        val sel = BooleanArray(list.size)
        val dlg = AlertDialog.Builder(this).setTitle("批量管理：选择账号")
            .setMultiChoiceItems(names, sel) { _, i, on -> sel[i] = on }
            .setPositiveButton("下一步", null)
            .setNeutralButton("全选", null)
            .setNegativeButton("取消", null).create()
        dlg.setOnShowListener {
            dlg.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                val all = !sel.all { it }
                for (i in sel.indices) { sel[i] = all; dlg.listView.setItemChecked(i, all) }
            }
            dlg.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val chosen = list.filterIndexed { i, _ -> sel[i] }
                if (chosen.isEmpty()) { toast("先勾选账号"); return@setOnClickListener }
                dlg.dismiss(); batchAction(chosen)
            }
        }
        dlg.show()
    }

    private fun batchAction(chosen: List<Account>) {
        val n = chosen.size
        val acts = listOf<Pair<String, () -> Unit>>(
            "休眠" to {
                val ids = chosen.map { it.id }.filter { it != current && pages.containsKey(it) }
                ids.forEach { sleep(it) }
                toast("已休眠 ${ids.size} 个" + if (chosen.any { it.id == current }) "（当前账号不休眠）" else "")
            },
            "设为常驻" to {
                chosen.forEach { a -> if (!a.pinned) { a.pinned = true; lastUsed[a.id] = System.currentTimeMillis() } }
                Store.saveAccounts()
                var delay = 300L
                for (a in chosen) if (!pages.containsKey(a.id)) { val id = a.id; handler.postDelayed({ if (isPinned(id)) loadInBackground(id) }, delay); delay += 1500L }
                enforceAlive(); rebuildAvatars(); toast("已设为常驻：$n 个")
            },
            "取消常驻" to { chosen.forEach { it.pinned = false }; Store.saveAccounts(); enforceAlive(); rebuildAvatars(); toast("已取消常驻：$n 个") },
            "标记为不可用" to { chosen.forEach { it.flagged = true }; Store.saveAccounts(); rebuildAvatars(); toast("已标记不可用：$n 个" + autoHideHint()) },
            "取消不可用标记" to { chosen.forEach { it.flagged = false; it.note = "" }; Store.saveAccounts(); rebuildAvatars(); toast("已取消标记：$n 个") },
            "隐藏" to { setHidden(chosen, true) },
            "取消隐藏" to { setHidden(chosen, false) },
            "删除…" to { batchDelete(chosen) },
        )
        AlertDialog.Builder(this).setTitle("对 $n 个账号").setItems(acts.map { it.first }.toTypedArray()) { _, w -> acts[w].second() }
            .setNegativeButton("取消", null).show()
    }

    private fun batchDelete(chosen: List<Account>) {
        if (chosen.size >= Store.accounts.size) { toast("至少要保留一个账号"); return }
        AlertDialog.Builder(this).setTitle("删除 ${chosen.size} 个账号？")
            .setMessage(chosen.joinToString("、") { it.name } + "\n\n会清除这些账号在本机的登录状态、Cookie 和缓存，Hark 上的数据不受影响。无法撤销。")
            .setPositiveButton("删除") { _, _ ->
                val ids = chosen.map { it.id }.toSet()
                val wasCurrent = current in ids
                for (a in chosen) {
                    Store.accounts.remove(a); Store.removeAccountData(a.id); TaskNotify.cancel(this, a.id)
                    if (a.avatar.isNotEmpty()) File(a.avatar).delete()
                    sleep(a.id)
                }
                Store.saveAccounts()
                if (wasCurrent) { current = ""; switchTo(Store.accounts.first().id) }
                handler.postDelayed({
                    for (id in ids) try { ProfileStore.getInstance().deleteProfile(profileName(id)) } catch (_: Exception) {}
                }, 2500)
                rebuildAvatars(); TaskNotify.updateAppBadge(this)
                toast("已删除 ${ids.size} 个账号")
            }
            .setNegativeButton("取消", null).show()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupSettings(wv: WebView) = wv.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        mediaPlaybackRequiresUserGesture = false
        javaScriptCanOpenWindowsAutomatically = true
        setSupportMultipleWindows(true)
        allowFileAccess = false
        textZoom = Store.textZoom
        // 去掉 "; wv" 标记，减少第三方登录页拒绝内嵌浏览器的情况
        userAgentString = userAgentString.replace("; wv", "")
    }

    /** window.open 打开的弹窗：登录类页面放在同一账号的弹窗里，其他外站交给系统浏览器 */
    @SuppressLint("SetJavaScriptEnabled")
    private fun openPopup(accId: String, resultMsg: Message, inScope: (String?) -> Boolean): Boolean {
        val child = WebView(this)
        WebViewCompat.setProfile(child, profileName(accId))
        setupSettings(child)
        child.settings.setSupportMultipleWindows(false)
        val dlg = Dialog(this, android.R.style.Theme_DeviceDefault_NoActionBar)
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(pal.side) }
        box.addView(label("  ✕  关闭弹窗", 14f, pal.sub).apply { setOnClickListener { dlg.dismiss() } }, LinearLayout.LayoutParams(-1, dp(44)))
        box.addView(child, LinearLayout.LayoutParams(-1, 0, 1f))
        dlg.setContentView(box)
        var decided = false
        fun decide(url: String?): Boolean {
            if (decided || url.isNullOrEmpty() || url == "about:blank") return false
            decided = true
            val u = Uri.parse(url)
            if (inScope(u.host) || looksLikeLogin(url)) return false
            openOutside(u); dlg.dismiss(); return true
        }
        child.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                if (decide(req.url.toString())) return true
                if (req.url.scheme != "http" && req.url.scheme != "https") { openOutside(req.url); return true }
                return false
            }
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) { decide(url) }
        }
        child.webChromeClient = object : WebChromeClient() {
            override fun onCloseWindow(window: WebView) { dlg.dismiss() }
        }
        dlg.setOnDismissListener { handler.postDelayed({ try { child.destroy() } catch (_: Exception) {} }, 500) }
        (resultMsg.obj as WebView.WebViewTransport).webView = child
        resultMsg.sendToTarget()
        dlg.show()
        return true
    }

    private fun looksLikeLogin(url: String): Boolean {
        val s = url.lowercase()
        return listOf("accounts.google.", "appleid.apple.", "login", "signin", "sign-in", "auth", "sso", "clerk",
            "stytch", "workos", "microsoftonline", "github.com/session").any { it in s }
    }

    private fun openOutside(u: Uri) {
        try {
            val i = if (u.scheme == "intent") Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME) else Intent(Intent.ACTION_VIEW, u)
            i.addCategory(Intent.CATEGORY_BROWSABLE); i.component = null; i.selector = null
            startActivity(i)
        } catch (e: ActivityNotFoundException) { toast("没有能打开这个链接的应用") } catch (e: Exception) { toast("打不开：${e.message}") }
    }

    private fun showUnsupported() {
        val ver = try { WebViewCompat.getCurrentWebViewPackage(this)?.versionName ?: "未知" } catch (_: Exception) { "未知" }
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(28), dp(48), dp(28), dp(28)) }
        box.addView(label("需要更新系统 WebView", 22f, pal.txt, true))
        box.addView(label("\nHarkTabs 依靠“多配置文件”功能让每个 Hark 账号各自独立登录，但当前手机上的 Android System WebView 版本（$ver）还不支持。\n\n请打开应用商店（vivo 应用商店或 Google Play），搜索并更新“Android System WebView”（或“Google Chrome”），更新后重新打开 HarkTabs。", 15f, pal.sub))
        box.addView(label("去应用商店更新", 16f, pal.acctxt, true).apply {
            gravity = Gravity.CENTER; background = roundRect(pal.active, dp(12).toFloat())
            setOnClickListener {
                try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.google.android.webview"))) }
                catch (_: Exception) { openOutside(Uri.parse("https://play.google.com/store/apps/details?id=com.google.android.webview")) }
            }
        }, LinearLayout.LayoutParams(-1, dp(48)).apply { topMargin = dp(24) })
        container.addView(ScrollView(this).apply { addView(box) })
    }

    // ---------- 侧边栏（底部抽屉） ----------
    /** 抽屉内容：最高约 92% 屏高；账号列表（weight=1）在中间滚动，顶部标题和底部按钮始终可见 */
    class SheetBox(c: android.content.Context) : LinearLayout(c) {
        var maxH = Int.MAX_VALUE
        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val size = MeasureSpec.getSize(heightMeasureSpec)
            val cap = if (MeasureSpec.getMode(heightMeasureSpec) == MeasureSpec.UNSPECIFIED) maxH else min(size, maxH)
            super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(cap, MeasureSpec.AT_MOST))
        }
    }

    /** 侧栏：默认半屏（full=false），往上拖到全屏；从底栏往上滑直接全屏 */
    private fun openSheet(full: Boolean = false) {
        if (sheet?.isShowing == true) return
        val d = BottomSheetDialog(this)
        val dm0 = resources.displayMetrics
        val sheetH = (dm0.heightPixels * 0.92f).toInt()
        val box = SheetBox(this).apply {
            orientation = LinearLayout.VERTICAL
            val dm = resources.displayMetrics
            // ✦ 风格：抽屉铺壁纸（圆角靠 outline 裁），否则和以前一样是纯色圆角
            background = if (UiFx.wallOn(pal)) UiFx.sheet(this@MainActivity, pal, dm.widthPixels, (dm.heightPixels * 0.92f).toInt()) else roundRect(pal.side, dp(18).toFloat())
            outlineProvider = object : android.view.ViewOutlineProvider() {
                override fun getOutline(v: View, o: android.graphics.Outline) { o.setRoundRect(0, 0, v.width, v.height + dp(18), dp(18).toFloat()) }
            }
            clipToOutline = true
            setPadding(dp(14), dp(10), dp(14), dp(18))
            maxH = (dm.heightPixels * 0.92f).toInt()
        }
        // ---- 顶部（固定） ----
        box.addView(View(this).apply { background = roundRect(pal.line, dp(3).toFloat()) },
            LinearLayout.LayoutParams(dp(40), dp(5)).apply { gravity = Gravity.CENTER_HORIZONTAL; bottomMargin = dp(10) })
        // v0.5.5：顶部只留一行标题 + 右边一个「⋯」；操作说明移到 ⋯ → 使用说明
        val head = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        head.addView(label(sheetTitle(), 16f, pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END; UiFx.shade(this, pal) }, LinearLayout.LayoutParams(0, -2, 1f))
        // 常用操作放在标题行右边（半屏时也看得到）：＋ 添加账号、额度总览、设置、⋯ 更多
        fun headBtn(t: String, desc: String, sz: Float, f: () -> Unit) {
            head.addView(label(t, sz, pal.sub).apply {
                gravity = Gravity.CENTER; contentDescription = desc; includeFontPadding = false
                minimumWidth = dp(40); setPadding(dp(10), 0, dp(10), 0)
                background = UiFx.card(this@MainActivity, pal, dp(10).toFloat())
                setOnClickListener { f() }
            }, LinearLayout.LayoutParams(-2, dp(34)).apply { leftMargin = dp(6) })
        }
        headBtn("＋", "添加账号", 18f) { d.dismiss(); addAccount() }
        headBtn("额度", "额度总览", 13f) { d.dismiss(); startActivity(Intent(this, QuotaActivity::class.java)) }
        headBtn("设置", "设置", 13f) { d.dismiss(); startActivity(Intent(this, SettingsActivity::class.java)) }
        headBtn("⋯", "更多", 20f) { sheetMore(d) }
        box.addView(head, LinearLayout.LayoutParams(-1, dp(40)).apply { bottomMargin = dp(4) })
        // 分组标签（有分组时）：全部 + 每个分组，点一下切到那个组；长按 = 那个组的菜单
        val chipBar = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; overScrollMode = View.OVER_SCROLL_NEVER }
        val chipRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        chipBar.addView(chipRow, ViewGroup.LayoutParams(-2, -2))
        box.addView(chipBar, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })

        // ---- 中间：账号列表（可滚动） ----
        val rv = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@MainActivity)
            isNestedScrollingEnabled = true
            overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
            isVerticalScrollBarEnabled = true
        }
        val ad = AccAdapter()
        val secs0 = barSections()
        if (secs0.size > 1) ad.filter = secs0.getOrNull(Switcher.sectionIndex(secs0, anchor()))?.gid
        ad.rows = ad.rebuild()
        rv.adapter = ad
        fun paintChips() {
            chipRow.removeAllViews()
            val secs = barSections()
            if (secs.size <= 1) { chipBar.visibility = View.GONE; return }
            chipBar.visibility = View.VISIBLE
            val all = listOf<Pair<String?, String>>(null to "全部") + secs.map { it.gid to "${it.name} ${it.accounts.size}" }
            for ((gid, name) in all) {
                val on = ad.filter == gid
                chipRow.addView(label(name, 13f, if (on) pal.acctxt else pal.sub, on).apply {
                    gravity = Gravity.CENTER; maxLines = 1; setPadding(dp(14), 0, dp(14), 0)
                    background = if (on) UiFx.active(this@MainActivity, pal, dp(16).toFloat()) else UiFx.card(this@MainActivity, pal, dp(16).toFloat())
                    if (on) UiFx.shade(this, pal)
                    setOnClickListener {
                        if (ad.filter == gid) return@setOnClickListener
                        ad.filter = gid; ad.reload(); paintChips()
                        // 点分组 = 底栏也切到那个组（回到组里上次用的账号）；点「全部」只看不切
                        secs.firstOrNull { it.gid == gid }?.takeIf { s -> s.accounts.none { it.id == current } }?.let { switchTo(Switcher.pickIn(it, lastInGroup)); ad.reload() }
                        rv.scrollToPosition(0)
                    }
                    setOnLongClickListener { if (gid.isNullOrEmpty()) groupsDialog() else groupMenu(gid); true }
                }, LinearLayout.LayoutParams(-2, dp(32)).apply { rightMargin = dp(6) })
            }
            chipBar.post {
                val i = all.indexOfFirst { it.first == ad.filter }
                chipRow.getChildAt(i)?.let { chipBar.smoothScrollTo(maxOf(0, it.left - dp(24)), 0) }
            }
        }
        paintChips()
        val ith = ItemTouchHelper(object : ItemTouchHelper.SimpleCallback(ItemTouchHelper.UP or ItemTouchHelper.DOWN, 0) {
            override fun isLongPressDragEnabled() = false
            override fun getDragDirs(r: RecyclerView, vh: RecyclerView.ViewHolder): Int =
                if (vh is AccAdapter.VH) super.getDragDirs(r, vh) else 0
            override fun onMove(r: RecyclerView, a: RecyclerView.ViewHolder, b: RecyclerView.ViewHolder): Boolean {
                val from = a.bindingAdapterPosition; val to = b.bindingAdapterPosition
                // v0.5.3：只在同一个分组里拖动（同电脑版）
                if (!ad.canSwap(from, to)) return false
                Collections.swap(ad.rows, from, to); ad.notifyItemMoved(from, to); return true
            }
            override fun onSwiped(vh: RecyclerView.ViewHolder, dir: Int) {}
            override fun onSelectedChanged(vh: RecyclerView.ViewHolder?, actionState: Int) {
                super.onSelectedChanged(vh, actionState)
                // 拖动排序时暂时禁止抽屉被拖动，避免手势被抽屉抢走
                if (actionState == ItemTouchHelper.ACTION_STATE_DRAG) d.behavior.isDraggable = false
            }
            override fun clearView(r: RecyclerView, vh: RecyclerView.ViewHolder) {
                super.clearView(r, vh); d.behavior.isDraggable = true; ad.commitOrder(); rebuildAvatars()
            }
        })
        ith.attachToRecyclerView(rv)
        ad.ith = ith
        box.addView(rv, LinearLayout.LayoutParams(-1, 0, 1f))

        d.setContentView(box, ViewGroup.LayoutParams(-1, sheetH))
        // 半屏 ↔ 全屏：不按内容高度，半屏停在 55%，往上拖到 92%（顶部留出状态栏一截）
        d.behavior.isFitToContents = false
        d.behavior.halfExpandedRatio = 0.55f
        d.behavior.expandedOffset = dm0.heightPixels - sheetH
        d.behavior.skipCollapsed = true
        val startState = if (full) BottomSheetBehavior.STATE_EXPANDED else BottomSheetBehavior.STATE_HALF_EXPANDED
        d.behavior.state = startState
        d.setOnShowListener {
            d.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)?.apply {
                setBackgroundColor(Color.TRANSPARENT)
                layoutParams = layoutParams.apply { height = sheetH }
            }
            d.behavior.skipCollapsed = true
            d.behavior.state = startState
            // 把当前账号滚到可见位置
            val i = ad.rows.indexOfFirst { it is Row.Acc && it.a.id == current }
            if (i >= 0) rv.scrollToPosition(i)
        }
        d.setOnDismissListener { if (sheet === d) { sheet = null; sheetAdapter = null } }
        sheet = d; sheetAdapter = ad
        d.show()
    }

    private fun sheetTitle(): String {
        val pinnedN = Store.accounts.count { it.pinned }
        val hiddenN = Store.accounts.count { Store.isHidden(it) }
        return "${Store.accounts.size} 个账号" + (if (pinnedN > 0) " · $pinnedN 常驻" else "") +
            (if (hiddenN > 0) " · $hiddenN 隐藏" + (if (Store.showHidden) "（显示中）" else "") else "")
    }

    /** v0.5.5 抽屉右上角 ⋯：不常用的操作都放这里 */
    private fun sheetMore(d: Dialog) {
        val hiddenN = Store.accounts.count { Store.isHidden(it) }
        val items = ArrayList<Pair<String, () -> Unit>>()
        // 远控按钮已从侧栏底部移走（入口在底栏右下角）；右下角关着时在这里留一个入口
        if (Store.paired() && !Store.showRemoteButton) items += "打开远控" to { d.dismiss(); startActivity(Intent(this, CodexActivity::class.java)) }
        items += "分组管理" to { groupsDialog() }
        items += "批量管理" to { d.dismiss(); batchManage() }
        items += ((if (Store.showHidden) "☑ " else "☐ ") + "显示已隐藏账号" + if (hiddenN > 0) "（$hiddenN 个）" else "") to {
            Store.showHidden = !Store.showHidden; rebuildAvatars(); d.dismiss(); openSheet()
        }
        items += "粘贴链接打开（当前账号）" to { d.dismiss(); pasteLinkDialog(linkTarget()) }
        // GitHub 只在底栏右下角按钮里打开（点一下）和管理（长按）；这里只放开关
        items += ((if (Store.showGhButton) "☑ " else "☐ ") + "在底栏右下角显示 GitHub") to {
            Store.showGhButton = !Store.showGhButton; rebuildAvatars()
            toast(if (Store.showGhButton) "已显示：点右下角打开 GitHub，长按管理账号" else "已隐藏底栏 GitHub 按钮")
        }
        items += ((if (Store.showRemoteButton) "☑ " else "☐ ") + "在底栏右下角显示远控") to {
            Store.showRemoteButton = !Store.showRemoteButton; rebuildAvatars()
            toast(if (Store.showRemoteButton) "已显示：点右下角打开远控" + (if (Store.paired()) "" else "（要先和电脑配对）") else "已隐藏底栏远控按钮")
        }
        items += "使用说明" to {
            AlertDialog.Builder(this).setTitle("使用说明").setMessage(HELP_TEXT).setPositiveButton("知道了", null).show()
        }
        AlertDialog.Builder(this).setItems(items.map { it.first }.toTypedArray()) { _, w -> items[w].second() }.show()
    }

    /** v0.5.3 抽屉里的一行：分组标题（gid 为空 = 未分组）或账号 */
    sealed class Row {
        class Head(val gid: String, val name: String, val count: Int, val collapsed: Boolean, val pinned: Boolean) : Row()
        class Acc(val a: Account) : Row()
    }

    inner class AccAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        var ith: ItemTouchHelper? = null
        /** 只看某个分组（gid，"" = 未分组）；null = 全部（按分组列出） */
        var filter: String? = null
        var rows: MutableList<Row> = buildRows()
        fun rebuild() = buildRows()

        /** 没有分组时和以前一样是一整列；有分组时：分组（置顶在前）→ 未分组 */
        private fun buildRows(): MutableList<Row> {
            val out = ArrayList<Row>()
            filter?.let { f ->
                val sec = barSections().firstOrNull { it.gid == f }
                if (sec != null) { sec.accounts.forEach { out.add(Row.Acc(it)) }; return out }
                filter = null
            }
            // v0.5.5：隐藏的账号不显示（打开「显示已隐藏账号」时显示，变淡）；自动隐藏的不可用账号同样处理。
            // 当前账号即使刚被隐藏也先留着（和底栏一样），切走后才消失
            val vis = Switcher.visible(Store.accounts, Store.showHidden, keep = anchor(), autoHideFlagged = Store.autoHideFlagged)
            if (Store.groups.isEmpty()) { vis.forEach { out.add(Row.Acc(it)) }; return out }
            for (g in Store.groups) {
                val accs = vis.filter { it.groupId == g.id }
                out.add(Row.Head(g.id, g.name, accs.size, g.collapsed, g.pinned))
                if (!g.collapsed) accs.forEach { out.add(Row.Acc(it)) }
            }
            val ung = vis.filter { Store.groupOf(it.groupId) == null }
            if (ung.isNotEmpty()) { out.add(Row.Head("", "未分组", ung.size, false, false)); ung.forEach { out.add(Row.Acc(it)) } }
            return out
        }

        @SuppressLint("NotifyDataSetChanged")
        fun reload() { rows = buildRows(); notifyDataSetChanged() }

        fun canSwap(from: Int, to: Int): Boolean {
            val x = rows.getOrNull(from) as? Row.Acc ?: return false
            val y = rows.getOrNull(to) as? Row.Acc ?: return false
            return x.a.groupId == y.a.groupId
        }

        /** 拖动结束：按抽屉里的顺序重排看得见的账号（折叠的组、隐藏的账号留在原位） */
        fun commitOrder() {
            val shown = rows.filterIsInstance<Row.Acc>().map { it.a }
            val out = Switcher.reorderSubset(Store.accounts.toList(), shown)
            Store.accounts.clear(); Store.accounts.addAll(out)
            Store.commitGroups()
            rows = buildRows()
        }

        inner class HeadVH(val row: LinearLayout, val chev: TextView, val name: TextView, val count: TextView) : RecyclerView.ViewHolder(row)

        override fun getItemViewType(position: Int) = if (rows[position] is Row.Head) 1 else 0
        inner class VH(val row: LinearLayout, val av: AvatarView, val name: TextView, val ago: TextView, val info: TextView, val info2: TextView,
                       val dot: TextView, val handle: TextView) : RecyclerView.ViewHolder(row)

        @SuppressLint("ClickableViewAccessibility")
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val c = this@MainActivity
            if (viewType == 1) {
                val row = LinearLayout(c).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(6), dp(8), dp(8), dp(4))
                    layoutParams = RecyclerView.LayoutParams(-1, -2)
                }
                val chev = label("▾", 13f, pal.dim).apply { gravity = Gravity.CENTER }
                row.addView(chev, LinearLayout.LayoutParams(dp(20), -2))
                val name = label("", 13f, pal.sub, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
                row.addView(name, LinearLayout.LayoutParams(0, -2, 1f))
                val count = label("", 12f, pal.dim)
                row.addView(count, LinearLayout.LayoutParams(-2, -2))
                return HeadVH(row, chev, name, count)
            }
            val row = LinearLayout(c).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(8), dp(6), dp(4), dp(6))
                minimumHeight = dp(66)
                layoutParams = RecyclerView.LayoutParams(-1, -2).apply { bottomMargin = dp(4) }
            }
            val av = AvatarView(c)
            row.addView(av, LinearLayout.LayoutParams(dp(42), dp(42)))
            val col = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(10), 0, dp(6), 0) }
            // 第一行：只放名字，占满整行（更新时间移到第三行）
            val nameRow = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
            val name = label("", 15f, pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
            nameRow.addView(name, LinearLayout.LayoutParams(0, -2, 1f))
            col.addView(nameRow, LinearLayout.LayoutParams(-1, -2))
            val ago = label("", 11f, pal.dim).apply { visibility = View.GONE }
            val info = label("", 13f, pal.sub, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
            val info2 = label("", 11f, pal.dim).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
            col.addView(info); col.addView(info2)
            row.addView(col, LinearLayout.LayoutParams(0, -2, 1f))
            val dot = label("", 11f, pal.dim)
            row.addView(dot, LinearLayout.LayoutParams(-2, -2).apply { rightMargin = dp(2) })
            val handle = label("≡", 22f, pal.dim).apply { gravity = Gravity.CENTER }
            row.addView(handle, LinearLayout.LayoutParams(dp(40), dp(54)))
            val vh = VH(row, av, name, ago, info, info2, dot, handle)
            handle.setOnTouchListener { _, e -> if (e.actionMasked == MotionEvent.ACTION_DOWN) ith?.startDrag(vh); false }
            return vh
        }

        override fun getItemCount() = rows.size

        override fun onBindViewHolder(vh: RecyclerView.ViewHolder, pos: Int) {
            val r = rows[pos]
            if (r is Row.Head) {
                val h = vh as HeadVH
                h.chev.text = if (r.gid.isEmpty()) "" else if (r.collapsed) "▸" else "▾"
                h.name.text = (if (r.pinned) "📌 " else "") + r.name
                if (UiFx.on(pal)) h.name.setTextColor(pal.acctxt)
                h.count.text = "${r.count}"
                h.row.setOnClickListener {
                    val g = Store.groupOf(r.gid) ?: return@setOnClickListener
                    g.collapsed = !g.collapsed; Store.saveGroups(); reload()
                }
                h.row.setOnLongClickListener { if (r.gid.isEmpty()) groupsDialog() else groupMenu(r.gid); true }
                return
            }
            val h = vh as VH
            val a = (r as Row.Acc).a
            val cur = a.id == current
            h.row.background = if (cur) UiFx.active(this@MainActivity, pal, dp(12).toFloat())
                else if (UiFx.on(pal)) UiFx.card(this@MainActivity, pal, dp(12).toFloat()) else roundRect(pal.card, dp(12).toFloat())
            h.av.set(a, cur, pinned = a.pinned, badge = LiveStatus.badge(a.id))
            val hid = Store.isHidden(a)
            h.name.text = if (hid) "${a.name}（已隐藏）" else a.name
            h.name.setTextColor(if (cur) pal.acctxt else pal.txt)
            UiFx.shade(h.name, pal, off = !cur)
            h.row.alpha = if (hid) 0.55f else 1f
            val q = Store.quota(a.id)
            val look = quotaLook(a, q, pal)
            h.info.text = look.primary
            h.info.setTextColor(look.primaryColor)
            h.info2.text = look.secondary
            h.info2.visibility = if (look.secondary.isEmpty()) View.GONE else View.VISIBLE
            val alive = pages.containsKey(a.id)
            h.dot.text = if (alive) "● 运行" else "○ 休眠"
            h.dot.setTextColor(if (alive) pal.ok else pal.dim)
            h.row.setOnClickListener { sheet?.dismiss(); switchTo(a.id) }
            h.row.setOnLongClickListener { accountMenu(a); true }
        }
    }

    // ---------- v0.5.3：账号分组（同电脑版：只用于显示、排序和管理账号） ----------
    private fun afterGroupChange() { rebuildAvatars() }

    private fun moveToGroupDialog(a: Account) {
        val gs = Store.groups.toList()
        val items = ArrayList<Pair<String, () -> Unit>>()
        for (g in gs) items += ((if (a.groupId == g.id) "● " else "○ ") + (if (g.pinned) "📌 " else "") + g.name) to {
            a.groupId = g.id; Store.commitGroups(); afterGroupChange()
        }
        items += "＋ 新建分组…" to {
            input("新建分组", "新分组 ${Store.groups.size + 1}") { n -> val g = Store.createGroup(n); a.groupId = g.id; Store.commitGroups(); afterGroupChange() }
        }
        if (a.groupId.isNotEmpty()) items += "移出分组" to { a.groupId = ""; Store.commitGroups(); afterGroupChange() }
        AlertDialog.Builder(this).setTitle("把“${a.name}”移到").setItems(items.map { it.first }.toTypedArray()) { _, w -> items[w].second() }
            .setNegativeButton("取消", null).show()
    }

    /** 分组标题长按：改名 / 置顶 / 上移下移 / 折叠 / 删除 */
    private fun groupMenu(id: String) {
        val g = Store.groupOf(id) ?: return
        val n = Store.accounts.count { it.groupId == id }
        val same = Store.groups.filter { it.pinned == g.pinned }
        val i = same.indexOfFirst { it.id == id }
        val items = ArrayList<Pair<String, () -> Unit>>()
        items += "改名" to { input("分组改名", g.name) { v -> g.name = v.take(20); Store.commitGroups(); afterGroupChange() } }
        items += (if (g.pinned) "取消置顶" else "置顶") to { Store.setPinned(id, !g.pinned); afterGroupChange() }
        if (i > 0) items += "上移" to { Store.moveGroup(id, -1); afterGroupChange() }
        if (i in 0 until same.size - 1) items += "下移" to { Store.moveGroup(id, 1); afterGroupChange() }
        items += (if (g.collapsed) "展开" else "折叠") to { g.collapsed = !g.collapsed; Store.saveGroups(); afterGroupChange() }
        items += ("删除分组…" + if (n > 0) "（$n 个账号移到未分组）" else "") to {
            AlertDialog.Builder(this).setTitle("删除分组“${g.name}”？")
                .setMessage(if (n > 0) "组里的 $n 个账号会移到「未分组」，账号本身不会被删除。" else "这个分组里没有账号。")
                .setPositiveButton("删除分组") { _, _ -> Store.deleteGroup(id); afterGroupChange() }
                .setNegativeButton("取消", null).show()
        }
        AlertDialog.Builder(this).setTitle((if (g.pinned) "📌 " else "") + g.name).setItems(items.map { it.first }.toTypedArray()) { _, w -> items[w].second() }
            .setNegativeButton("关闭", null).show()
    }

    /** 抽屉底部「分组」：列出所有分组，点一个管理它；可新建、全部展开 / 折叠 */
    private fun groupsDialog() {
        val gs = Store.groups.toList()
        val items = ArrayList<Pair<String, () -> Unit>>()
        for (g in gs) items += ((if (g.pinned) "📌 " else "") + g.name + "（${Store.accounts.count { it.groupId == g.id }}）") to { groupMenu(g.id) }
        items += "＋ 新建分组…" to { input("新建分组", "新分组 ${Store.groups.size + 1}") { n -> Store.createGroup(n); afterGroupChange() } }
        if (gs.isNotEmpty()) {
            items += "全部展开" to { Store.groups.forEach { it.collapsed = false }; Store.saveGroups(); afterGroupChange() }
            items += "全部折叠" to { Store.groups.forEach { it.collapsed = true }; Store.saveGroups(); afterGroupChange() }
        }
        AlertDialog.Builder(this).setTitle(if (gs.isEmpty()) "分组（还没有分组）" else "分组").setItems(items.map { it.first }.toTypedArray()) { _, w -> items[w].second() }
            .setNegativeButton("关闭", null).show()
    }

    // ---------- v0.5.3：电脑同步 ----------
    /** quiet：启动时自动同步，只在有变化或配对失效时提示，连不上（比如不在家）不打扰 */
    // ---------- 电脑 MCP 的批准卡片（PhoneApprovals）----------
    // HarkTabs 自己画的原生卡片，盖在账号页面底部（不在网页里，网页伪造不了）；只在对应的账号是当前页面时显示。
    // 内容是电脑给的固定字段：标题、详情、2–3 个按钮；电脑和手机谁先回答算谁的，在电脑上回答了这里会自动消失。
    private val approvalListener: () -> Unit = { renderApproval(); refreshBadges() }
    private var approvalBox: LinearLayout? = null
    private var approvalWho: TextView? = null
    private var approvalLeft: TextView? = null
    private var approvalShown = ""
    private var approvalBusy = false

    /** 详情区最多这么高，再多在里面滚动（整张卡片大约不超过内容区的 45%） */
    private class MaxScroll(c: android.content.Context) : ScrollView(c) {
        var maxH = 0
        override fun onMeasure(widthSpec: Int, heightSpec: Int) {
            super.onMeasure(widthSpec, if (maxH > 0) View.MeasureSpec.makeMeasureSpec(maxH, View.MeasureSpec.AT_MOST) else heightSpec)
        }
    }

    private val approvalTick = object : Runnable {
        override fun run() {
            val card = PhoneApprovals.cardsFor(current).firstOrNull { it.id == approvalShown }
            if (card == null) { renderApproval(); return }
            val s = ((card.expiresAt - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
            approvalLeft?.text = if (s > 0) "${if (s >= 60) "${s / 60} 分 " else ""}${s % 60} 秒内不回答就按「拒绝」处理" else "已超时，按「拒绝」处理"
            handler.postDelayed(this, 1000)
        }
    }

    private fun renderApproval() {
        if (!supported || !::container.isInitialized) return
        val list = if (current.isEmpty() || isWebId(current)) emptyList() else PhoneApprovals.cardsFor(current)
        val card = list.firstOrNull()
        handler.removeCallbacks(approvalTick)
        if (card == null) { approvalBox?.visibility = View.GONE; approvalShown = ""; approvalBusy = false; return }
        val acc = Store.accounts.firstOrNull { it.id == card.phoneId }
        if (card.id != approvalShown || approvalBox == null) { approvalBox?.let { container.removeView(it) }; approvalBox = buildApprovalBox(card); approvalShown = card.id; approvalBusy = false }
        approvalWho?.text = (if (acc != null) "「${acc.name}」" else "电脑上的账号（手机上没对上）") + " · HarkTabs 批准" +
            (if (list.size > 1) "　还有 ${list.size - 1} 个" else "")
        approvalBox?.apply { visibility = View.VISIBLE; bringToFront() }
        handler.post(approvalTick)
    }

    private fun buildApprovalBox(card: PhoneApprovals.Card): LinearLayout {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundRect(pal.card, dp(14).toFloat(), dp(1), pal.warn)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            elevation = dp(16).toFloat()
            isClickable = true   // 卡片上的点按不漏到下面的网页
        }
        approvalWho = label("", 12f, pal.warn).also { box.addView(it, LinearLayout.LayoutParams(-1, -2)) }
        box.addView(label(card.message, 15f, pal.txt, bold = true).apply { setPadding(0, dp(6), 0, dp(6)) }, LinearLayout.LayoutParams(-1, -2))
        val scroll = MaxScroll(this).apply {
            maxH = maxOf(dp(80), (container.height * 0.45).toInt() - dp(130))
            background = roundRect(pal.bg, dp(9).toFloat(), dp(1), pal.line)
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }
        scroll.addView(TextView(this).apply {
            text = card.detail; textSize = 12.5f; setTextColor(pal.txt); setLineSpacing(0f, 1.15f)
            typeface = Fonts.ui(this@MainActivity); setTextIsSelectable(true)
        })
        box.addView(scroll, LinearLayout.LayoutParams(-1, -2))
        approvalLeft = label("", 11.5f, pal.sub).apply { setPadding(0, dp(6), 0, dp(2)) }.also { box.addView(it, LinearLayout.LayoutParams(-1, -2)) }
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END }
        val btns = ArrayList<TextView>()
        card.buttons.forEachIndexed { i, text ->
            val allow = i != card.cancelId && i == card.buttons.size - 1
            val b = label(text, 14f, if (i == card.cancelId) pal.bad else if (allow) Color.WHITE else pal.txt).apply {
                gravity = Gravity.CENTER
                background = roundRect(if (allow) pal.acc else pal.hover, dp(9).toFloat())
                setPadding(dp(14), dp(8), dp(14), dp(8))
                isEnabled = false; alpha = 0.5f
                setOnClickListener {
                    if (approvalBusy) return@setOnClickListener
                    approvalBusy = true
                    btns.forEach { x -> x.isEnabled = false; x.alpha = 0.5f }
                    PhoneApprovals.answer(card, i) { ok, msg ->
                        approvalBusy = false
                        if (!ok) {
                            toast(msg)
                            if (approvalShown == card.id) btns.forEach { x -> x.isEnabled = true; x.alpha = 1f }
                        }
                        renderApproval()
                    }
                }
            }
            btns.add(b)
            row.addView(b, LinearLayout.LayoutParams(-2, -2).apply { leftMargin = dp(8) })
        }
        // 「信任此账号」：选 15 分钟 / 1 小时 / 4 小时；这张按「允许一次」处理，之后这个账号的请求在期限内由电脑自动允许一次（只在电脑内存里，重启失效）
        if (ApprovalsWire.canTrust(card.buttons.size, card.cancelId, card.noTrust)) {  // noTrust 卡片不显示信任按钮
            val once = card.buttons[ApprovalsWire.ALLOW_ONCE]
            val t = label("信任此账号 ▾", 14f, pal.acc).apply {
                gravity = Gravity.CENTER
                background = roundRect(pal.hover, dp(9).toFloat(), dp(1), pal.acc)
                setPadding(dp(12), dp(8), dp(12), dp(8))
                isEnabled = false; alpha = 0.5f
                setOnClickListener {
                    if (approvalBusy) return@setOnClickListener
                    val mins = ApprovalsWire.TRUST_MINUTES
                    val names = mins.map { m -> if (m % 60 == 0) "${m / 60} 小时" else "$m 分钟" }.toTypedArray()
                    AlertDialog.Builder(this@MainActivity).setTitle("信任这个账号多久？")
                        .setItems(names) { _, w ->
                            if (approvalBusy || approvalShown != card.id) return@setItems
                            approvalBusy = true
                            btns.forEach { x -> x.isEnabled = false; x.alpha = 0.5f }
                            PhoneApprovals.answer(card, ApprovalsWire.ALLOW_ONCE, mins[w] * 60_000L) { ok, msg ->
                                approvalBusy = false
                                if (!ok) {
                                    toast(msg)
                                    if (approvalShown == card.id) btns.forEach { x -> x.isEnabled = true; x.alpha = 1f }
                                } else toast("已信任 ${names[w]}：期间这个账号的请求自动「$once」")
                                renderApproval()
                            }
                        }
                        .setNegativeButton("取消", null).show()
                }
            }
            btns.add(t)
            // 单独一行放在按钮下面（手机窄，和 2–3 个按钮挤一行会放不下）
            val row2 = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END }
            row2.addView(t, LinearLayout.LayoutParams(-2, -2))
            box.addView(row, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(6) })
            box.addView(row2, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(6) })
        } else box.addView(row, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(6) })
        // 新卡片出现后按钮先禁用一会儿，避免正在网页底部打字 / 点按时误点到「允许」
        handler.postDelayed({ if (approvalShown == card.id && !approvalBusy) btns.forEach { it.isEnabled = true; it.alpha = 1f } }, 1200)
        container.addView(box, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM).apply { setMargins(dp(8), 0, dp(8), dp(8)) })
        return box
    }

    /** 自动连接记住的电脑（打开 App、回到前台）：网络原因连不上时稍后再试两次，最后还不行提示一次 */
    private var connectHinted = false
    private fun syncNow(quiet: Boolean, attempt: Int = 1) {
        PhoneSync.start(this) { r ->
            afterSync(r, quiet)
            if (isFinishing || isDestroyed) return@start
            val st = PhoneSync.status()
            if (st.phase == PairLogic.Phase.CONNECTED) { connectHinted = false; PhoneApprovals.stop(); PhoneApprovals.start(this); return@start } // 重新连上：批准卡片立刻重新轮询
            val wait = if (quiet) PairLogic.retryDelay(st, attempt) else null
            if (wait != null) handler.postDelayed({ if (!isFinishing && !isDestroyed && PhoneSync.status().phase == PairLogic.Phase.FAILED) syncNow(true, attempt + 1) }, wait)
            else if (quiet && st.phase == PairLogic.Phase.FAILED && st.retry && !connectHinted) {
                connectHinted = true
                Toast.makeText(this, "连不上电脑：${st.reason}。可在 设置 → 电脑同步 点「连接」重试", Toast.LENGTH_LONG).show()
            }
        }
    }

    /** toast=false：调用方已经提示过结果（扫码配对时 confirmPair 自己会提示），这里只刷新界面 */
    private fun afterSync(r: PhoneSync.Result?, quiet: Boolean, toast: Boolean = true) {
        if (r == null || isFinishing || isDestroyed) return
        if (r.ok) { if (supported) reconcile(); rebuildAvatars(); TaskNotify.updateAppBadge(this) }
        // 刚写进登录的账号：页面开着的话重新加载一次，用上新的登录
        for (id in PhoneSync.takeReload()) pages[id]?.reload()
        val show = toast && (!quiet || (r.ok && (r.added > 0 || r.removed > 0 || r.restored > 0 || r.loginIds.isNotEmpty())) || (!r.ok && r.msg.startsWith("配对已失效")))
        if (show) Toast.makeText(this, r.msg, Toast.LENGTH_LONG).show()
    }

    // ---------- 账号操作 ----------
    private fun input(title: String, value: String, ok: (String) -> Unit) {
        val et = EditText(this).apply { setText(value); setSelection(value.length); inputType = InputType.TYPE_CLASS_TEXT; isSingleLine = true }
        val wrap = FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(et) }
        AlertDialog.Builder(this).setTitle(title).setView(wrap)
            .setPositiveButton("确定") { _, _ -> val s = et.text.toString().trim(); if (s.isNotEmpty()) ok(s) }
            .setNegativeButton("取消", null).show()
    }

    private fun addAccount() {
        input("添加账号", "账号${Store.accounts.size + 1}") { name ->
            val a = Account(Store.newId(), name)
            Store.accounts.add(a); Store.saveAccounts()
            switchTo(a.id)
            toast("已添加，在新页面里登录这个 Hark 账号即可")
        }
    }

    // ---------- v0.5.2：邮件验证链接在 HarkTabs 里打开 ----------
    /** 链接要打开到的 Hark 账号：当前是 GitHub 页时用上次的 Hark 账号 */
    private fun linkTarget(): Account =
        Store.accounts.firstOrNull { it.id == current } ?: Store.accounts.firstOrNull { it.id == Store.current } ?: Store.accounts.first()

    private fun extractUrl(text: CharSequence?): String? {
        val t = text?.toString()?.trim() ?: return null
        return Regex("https?://[^\\s<>\"'，。）)]+", RegexOption.IGNORE_CASE).find(t)?.value
    }

    private fun isHarkLink(url: String?): Boolean {
        val u = try { Uri.parse(url ?: return false) } catch (_: Exception) { return false }
        return u.scheme.equals("https", true) && isHarkHost(u.host)
    }

    private fun clipText(): CharSequence? = try {
        val cm = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
        val clip = cm.primaryClip
        if (clip != null && clip.itemCount > 0) clip.getItemAt(0).coerceToText(this) else null
    } catch (_: Exception) { null }

    private fun linkHash(url: String): String = try {
        java.security.MessageDigest.getInstance("SHA-256").digest(url.toByteArray()).take(12).joinToString("") { "%02x".format(it) }
    } catch (_: Exception) { url.hashCode().toString() }

    /** 只写主机和路径，不写 ?后面的参数（里面有验证令牌） */
    private fun safeUrl(url: String): String = try { Uri.parse(url).let { "${it.host}${it.path ?: ""}" } } catch (_: Exception) { "?" }

    private var clipDialog: AlertDialog? = null
    private fun checkClipboard() {
        if (clipDialog?.isShowing == true || Store.accounts.isEmpty()) return
        val url = extractUrl(clipText()) ?: return
        if (!isHarkLink(url)) return
        val h = linkHash(url)
        if (h == Store.lastClipHash) return
        Store.lastClipHash = h
        val a = linkTarget()
        clipDialog = AlertDialog.Builder(this).setTitle("检测到 Hark 链接")
            .setMessage("在当前账号「${a.name}」打开？\n\n${safeUrl(url)}")
            .setPositiveButton("打开") { _, _ -> openLinkIn(a, url) }
            .setNegativeButton("忽略", null).show()
    }

    /** 在指定账号的页面里打开链接，并切到那个账号 */
    private fun openLinkIn(a: Account, url: String) {
        sheet?.dismiss()
        if (current != a.id) switchTo(a.id)
        val wv = pages[a.id]
        if (wv == null) { toast("页面没能打开"); return }
        wv.loadUrl(url)
        StatusLog.add(a.id, "链接", "打开 ${safeUrl(url)}")
        toast("已在「${a.name}」打开链接")
    }

    /** 检查用户粘贴/外部传来的链接：hark.com 直接开；别的 https 主机（邮件点击跟踪跳转）先确认 */
    private fun tryOpenLink(a: Account, raw: String) {
        val url = extractUrl(raw)
        if (url == null) { toast("没找到链接"); return }
        val u = Uri.parse(url)
        if (!u.scheme.equals("https", true) || u.host.isNullOrEmpty()) { toast("只支持 https 链接"); return }
        if (isHarkHost(u.host)) { openLinkIn(a, url); return }
        AlertDialog.Builder(this).setTitle("不是 hark.com 的链接")
            .setMessage("这个链接的网站是：\n${u.host}\n\n可能是邮件的点击跟踪跳转，最后会转到 Hark。确定在「${a.name}」里打开？")
            .setPositiveButton("打开") { _, _ -> openLinkIn(a, url) }
            .setNegativeButton("取消", null).show()
    }

    private fun pasteLinkDialog(a: Account) {
        val pre = extractUrl(clipText()) ?: ""
        val et = EditText(this).apply {
            setText(pre); setSelection(pre.length); hint = "https://hark.com/..."
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI; isSingleLine = true
        }
        val wrap = FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(et) }
        AlertDialog.Builder(this).setTitle("粘贴链接，在「${a.name}」打开").setView(wrap)
            .setPositiveButton("打开") { _, _ -> val s = et.text.toString().trim(); if (s.isNotEmpty()) { if (s == pre) Store.lastClipHash = linkHash(s); tryOpenLink(a, s) } }
            .setNegativeButton("取消", null).show()
    }

    /** 从“打开方式”传进来的 https hark.com 链接：在当前账号打开 */
    private fun handleViewIntent(i: Intent?): Boolean {
        if (i?.action != Intent.ACTION_VIEW) return false
        val url = i.dataString ?: return false
        // v0.5.3：电脑同步的配对链接（系统相机扫码打开）
        if (i.data?.scheme.equals("harktabs", true)) {
            i.action = null
            val p = PhoneSync.parse(url)
            if (p == null) toast("配对链接不对，请在电脑上重新显示二维码") else { sheet?.dismiss(); confirmPair(this, p) { r -> afterSync(r, false, toast = false) } }
            return true
        }
        if (!supported || Store.accounts.isEmpty()) return true
        i.action = null   // 旋转/重建时不要再开一次
        if (isHarkLink(url)) openLinkIn(linkTarget(), url) else tryOpenLink(linkTarget(), url)
        return true
    }

    private fun accountMenu(a: Account) {
        val flagItem = if (a.flagged) "取消标记（现在：不可用）" else "标记为不可用…"
        val canSleep = pages.containsKey(a.id) && a.id != current
        val sleepItem = when {
            a.id == current -> "立即休眠（当前账号，不可用）"
            !pages.containsKey(a.id) -> "立即休眠（已在休眠）"
            else -> "立即休眠"
        }
        // (文字, 是否可点, 动作)
        val items: List<Triple<String, Boolean, () -> Unit>> = listOf(
            Triple("重命名", true) { input("重命名", a.name) { a.name = it; Store.saveAccounts(); rebuildAvatars() } },
            Triple(if (a.pinned) "取消常驻" else "设为常驻", true) { togglePin(a) },
            Triple(if (a.hidden) "取消隐藏" else "隐藏（不在侧边栏和底栏显示）", true) { setHidden(listOf(a), !a.hidden) },
            Triple("移到分组…" + (Store.groupOf(a.groupId)?.let { "（现在：${it.name}）" } ?: ""), true) { moveToGroupDialog(a) },
            Triple(sleepItem, canSleep) { sleep(a.id); toast("“${a.name}”已休眠") },
            Triple("更换头像", true) { avatarFor = a.id; try { pickImage.launch("image/*") } catch (_: Exception) { toast("没有可用的图片选择器") } },
            Triple("恢复字母头像", true) { if (a.avatar.isNotEmpty()) File(a.avatar).delete(); a.avatar = ""; Store.saveAccounts(); rebuildAvatars() },
            Triple(flagItem, true) { if (a.flagged) { a.flagged = false; a.note = ""; Store.saveAccounts(); rebuildAvatars(); toast("已取消标记") } else flagDialog(a) },
            Triple("重新加载页面", true) { pages[a.id]?.reload() ?: switchTo(a.id) },
            Triple("粘贴链接打开", true) { pasteLinkDialog(a) },
            Triple("指令…", true) { commandsDialog(a) },
            Triple("删除账号", true) { confirmDelete(a) },
        )
        val adapter = object : android.widget.ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, items.map { it.first }) {
            override fun areAllItemsEnabled() = false
            override fun isEnabled(position: Int) = items[position].second
            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
                super.getView(position, convertView, parent).apply { alpha = if (items[position].second) 1f else 0.38f }
        }
        AlertDialog.Builder(this).setTitle(a.name).setAdapter(adapter) { _, which ->
            if (items[which].second) items[which].third()
        }.show()
    }

    /** 账号「指令」：和电脑版右键「指令」一样，把转接 Prompt 发到这个账号当前打开的 Hark 对话（账号转接先二次确认） */
    private fun commandsDialog(a: Account) {
        val list = Commands.ALL
        AlertDialog.Builder(this).setTitle("指令 · ${a.name}").setItems(list.map { it.title + if (it.confirm.isNotEmpty()) "…" else "" }.toTypedArray()) { _, which ->
            val c = list[which]
            if (c.confirm.isEmpty()) sendCommand(a, c)
            else AlertDialog.Builder(this).setTitle("向“${a.name}”发送「${c.title}」？").setMessage(c.confirm)
                .setPositiveButton("发送") { _, _ -> sendCommand(a, c) }.setNegativeButton("取消", null).show()
        }.setNegativeButton("取消", null).show()
    }

    /** 切到这个账号，等输入框出现后填入并发送：和电脑版 sendPromptTo 同样的步骤（先模拟点发送按钮，不行再用脚本点） */
    private fun sendCommand(a: Account, c: Commands.Prompt) {
        switchTo(a.id)
        toast("正在发送「${c.title}」…")
        val text = c.text
        fun page(): WebView? = pages[a.id]
        fun eval(js: String, cb: (String) -> Unit) {
            val wv = page() ?: return cb("null")
            try { wv.evaluateJavascript(js) { r -> cb(r ?: "null") } } catch (_: Exception) { cb("null") }
        }
        fun fail(msg: String) { if (!isFinishing && !isDestroyed) AlertDialog.Builder(this).setTitle("「${c.title}」没有发送").setMessage(msg).setPositiveButton("知道了", null).show() }
        fun sent() = toast("已发送「${c.title}」")
        fun checkEmpty(next: () -> Unit) = eval(Commands.js("state", text)) { r ->
            val o = try { org.json.JSONObject(r) } catch (_: Exception) { null }
            if (o != null && o.optBoolean("found") && o.optBoolean("empty")) sent() else next()
        }
        fun tapSend(tries: Int) {
            if (tries >= 4) {
                eval(Commands.js("click-send")) { r ->
                    if (r == "true") handler.postDelayed({ checkEmpty { fail("发送按钮没有响应") } }, 1200) else fail("发送按钮没有响应")
                }
                return
            }
            eval(Commands.js("send-target")) { r ->
                val o = try { org.json.JSONObject(r) } catch (_: Exception) { null }
                val wv = page()
                if (o != null && wv != null) {
                    val d = resources.displayMetrics.density
                    val x = (o.optDouble("x") * d).toFloat(); val y = (o.optDouble("y") * d).toFloat()
                    val t = SystemClock.uptimeMillis()
                    val down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, y, 0)
                    val up = MotionEvent.obtain(t, t + 50, MotionEvent.ACTION_UP, x, y, 0)
                    try { wv.dispatchTouchEvent(down); wv.dispatchTouchEvent(up) } catch (_: Exception) {}
                    down.recycle(); up.recycle()
                }
                handler.postDelayed({ checkEmpty { tapSend(tries + 1) } }, 1200)
            }
        }
        fun fill(tries: Int) {
            if (isFinishing || isDestroyed) return
            eval(Commands.js("fill", text)) { r ->
                when {
                    r == "true" -> handler.postDelayed({ tapSend(0) }, 300)
                    r == "\"busy\"" -> fail("输入框里已有未发送的内容，没有覆盖")
                    tries >= 90 -> fail("没有找到空白的 Hark 输入框（请先登录这个账号，并打开要发送的对话）")
                    else -> handler.postDelayed({ fill(tries + 1) }, 500)
                }
            }
        }
        handler.postDelayed({ fill(0) }, 500)
    }

    /** v0.5.5：隐藏 / 取消隐藏。只改手机本机，电脑同步不会改回来。隐藏当前账号时切到同组下一个能看见的账号 */
    private fun setHidden(list: List<Account>, on: Boolean) {
        if (on && !Store.showHidden) {
            val ids = list.map { it.id }.toSet()
            if (Store.accounts.none { !Store.isHidden(it) && it.id !in ids }) { toast("至少要留一个不隐藏的账号"); return }
        }
        list.forEach { it.hidden = on }
        Store.saveAccounts()
        val a = Store.accounts.firstOrNull { it.id == anchor() }
        if (on && !Store.showHidden && a != null && a.hidden) {
            val secs = Switcher.sections(Store.accounts, Store.groups, false, autoHideFlagged = Store.autoHideFlagged)
            val same = secs.firstOrNull { s -> s.gid == (Store.groupOf(a.groupId)?.id ?: "") }
            val next = same?.accounts?.firstOrNull()?.id ?: secs.firstOrNull()?.accounts?.firstOrNull()?.id
            if (next != null && !isWebId(current)) switchTo(next) else if (next != null) Store.current = next
        }
        rebuildAvatars()
        val what = if (list.size == 1) "“${list[0].name}”" else " ${list.size} 个账号"
        val stillAuto = !on && !Store.showHidden && list.any { Store.isHidden(it) }
        toast(if (stillAuto) "已取消隐藏$what；标记为不可用的仍会自动隐藏，取消标记后显示" else if (!on) "已取消隐藏$what" else if (Store.showHidden) "已隐藏$what" else "已隐藏$what，侧边栏 ⋯ 里可以显示已隐藏账号")
    }

    /** 标记不可用后的提示：自动隐藏打开时说一声去哪找回 */
    private fun autoHideHint() = if (Store.autoHideFlagged && !Store.showHidden) "，已自动隐藏（侧边栏 ⋯ →「显示已隐藏账号」可以看到）" else ""

    private fun togglePin(a: Account) {
        a.pinned = !a.pinned
        Store.saveAccounts()
        if (a.pinned) {
            lastUsed[a.id] = System.currentTimeMillis()
            if (!pages.containsKey(a.id)) loadInBackground(a.id)
            toast("已设为常驻：一直保留，不占页面数量")
        } else {
            toast("已取消常驻")
        }
        enforceAlive()
        rebuildAvatars()
    }

    private fun flagDialog(a: Account) {
        val et = EditText(this).apply {
            hint = "备注（可留空），如：额度异常"; inputType = InputType.TYPE_CLASS_TEXT; isSingleLine = true
            filters = arrayOf<android.text.InputFilter>(android.text.InputFilter.LengthFilter(20))
        }
        val wrap = FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(et) }
        AlertDialog.Builder(this).setTitle("把“${a.name}”标记为不可用")
            .setMessage("只是一个提醒标签：头像变灰、底栏显示 ✕，额度总览里排到最后。账号本身和登录都不受影响。" +
                if (Store.autoHideFlagged) "\n\n现在打开了「标记不可用的账号自动隐藏」（设置 → 常规）：标记后它会自动收起，取消标记后自动显示。" else "")
            .setView(wrap)
            .setPositiveButton("标记") { _, _ ->
                a.flagged = true; a.note = et.text.toString().trim(); Store.saveAccounts(); rebuildAvatars()
                autoHideHint().let { if (it.isNotEmpty()) toast("已标记不可用" + it) }
            }
            .setNegativeButton("取消", null).show()
    }

    private fun confirmDelete(a: Account) {
        if (Store.accounts.size <= 1) { toast("至少要保留一个账号"); return }
        AlertDialog.Builder(this).setTitle("删除“${a.name}”？")
            .setMessage("会清除这个账号在本机的登录状态和缓存，Hark 上的数据不受影响。")
            .setPositiveButton("删除") { _, _ ->
                sheet?.dismiss()
                val idx = Store.accounts.indexOf(a)
                Store.accounts.remove(a); Store.saveAccounts(); Store.removeAccountData(a.id); TaskNotify.cancel(this, a.id)
                if (a.avatar.isNotEmpty()) File(a.avatar).delete()
                val wasCurrent = a.id == current
                sleep(a.id)
                if (wasCurrent) { current = ""; switchTo(Store.accounts[idx.coerceAtMost(Store.accounts.size - 1)].id) }
                handler.postDelayed({
                    try { ProfileStore.getInstance().deleteProfile(profileName(a.id)) } catch (_: Exception) {}
                }, 2500)
                rebuildAvatars()
            }
            .setNegativeButton("取消", null).show()
    }
}

/** v0.5.5：原来写在侧边栏顶部的说明，挪到 ⋯ → 使用说明 */
const val HELP_TEXT = "侧边栏：右上角 ＋ 添加账号、额度、设置、⋯ 更多；轻点账号切换；长按账号可改名、换头像、常驻、隐藏、移到分组、删除；按住右侧 ≡ 在组内拖动排序；点分组标题折叠，长按分组可改名/置顶/排序/删除。\n\n" +
    "底栏：左右滑切换账号，滑到分组尽头再滑就进入下一个分组；往上滑打开侧边栏。点 ☰ 打开半屏侧栏，顶部的分组标签点一下就切到那个组，往上拖到全屏；有分组时 ☰ 下面的小字是当前分组，在 ☰ 上左右滑切组，长按 ☰ 管理分组。\n\n" +
    "GitHub：侧边栏 ⋯ 或 设置 → 常规 打开「在底栏右下角显示 GitHub」后，点右下角按钮打开 GitHub，长按管理 GitHub 账号（默认不显示，也不占底栏位置）。\n\n" +
    "头像左上 📌 = 常驻；右上角：转圈 = 进行中，橙色三角 = 需要输入，红 ✕ = 异常，绿 ✓ = 完成。\n\n" +
    "隐藏：用不了的账号可以先隐藏，不在侧边栏和底栏出现；侧边栏 ⋯ →「显示已隐藏账号」可以再看到它们。\n\n" +
    "标记不可用：设置 → 常规 里的「标记不可用的账号自动隐藏」默认开，标记为不可用的账号会和隐藏的账号一样收起来；取消标记后自动重新显示。"

/** 旧系统（没有 WebMessageListener）用的 JS 接口 */
class Bridge(private val f: (String) -> Unit) {
    @JavascriptInterface fun postMessage(s: String) = f(s)
}

private val BADGE_DONE = Color.parseColor("#22A861")
private val BADGE_ERROR = Color.parseColor("#E5484D")
private val BADGE_INPUT = Color.parseColor("#E8663A")
private val BADGE_TRACK = Color.parseColor("#D5D8E0")
