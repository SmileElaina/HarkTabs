package com.smile.harktabs

/**
 * Codex 两个页面的外观（只作用于 Codex 远控的列表页、会话页，不影响 HarkTabs 其他页面）：
 *   主题：follow 跟随 HarkTabs / cream 暖米白（默认）/ white 纯白 / dark 深色
 *   缩放：85% – 140%，步长 5%，默认 100%；所有文字 sp 和间距 dp 统一乘这个系数（和系统字号设置相乘）
 * 这里只有纯逻辑和颜色值（ARGB Int），不用 Android API，方便写 JVM 单元测试；存取在 CodexStore。
 */
data class CxPalette(
    val dark: Boolean,
    val bg: Int, val side: Int, val card: Int, val txt: Int, val sub: Int, val dim: Int, val line: Int,
    val hover: Int, val active: Int, val acc: Int, val acctxt: Int,
    val ok: Int, val warn: Int, val bad: Int,
    /** 用户消息气泡 */
    val bubble: Int,
    /** 代码块 / 命令框底色 */
    val code: Int,
    /** 审批卡片：底色、边框、标题字 */
    val askBg: Int, val askLine: Int, val askTxt: Int,
    /** 深色实心按钮（「允许」、↑ 发送、「＋ 新会话」）和它上面的字 */
    val solid: Int, val onSolid: Int,
    /** diff 的增 / 删 */
    val add: Int, val del: Int,
    /** HarkTabs 的特效风格 id（aurora / glass / witch / star / neon），跟随 HarkTabs 时才有 */
    val fx: String = "",
) {
    /** 按剩余比例的颜色：0 绿 1 橙 2 红 */
    fun level(l: Int) = when (l) { 0 -> ok; 1 -> warn; else -> bad }
}

object CodexLook {
    const val FOLLOW = "follow"
    const val CREAM = "cream"
    const val WHITE = "white"
    const val DARK = "dark"
    val THEMES = listOf(FOLLOW to "跟随 HarkTabs", CREAM to "暖米白", WHITE to "纯白", DARK to "深色")
    const val DEFAULT_THEME = CREAM

    const val SCALE_MIN = 85
    const val SCALE_MAX = 140
    const val SCALE_STEP = 5
    const val DEFAULT_SCALE = 100

    fun normTheme(id: String?): String = if (THEMES.any { it.first == id }) id!! else DEFAULT_THEME

    /** 夹到 85–140 并对齐到 5 的倍数 */
    fun normScale(p: Int): Int {
        val c = p.coerceIn(SCALE_MIN, SCALE_MAX)
        return (Math.round(c / SCALE_STEP.toDouble()) * SCALE_STEP).toInt().coerceIn(SCALE_MIN, SCALE_MAX)
    }

    /** 滑杆位置（0..11）⇄ 百分比 */
    val STEPS: Int get() = (SCALE_MAX - SCALE_MIN) / SCALE_STEP
    fun scaleOfStep(step: Int) = normScale(SCALE_MIN + step * SCALE_STEP)
    fun stepOfScale(p: Int) = (normScale(p) - SCALE_MIN) / SCALE_STEP

    private fun c(s: String) = CxColors.hex(s)!!
    private fun mix(a: String, b: String, t: Double) = CxColors.mix(c(a), c(b), t)

    /**
     * 从一组底色（和 HarkTabs 的 THEMES / Palette 一样的混色算法）推出整套颜色。
     * 跟随 HarkTabs 时把当前主题的 Base 传进来；暖米白就是 HarkTabs 的 cream。
     */
    fun fromBase(dark: Boolean, bg: String, side: String, card: String, acc: String, txt: String, fx: String = ""): CxPalette = CxPalette(
        dark = dark, bg = c(bg), side = c(side), card = c(card), txt = c(txt),
        sub = mix(txt, bg, 0.42), dim = mix(txt, bg, 0.62),
        line = mix(card, txt, if (dark) 0.09 else 0.1),
        hover = mix(card, txt, if (dark) 0.06 else 0.04),
        active = mix(card, acc, if (dark) 0.16 else 0.12),
        acc = c(acc), acctxt = if (dark) mix(acc, "#ffffff", 0.45) else mix(acc, "#000000", 0.2),
        ok = c(if (dark) "#3fd68a" else "#1fa866"), warn = c(if (dark) "#f0a43a" else "#d48a1a"), bad = c(if (dark) "#ef5a5a" else "#d94a4a"),
        bubble = if (dark) mix(card, txt, 0.1) else c("#efeeea"),
        code = if (dark) mix(bg, txt, 0.06) else mix(bg, txt, 0.04),
        askBg = if (dark) mix(card, "#f0a43a", 0.1) else c("#fffaf0"),
        askLine = if (dark) mix(card, "#f0a43a", 0.45) else c("#f0c27a"),
        askTxt = if (dark) c("#f3c27a") else c("#8a5a12"),
        solid = if (dark) c(txt) else c("#1f1e1c"), onSolid = if (dark) c(bg) else c("#ffffff"),
        add = c(if (dark) "#5fd38d" else "#1a7f37"), del = c(if (dark) "#f08080" else "#cf222e"),
        fx = fx,
    )

    val CREAM_PAL: CxPalette get() = fromBase(false, "#faf9f5", "#f0eee6", "#ffffff", "#7b68ee", "#2b2a27")

    val WHITE_PAL: CxPalette get() = fromBase(false, "#ffffff", "#ffffff", "#ffffff", "#7b68ee", "#1f1f1d").copy(
        line = c("#e8e7e3"), hover = c("#f5f5f3"), code = c("#f6f6f4"))

    /** 深色：按 ui-v2.md 给的色值 */
    val DARK_PAL: CxPalette get() = fromBase(true, "#1e1e1c", "#262624", "#2c2c2a", "#7b68ee", "#ece9e4").copy(
        txt = c("#eceae4"), sub = c("#a3a19a"), dim = mix("#a3a19a", "#1e1e1c", 0.35), line = c("#3a3936"),
        bubble = c("#34332f"), acctxt = c("#a99bf5"), active = mix("#2c2c2a", "#7b68ee", 0.22), code = c("#262624"))

    /** 主题 id → 颜色；follow 需要 HarkTabs 当前主题的底色（base = null 时按暖米白） */
    fun palette(theme: String, base: Base? = null): CxPalette = when (normTheme(theme)) {
        WHITE -> WHITE_PAL
        DARK -> DARK_PAL
        FOLLOW -> base?.let { fromBase(it.dark, it.bg, it.side, it.card, it.acc, it.txt, it.fx) } ?: CREAM_PAL
        else -> CREAM_PAL
    }
}
