package com.smile.harktabs

import android.content.Context
import android.content.Intent
import android.text.InputType
import android.text.TextUtils
import android.view.View
import android.widget.LinearLayout

/** Antigravity / ZCode 远控（LiteHub）的几个弹层（配色、缩放沿用 Codex 页面的 CodexUi） */
object AgyUi {
    /** Antigravity 叫「对话」，ZCode 和桌面版一样叫「会话」 */
    fun noun(hub: LiteHub) = if (hub.kind == "agy") "对话" else "会话"

    fun openThread(c: Context, hub: LiteHub, id: String) {
        hub.lastThread = id
        c.startActivity(Intent(c, CodexThreadActivity::class.java).putExtra(CodexThreadActivity.EXTRA_THREAD, id).putExtra(CodexThreadActivity.EXTRA_BACKEND, hub.kind))
    }

    /** 新会话页：cwd = 文件夹；projectId = 桌面版项目（电脑按项目主目录开，ZCode 还会记下归属） */
    fun openNew(c: Context, hub: LiteHub, cwd: String, projectId: String? = null) {
        val i = Intent(c, CodexThreadActivity::class.java).putExtra(CodexThreadActivity.EXTRA_CWD, cwd).putExtra(CodexThreadActivity.EXTRA_BACKEND, hub.kind)
        if (!projectId.isNullOrEmpty()) i.putExtra(CodexThreadActivity.EXTRA_PROJECT, projectId)
        c.startActivity(i)
    }

    /** 会话的「⋯」：在此文件夹新会话；运行中才有「停止运行」（没有重命名 / 归档 / 删除） */
    fun threadActions(c: Context, hub: LiteHub, t: CxThread) {
        val pal = CodexUi.pal
        val (d, col) = CodexUi.sheet(c)
        CodexUi.sheetTitle(c, col, t.title, t.cwd)
        for (a in AgyLogic.rowActions(t)) when (a) {
            "new" -> col.addView(CodexUi.sheetRow(c, "＋", "在此文件夹新${noun(hub)}") { d.dismiss(); openNew(c, hub, t.cwd, t.project) })
            "stop" -> col.addView(CodexUi.sheetRow(c, "■", "停止运行", pal.bad) {
                d.dismiss()
                hub.interrupt(t.id) { e -> CodexUi.toast(c, if (e == null) "已发送停止" else e.message ?: "停止失败") }
            })
        }
        d.show()
    }

    /** 文件夹分组标题的「⋯」（旧版按文件夹分组时用）：在此文件夹新会话 */
    fun folderActions(c: Context, hub: LiteHub, cwd: String) {
        val (d, col) = CodexUi.sheet(c)
        CodexUi.sheetTitle(c, col, AgyLogic.folderName(cwd), cwd)
        col.addView(CodexUi.sheetRow(c, "＋", "在此文件夹新${noun(hub)}") { d.dismiss(); openNew(c, hub, cwd) })
        d.show()
    }

    /**
     * 模型 / 思考强度 / 模式（电脑给的选择类设置）：每项一组单选，选了马上发给电脑（config.set）。
     * Antigravity：电脑会记住，重开对话后被重置成默认时自动恢复；ZCode：session/setModel / setThoughtLevel / setMode。新会话发出第一句后才能选。
     */
    fun chooseConfig(c: Context, hub: LiteHub, threadId: String?, onDone: () -> Unit) {
        val pal = CodexUi.pal
        if (threadId == null) { CodexUi.toast(c, "先发出第一句话，再选模型"); return }
        val list = hub.configsOf(threadId)
        if (list.isNullOrEmpty()) { CodexUi.toast(c, "电脑上的 ${hub.brand} 没有提供可选的模型（或还没打开这个${noun(hub)}）"); return }
        val (d, col) = CodexUi.sheet(c)
        CodexUi.sheetTitle(c, col, "模型", if (hub.kind == "agy") "电脑会记住，Antigravity 重开对话后自动恢复" else "直接改电脑上 ZCode 这个会话的设置")
        val box = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
        val scroll = android.widget.ScrollView(c).apply { addView(box) }
        col.addView(scroll, LinearLayout.LayoutParams(-1, -2))
        var busy = false
        fun fill() {
            box.removeAllViews()
            for (cfg in AgyLogic.sortConfigs(hub.configsOf(threadId) ?: list)) {
                box.addView(CodexUi.sheetLabel(c, when (cfg.category) { "model" -> "模型"; "thought_level" -> "思考强度"; "mode" -> "模式"; else -> cfg.name }))
                for ((value, name) in cfg.options) {
                    val on = value == cfg.current
                    box.addView(c.zlabel((if (on) "● " else "○ ") + (if (cfg.category == "thought_level") CxText.effortName(name) else name), 15f, if (on) pal.acctxt else pal.txt, on).apply {
                        setPadding(c.zdp(14), c.zdp(10), c.zdp(14), c.zdp(10)); maxLines = 1; ellipsize = TextUtils.TruncateAt.END
                        background = CodexUi.box(c, if (on) pal.active else pal.bg, 12f, if (on) pal.acc else pal.line)
                        contentDescription = cfg.name + " " + name + if (on) "，已选" else ""
                        setOnClickListener {
                            if (on || busy) return@setOnClickListener
                            busy = true
                            hub.setConfig(threadId, cfg.id, value) { e ->
                                busy = false
                                if (e != null) CodexUi.toast(c, e.message ?: "切换失败") else { fill(); onDone() }
                            }
                        }
                    }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = c.zdp(6) })
                }
            }
        }
        fill()
        d.show()
    }

    /** 新会话：单选桌面版的项目（有的话，默认第一个）/ 自定义文件夹（默认最近用过的），进会话页后再输入第一句话 */
    fun newThread(c: Context, hub: LiteHub) {
        val pal = CodexUi.pal
        val (d, col) = CodexUi.sheet(c)
        val projects = AgyLogic.newChoices(hub.state.projects)
        CodexUi.sheetTitle(c, col, "新${noun(hub)}", if (projects.isEmpty()) "${hub.brand} 在电脑上的哪个文件夹里工作？" else "放在哪个项目里？")
        var choice = projects.firstOrNull()?.first ?: ""     // 项目 id；"" = 自定义文件夹
        val box = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
        val custom = LinearLayout(c).apply { orientation = LinearLayout.VERTICAL }
        val input = CodexUi.input(c, hub.store.defaultCwd(), "例如 E:\\code\\my-app").apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }
        custom.addView(input, LinearLayout.LayoutParams(-1, -2))
        val choices = hub.store.cwdChoices()
        if (choices.isNotEmpty()) {
            custom.addView(CodexUi.sheetLabel(c, "最近用过"))
            for (p in choices) custom.addView(c.zlabel(p, 14f, pal.acctxt).apply {
                maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE; setPadding(0, c.zdp(8), 0, c.zdp(8))
                setOnClickListener { input.setText(p); input.setSelection(p.length) }
            })
        }
        fun fill() {
            box.removeAllViews()
            if (projects.isEmpty()) return
            fun row(key: String, title: String, desc: String) {
                val on = choice == key
                box.addView(LinearLayout(c).apply {
                    orientation = LinearLayout.VERTICAL; setPadding(c.zdp(14), c.zdp(10), c.zdp(14), c.zdp(10))
                    background = CodexUi.box(c, if (on) pal.active else pal.bg, 12f, if (on) pal.acc else pal.line)
                    addView(c.zlabel((if (on) "● " else "○ ") + title, 15f, if (on) pal.acctxt else pal.txt, true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END })
                    if (desc.isNotBlank()) addView(c.zlabel(desc, 12.5f, pal.sub).apply { setPadding(0, c.zdp(2), 0, 0); maxLines = 2; ellipsize = TextUtils.TruncateAt.MIDDLE })
                    contentDescription = title + if (on) "，已选" else ""
                    setOnClickListener { choice = key; custom.visibility = if (key.isEmpty()) View.VISIBLE else View.GONE; fill() }
                }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = c.zdp(8) })
            }
            for ((id, title, root) in projects) row(id ?: "", title, root)
            row("", "自定义文件夹", "在电脑上的某个文件夹里工作")
        }
        custom.visibility = if (choice.isEmpty()) View.VISIBLE else View.GONE
        fill()
        val scroll = android.widget.ScrollView(c).apply { addView(LinearLayout(c).apply { orientation = LinearLayout.VERTICAL; addView(box); addView(custom) }) }
        col.addView(scroll, LinearLayout.LayoutParams(-1, -2))
        CodexUi.sheetButtons(c, col, "下一步", onCancel = { d.dismiss() }) {
            val p = projects.firstOrNull { it.first == choice && choice.isNotEmpty() }
            if (p != null) { d.dismiss(); openNew(c, hub, p.third, p.first); return@sheetButtons }
            val cwd = input.text.toString().trim()
            if (cwd.isEmpty()) { CodexUi.toast(c, "请填写文件夹路径"); return@sheetButtons }
            d.dismiss()
            openNew(c, hub, cwd)
        }
        d.show()
    }
}
