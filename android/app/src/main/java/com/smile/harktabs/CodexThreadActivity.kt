package com.smile.harktabs

import android.graphics.Color
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextUtils
import android.text.TextWatcher
import android.text.method.ScrollingMovementMethod
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView

/**
 * Codex 远控：会话详情（类原版 Codex，ui-v2.md 图 2）。
 * 顶栏：≡（回列表）+ 标题 / 「文件夹 · 分支」+ ⋯（重命名 / 移动 / 分叉 / 归档）；下面一行灰字「更新于 … · 创建于 …」。
 * 用户消息右侧浅灰气泡；AI 回复全宽 markdown；每个回合的过程折叠成「已处理 2 分 14 秒 ›」，点开是竖线时间轴；
 * 改动文件汇总卡；审批内联卡片；底部 Codex 风格输入框（权限档 / 模型胶囊 + 圆形 ↑ / ■ 按钮）。
 * 带 EXTRA_BACKEND="agy" / "zcode" 时是 Antigravity 的对话（AgyHub）/ ZCode 的会话（ZcodeHub）：同一套界面；
 * Antigravity 的输入框可以带图片；「⋯」只有新会话 / 停止；模型胶囊走 config.set；打开时没能取回历史，顶部显示一行灰字提示。
 * （老版本的通知带的是 EXTRA_AGY=true，仍然认。）
 */
class CodexThreadActivity : AppCompatActivity() {
    companion object {
        const val EXTRA_THREAD = "codex_thread"
        const val EXTRA_CWD = "codex_cwd"
        /** 新会话：在这个桌面版项目里开；EXTRA_CWD、EXTRA_PROJECT 都没有 = 不属于任何项目（只 Codex 可以这样） */
        const val EXTRA_PROJECT = "codex_project"
        /** 旧：true = Antigravity */
        const val EXTRA_AGY = "codex_agy"
        /** "codex" / "agy" / "zcode" */
        const val EXTRA_BACKEND = "codex_backend"

        fun backendOf(i: Intent?, saved: Bundle? = null): String =
            i?.getStringExtra(EXTRA_BACKEND) ?: saved?.getString(EXTRA_BACKEND) ?: if (i?.getBooleanExtra(EXTRA_AGY, false) == true || saved?.getBoolean(EXTRA_AGY) == true) "agy" else "codex"
        private const val MAX_IMAGES = 4
    }

    private var remote: CxRemote = CodexRemote
    private val images = ArrayList<CxImage>()
    private lateinit var imageChip: TextView
    private lateinit var imageBtn: TextView
    private val pickImages = registerForActivityResult(androidx.activity.result.contract.ActivityResultContracts.GetMultipleContents()) { uris -> onPicked(uris) }

    private lateinit var pal: CxPalette
    private lateinit var rv: RecyclerView
    private lateinit var lm: LinearLayoutManager
    private lateinit var input: EditText
    private lateinit var sendBtn: TextView
    private lateinit var modeChip: TextView
    private lateinit var modelChip: TextView
    private lateinit var titleView: TextView
    private lateinit var subView: TextView
    private lateinit var timeView: TextView
    private lateinit var moreBtn: TextView
    private lateinit var notice: FrameLayout
    private val adapter = RowAdapter()
    private val handler = Handler(Looper.getMainLooper())

    private var threadId: String? = null
    private var newCwd: String = ""
    private var newProject: String = ""
    private val toggled = HashSet<String>()
    private val busyApprovals = HashSet<String>()
    private var loadingOlder = false
    private var loadingFirst = false
    private var sending = false
    private var stopping = false
    private var lastErr: CodexWire.CodexError? = null
    private var builtLook = -1

    private val listener = CodexHub.Listener { changed ->
        val id = threadId
        if ("!" in changed) renderNotice()
        if ("reset" in changed || "*" in changed || (id != null && id in changed)) render()
    }

    /** 运行中每秒刷新一次「正在处理 · 18 秒」和顶部的「更新于」 */
    private val ticker = object : Runnable {
        override fun run() {
            if (isFinishing || isDestroyed) return
            adapter.rows.forEachIndexed { i, r -> if (r is CxRow.Process && r.running) adapter.notifyItemChanged(i, "tick") }
            renderTimes()
            handler.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Store.load(this)
        CodexStore.load(this)
        AgyStore.load(this)
        ZcodeStore.load(this)
        remote = CxRemote.of(backendOf(intent, savedInstanceState))
        threadId = intent?.getStringExtra(EXTRA_THREAD)?.ifEmpty { null } ?: savedInstanceState?.getString(EXTRA_THREAD)
        newCwd = intent?.getStringExtra(EXTRA_CWD) ?: ""
        newProject = intent?.getStringExtra(EXTRA_PROJECT) ?: ""
        // 新会话：清掉上次没发出去的「新会话」模型选择
        if (threadId == null && !remote.isLite) CodexStore.setPick(null, CxPick())
        threadId?.let { remote.ensureThreadSlot(it); remote.lastThread = it }
        build()
        render()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        threadId?.let { outState.putString(EXTRA_THREAD, it) }
        outState.putString(EXTRA_BACKEND, remote.kind)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val id = intent.getStringExtra(EXTRA_THREAD)?.ifEmpty { null } ?: return
        val r = CxRemote.of(backendOf(intent))
        if (id == threadId && r === remote) return
        remote.removeListener(listener); remote.pageHidden(threadId)
        val rebuild = r !== remote
        remote = r
        setIntent(intent); threadId = id; toggled.clear(); images.clear(); remote.lastThread = id
        remote.ensureThreadSlot(id); remote.addListener(listener); remote.pageVisible(this, id)
        if (rebuild) build()
        render(); loadFirst()
    }

    override fun onStart() {
        super.onStart()
        if (builtLook != CodexStore.lookVersion) { build() }
        remote.addListener(listener)
        remote.pageVisible(this, threadId)
        render()
        handler.removeCallbacks(ticker); handler.postDelayed(ticker, 1000)
        // 切回来不整页重载：先显示缓存，事件流在补；缓存超过 15 秒才去拉一次最新一页
        val tt = threadId?.let { remote.state.turnsOf(it) }
        if (tt == null || System.currentTimeMillis() - tt.fetchedAt > 15_000) loadFirst() else scrollToBottom()
    }

    override fun onStop() {
        handler.removeCallbacks(ticker)
        remote.removeListener(listener)
        remote.pageHidden(threadId)
        remote.flush()
        super.onStop()
    }

    private fun toast(s: String) = CodexUi.toast(this, s)

    // ---------- 布局 ----------
    private fun build() {
        CodexUi.refresh(); pal = CodexUi.pal; builtLook = CodexStore.lookVersion
        val keep = if (::input.isInitialized) input.text.toString() else ""
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        // 顶栏：≡  标题 / 文件夹 · 分支  ⋯
        val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setBackgroundColor(pal.bg) }
        top.addView(zlabel("≡", 24f, pal.sub).apply { gravity = Gravity.CENTER; contentDescription = "返回会话列表"; setOnClickListener { finish() } },
            LinearLayout.LayoutParams(zdp(52), -1))
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_VERTICAL }
        titleView = zlabel("", 17f, pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
        subView = zlabel("", 12.5f, pal.dim).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE }
        col.addView(titleView); col.addView(subView)
        top.addView(col, LinearLayout.LayoutParams(0, -1, 1f))
        moreBtn = zlabel("⋯", 22f, pal.sub, true).apply {
            gravity = Gravity.CENTER; contentDescription = "会话操作"
            setOnClickListener { threadId?.let { id -> remote.state.thread(id)?.let { t ->
                val hub = remote as? LiteHub
                if (hub != null) AgyUi.threadActions(this@CodexThreadActivity, hub, t) else CodexUi.threadActions(this@CodexThreadActivity, t) { nid -> openThread(nid) }
            } } }
        }
        top.addView(moreBtn, LinearLayout.LayoutParams(zdp(52), -1))
        root.addView(top, LinearLayout.LayoutParams(-1, zdp(60)))
        root.addView(View(this).apply { setBackgroundColor(pal.line) }, LinearLayout.LayoutParams(-1, maxOf(1, dp(1) / 2)))

        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(pal.bg) }
        timeView = zlabel("", 12f, pal.dim).apply { gravity = Gravity.CENTER; setPadding(zdp(16), zdp(8), zdp(16), 0) }
        body.addView(timeView, LinearLayout.LayoutParams(-1, -2))
        notice = FrameLayout(this).apply { setPadding(zdp(14), zdp(8), zdp(14), 0); visibility = View.GONE }
        body.addView(notice, LinearLayout.LayoutParams(-1, -2))

        lm = LinearLayoutManager(this).apply { stackFromEnd = true }
        rv = RecyclerView(this).apply {
            layoutManager = lm; adapter = this@CodexThreadActivity.adapter
            clipToPadding = false; setPadding(zdp(16), zdp(6), zdp(16), zdp(12))
            itemAnimator = null   // 流式追加时不做动画，免得闪
            addOnScrollListener(object : RecyclerView.OnScrollListener() {
                override fun onScrolled(r: RecyclerView, dx: Int, dy: Int) { if (dy < 0 && lm.findFirstVisibleItemPosition() <= 1) loadOlder() }
            })
        }
        body.addView(rv, LinearLayout.LayoutParams(-1, 0, 1f))

        // 输入框（Codex 风格）：大圆角白框；下面一排胶囊 + 右下角圆形按钮
        val composer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = CodexUi.box(this@CodexThreadActivity, pal.card, 22f, pal.line)
            setPadding(zdp(14), zdp(10), zdp(10), zdp(10))
        }
        input = EditText(this).apply {
            hint = if (threadId == null) "告诉 ${remote.brand} 要做什么" else "要求后续更改"
            textSize = 15.5f * CodexUi.k; setTextColor(pal.txt); setHintTextColor(pal.dim)
            minLines = 2; maxLines = 7; gravity = Gravity.TOP; isVerticalScrollBarEnabled = true
            background = null; setPadding(zdp(2), zdp(4), zdp(2), zdp(6))
            setText(keep)
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun afterTextChanged(s: Editable?) { renderSend() }
            })
        }
        composer.addView(input, LinearLayout.LayoutParams(-1, -2))
        // 已选的图片（只有 Antigravity）：「已选 2 张图片  ×」，点一下清掉
        imageChip = zlabel("", 13f, pal.acctxt).apply {
            visibility = View.GONE; setPadding(zdp(10), zdp(5), zdp(10), zdp(5))
            background = CodexUi.box(this@CodexThreadActivity, pal.active, 100f)
            setOnClickListener { images.clear(); renderImages(); renderSend() }
        }
        composer.addView(imageChip, LinearLayout.LayoutParams(-2, -2).apply { bottomMargin = zdp(6) })
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        imageBtn = CodexUi.pill(this, "＋", pal.hover, pal.sub, true, 17f).apply {
            contentDescription = "添加图片"; setPadding(0, 0, 0, 0)
            visibility = if (remote.supportsImages) View.VISIBLE else View.GONE
            setOnClickListener { if (images.size >= MAX_IMAGES) toast("一次最多 $MAX_IMAGES 张图片") else try { pickImages.launch("image/*") } catch (_: Exception) { toast("打不开相册") } }
        }
        bar.addView(imageBtn, LinearLayout.LayoutParams(zdp(32), zdp(32)).apply { rightMargin = zdp(8) })
        modeChip = CodexUi.pill(this, "", pal.active, pal.acctxt, true, 13f).apply { contentDescription = "权限档"; setOnClickListener { chooseMode() } }
        bar.addView(modeChip, LinearLayout.LayoutParams(-2, zdp(32)).apply { rightMargin = zdp(8) })
        modelChip = CodexUi.pill(this, "", pal.hover, pal.sub, false, 13f).apply {
            ellipsize = TextUtils.TruncateAt.END; maxLines = 1; contentDescription = "模型和推理强度"
            setOnClickListener { chooseModel() }
        }
        // 模型名长（如「Gemini 4 Neon · 高 ▼」）时只在剩下的宽度里显示、末尾省略，不把发送按钮挤出屏幕
        bar.addView(android.widget.FrameLayout(this).apply {
            addView(modelChip, android.widget.FrameLayout.LayoutParams(-2, zdp(32), Gravity.START or Gravity.CENTER_VERTICAL))
        }, LinearLayout.LayoutParams(0, zdp(32), 1f).apply { rightMargin = zdp(8) })
        sendBtn = zlabel("↑", 18f, pal.onSolid, true).apply { gravity = Gravity.CENTER; setOnClickListener { onSendClick() } }
        bar.addView(sendBtn, LinearLayout.LayoutParams(zdp(38), zdp(38)))
        composer.addView(bar, LinearLayout.LayoutParams(-1, -2))
        body.addView(composer, LinearLayout.LayoutParams(-1, -2).apply { leftMargin = zdp(12); rightMargin = zdp(12); bottomMargin = zdp(10); topMargin = zdp(2) })

        root.addView(body, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        CodexUi.edgeToEdge(this, root, pal.copy(side = pal.bg))
        // ✦ 特效风格：整页铺壁纸，顶栏 / 输入框半透明透出来，对话区直接透明
        CodexFx.wall(this, pal)?.let { w ->
            root.background = w
            top.setBackgroundColor(CodexFx.surf(pal, pal.bg, 0.85f))
            body.setBackgroundColor(Color.TRANSPARENT)
            composer.background = CodexUi.box(this, CodexFx.surf(pal, pal.card), 22f, pal.line)
        }
        adapter.notifyDataSetChanged()
        renderImages()
    }

    // ---------- 图片（Antigravity）：缩到长边 1600，JPEG 压缩后 base64 ----------
    private fun onPicked(uris: List<android.net.Uri>?) {
        if (uris.isNullOrEmpty()) return
        val room = MAX_IMAGES - images.size
        if (uris.size > room) toast("一次最多 $MAX_IMAGES 张图片，多的没加")
        val list = uris.take(maxOf(0, room))
        Thread {
            val out = list.mapNotNull { encodeImage(it) }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (out.size < list.size) toast("有图片读不出来，已跳过")
                images.addAll(out.take(MAX_IMAGES - images.size)); renderImages(); renderSend()
            }
        }.apply { name = "harktabs-agy-image"; isDaemon = true }.start()
    }

    private fun encodeImage(uri: android.net.Uri): CxImage? = try {
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, bounds) }
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 3200) sample *= 2
        val bmp0 = contentResolver.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }) }
        if (bmp0 == null) null else {
            val k = 1600f / maxOf(bmp0.width, bmp0.height)
            val bmp = if (k < 1f) android.graphics.Bitmap.createScaledBitmap(bmp0, maxOf(1, (bmp0.width * k).toInt()), maxOf(1, (bmp0.height * k).toInt()), true) else bmp0
            val bos = java.io.ByteArrayOutputStream()
            bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, bos)
            val b64 = android.util.Base64.encodeToString(bos.toByteArray(), android.util.Base64.NO_WRAP)
            if (b64.length > 5 * 1024 * 1024) null else CxImage("image/jpeg", b64)
        }
    } catch (_: Exception) { null } catch (_: OutOfMemoryError) { null }

    private fun renderImages() {
        if (!::imageChip.isInitialized) return
        imageChip.text = "已选 ${images.size} 张图片  ×"
        imageChip.contentDescription = "已选 ${images.size} 张图片，点按清除"
        imageChip.visibility = if (images.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun openThread(id: String) {
        startActivity(Intent(this, CodexThreadActivity::class.java).putExtra(EXTRA_THREAD, id).putExtra(EXTRA_BACKEND, remote.kind).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }

    // ---------- 数据 ----------
    private fun loadFirst() {
        val id = threadId ?: return
        if (loadingFirst) return
        loadingFirst = true; render()
        remote.loadTurns(id, false) { err ->
            loadingFirst = false; lastErr = err
            if (err != null && CodexUi.noticeText(err, remote.brand) == null) toast(err.message ?: "读取失败")
            render(); scrollToBottom()
        }
    }

    private fun loadOlder() {
        val id = threadId ?: return
        if (loadingOlder || loadingFirst || remote.state.turnsOf(id)?.nextCursor == null) return
        loadingOlder = true; render()
        remote.loadTurns(id, true) { _ -> loadingOlder = false; render() }
    }

    private fun running(): Boolean {
        val id = threadId ?: return false
        return remote.state.turnsOf(id)?.turns?.firstOrNull()?.running == true || remote.state.thread(id)?.isRunning == true
    }

    private fun render() {
        if (!::rv.isInitialized) return
        val id = threadId
        val st = remote.state
        val t = id?.let { st.thread(it) }
        val noun = if (remote.kind == "agy") "对话" else "会话"
        titleView.text = t?.title ?: if (id == null) "新$noun" else noun
        val proj = newProjectOf()
        subView.text = when {
            id == null && proj != null -> "项目 · " + proj.title
            id == null && newCwd.isBlank() && !remote.isLite -> "不属于任何项目"
            else -> CxText.folderBranch(t, newCwd).ifBlank { t?.cwd ?: newCwd }
        }
        moreBtn.visibility = if (t != null) View.VISIBLE else View.INVISIBLE
        renderTimes()
        val tt = id?.let { st.turnsOf(it) }
        val older = when {
            id == null -> null
            loadingOlder -> "正在加载更早的内容…"
            tt?.nextCursor != null -> "上滑加载更早的内容"
            else -> null
        }
        var rows = CxRows.build(tt?.turns ?: emptyList(), if (id == null) emptyList() else st.approvals.filter { it.threadId == id },
            toggled, older, busyApprovals)
        // Antigravity 打开时没能取回历史：顶部一行灰字
        val missing = id != null && remote.historyMissing(id)
        if (missing) rows = listOf<CxRow>(CxRow.TurnFoot("_history", AgyLogic.HISTORY_MISSING, 0)) + rows
        if (rows.none { it !is CxRow.Older } ) rows = rows + CxRow.Empty(when {
            id == null && proj != null -> "新${noun}会在项目「${proj.title}」里运行：\n${proj.roots.firstOrNull() ?: ""}\n\n在下面输入第一句话。"
            id == null && newCwd.isBlank() && !remote.isLite -> "这个${noun}不属于任何项目，会放在「最近」里；电脑会像桌面版一样在 文档\\Codex\\日期\\ 下建一个文件夹。\n\n在下面输入第一句话。"
            id == null -> "新${noun}会在电脑上的这个文件夹里运行：\n$newCwd\n\n在下面输入第一句话。"
            loadingFirst -> "正在读取…"
            else -> "这个${noun}还没有内容"
        }) else if (missing && rows.size == 1) rows = rows + CxRow.Empty("在下面输入，接着聊。")
        val atBottom = !rv.canScrollVertically(1)
        adapter.submit(rows)
        if (atBottom) scrollToBottom()
        renderMode(); renderSend(); renderNotice()
        renderModel()
    }

    private fun renderTimes() {
        if (!::timeView.isInitialized) return
        val s = CxText.threadTimes(threadId?.let { remote.state.thread(it) }, System.currentTimeMillis())
        timeView.text = s; timeView.visibility = if (s.isEmpty()) View.GONE else View.VISIBLE
    }

    private fun scrollToBottom() { rv.post { if (adapter.itemCount > 0) rv.scrollToPosition(adapter.itemCount - 1) } }

    private fun renderNotice() {
        notice.removeAllViews()
        val err = remote.blocked ?: lastErr?.takeIf { it.code in setOf("disabled", "auth", "old", "locked", "unpaired") }
        val v = CodexUi.noticeCard(this, err, remote.brand)
        if (v == null) { notice.visibility = View.GONE; return }
        notice.addView(v); notice.visibility = View.VISIBLE
    }

    private fun renderMode() {
        val full = remote.mode == CodexStore.MODE_FULL
        modeChip.text = if (full) "完全访问 ▼" else "批准授权 ▼"
        modeChip.setTextColor(if (full) pal.bad else pal.acctxt)
        modeChip.background = CodexUi.box(this, if (full) CxColors.mix(pal.card, pal.bad, if (pal.dark) 0.2 else 0.1) else pal.active, 100f)
    }

    private fun renderSend() {
        val empty = input.text.isNullOrBlank() && images.isEmpty()
        val stop = running() && empty && threadId != null
        sendBtn.text = if (stop || stopping) "■" else "↑"
        sendBtn.contentDescription = if (stop) "停止" else "发送"
        sendBtn.background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(pal.solid) }
        sendBtn.alpha = if (sending || stopping || (!stop && empty)) 0.35f else 1f
    }

    // ---------- 操作 ----------
    private fun onSendClick() {
        if (sending || stopping) return
        val text = input.text.toString().trim()
        val id = threadId
        if (text.isEmpty() && images.isEmpty()) {
            if (id != null && running()) {
                stopping = true; renderSend()
                remote.interrupt(id) { err -> stopping = false; if (err != null) toast(err.message ?: "停止失败"); render() }
            }
            return
        }
        if (id == null && newCwd.isBlank() && newProject.isEmpty() && remote.isLite) { toast("没有文件夹路径"); return }
        if (images.isNotEmpty() && !remote.supportsImages) { images.clear(); renderImages() }
        sending = true; renderSend()
        val sentImages = images.toList()
        val pick = if (remote.isLite) CxPick() else CodexStore.pick(id)
        val opts = CxSendOpts(if (id == null) newProject.ifEmpty { null } else null, pick.model.ifEmpty { null }, pick.effort.ifEmpty { null })
        remote.send(id, if (id == null) newCwd.ifBlank { null } else null, text, sentImages, remote.mode, opts) { tid, err ->
            sending = false
            if (err != null || tid == null) {
                toast(when (err?.code) { "busy" -> err.message ?: "正被占用"; null -> "发送失败"; else -> err.message ?: "发送失败" })
                renderSend(); renderNotice(); return@send
            }
            input.setText(""); images.clear(); renderImages()
            if (id == null) {
                if (newCwd.isNotBlank()) remote.rememberCwd(newCwd)
                if (!remote.isLite) CodexStore.movePick(tid)
                remote.pageHidden(null); threadId = tid; remote.lastThread = tid; remote.pageVisible(this, tid)
                input.hint = "要求后续更改"
                remote.loadThreads(false) { _ -> }
            }
            render(); scrollToBottom()
            // 事件流断了的话也能看到：稍后拉一次最新回合
            rv.postDelayed({ if (!isFinishing && !isDestroyed) loadFirst() }, 1500)
        }
    }

    private fun newProjectOf(): CxProject? = if (threadId != null || newProject.isEmpty()) null else remote.state.projects?.firstOrNull { it.id == newProject }

    /** 输入框下面的「模型 · 推理强度」胶囊：Codex 选好跟着下一条发；Antigravity / ZCode 点开马上改电脑上这个会话的 */
    private fun renderModel() {
        (remote as? LiteHub)?.let { hub ->
            val mc = hub.configChip(threadId)
            val can = !hub.configsOf(threadId).isNullOrEmpty()
            modelChip.text = if (can) "$mc ▼" else mc
            modelChip.visibility = if (mc.isEmpty() && !can) View.GONE else View.VISIBLE
            hub.takeConfigNotice(threadId)?.let { toast(it) }
            return
        }
        val t = threadId?.let { remote.state.thread(it) }
        val pick = CodexStore.pick(threadId)
        modelChip.text = CxModels.chip(t, pick, remote.state.models) + " ▼"
        modelChip.visibility = View.VISIBLE
    }

    private fun chooseModel() {
        (remote as? LiteHub)?.let { hub -> AgyUi.chooseConfig(this, hub, threadId) { renderModel() }; return }
        if (remote.state.models != null) { showModelSheet(remote.state.models!!); return }
        toast("正在读取电脑上的模型…")
        CodexHub.loadModels(false) { list, err ->
            if (isFinishing || isDestroyed) return@loadModels
            if (list == null || err != null) { toast(err?.message ?: "读不到模型列表"); return@loadModels }
            if (list.isEmpty()) { toast("电脑上的 Codex 没有返回可选模型"); return@loadModels }
            showModelSheet(list)
        }
    }

    /** 选模型 + 推理强度：存到这个会话（新会话先存在「新会话」上），之后每次发送都带上；「本回合及之后的回合」生效 */
    private fun showModelSheet(models: List<CxModel>) {
        val t = threadId?.let { remote.state.thread(it) }
        val old = CodexStore.pick(threadId)
        var model = CxModels.effectiveModel(t, old, models)
        var effort = CxModels.effectiveEffort(t, old, models)
        val (d, col) = CodexUi.sheet(this)
        CodexUi.sheetTitle(this, col, "模型", "下一条消息起生效，这个会话之后都用它")
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(box, LinearLayout.LayoutParams(-1, -2))
        fun option(title: String, desc: String, on: Boolean, pick: () -> Unit) = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setPadding(zdp(14), zdp(10), zdp(14), zdp(10))
            background = CodexUi.box(this@CodexThreadActivity, if (on) pal.active else pal.bg, 12f, if (on) pal.acc else pal.line)
            addView(zlabel((if (on) "● " else "○ ") + title, 15f, if (on) pal.acctxt else pal.txt, true))
            if (desc.isNotBlank()) addView(zlabel(desc, 12.5f, pal.sub).apply { setPadding(0, zdp(2), 0, 0) })
            contentDescription = title + (if (on) "，已选" else "")
            setOnClickListener { pick() }
        }
        fun fill() {
            box.removeAllViews()
            for (m in models) box.addView(option(m.title + if (m.isDefault) "（默认）" else "", m.id.takeIf { it != m.title } ?: "", m.id == model || m.model == model) {
                model = m.id; effort = CxModels.fixEffort(models, m.id, effort.ifEmpty { m.defaultEffort }); fill()
            }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = zdp(8) })
            val efforts = CxModels.find(models, model)?.efforts ?: emptyList()
            if (efforts.isNotEmpty()) {
                box.addView(CodexUi.sheetLabel(this, "推理强度"))
                val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
                for (e in efforts) row.addView(CodexUi.pill(this, CxText.effortName(e), if (e == effort) pal.solid else pal.hover, if (e == effort) pal.onSolid else pal.sub, true, 13f).apply {
                    contentDescription = "推理强度 " + CxText.effortName(e) + if (e == effort) "，已选" else ""
                    setOnClickListener { effort = e; fill() }
                }, LinearLayout.LayoutParams(-2, zdp(34)).apply { rightMargin = zdp(8) })
                box.addView(android.widget.HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(row) }, LinearLayout.LayoutParams(-1, -2))
            }
        }
        fill()
        CodexUi.sheetButtons(this, col, "确定", onCancel = { d.dismiss() }) {
            d.dismiss()
            CodexStore.setPick(threadId, CxPick(model, effort))
            renderModel()
        }
        d.show()
    }

    /** 权限档：批准授权（默认）/ 完全访问（要二次确认）；记住选择，每次发送都带上 */
    private fun chooseMode() {
        val (d, col) = CodexUi.sheet(this)
        CodexUi.sheetTitle(this, col, "权限档", "每次发送都会带上，下一条消息起生效")
        val cur = remote.mode
        val lite = remote.isLite
        val brand = remote.brand
        fun row(title: String, desc: String, on: Boolean, color: Int, pick: () -> Unit) {
            val v = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; setPadding(zdp(14), zdp(12), zdp(14), zdp(12))
                background = CodexUi.box(this@CodexThreadActivity, if (on) pal.active else pal.bg, 12f, if (on) pal.acc else pal.line)
                addView(zlabel((if (on) "● " else "○ ") + title, 16f, color, true))
                addView(zlabel(desc, 13f, pal.sub).apply { setPadding(0, zdp(3), 0, 0) })
                setOnClickListener { d.dismiss(); pick() }
            }
            col.addView(v, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = zdp(10) })
        }
        row("批准授权（推荐）", when (remote.kind) { "agy" -> "每次操作前先问你（对话用 default 模式）"; "zcode" -> "改动前先问你（会话在 yolo 时切回 build 模式）"; else -> "改文件、运行命令前先问你" }, cur != CodexStore.MODE_FULL, pal.acctxt) { remote.mode = CodexStore.MODE_APPROVE; renderMode() }
        row("完全访问", if (lite) "要批准的操作自动选「允许一次」，不再询问；不会改 $brand 的设置" else "不再询问，Codex 可以直接改任何文件、运行任何命令",
            cur == CodexStore.MODE_FULL, pal.bad) {
            if (cur == CodexStore.MODE_FULL) return@row
            val msg = if (lite) "电脑上的 HarkTabs 会替你对每个操作选「允许一次」，$brand 可以直接修改文件、运行命令。\n\n只在你信任当前任务时使用。下一条消息起生效。"
                else "Codex 将不再请求批准，可以直接修改电脑上的任何文件、运行任何命令。\n\n只在你信任当前任务时使用。下一条消息起生效。"
            CodexUi.confirm(this, "切到完全访问？", msg, "切换", true) {
                remote.mode = CodexStore.MODE_FULL; renderMode()
            }
        }
        d.show()
    }

    private fun answer(a: CxApproval, decision: String) {
        if (a.requestId in busyApprovals) return
        busyApprovals.add(a.requestId); render()
        remote.answer(a, decision) { err ->
            busyApprovals.remove(a.requestId)
            if (err != null) toast(err.message ?: "没有送到电脑")
            render()
        }
    }

    private fun toggle(key: String) { if (!toggled.add(key)) toggled.remove(key); render() }

    // ---------- 列表 ----------
    private inner class RowAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        var rows: List<CxRow> = emptyList()

        fun submit(n: List<CxRow>) {
            val old = rows
            val diff = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
                override fun getOldListSize() = old.size
                override fun getNewListSize() = n.size
                override fun areItemsTheSame(a: Int, b: Int) = old[a].key == n[b].key && old[a].javaClass == n[b].javaClass
                override fun areContentsTheSame(a: Int, b: Int) = old[a] == n[b]
            }, false)
            rows = n
            diff.dispatchUpdatesTo(this)
        }

        override fun getItemCount() = rows.size
        override fun getItemViewType(position: Int) = when (rows[position]) {
            is CxRow.Older, is CxRow.TurnFoot, is CxRow.Empty -> 0
            is CxRow.User -> 1; is CxRow.Agent -> 2; is CxRow.Process -> 3; is CxRow.Step -> 4
            is CxRow.Files -> 5; is CxRow.Approval -> 6
        }

        inner class Holder(v: View) : RecyclerView.ViewHolder(v)

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val c = parent.context
            val v: View = when (viewType) {
                0 -> c.zlabel("", 13f, pal.dim).apply { gravity = Gravity.CENTER; setPadding(zdp(8), zdp(10), zdp(8), zdp(10)); setLineSpacing(0f, 1.25f) }
                1 -> FrameLayout(c).apply {
                    addView(c.zlabel("", 15.5f, pal.txt).apply {
                        setTextIsSelectable(true); setLineSpacing(0f, 1.28f); gravity = Gravity.START
                        background = CodexUi.box(c, pal.bubble, 14f); setPadding(zdp(14), zdp(10), zdp(14), zdp(10))
                        maxWidth = (c.resources.displayMetrics.widthPixels * 0.8).toInt()
                        CodexFx.paintText(this, pal)   // 自己发的消息也上彩字（和回复同一组颜色）
                    }, FrameLayout.LayoutParams(-2, -2, Gravity.END))
                    setPadding(zdp(40), zdp(8), 0, zdp(8))
                }
                2 -> LinearLayout(c).apply { orientation = LinearLayout.VERTICAL; setPadding(0, zdp(4), 0, zdp(8)) }
                3 -> c.zlabel("", 14f, pal.dim).apply { setPadding(0, zdp(10), zdp(8), zdp(6)) }
                4 -> stepView(c)
                5 -> LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
                else -> LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
            }
            v.layoutParams = RecyclerView.LayoutParams(-1, -2)
            return Holder(v)
        }

        /** 时间轴的一步：左边竖线，右边一句话（点开看输出 / diff） */
        private fun stepView(c: Context): LinearLayout {
            val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; setPadding(zdp(4), 0, 0, 0) }
            row.addView(View(c).apply { tag = "rail"; setBackgroundColor(pal.line) }, LinearLayout.LayoutParams(maxOf(2, zdp(2)), -1))
            val col = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL; setPadding(zdp(14), zdp(5), 0, zdp(5)) }
            col.addView(c.zlabel("", 14f, pal.sub).apply { tag = "sum"; maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
            val detail = c.zlabel("", 12f, pal.txt).apply {
                tag = "detail"; typeface = CodexUi.mono; setTextIsSelectable(true); visibility = View.GONE
                setLineSpacing(0f, 1.15f); gravity = Gravity.TOP
                background = CodexUi.box(c, pal.code, 8f, pal.line); setPadding(zdp(10), zdp(8), zdp(10), zdp(8))
                maxHeight = zdp(320); isVerticalScrollBarEnabled = true; movementMethod = ScrollingMovementMethod.getInstance()
            }
            scrollInside(detail)
            col.addView(detail, LinearLayout.LayoutParams(-1, -2).apply { topMargin = zdp(6) })
            row.addView(col, LinearLayout.LayoutParams(0, -2, 1f))
            return row
        }

        /** 展开的长内容在自己里面滚动，不和外面的列表抢手势 */
        @SuppressLint("ClickableViewAccessibility")
        private fun scrollInside(tv: TextView) {
            tv.setOnTouchListener { v, e ->
                if (v.canScrollVertically(1) || v.canScrollVertically(-1)) {
                    v.parent?.requestDisallowInterceptTouchEvent(e.actionMasked != MotionEvent.ACTION_UP && e.actionMasked != MotionEvent.ACTION_CANCEL)
                }
                false
            }
        }

        override fun onBindViewHolder(h: RecyclerView.ViewHolder, position: Int) {
            val c = h.itemView.context
            when (val r = rows[position]) {
                is CxRow.Older -> (h.itemView as TextView).apply { text = r.text; setTextColor(pal.dim); setOnClickListener { loadOlder() } }
                is CxRow.Empty -> (h.itemView as TextView).apply { text = r.text; setTextColor(pal.dim); setOnClickListener(null) }
                is CxRow.TurnFoot -> (h.itemView as TextView).apply {
                    text = r.text; setOnClickListener(null)
                    setTextColor(when (r.level) { 2 -> pal.bad; else -> pal.dim })
                }
                is CxRow.User -> ((h.itemView as FrameLayout).getChildAt(0) as TextView).text = r.item.text
                is CxRow.Agent -> CodexUi.renderMarkdown(c, h.itemView as LinearLayout, r.item.text, r.streaming, threadId?.let { remote.state.thread(it)?.cwd }.orEmpty())
                is CxRow.Process -> (h.itemView as TextView).apply {
                    text = CxRows.processTitle(r, System.currentTimeMillis()) + if (r.steps > 0 || r.running) (if (r.open) "  ∨" else "  ›") else ""
                    setTextColor(if (r.running) pal.ok else pal.dim)
                    typeface = android.graphics.Typeface.create(Fonts.ui(c), if (r.running) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
                    contentDescription = text.toString() + if (r.open) "，已展开" else "，点按展开"
                    setOnClickListener { toggle(CxRows.processKey(r.turnId)) }
                }
                is CxRow.Step -> bindStep(h.itemView, r)
                is CxRow.Files -> bindFiles(c, h.itemView as LinearLayout, r)
                is CxRow.Approval -> bindApproval(c, h.itemView as LinearLayout, r)
            }
        }

        private fun bindStep(v: View, r: CxRow.Step) {
            val i = r.item
            val failed = i.failed
            v.findViewWithTag<TextView>("sum").apply {
                text = CxRows.stepText(i) + when { i.inProgress -> " …"; failed -> if (i.exitCode != null && i.exitCode != 0) "（失败 ${i.exitCode}）" else "（失败）"; else -> "" }
                setTextColor(if (failed) pal.bad else if (i.kind == "reasoning") pal.dim else pal.sub)
                maxLines = if (r.open) 6 else 2
            }
            val d = v.findViewWithTag<TextView>("detail")
            val detail = CxRows.detail(i)
            if (r.open && detail.isNotBlank() && i.kind != "reasoning" && i.kind != "agent") {
                d.visibility = View.VISIBLE
                d.text = if (i.kind == "fileChange") CodexUi.colorDiff(detail) else detail
                if (i.inProgress && i.kind == "command") d.post { val l = d.layout; if (l != null) d.scrollTo(0, maxOf(0, l.height - d.height + d.paddingTop + d.paddingBottom)) }
            } else if (r.open && (i.kind == "reasoning" || i.kind == "agent")) {
                d.visibility = View.GONE
                v.findViewWithTag<TextView>("sum").apply { text = detail.trim().ifBlank { CxRows.stepText(i) }; maxLines = 40 }
            } else { d.visibility = View.GONE; d.text = "" }
            v.setOnClickListener { toggle(i.id) }
        }

        private fun bindFiles(c: Context, box: LinearLayout, r: CxRow.Files) {
            box.removeAllViews()
            box.setPadding(0, zdp(6), 0, zdp(8))
            val card = LinearLayout(c).apply {
                orientation = LinearLayout.VERTICAL
                background = CodexUi.box(c, pal.card, 12f, pal.line)
            }
            val head = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(zdp(14), zdp(11), zdp(14), zdp(11)) }
            head.addView(c.zlabel("${r.files.size} 个文件已更改", 14.5f, pal.txt, true), LinearLayout.LayoutParams(0, -2, 1f))
            head.addView(c.zlabel("+${r.add}", 13f, pal.add)); head.addView(c.zlabel("  −${r.del}", 13f, pal.del))
            card.addView(head)
            card.addView(View(c).apply { setBackgroundColor(pal.line) }, LinearLayout.LayoutParams(-1, maxOf(1, dp(1))))
            val cwd = threadId?.let { remote.state.thread(it)?.cwd }.orEmpty()
            for (f in r.files) {
                val line = LinearLayout(c).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(zdp(14), zdp(8), zdp(14), zdp(8))
                    setOnClickListener { CodexUi.showDiff(c, f, cwd) }
                    contentDescription = "${f.path}，增加 ${f.add} 行，删除 ${f.del} 行，点按看改动"
                }
                line.addView(c.zlabel(f.path, 13f, pal.txt).apply { typeface = CodexUi.mono; maxLines = 1; ellipsize = TextUtils.TruncateAt.START }, LinearLayout.LayoutParams(0, -2, 1f))
                line.addView(c.zlabel("+${f.add}", 12.5f, pal.add).apply { setPadding(zdp(8), 0, 0, 0) })
                line.addView(c.zlabel(" −${f.del}", 12.5f, pal.del))
                card.addView(line)
            }
            box.addView(card, LinearLayout.LayoutParams(-1, -2))
        }

        private fun bindApproval(c: Context, box: LinearLayout, r: CxRow.Approval) {
            val a = r.a
            box.removeAllViews()
            box.setPadding(0, zdp(6), 0, zdp(8))
            val card = LinearLayout(c).apply {
                orientation = LinearLayout.VERTICAL
                background = CodexUi.box(c, pal.askBg, 14f, pal.askLine)
                setPadding(zdp(14), zdp(12), zdp(14), zdp(12))
            }
            val title = AgyLogic.approvalTitle(a, remote.brand)
            card.addView(c.zlabel(title, 15f, pal.askTxt, true))
            if (a.reason.isNotBlank()) card.addView(c.zlabel(a.reason, 13f, pal.sub).apply { setPadding(0, zdp(4), 0, 0) })
            val body = when {
                a.command.isNotBlank() -> "$ " + a.command
                a.files.isNotEmpty() -> a.files.joinToString("\n")
                else -> ""
            }
            if (body.isNotEmpty()) {
                val tv = c.zlabel(body, 13f, pal.txt).apply {
                    typeface = CodexUi.mono; setTextIsSelectable(true); gravity = Gravity.TOP
                    background = CodexUi.box(c, pal.card, 8f, pal.line); setPadding(zdp(10), zdp(8), zdp(10), zdp(8))
                    maxHeight = zdp(200); movementMethod = ScrollingMovementMethod.getInstance()
                }
                scrollInside(tv)
                card.addView(tv, LinearLayout.LayoutParams(-1, -2).apply { topMargin = zdp(8) })
            }
            if (a.cwd.isNotBlank() && a.command.isNotBlank()) card.addView(c.zlabel("在 ${a.cwd}", 12f, pal.dim).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE; setPadding(0, zdp(4), 0, 0) })
            val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL }
            fun btn(t: String, bg: Int, fg: Int, stroke: Int, decision: String) = CodexUi.pill(c, t, bg, fg, true, 14f, stroke).apply {
                alpha = if (r.busy) 0.5f else 1f
                setOnClickListener { if (!r.busy) answer(a, decision) }
            }
            for (b in AgyLogic.approvalButtons(a)) {
                val v = when (b.style) { 0 -> btn(b.label, pal.solid, pal.onSolid, 0, b.decision); 2 -> btn(b.label, pal.card, pal.bad, pal.line, b.decision); else -> btn(b.label, pal.card, pal.txt, pal.line, b.decision) }
                row.addView(v, LinearLayout.LayoutParams(-2, zdp(38)).apply { rightMargin = zdp(8) })
            }
            val hs = android.widget.HorizontalScrollView(c).apply { isHorizontalScrollBarEnabled = false; addView(row) }
            card.addView(hs, LinearLayout.LayoutParams(-1, -2).apply { topMargin = zdp(10) })
            if (r.busy) card.addView(c.zlabel("正在发送到电脑…", 12f, pal.dim).apply { setPadding(0, zdp(6), 0, 0) })
            box.addView(card, LinearLayout.LayoutParams(-1, -2))
        }
    }
}
