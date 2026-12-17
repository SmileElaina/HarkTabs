package com.smile.harktabs

import android.graphics.Color
import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import java.util.Locale

/**
 * Codex 远控：会话列表（分组侧栏，ui-v2.md 图 1）。
 * 顶栏「Codex」+「⋯」（外观设置）+「＋ 新会话」；一行迷你额度；搜索框；
 * 分组：Codex 自定义分组 → 按项目 → 已归档（默认折叠）。会话行不显示时间，右边「⋯」弹出操作面板（不用长按）。
 * 在列表顶部往下拉可以刷新。打开先秒显示本地缓存，再向电脑要最新的。
 * 顶部「Codex / Antigravity」分段切换（记住上次选择）：Antigravity 的对话按 cwd 文件夹分组，行内不显示时间，
 * 每行「⋯」只有「在此文件夹新对话」和（运行中才有的）「停止运行」。
 */
class CodexActivity : AppCompatActivity() {
    private lateinit var pal: CxPalette
    private lateinit var headBox: LinearLayout
    private lateinit var search: EditText
    private lateinit var rv: RecyclerView
    private lateinit var statusLine: TextView
    private val adapter = ListAdapter()
    private val handler = Handler(Looper.getMainLooper())
    private var query = ""
    private var searchResults: List<CxThread>? = null
    private var searching = false
    private var loading = false
    private var loadingMore = false
    private var loadingArchived = false
    private var lastErr: CodexWire.CodexError? = null
    private val showAll = HashSet<String>()
    private var builtLook = -1
    /** 当前页签：codex / agy / zcode */
    private var backend = "codex"
    private val lite: LiteHub? get() = CxRemote.lite(backend)
    private val isLite: Boolean get() = backend != "codex"

    private val listener = CodexHub.Listener { changed ->
        if ("!" in changed || "*" in changed || "reset" in changed || "sections" in changed) render()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Store.load(this)
        CodexStore.load(this)
        AgyStore.load(this)
        ZcodeStore.load(this)
        // 打开时停在上次离开时的页签（默认 Codex）；底栏「远控」按钮和侧边栏「远控」入口都一样
        backend = CodexStore.backend
        build()
    }

    private val remote: CxRemote get() = CxRemote.of(backend)
    private val brandState: CodexState get() = remote.state
    private val noun: String get() = if (backend == "agy") "对话" else "会话"

    /** 顶部分段切换：Codex / Antigravity / ZCode */
    private fun segmented(): LinearLayout {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(zdp(3), zdp(3), zdp(3), zdp(3))
            background = CodexUi.box(this@CodexActivity, pal.hover, 12f)
        }
        for ((key, name) in listOf("codex" to "Codex", "agy" to "Antigravity", "zcode" to "ZCode")) {
            val on = key == backend
            box.addView(zlabel(name, 14.5f, if (on) pal.txt else pal.sub, on).apply {
                gravity = Gravity.CENTER
                background = if (on) CodexUi.box(this@CodexActivity, pal.card, 10f, pal.line) else null
                contentDescription = name + if (on) "，已选中" else ""
                setOnClickListener { if (!on) switchTo(key) }
            }, LinearLayout.LayoutParams(0, zdp(34), 1f))
        }
        return box
    }

    private fun switchTo(to: String) {
        remote.pageHidden(null)
        backend = to; CodexStore.backend = to
        query = ""; searchResults = null; searching = false; lastErr = null; showAll.clear()
        if (::search.isInitialized) search.setText("")
        build()
        remote.pageVisible(this, null)
        if (System.currentTimeMillis() - brandState.threadsFetchedAt > 20_000) refresh(false)
    }

    /** 建整个界面（外观改了也重新建一遍：缩放和配色是建的时候用的） */
    private fun build() {
        CodexUi.refresh(); pal = CodexUi.pal; builtLook = CodexStore.lookVersion
        val keepQuery = if (::search.isInitialized) search.text.toString() else ""
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        // 顶栏：Codex  ⋯  ＋ 新会话
        val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(zdp(18), 0, zdp(14), 0) }
        top.addView(zlabel(remote.brand, 22f, pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }, LinearLayout.LayoutParams(0, -2, 1f))
        top.addView(zlabel("⋯", 22f, pal.sub, true).apply {
            gravity = Gravity.CENTER; contentDescription = "外观设置"
            setOnClickListener { CodexUi.appearance(this@CodexActivity) { rebuild() } }
        }, LinearLayout.LayoutParams(zdp(44), zdp(44)).apply { rightMargin = zdp(6) })
        top.addView(CodexUi.pill(this, "＋ 新$noun", pal.solid, pal.onSolid, true, 15f).apply { setOnClickListener { newThread() } },
            LinearLayout.LayoutParams(-2, zdp(42)))
        root.addView(top, LinearLayout.LayoutParams(-1, zdp(64)))
        root.addView(segmented(), LinearLayout.LayoutParams(-1, -2).apply { leftMargin = zdp(14); rightMargin = zdp(14); bottomMargin = zdp(6) })

        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(pal.side) }
        headBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(zdp(16), zdp(2), zdp(16), 0) }
        content.addView(headBox, LinearLayout.LayoutParams(-1, -2))
        search = EditText(this).apply {
            hint = "搜索$noun"; textSize = 15f * CodexUi.k; setTextColor(pal.txt); setHintTextColor(pal.dim); isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_SEARCH; inputType = InputType.TYPE_CLASS_TEXT
            background = CodexUi.box(this@CodexActivity, pal.card, 12f, pal.line); setPadding(zdp(14), zdp(10), zdp(14), zdp(10))
            setText(keepQuery)
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
                override fun afterTextChanged(s: Editable?) { onQuery(s?.toString() ?: "") }
            })
        }
        content.addView(search, LinearLayout.LayoutParams(-1, -2).apply { leftMargin = zdp(14); rightMargin = zdp(14); topMargin = zdp(8); bottomMargin = zdp(4) })
        statusLine = zlabel("", 12f, pal.dim).apply { gravity = Gravity.CENTER; visibility = View.GONE }
        content.addView(statusLine, LinearLayout.LayoutParams(-1, -2))
        rv = RecyclerView(this).apply {
            layoutManager = LinearLayoutManager(this@CodexActivity)
            adapter = this@CodexActivity.adapter
            clipToPadding = false; setPadding(zdp(8), zdp(4), zdp(8), zdp(28))
            addOnScrollListener(object : RecyclerView.OnScrollListener() {
                override fun onScrolled(r: RecyclerView, dx: Int, dy: Int) { if (dy > 0 && !r.canScrollVertically(1)) loadMore() }
            })
        }
        pullToRefresh(rv)
        content.addView(rv, LinearLayout.LayoutParams(-1, 0, 1f))
        root.addView(content, LinearLayout.LayoutParams(-1, 0, 1f))
        setContentView(root)
        CodexUi.edgeToEdge(this, root, pal)
        CodexFx.wall(this, pal)?.let { w -> root.background = w; content.setBackgroundColor(Color.TRANSPARENT) }
        adapter.notifyDataSetChanged()
        render()
    }

    private fun rebuild() { val pos = (rv.layoutManager as? LinearLayoutManager)?.findFirstVisibleItemPosition() ?: 0; build(); rv.scrollToPosition(maxOf(0, pos)) }

    /** 列表在最顶上时往下拉超过 72dp → 刷新（不用额外的库） */
    @SuppressLint("ClickableViewAccessibility")
    private fun pullToRefresh(v: RecyclerView) {
        var startY = -1f
        v.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> startY = if (!v.canScrollVertically(-1)) e.y else -1f
                MotionEvent.ACTION_MOVE -> if (startY >= 0 && e.y - startY > zdp(72)) { startY = -1f; refresh(true) }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> startY = -1f
            }
            false
        }
    }

    override fun onStart() {
        super.onStart()
        if (builtLook != CodexStore.lookVersion) build()
        CodexHub.addListener(listener); AgyHub.addListener(listener); ZcodeHub.addListener(listener)
        remote.pageVisible(this, null)
        render()
        // 缓存超过 20 秒才去拉（从会话页返回时不重复拉）
        if (System.currentTimeMillis() - brandState.threadsFetchedAt > 20_000) refresh(false)
        else if (!isLite && CodexStore.state.sectionsFetchedAt == 0L) CodexHub.loadSections { _ -> }
    }

    override fun onStop() {
        CodexHub.removeListener(listener); AgyHub.removeListener(listener); ZcodeHub.removeListener(listener)
        remote.pageHidden(null)
        CodexStore.backend = backend   // 记住离开时的页签，下次打开远控页回到这里
        CodexStore.flush(); AgyStore.flush(); ZcodeStore.flush()
        super.onStop()
    }

    private fun toast(s: String) = CodexUi.toast(this, s)

    private fun refresh(manual: Boolean) {
        if (!Store.paired()) { lastErr = CodexWire.CodexError("unpaired", "还没有和电脑配对"); render(); return }
        if (loading) return
        loading = true; render()
        lite?.let { hub ->
            hub.poke()
            hub.refreshStatus { _ -> }
            hub.loadThreads(false) { err ->
                loading = false; lastErr = err
                if (err != null && manual && CodexUi.noticeText(err, hub.brand) == null) toast(err.message ?: "刷新失败")
                render()
            }
            return
        }
        CodexHub.poke()
        CodexHub.refreshStatus { _ -> }
        CodexHub.loadSections { _ -> }
        if (CodexStore.state.archived != null) { loadingArchived = true; CodexHub.loadArchived { _ -> loadingArchived = false; render() } }
        CodexHub.loadThreads(false) { err ->
            loading = false; lastErr = err
            if (err != null && manual && CodexUi.noticeText(err) == null) toast(err.message ?: "刷新失败")
            if (query.isNotBlank()) runSearch(query)
            render()
        }
    }

    private fun loadMore() {
        if (isLite || loadingMore || query.isNotBlank() || CodexStore.state.threadsCursor == null) return
        loadingMore = true; render()
        CodexHub.loadThreads(true) { _ -> loadingMore = false; render() }
    }

    private val searchTask = Runnable { runSearch(query) }

    private fun onQuery(q: String) {
        query = q.trim()
        handler.removeCallbacks(searchTask)
        if (query.isEmpty()) { searchResults = null; searching = false; render(); return }
        searching = true
        render()   // 先按本地缓存过滤
        handler.postDelayed(searchTask, 400)
    }

    private fun runSearch(q: String) {
        if (q.isBlank()) return
        if (isLite) { searching = false; render(); return }   // Antigravity / ZCode 没有搜索接口：只按本地列表过滤
        CodexHub.search(q) { list, _ -> if (q == query) { searching = false; if (list != null) searchResults = list; render() } }
    }

    private fun localFilter(): List<CxThread> {
        val q = query.lowercase(Locale.ROOT)
        val all = if (isLite) brandState.threads else CodexStore.state.threads + (CodexStore.state.archived ?: emptyList())
        return all.filter { it.title.lowercase(Locale.ROOT).contains(q) || it.preview.lowercase(Locale.ROOT).contains(q) || it.cwd.lowercase(Locale.ROOT).contains(q) }
    }

    private fun render() {
        if (!::headBox.isInitialized) return
        lite?.let { renderLite(it); return }
        val st = CodexStore.state
        headBox.removeAllViews()
        val err = CodexHub.blocked ?: lastErr?.takeIf { it.code in setOf("disabled", "auth", "old", "locked", "unpaired", "net") }
        CodexUi.noticeCard(this, err)?.let { headBox.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = zdp(8) }) }
        CodexUi.miniLimits(this, st.limits)?.let { headBox.addView(it, LinearLayout.LayoutParams(-1, zdp(30))) }
        statusLine.text = when { loading -> "正在刷新…"; loadingMore -> "加载中…"; else -> "" }
        statusLine.visibility = if (statusLine.text.isEmpty()) View.GONE else View.VISIBLE
        val pending = st.approvals.map { it.threadId }.toSet()
        val selected = CodexStore.lastThread
        val rows = if (query.isNotEmpty()) CxGroups.search(searchResults ?: localFilter(), selected, pending, searching && searchResults == null)
        else if (st.threads.isEmpty() && st.sections.isEmpty()) listOf(CxListRow.Note("empty", when {
            loading -> "正在读取电脑上的会话…"
            else -> "还没有会话，点右上角「＋ 新会话」开始"
        }))
        else CxGroups.build(st.threads, st.sections, st.projects, st.archived, loadingArchived, CodexStore.toggledGroups, showAll, selected, pending, pal.acc)
        adapter.submit(rows)
    }

    /** Antigravity / ZCode：按桌面版分组（置顶 / 项目 / 最近 / 已归档；没有额度条、没有分组管理） */
    private fun renderLite(hub: LiteHub) {
        val st = hub.state
        headBox.removeAllViews()
        val err = hub.blocked ?: lastErr?.takeIf { it.code in setOf("disabled", "auth", "old", "locked", "unpaired", "net") }
        CodexUi.noticeCard(this, err, hub.brand)?.let { headBox.addView(it, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = zdp(8) }) }
        statusLine.text = if (loading) "正在刷新…" else ""
        statusLine.visibility = if (statusLine.text.isEmpty()) View.GONE else View.VISIBLE
        val pending = st.approvals.map { it.threadId }.toSet()
        val selected = hub.lastThread
        val visible = st.threads
        val rows = if (query.isNotEmpty()) CxGroups.search(localFilter(), selected, pending, false)
        else if (visible.isEmpty()) listOf(CxListRow.Note("empty", if (loading) "正在读取电脑上的 ${hub.brand} $noun…" else "还没有$noun，点右上角「＋ 新$noun」开始"))
        else AgyLogic.groupRows(visible, st.projects, hub.store.collapsedGroups, showAll, selected, pending)
        adapter.submit(rows)
    }

    private fun open(t: CxThread) {
        lite?.let { AgyUi.openThread(this, it, t.id); return }
        CodexStore.lastThread = t.id
        startActivity(Intent(this, CodexThreadActivity::class.java).putExtra(CodexThreadActivity.EXTRA_THREAD, t.id))
    }

    private fun openId(id: String) {
        lite?.let { AgyUi.openThread(this, it, id); return }
        CodexStore.lastThread = id
        startActivity(Intent(this, CodexThreadActivity::class.java).putExtra(CodexThreadActivity.EXTRA_THREAD, id))
    }

    private fun toggle(h: CxListRow.Head) {
        if (h.kind == 3) return
        lite?.let { it.store.toggleGroup(h.group); render(); return }
        CodexStore.toggleGroup(h.group)
        // 「已归档」第一次展开才去拉
        if (h.group == CxGroups.ARCHIVED && !CxGroups.collapsed(h.group, CodexStore.toggledGroups) && !loadingArchived) {
            loadingArchived = true
            CodexHub.loadArchived { e -> loadingArchived = false; if (e != null && CodexUi.noticeText(e) == null) toast(e.message ?: "读取失败"); render() }
        }
        render()
    }

    /** 进新会话页：projectId → 在该项目里开；cwd → 自定义文件夹；都没有 → 不属于任何项目（放「最近」，和桌面版一样） */
    private fun openNew(projectId: String? = null, cwd: String? = null) {
        val i = Intent(this, CodexThreadActivity::class.java)
        if (!projectId.isNullOrEmpty()) i.putExtra(CodexThreadActivity.EXTRA_PROJECT, projectId)
        if (!cwd.isNullOrBlank()) i.putExtra(CodexThreadActivity.EXTRA_CWD, cwd)
        startActivity(i)
    }

    /** 新会话：单选「不选项目（最近）」（默认）/ 桌面版的各个项目 / 自定义文件夹，进会话页后再输入第一句话 */
    private fun newThread() {
        lite?.let { AgyUi.newThread(this, it); return }
        val (d, col) = CodexUi.sheet(this)
        CodexUi.sheetTitle(this, col, "新会话", "放在哪个项目里？")
        val projects = CodexStore.state.projects ?: emptyList()
        var choice = ""            // "" = 不选项目；"p:<id>" = 项目；"cwd" = 自定义文件夹
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val input = CodexUi.input(this, CodexStore.defaultCwd(), "例如 E:\\code\\my-app").apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        val custom = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        custom.addView(input, LinearLayout.LayoutParams(-1, -2))
        val choices = CodexStore.cwdChoices()
        if (choices.isNotEmpty()) {
            custom.addView(CodexUi.sheetLabel(this, "最近用过"))
            for (p in choices) custom.addView(zlabel(p, 14f, pal.acctxt).apply {
                maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE; setPadding(0, zdp(8), 0, zdp(8))
                setOnClickListener { input.setText(p); input.setSelection(p.length) }
            })
        }
        fun fill() {
            box.removeAllViews()
            fun row(key: String, title: String, desc: String) {
                val on = choice == key
                box.addView(LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL; setPadding(zdp(14), zdp(10), zdp(14), zdp(10))
                    background = CodexUi.box(this@CodexActivity, if (on) pal.active else pal.bg, 12f, if (on) pal.acc else pal.line)
                    addView(zlabel((if (on) "● " else "○ ") + title, 15f, if (on) pal.acctxt else pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END })
                    if (desc.isNotBlank()) addView(zlabel(desc, 12.5f, pal.sub).apply { setPadding(0, zdp(2), 0, 0); maxLines = 2; ellipsize = TextUtils.TruncateAt.MIDDLE })
                    contentDescription = title + if (on) "，已选" else ""
                    setOnClickListener { choice = key; custom.visibility = if (key == "cwd") View.VISIBLE else View.GONE; fill() }
                }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = zdp(8) })
            }
            row("", "不选项目（最近）", "和桌面版一样，电脑在 文档\\Codex\\日期\\ 下建文件夹")
            for (p in projects) row("p:" + p.id, p.title, p.roots.firstOrNull() ?: "")
            row("cwd", "自定义文件夹", "在电脑上的某个文件夹里工作")
        }
        fill()
        if (CodexStore.state.projects == null) col.addView(zlabel("电脑没有给出桌面版的项目列表（Codex 或电脑上的 HarkTabs 版本较旧）", 12.5f, pal.dim).apply { setPadding(0, 0, 0, zdp(8)) })
        val scroll = android.widget.ScrollView(this).apply { addView(LinearLayout(this@CodexActivity).apply {
            orientation = LinearLayout.VERTICAL; addView(box); addView(custom)
        }) }
        col.addView(scroll, LinearLayout.LayoutParams(-1, -2))
        CodexUi.sheetButtons(this, col, "下一步", onCancel = { d.dismiss() }) {
            when {
                choice == "cwd" -> {
                    val cwd = input.text.toString().trim()
                    if (cwd.isEmpty()) { toast("请填写文件夹路径"); return@sheetButtons }
                    d.dismiss(); openNew(cwd = cwd)
                }
                choice.startsWith("p:") -> { d.dismiss(); openNew(projectId = choice.removePrefix("p:")) }
                else -> { d.dismiss(); openNew() }
            }
        }
        d.show()
    }

    // ---------- 列表 ----------
    private inner class ListAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        var rows: List<CxListRow> = emptyList()

        fun submit(n: List<CxListRow>) { rows = n; notifyDataSetChanged() }

        override fun getItemCount() = rows.size
        override fun getItemViewType(position: Int) = when (rows[position]) {
            is CxListRow.Head -> 0; is CxListRow.Item -> 1; is CxListRow.More -> 2; is CxListRow.Note -> 3
        }

        inner class HeadVH(v: View, val dot: View, val arrow: TextView, val title: TextView, val count: TextView, val more: TextView) : RecyclerView.ViewHolder(v)
        inner class ItemVH(v: View, val mark: TextView, val title: TextView, val more: TextView) : RecyclerView.ViewHolder(v)
        inner class TextVH(val t: TextView) : RecyclerView.ViewHolder(t)

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
            val c = parent.context
            return when (viewType) {
                0 -> {
                    val v = LinearLayout(c).apply {
                        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                        setPadding(zdp(8), zdp(14), 0, zdp(4)); layoutParams = RecyclerView.LayoutParams(-1, -2)
                    }
                    val dot = View(c)
                    v.addView(dot, LinearLayout.LayoutParams(zdp(9), zdp(9)).apply { rightMargin = zdp(8) })
                    val arrow = zlabel("▼", 10f, pal.sub).apply { setPadding(0, 0, zdp(6), 0) }
                    v.addView(arrow)
                    val title = zlabel("", 14f, pal.sub, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
                    v.addView(title, LinearLayout.LayoutParams(0, -2, 1f))
                    val count = zlabel("", 12f, pal.dim).apply { setPadding(zdp(6), 0, zdp(6), 0) }
                    v.addView(count)
                    val more = zlabel("⋯", 16f, pal.dim, true).apply { gravity = Gravity.CENTER; contentDescription = "管理分组" }
                    v.addView(more, LinearLayout.LayoutParams(zdp(36), zdp(28)))
                    HeadVH(v, dot, arrow, title, count, more)
                }
                1 -> {
                    val v = LinearLayout(c).apply {
                        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                        minimumHeight = zdp(46); setPadding(zdp(6), 0, 0, 0)
                        layoutParams = RecyclerView.LayoutParams(-1, -2).apply { topMargin = zdp(1); bottomMargin = zdp(1) }
                    }
                    val mark = zlabel("", 11f, pal.ok, true).apply { gravity = Gravity.CENTER }
                    v.addView(mark, LinearLayout.LayoutParams(zdp(22), zdp(22)).apply { rightMargin = zdp(6) })
                    val title = zlabel("", 16f, pal.txt).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
                    v.addView(title, LinearLayout.LayoutParams(0, -2, 1f))
                    val more = zlabel("⋯", 18f, pal.dim, true).apply { gravity = Gravity.CENTER; contentDescription = "会话操作" }
                    v.addView(more, LinearLayout.LayoutParams(zdp(44), zdp(44)))
                    ItemVH(v, mark, title, more)
                }
                else -> TextVH(zlabel("", if (viewType == 2) 14f else 13f, if (viewType == 2) pal.acctxt else pal.dim).apply {
                    setPadding(zdp(36), zdp(10), zdp(12), zdp(10)); layoutParams = RecyclerView.LayoutParams(-1, -2)
                })
            }
        }

        override fun onBindViewHolder(h: RecyclerView.ViewHolder, position: Int) {
            when (val r = rows[position]) {
                is CxListRow.Head -> bindHead(h as HeadVH, r)
                is CxListRow.Item -> bindItem(h as ItemVH, r)
                is CxListRow.More -> (h as TextVH).t.apply { text = "再显示 ${r.hidden} 个"; setOnClickListener { showAll.add(r.group); render() } }
                is CxListRow.Note -> (h as TextVH).t.apply { text = r.text; setOnClickListener(null); isClickable = false }
            }
        }

        private fun bindHead(h: HeadVH, r: CxListRow.Head) {
            h.dot.visibility = if (r.color != null) View.VISIBLE else View.GONE
            r.color?.let { col -> h.dot.background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(col) } }
            h.arrow.text = if (r.kind == 3) "" else if (r.collapsed) "▶" else "▼"
            h.arrow.visibility = if (r.kind == 3) View.GONE else View.VISIBLE
            val tt = r.title
            h.title.text = tt
            h.title.setTextColor(pal.txt)
            h.count.text = if (r.count >= 0) r.count.toString() else ""
            if (r.kind == 4) {
                // Antigravity 文件夹分组：「⋯」= 在此文件夹新对话
                h.more.visibility = View.VISIBLE; h.more.contentDescription = "在此文件夹新对话"
                h.more.setOnClickListener { lite?.let { AgyUi.folderActions(this@CodexActivity, it, r.sub) } }
                h.itemView.contentDescription = "文件夹 ${r.title}（${AgyLogic.shortPath(r.sub)}），${r.count} 个对话" + if (r.collapsed) "，已折叠" else "，已展开"
                h.itemView.setOnClickListener { toggle(r) }
                return
            }
            if (r.kind == 1) {
                // 桌面版项目：「⋯」= 在此项目新会话
                val pid = r.group.removePrefix("p:")
                h.more.visibility = View.VISIBLE; h.more.contentDescription = "在项目 ${r.title} 里新$noun"
                h.more.setOnClickListener { val hub = lite; if (hub != null) AgyUi.openNew(this@CodexActivity, hub, r.sub, pid) else openNew(projectId = pid) }
                h.itemView.contentDescription = "项目 ${r.title}，${r.count} 个$noun" + if (r.collapsed) "，已折叠" else "，已展开"
                h.itemView.setOnClickListener { toggle(r) }
                return
            }
            if (r.kind == 6 || r.kind == 5) {
                // 「最近」：没有分组管理
                h.more.visibility = View.GONE
                h.itemView.contentDescription = "最近，${r.count} 个$noun" + if (r.collapsed) "，已折叠" else "，已展开"
                h.itemView.setOnClickListener { toggle(r) }
                return
            }
            h.more.contentDescription = "管理分组"
            val manage = r.kind == 0 && r.sectionId != null && (CodexStore.state.supports("section.update") || CodexStore.state.supports("section.delete"))
            h.more.visibility = if (manage) View.VISIBLE else View.GONE
            h.more.setOnClickListener { CodexStore.state.section(r.sectionId)?.let { CodexUi.sectionActions(this@CodexActivity, it) } }
            h.itemView.contentDescription = tt + (if (r.count >= 0) "，${r.count} 个会话" else "") + if (r.kind != 3) (if (r.collapsed) "，已折叠" else "，已展开") else ""
            h.itemView.setOnClickListener { toggle(r) }
        }

        private fun bindItem(h: ItemVH, r: CxListRow.Item) {
            val t = r.t
            h.title.text = t.title
            h.title.typeface = android.graphics.Typeface.create(Fonts.ui(this@CodexActivity), if (r.selected) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
            h.title.setTextColor(if (t.archived) pal.sub else pal.txt)
            when {
                r.pending -> h.mark.apply { text = "!"; setTextColor(android.graphics.Color.WHITE); background = CodexUi.box(this@CodexActivity, pal.warn, 5f); contentDescription = "等待批准" }
                t.isRunning -> h.mark.apply { text = "●"; setTextColor(pal.ok); background = null; contentDescription = "运行中" }
                else -> h.mark.apply { text = ""; background = null; contentDescription = null }
            }
            h.itemView.background = if (r.selected) CodexUi.box(this@CodexActivity, pal.active, 10f) else null
            h.itemView.setOnClickListener { open(t) }
            h.more.setOnClickListener { val hub = lite; if (hub != null) AgyUi.threadActions(this@CodexActivity, hub, t) else CodexUi.threadActions(this@CodexActivity, t) { id -> openId(id) } }
        }
    }
}
