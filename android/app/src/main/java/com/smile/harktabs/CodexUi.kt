package com.smile.harktabs

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.SystemClock
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog

/**
 * Codex 两个页面共用的界面小工具：缩放后的 dp / 文字、配色、底部弹层（操作面板、分组管理、外观设置）、markdown 和 diff 的显示。
 * 缩放：CodexUi.k（= 外观设置里的百分比 / 100），所有 zdp / zlabel 都乘它。
 */
object CodexUi {
    /** 当前缩放系数和配色；页面 build() 前调用 refresh() */
    var k: Float = 1f; private set
    var pal: CxPalette = CodexLook.CREAM_PAL; private set

    fun refresh() { k = CodexStore.scale / 100f; pal = CodexStore.palette() }

    val mono: Typeface get() = Typeface.MONOSPACE

    fun toast(c: Context, s: String) = Toast.makeText(c, s, Toast.LENGTH_SHORT).show()

    /** 边到边：系统栏涂成 Codex 配色（和 HarkTabs 的 edgeToEdge 一样，只是颜色来自 CxPalette） */
    fun edgeToEdge(a: Activity, root: View, p: CxPalette) {
        WindowCompat.setDecorFitsSystemWindows(a.window, false)
        @Suppress("DEPRECATION")
        if (android.os.Build.VERSION.SDK_INT < 35) { a.window.statusBarColor = p.side; a.window.navigationBarColor = p.side }
        a.window.decorView.setBackgroundColor(p.side)
        root.setBackgroundColor(p.side)
        WindowCompat.getInsetsController(a.window, root).apply { isAppearanceLightStatusBars = !p.dark; isAppearanceLightNavigationBars = !p.dark }
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, ins ->
            val sys = ins.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = ins.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(sys.left, sys.top, sys.right, maxOf(sys.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(root)
    }

    fun box(c: Context, color: Int, radiusDp: Float, strokeColor: Int = 0): GradientDrawable =
        roundRect(color, c.zdp(radiusDp).toFloat(), if (strokeColor != 0) maxOf(1, c.dp(1)) else 0, strokeColor)

    // ---------- 提示条（电脑没开开关、连不上等） ----------
    fun noticeText(e: CodexWire.CodexError?, brand: String = "Codex"): Pair<String, String>? = when (e?.code) {
        null -> null
        "disabled" -> "电脑上还没打开 $brand 远控" to "在电脑版 HarkTabs 的「MCP 服务 → 手机远控」里打开「允许手机远控 $brand」，然后下拉刷新。"
        "auth" -> "配对已失效" to "手机时间不准或电脑换了配对密钥，请在电脑上重新扫码配对。"
        "old" -> "电脑版需要更新" to "电脑上的 HarkTabs 还没有 $brand 远控，更新电脑版后再试。"
        "locked" -> "暂时被锁住了" to "失败次数太多，电脑暂时拒绝连接，过几分钟会自动再试。"
        "unpaired" -> "还没有和电脑配对" to "先在 设置 → 电脑同步 里扫码配对。"
        "net" -> "连不上电脑" to "电脑可能睡眠了，或者手机不在同一个 Wi-Fi 且没设置远程地址。会自动重试，下面先显示上次的内容。"
        else -> "出了点问题" to (e.message ?: "")
    }

    fun noticeCard(c: Context, e: CodexWire.CodexError?, brand: String = "Codex"): View? {
        val (t, d) = noticeText(e, brand) ?: return null
        val p = pal
        return LinearLayout(c).apply {
            orientation = LinearLayout.VERTICAL
            background = box(c, p.askBg, 12f, p.askLine)
            setPadding(c.zdp(14), c.zdp(10), c.zdp(14), c.zdp(10))
            addView(c.zlabel(t, 14f, p.askTxt, true))
            if (d.isNotEmpty()) addView(c.zlabel(d, 13f, p.sub).apply { setPadding(0, c.zdp(2), 0, 0) })
        }
    }

    // ---------- 迷你额度：Plus  5 小时 ▬▬ 45%  本周 ▬▬ 60%（按剩余） ----------
    fun miniLimits(c: Context, l: CxLimits?): View? {
        if (l == null || (l.primary == null && l.secondary == null)) return null
        val p = pal
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val plan = CxText.planName(l.planType)
        if (plan.isNotEmpty()) row.addView(c.zlabel(plan, 13f, p.acctxt, true).apply { setPadding(0, 0, c.zdp(10), 0) })
        val desc = ArrayList<String>()
        for ((i, w) in listOfNotNull(l.primary, l.secondary).withIndex()) {
            val left = CxText.remaining(w)
            val col = p.level(CxText.level(left))
            val name = CxText.windowName(w.windowMins)
            desc.add("$name 剩余 $left%")
            row.addView(c.zlabel(name, 12f, p.sub), LinearLayout.LayoutParams(-2, -2).apply { if (i > 0) leftMargin = c.zdp(12) })
            val track = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; background = box(c, p.line, 3f) }
            val f = left.coerceIn(0, 100)
            if (f > 0) track.addView(View(c).apply { background = box(c, col, 3f) }, LinearLayout.LayoutParams(0, -1, f.toFloat()))
            if (f < 100) track.addView(View(c), LinearLayout.LayoutParams(0, -1, (100 - f).toFloat()))
            row.addView(track, LinearLayout.LayoutParams(0, c.zdp(5), 1f).apply { leftMargin = c.zdp(6); rightMargin = c.zdp(6) })
            row.addView(c.zlabel("$left%", 12f, col, true))
        }
        row.contentDescription = (if (plan.isNotEmpty()) "$plan，" else "") + desc.joinToString("，")
        return row
    }

    /** 胶囊按钮 */
    fun pill(c: Context, text: String, bg: Int, fg: Int, bold: Boolean = true, sp: Float = 14f, stroke: Int = 0): TextView =
        c.zlabel(text, sp, fg, bold).apply {
            gravity = Gravity.CENTER; maxLines = 1
            background = box(c, bg, 100f, stroke)
            setPadding(c.zdp(14), 0, c.zdp(14), 0)
        }

    // ---------- 底部弹层 ----------
    /** 建一个底部弹层：返回 (弹层, 里面的竖排容器)。圆角、颜色跟 Codex 配色，内容多了可以滚动 */
    fun sheet(c: Context): Pair<BottomSheetDialog, LinearLayout> {
        val p = pal
        val d = BottomSheetDialog(c)
        val col = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL; setPadding(c.zdp(22), c.zdp(10), c.zdp(22), c.zdp(18)) }
        col.addView(View(c).apply { background = box(c, p.line, 3f) }, LinearLayout.LayoutParams(c.zdp(40), c.zdp(4)).apply { gravity = Gravity.CENTER_HORIZONTAL; bottomMargin = c.zdp(14) })
        val scroll = ScrollView(c).apply { addView(col) }
        val frame = FrameLayout(c).apply {
            background = GradientDrawable().apply {
                setColor(p.card); val r = c.zdp(22).toFloat(); cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
            }
            addView(scroll)
        }
        d.setContentView(frame)
        d.setOnShowListener {
            (frame.parent as? View)?.setBackgroundColor(Color.TRANSPARENT)
            d.behavior.state = BottomSheetBehavior.STATE_EXPANDED
            d.behavior.skipCollapsed = true
        }
        @Suppress("DEPRECATION")
        d.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        return d to col
    }

    fun sheetTitle(c: Context, col: LinearLayout, title: String, sub: String = "") {
        col.addView(c.zlabel(title, 18f, pal.txt, true).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.END })
        if (sub.isNotBlank()) col.addView(c.zlabel(sub, 13f, pal.dim).apply { maxLines = 2; ellipsize = TextUtils.TruncateAt.MIDDLE; setPadding(0, c.zdp(2), 0, 0) })
        col.addView(View(c), LinearLayout.LayoutParams(-1, c.zdp(8)))
    }

    /** 操作面板的一行：图标 + 文字 */
    fun sheetRow(c: Context, icon: String, text: String, color: Int = pal.txt, onClick: () -> Unit): View =
        LinearLayout(c).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            minimumHeight = c.zdp(52)
            addView(c.zlabel(icon, 18f, if (color == pal.txt) pal.sub else color).apply { gravity = Gravity.CENTER }, LinearLayout.LayoutParams(c.zdp(36), -2))
            addView(c.zlabel(text, 16f, color), LinearLayout.LayoutParams(0, -2, 1f))
            isClickable = true; isFocusable = true
            background = android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(pal.hover), null, box(c, Color.WHITE, 10f))
            setOnClickListener { onClick() }
        }

    fun sheetLabel(c: Context, text: String): TextView = c.zlabel(text, 12f, pal.dim).apply { setPadding(0, c.zdp(14), 0, c.zdp(8)) }

    /** 一排可以横滑的胶囊 */
    fun chipRow(c: Context): Pair<HorizontalScrollView, LinearLayout> {
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL }
        val hs = HorizontalScrollView(c).apply { isHorizontalScrollBarEnabled = false; addView(row) }
        return hs to row
    }

    fun chip(c: Context, text: String, color: Int?, selected: Boolean, onClick: () -> Unit): TextView {
        val p = pal
        val fg = color ?: p.sub
        val bg = if (selected) CxColors.mix(p.card, color ?: p.acc, if (p.dark) 0.3 else 0.18) else CxColors.mix(p.card, color ?: p.txt, if (p.dark) 0.12 else 0.07)
        return c.zlabel(text, 14f, if (color == null) p.sub else fg, selected).apply {
            gravity = Gravity.CENTER; maxLines = 1
            background = box(c, bg, 100f, if (selected) fg else 0)
            setPadding(c.zdp(14), c.zdp(7), c.zdp(14), c.zdp(7))
            layoutParams = LinearLayout.LayoutParams(-2, -2).apply { rightMargin = c.zdp(8) }
            setOnClickListener { onClick() }
        }
    }

    /** 底部两个按钮（取消 / 确定），返回确定按钮 */
    fun sheetButtons(c: Context, col: LinearLayout, okText: String, okColor: Int = pal.solid, onCancel: () -> Unit, onOk: () -> Unit): TextView {
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END }
        row.addView(pill(c, "取消", pal.hover, pal.sub, false, 15f).apply { setOnClickListener { onCancel() } }, LinearLayout.LayoutParams(-2, c.zdp(42)).apply { rightMargin = c.zdp(10) })
        val ok = pill(c, okText, okColor, if (okColor == pal.solid) pal.onSolid else Color.WHITE, true, 15f).apply { setOnClickListener { onOk() } }
        row.addView(ok, LinearLayout.LayoutParams(-2, c.zdp(42)))
        col.addView(row, LinearLayout.LayoutParams(-1, -2).apply { topMargin = c.zdp(18) })
        return ok
    }

    fun input(c: Context, text: String, hint: String): EditText = EditText(c).apply {
        setText(text); this.hint = hint; textSize = 16f * k; isSingleLine = true
        setTextColor(pal.txt); setHintTextColor(pal.dim); inputType = InputType.TYPE_CLASS_TEXT
        background = box(c, pal.bg, 12f, pal.line); setPadding(c.zdp(14), c.zdp(10), c.zdp(14), c.zdp(10))
        setSelection(text.length)
    }

    fun showKeyboard(v: EditText) {
        v.requestFocus()
        v.postDelayed({ (v.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager)?.showSoftInput(v, InputMethodManager.SHOW_IMPLICIT) }, 150)
    }

    /** 输入一个名字（重命名会话 / 分组）；colors=true 时下面带 6 个预设色 */
    fun askName(c: Context, title: String, initial: String, hint: String, okText: String, initialColor: String? = null, colors: Boolean = false,
                onOk: (String, String?) -> Unit) {
        val (d, col) = sheet(c)
        sheetTitle(c, col, title)
        val et = input(c, initial, hint)
        col.addView(et, LinearLayout.LayoutParams(-1, -2))
        var picked: String? = initialColor
        if (colors) {
            col.addView(sheetLabel(c, "颜色"))
            col.addView(colorDots(c, picked) { picked = it })
        }
        sheetButtons(c, col, okText, onCancel = { d.dismiss() }) {
            val n = et.text.toString().trim()
            if (n.isEmpty()) { toast(c, "名字不能为空"); return@sheetButtons }
            d.dismiss(); onOk(n, picked)
        }
        d.show(); showKeyboard(et)
    }

    /** 6 个预设色圆点，选中的带圈 */
    fun colorDots(c: Context, selected: String?, onPick: (String) -> Unit): View {
        val row = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL }
        fun paint(sel: String?) {
            for (i in 0 until row.childCount) {
                val v = row.getChildAt(i); val hex = v.tag as String
                val argb = CxColors.argb(hex, pal.acc)
                v.background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL; setColor(argb)
                    if (hex.equals(sel, true)) setStroke(c.zdp(3), CxColors.mix(argb, pal.card, 0.55))
                }
            }
        }
        for (pr in CxColors.PRESETS) {
            row.addView(View(c).apply {
                tag = pr.hex; contentDescription = pr.name
                setOnClickListener { onPick(pr.hex); paint(pr.hex) }
            }, LinearLayout.LayoutParams(c.zdp(34), c.zdp(34)).apply { rightMargin = c.zdp(14) })
        }
        paint(selected)
        return row
    }

    /** 二次确认（危险操作用红色按钮） */
    fun confirm(c: Context, title: String, message: String, okText: String, danger: Boolean, onOk: () -> Unit) {
        val (d, col) = sheet(c)
        sheetTitle(c, col, title)
        col.addView(c.zlabel(message, 14f, pal.sub).apply { setLineSpacing(0f, 1.25f) })
        sheetButtons(c, col, okText, if (danger) pal.bad else pal.solid, onCancel = { d.dismiss() }) { d.dismiss(); onOk() }
        d.show()
    }

    // ---------- 会话的「⋯」操作面板（列表页、会话页共用） ----------
    /**
     * 会话标题 + 完整路径；重命名、移动到分组…（下面一排分组胶囊：各分组 / 不分组 / ＋ 新分组）、分叉一个新会话、归档 / 取消归档。
     * 电脑不支持的项（state.unsupported）隐藏。onForked：分叉成功后打开新会话。
     */
    fun threadActions(c: Context, t: CxThread, onForked: (String) -> Unit) {
        val st = CodexHub.state
        val (d, col) = sheet(c)
        sheetTitle(c, col, t.title, t.cwd)
        fun err(e: CodexWire.CodexError?, what: String) { if (e != null) toast(c, if (e.code == "unsupported" || e.code == "unknown_op") "电脑上的 Codex 还不支持$what" else e.message ?: "$what 失败") }
        if (st.supports("thread.rename")) col.addView(sheetRow(c, "▤", "重命名") {
            d.dismiss()
            askName(c, "重命名会话", t.name.ifBlank { t.title }, "会话名", "保存") { n, _ -> CodexHub.rename(t, n) { e -> err(e, "重命名") } }
        })
        var chips: View? = null
        val canMove = st.supports("thread.move") && st.supports("sections.list") && !t.archived
        if (canMove) col.addView(sheetRow(c, "⇄", "移动到分组…") { chips?.let { it.visibility = if (it.visibility == View.VISIBLE) View.GONE else View.VISIBLE } })
        if (st.supports("thread.fork")) col.addView(sheetRow(c, "◇", "分叉一个新会话") {
            d.dismiss()
            CodexHub.fork(t) { id, e -> if (id != null) { toast(c, "已分叉"); onForked(id) } else err(e, "分叉") }
        })
        val arch = if (t.archived) "thread.unarchive" else "thread.archive"
        if (st.supports(arch)) col.addView(sheetRow(c, if (t.archived) "⊙" else "□", if (t.archived) "取消归档" else "归档") {
            d.dismiss()
            if (!t.archived && t.isRunning) { toast(c, "会话还在运行，先停止再归档"); return@sheetRow }
            CodexHub.archive(t, !t.archived) { e -> if (e == null) toast(c, if (t.archived) "已取消归档" else "已归档") else err(e, if (t.archived) "取消归档" else "归档") }
        })
        if (canMove) {
            val wrap = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
            wrap.addView(sheetLabel(c, "移动到"))
            val (hs, row) = chipRow(c)
            val cur = t.section?.id
            for (s in st.sections) row.addView(chip(c, s.name.ifBlank { "未命名分组" }, CxColors.argb(s.color, pal.acc), s.id == cur) {
                d.dismiss(); if (s.id != cur) CodexHub.move(t, s.id) { e -> if (e == null) toast(c, "已移到「${s.name}」") else err(e, "移动") }
            })
            row.addView(chip(c, "不分组", null, cur == null) {
                d.dismiss(); if (cur != null) CodexHub.move(t, null) { e -> if (e == null) toast(c, "已移出分组") else err(e, "移动") }
            })
            if (st.supports("section.create")) row.addView(chip(c, "＋ 新分组", null, false) {
                d.dismiss()
                askName(c, "新分组", "", "分组名", "新建并移入", CxColors.PRESETS[0].hex, true) { n, color ->
                    CodexHub.createSection(n, color) { sec, e ->
                        if (sec != null) CodexHub.move(t, sec.id) { e2 -> if (e2 == null) toast(c, "已移到「$n」") else err(e2, "移动") } else err(e, "新建分组")
                    }
                }
            })
            wrap.addView(hs)
            chips = wrap
            col.addView(wrap)
        }
        if (listOf("thread.rename", "thread.fork", arch).none { st.supports(it) } && !canMove)
            col.addView(c.zlabel("电脑上的 Codex 版本还不支持这些操作，请先在电脑上更新 Codex。", 14f, pal.sub))
        d.show()
    }

    /** 分组标题右边的「⋯」：重命名分组、改颜色、删除分组（二次确认，会话不删） */
    fun sectionActions(c: Context, s: CxSection) {
        val st = CodexHub.state
        val (d, col) = sheet(c)
        sheetTitle(c, col, s.name.ifBlank { "未命名分组" }, "Codex 分组 · 和电脑上的 Codex 同步")
        fun err(e: CodexWire.CodexError?, what: String) { if (e != null) toast(c, e.message ?: "$what 失败") }
        val canUpdate = st.supports("section.update")
        if (canUpdate) {
            col.addView(sheetRow(c, "▤", "重命名分组") {
                d.dismiss(); askName(c, "重命名分组", s.name, "分组名", "保存") { n, _ -> CodexHub.updateSection(s, n, null) { e -> err(e, "重命名") } }
            })
            col.addView(sheetLabel(c, "改颜色"))
            col.addView(colorDots(c, CxColors.PRESETS.firstOrNull { CxColors.argb(it.hex, 0) == CxColors.argb(s.color, 1) }?.hex) { hex ->
                CodexHub.updateSection(s, s.name, hex) { e -> err(e, "改颜色") }
            })
        }
        if (st.supports("section.delete")) col.addView(sheetRow(c, "×", "删除分组", pal.bad) {
            d.dismiss()
            confirm(c, "删除分组「${s.name}」？", "里面的会话不会删除，只是移出这个分组。电脑上的 Codex 也会同步删掉这个分组。", "删除", true) {
                CodexHub.deleteSection(s) { e -> if (e == null) toast(c, "已删除分组") else err(e, "删除") }
            }
        })
        if (!canUpdate && !st.supports("section.delete")) col.addView(c.zlabel("电脑上的 Codex 版本还不支持管理分组。", 14f, pal.sub))
        d.show()
    }

    // ---------- 外观设置（只作用于 Codex 两个页面），实时生效 ----------
    fun appearance(c: Context, onChange: () -> Unit) {
        val (d, col) = sheet(c)
        sheetTitle(c, col, "外观", "只作用于 Codex 的会话列表和会话页")
        col.addView(sheetLabel(c, "主题"))
        val (hs, row) = chipRow(c)
        fun fillThemes() {
            row.removeAllViews()
            for ((id, name) in CodexLook.THEMES) row.addView(chip(c, name, pal.acc, CodexStore.theme == id) {
                CodexStore.theme = id; refresh(); onChange(); d.dismiss(); appearance(c, onChange)
            })
        }
        fillThemes()
        col.addView(hs)

        col.addView(sheetLabel(c, "缩放"))
        val line = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val pctView = c.zlabel("${CodexStore.scale}%", 15f, pal.txt, true).apply { gravity = Gravity.END }
        val bar = SeekBar(c).apply {
            max = CodexLook.STEPS; progress = CodexLook.stepOfScale(CodexStore.scale)
            contentDescription = "缩放"
        }
        line.addView(c.zlabel("A", 13f, pal.sub))
        line.addView(bar, LinearLayout.LayoutParams(0, -2, 1f))
        line.addView(c.zlabel("A", 20f, pal.sub))
        line.addView(pctView, LinearLayout.LayoutParams(c.zdp(64), -2))
        col.addView(line)
        val preview = c.zlabel("预览：问题出在 token 过期时，守卫在刷新完成前就放行了。", 15f, pal.txt).apply {
            setLineSpacing(0f, 1.3f); background = box(c, pal.bg, 12f, pal.line)
        }
        fun paintPreview(scale: Int) {
            val f = scale / 100f
            preview.textSize = 15f * f
            val pad = c.dp(12 * f)
            preview.setPadding(pad, pad, pad, pad)
        }
        paintPreview(CodexStore.scale)
        col.addView(preview, LinearLayout.LayoutParams(-1, -2).apply { topMargin = c.zdp(8) })
        bar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                val v = CodexLook.scaleOfStep(progress)
                pctView.text = "$v%"; paintPreview(v)
                if (fromUser) { CodexStore.scale = v; refresh(); onChange() }
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {}
            override fun onStopTrackingTouch(sb: SeekBar?) {}
        })

        col.addView(pill(c, "恢复默认", pal.hover, pal.txt, false, 15f).apply {
            setOnClickListener { CodexStore.resetLook(); refresh(); onChange(); d.dismiss(); appearance(c, onChange) }
        }, LinearLayout.LayoutParams(-2, c.zdp(42)).apply { topMargin = c.zdp(18) })
        d.show()
    }

    // ---------- diff / markdown ----------
    /** diff 上色：+ 绿、- 红、@@ 和文件头灰紫 */
    fun colorDiff(s: String): CharSequence {
        val p = pal
        val sb = SpannableStringBuilder(s)
        var start = 0
        for (line in s.split('\n')) {
            val end = start + line.length
            val col = when (CxRows.diffLineKind(line)) { 1 -> p.add; 2 -> p.del; 3 -> p.acctxt; else -> 0 }
            if (col != 0 && end > start) {
                sb.setSpan(ForegroundColorSpan(col), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                val bg = when (CxRows.diffLineKind(line)) { 1 -> CxColors.mix(p.code, p.add, 0.12); 2 -> CxColors.mix(p.code, p.del, 0.1); else -> 0 }
                if (bg != 0) sb.setSpan(BackgroundColorSpan(bg), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            start = end + 1
        }
        return sb
    }

    /** 点改动文件：底部弹层看彩色 diff，支持一键打开完整文件或原图 */
    fun showDiff(c: Context, f: CxFileStat, cwd: String = "") {
        val (d, col) = sheet(c)
        sheetTitle(c, col, f.name, f.path)
        val metaRow = LinearLayout(c).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        metaRow.addView(c.zlabel("+${f.add}  −${f.del}", 13f, pal.sub), LinearLayout.LayoutParams(0, -2, 1f))
        if (c is Activity) {
            metaRow.addView(pill(c, "查看完整文件", pal.active, pal.acctxt, true, 12.5f).apply {
                setOnClickListener { d.dismiss(); PreviewViewer.openRemoteFile(c, f.path, cwd) }
            }, LinearLayout.LayoutParams(-2, c.zdp(32)))
        }
        col.addView(metaRow, LinearLayout.LayoutParams(-1, -2))
        val tv = c.zlabel("", 12f, pal.txt).apply {
            typeface = mono; setTextIsSelectable(true); gravity = Gravity.TOP
            text = colorDiff(f.diff.ifBlank { "（没有 diff 内容）" })
            setPadding(c.zdp(10), c.zdp(8), c.zdp(10), c.zdp(8))
        }
        val hs = HorizontalScrollView(c).apply { addView(tv); background = box(c, pal.code, 10f, pal.line) }
        col.addView(hs, LinearLayout.LayoutParams(-1, -2).apply { topMargin = c.zdp(8) })
        d.show()
    }

    /** 行内样式：粗体、行内代码（等宽 + 浅灰底）；文件名或本地链接可点击直接打开预览 */
    fun inline(text: String, onFileClick: ((String) -> Unit)? = null): CharSequence {
        val sb = SpannableStringBuilder()
        for (s in CxMd.spans(text)) {
            val start = sb.length
            sb.append(if (s.code) "\u2009" + s.text + "\u2009" else s.text)
            val end = sb.length
            if (end <= start) continue
            if (s.bold) sb.setSpan(StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            if (s.code) {
                sb.setSpan(TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(BackgroundColorSpan(CxColors.mix(pal.code, pal.txt, 0.06)), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            val target = s.file.ifEmpty { if (s.code && PreviewLogic.looksLikeFileToken(s.text)) s.text else "" }
            if (target.isNotEmpty() && onFileClick != null) {
                val accent = pal.acctxt
                sb.setSpan(object : ClickableSpan() {
                    override fun onClick(widget: View) { onFileClick(target) }
                    override fun updateDrawState(ds: TextPaint) { ds.color = accent; ds.isUnderlineText = true }
                }, start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
        }
        return sb
    }

    /** 保留长按选择复制的同时，短点按触发行内文件 ClickableSpan */
    @SuppressLint("ClickableViewAccessibility")
    private fun bindFileSpanTap(tv: TextView) {
        val sp = tv.text as? Spanned ?: return
        if (sp.getSpans(0, sp.length, ClickableSpan::class.java).isEmpty()) return
        val slop = ViewConfiguration.get(tv.context).scaledTouchSlop
        var downX = 0f; var downY = 0f; var downAt = 0L
        tv.setOnTouchListener { _, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downX = ev.x; downY = ev.y; downAt = SystemClock.uptimeMillis() }
                MotionEvent.ACTION_UP -> {
                    if (!tv.hasSelection() && SystemClock.uptimeMillis() - downAt <= 350L &&
                        kotlin.math.abs(ev.x - downX) <= slop && kotlin.math.abs(ev.y - downY) <= slop) {
                        val layout = tv.layout
                        if (layout != null) {
                            val x = (ev.x - tv.totalPaddingLeft + tv.scrollX).toInt()
                            val y = (ev.y - tv.totalPaddingTop + tv.scrollY).toInt()
                            val line = layout.getLineForVertical(y)
                            if (y in layout.getLineTop(line)..layout.getLineBottom(line)) {
                                val off = layout.getOffsetForHorizontal(line, x.toFloat())
                                val hit = sp.getSpans(off, off, ClickableSpan::class.java).firstOrNull()
                                if (hit != null) { hit.onClick(tv); return@setOnTouchListener true }
                            }
                        }
                    }
                }
            }
            false
        }
    }

    /** AI 回复：markdown → 一列 TextView（段落、标题、列表、代码块、引用、分隔线），全宽 */
    fun renderMarkdown(c: Context, out: LinearLayout, text: String, streaming: Boolean, cwd: String = "") {
        out.removeAllViews()
        val p = pal
        val onFile: ((String) -> Unit)? = (c as? Activity)?.let { act -> { path -> PreviewViewer.openRemoteFile(act, path, cwd) } }
        val blocks = CxMd.blocks(text)
        if (blocks.isEmpty()) { out.addView(c.zlabel(if (streaming) "▍" else "", 15.5f, p.dim)); return }
        for ((i, b) in blocks.withIndex()) {
            val last = i == blocks.lastIndex
            val tail = if (streaming && last && b.kind != CxMd.Kind.CODE) " ▍" else ""
            val lp = LinearLayout.LayoutParams(-1, -2).apply { topMargin = if (i == 0) 0 else c.zdp(if (b.kind == CxMd.Kind.BULLET && blocks[i - 1].kind == CxMd.Kind.BULLET) 3 else 9) }
            val v: View = when (b.kind) {
                CxMd.Kind.HEADING -> c.zlabel("", when (b.level) { 1 -> 19f; 2 -> 17.5f; else -> 16f }, p.txt, true).apply { this.text = inline(b.text + tail, onFile) }
                CxMd.Kind.PARA -> c.zlabel("", 15.5f, p.txt).apply { this.text = inline(b.text + tail, onFile); setLineSpacing(0f, 1.32f) }
                CxMd.Kind.QUOTE -> LinearLayout(c).apply {
                    orientation = LinearLayout.HORIZONTAL
                    addView(View(c).apply { setBackgroundColor(p.line) }, LinearLayout.LayoutParams(c.zdp(3), -1))
                    addView(c.zlabel("", 15f, p.sub).apply {
                        this.text = inline(b.text + tail, onFile); setLineSpacing(0f, 1.3f); setTextIsSelectable(true); setPadding(c.zdp(10), 0, 0, 0)
                        bindFileSpanTap(this)
                    }, LinearLayout.LayoutParams(0, -2, 1f))
                }
                CxMd.Kind.BULLET -> c.zlabel("", 15.5f, p.txt).apply {
                    val marker = b.marker + "  "
                    val sb = SpannableStringBuilder(marker).append(inline(b.text + tail, onFile))
                    val indent = c.zdp(14 * b.level + 4)
                    val hang = indent + (paint.measureText(marker) * 1f).toInt()
                    sb.setSpan(LeadingMarginSpan.Standard(indent, hang), 0, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    this.text = sb; setLineSpacing(0f, 1.3f)
                }
                CxMd.Kind.CODE -> HorizontalScrollView(c).apply {
                    background = box(c, p.code, 10f, p.line)
                    addView(c.zlabel(b.text.ifEmpty { " " } + if (streaming && last) " ▍" else "", 13f, p.txt).apply {
                        typeface = mono; setTextIsSelectable(true); gravity = Gravity.TOP
                        setPadding(c.zdp(12), c.zdp(10), c.zdp(12), c.zdp(10)); setLineSpacing(0f, 1.2f)
                    })
                }
                CxMd.Kind.RULE -> View(c).apply { setBackgroundColor(p.line) }
            }
            if (b.kind == CxMd.Kind.RULE) lp.height = maxOf(1, c.dp(1))
            if (v is TextView) { v.setTextIsSelectable(true); bindFileSpanTap(v) }
            // ✦ 特效风格：Agent 回复正文彩字（代码块、引用、分隔线不变）
            if (v is TextView && b.kind != CxMd.Kind.CODE) CodexFx.paintText(v, p)
            out.addView(v, lp)
        }
    }
}

/** 乘了缩放系数的 dp */
fun Context.zdp(v: Number): Int = dp(v.toFloat() * CodexUi.k)

/** 乘了缩放系数的文字 */
fun Context.zlabel(text: String, sp: Float = 15f, color: Int = Color.BLACK, bold: Boolean = false): TextView = label(text, sp * CodexUi.k, color, bold)
