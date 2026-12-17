package com.smile.harktabs

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Rect
import android.graphics.Shader
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.view.Gravity
import android.view.View
import android.widget.TextView

/**
 * ✦ 特效风格在 Codex / Antigravity 远控页面上的样子：壁纸（整页一张静态图）+ Agent 回复彩字 + 表面半透明。
 * 只在「跟随 HarkTabs」且当前是特效风格时生效；壁纸、彩字分别受 Store.fxWall / Store.fxText 控制。
 * 性能：壁纸按半分辨率画一次就缓存（换风格才重画），没有动画、没有实时模糊；彩字只是给 TextView 的画笔挂一个渐变 shader。
 */
object CodexFx {
    fun wallOn(p: CxPalette) = p.fx.isNotEmpty() && Store.fxWall
    fun textOn(p: CxPalette) = p.fx.isNotEmpty() && Store.fxText

    /** 有壁纸时表面的不透明度：液态玻璃更通透，其余能看清字为准 */
    fun alpha(p: CxPalette): Float = if (!wallOn(p)) 1f else if (p.fx == "glass") 0.62f else 0.82f
    fun surf(p: CxPalette, color: Int, k: Float = 1f): Int {
        val a = (alpha(p) * k).coerceIn(0f, 1f)
        return Color.argb((a * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color))
    }

    private var cacheKey = ""
    private var cache: Bitmap? = null

    /** 整页壁纸；没开或不是特效风格返回 null */
    fun wall(c: Context, p: CxPalette): Drawable? {
        if (!wallOn(p)) return null
        val dm = c.resources.displayMetrics
        val w = maxOf(1, dm.widthPixels / 2); val h = maxOf(1, dm.heightPixels / 2)
        val key = "${p.fx}-${p.dark}-$w-$h"
        val bmp = if (key == cacheKey && cache != null) cache!! else try { draw(c, p, w, h).also { cache?.recycle(); cache = it; cacheKey = key } } catch (_: Throwable) { return null }
        return BitmapDrawable(c.resources, bmp).apply { isFilterBitmap = true }
    }

    private fun draw(c: Context, p: CxPalette, w: Int, h: Int): Bitmap = drawWall(c, p.fx, p.dark, p.bg, w, h)

    /** 带图片壁纸的风格（assets/fx/<名字>-day|night.jpg）；樱吹雪的图叫 sakura */
    val IMG = mapOf("star" to "star", "witch" to "witch", "aurora" to "aurora", "fubuki" to "sakura", "abyss" to "abyss", "pixel" to "pixel", "meteor" to "meteor", "rain" to "rain")

    /** 画一张整页壁纸（远控页、设置页、侧边栏共用）。图片风格居中裁剪再盖一层薄纱，其余风格画渐变 / 网格 */
    fun drawWall(c: Context, fx: String, d: Boolean, bg: Int, w: Int, h: Int): Bitmap {
        val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val cv = Canvas(out)
        cv.drawColor(bg)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        fun blob(x: Float, y: Float, r: Float, color: Int) {
            paint.shader = RadialGradient(x * w, y * h, r * maxOf(w, h), color, Color.TRANSPARENT, Shader.TileMode.CLAMP)
            cv.drawRect(0f, 0f, w.toFloat(), h.toFloat(), paint)
        }
        val img = IMG[fx]
        if (img != null) {
            // 竖屏的 ★ 高级主题有单独画的竖版底图，不用从横图里裁一条
            val port = if (h > w && fx in PREMIUM_FX) try { c.assets.open("fx/$img-night-port.jpg").use { BitmapFactory.decodeStream(it) } } catch (_: Exception) { null } else null
            val src = port ?: c.assets.open("fx/$img-${if (d) "night" else "day"}.jpg").use { BitmapFactory.decodeStream(it) }
            val r = w.toFloat() / h
            val cw: Int; val ch: Int
            if (src.width.toFloat() / src.height > r) { ch = src.height; cw = (ch * r).toInt() } else { cw = src.width; ch = (cw / r).toInt() }
            // 竖屏裁剪：樱吹雪偏左取景（灯笼和夜空），樱枝不压在文字上
            val sx = if (port != null) (src.width - cw) / 2 else when (fx) { "fubuki" -> (src.width - cw) * 9 / 20; "meteor" -> (src.width - cw) * 13 / 20; "rain" -> (src.width - cw) * 9 / 20; else -> (src.width - cw) / 2 }
            val sy = (src.height - ch) / 2
            cv.drawBitmap(src, Rect(sx, sy, sx + cw, sy + ch), Rect(0, 0, w, h), Paint(Paint.FILTER_BITMAP_FLAG))
            src.recycle()
            // 盖一层底色，字才看得清
            cv.drawColor(when (fx) {
                "witch" -> if (d) 0x66140e09 else 0x8cf3e7cf.toInt()
                "aurora" -> if (d) 0x4a050a12 else 0x55eef4f6
                "fubuki" -> if (d) 0x800c0e24.toInt() else 0x40fbf5ec
                "abyss" -> if (d) 0x59030c16 else 0x4de8f6f7
                "pixel" -> if (d) 0x590a0804 else 0x4df0f8ec
                "meteor" -> if (port != null) 0x2e0b0d24 else 0x4d0b0d24
                "rain" -> if (port != null) 0x2e080b1a else 0x4d080b1a
                else -> if (d) 0x4006091a else 0x40ffffff
            })
            return out
        }
        when (fx) {
            "glass" -> {
                blob(0.12f, 0.18f, 0.45f, if (d) 0x73ff5aaa else 0xccffb3d9.toInt())
                blob(0.85f, 0.12f, 0.45f, if (d) 0x73468cff else 0xcca6d8ff.toInt())
                blob(0.7f, 0.85f, 0.5f, if (d) 0x738c5aff else 0xccc8b6ff.toInt())
                blob(0.2f, 0.92f, 0.4f, if (d) 0x5528c8aa else 0xaaa8f0d8.toInt())
            }
            "meteor" -> {
                // 手机上是静态星空：竖向渐变 + 一团银河光 + 撒点星星（动画只在电脑端）
                paint.shader = LinearGradient(0f, 0f, 0f, h.toFloat(), if (d) intArrayOf(0xff04061a.toInt(), 0xff0a1030.toInt(), 0xff1a1440.toInt()) else intArrayOf(0xffcfc8f2.toInt(), 0xffe6d8f5.toInt(), 0xffffe8d2.toInt()), null, Shader.TileMode.CLAMP)
                cv.drawRect(0f, 0f, w.toFloat(), h.toFloat(), paint)
                blob(0.5f, 0.45f, 0.45f, if (d) 0x249688ff else 0x40ffffff)
                val star = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = if (d) Color.WHITE else 0x667a5cff }
                val rng = java.util.Random(7)
                repeat(w * h / (if (d) 1800 else 5000)) { cv.drawCircle(rng.nextFloat() * w, rng.nextFloat() * h, 0.4f + rng.nextFloat() * 0.8f, star.apply { alpha = if (d) 60 + rng.nextInt(150) else 40 + rng.nextInt(80) }) }
            }
            "neon" -> {
                if (d) blob(0.8f, 1.1f, 0.7f, 0x33ff3ea5)
                val grid = Paint().apply { color = if (d) 0x142ef2ff else 0x101b1730; strokeWidth = 1f }
                val step = c.resources.displayMetrics.density * 14f   // 半分辨率下的 28dp 网格
                var x = 0f; while (x < w) { cv.drawLine(x, 0f, x, h.toFloat(), grid); x += step }
                var y = 0f; while (y < h) { cv.drawLine(0f, y, w.toFloat(), y, grid); y += step }
            }
        }
        return out
    }

    /** 彩字用的渐变色（和电脑端 Hark 页面的彩字一致） */
    fun rainbow(p: CxPalette): IntArray? = rainbow(p.fx, p.dark)
    fun rainbow(fx: String, d: Boolean): IntArray? {
        val hex = when (fx) {
            "star" -> if (d) listOf("#5ff0ff", "#c09bff", "#ff8ad8", "#ffd36b") else listOf("#0a1670", "#3d0a86", "#7a0848", "#5a2203")
            "aurora" -> if (d) listOf("#c8ffe6", "#5ff2b4", "#5fd8f0", "#c3a6ff") else listOf("#0b4f3e", "#0e8a6a", "#127a8f", "#5b3fb0")
            "fubuki" -> if (d) listOf("#ffe3ee", "#ffaccb", "#ffd2a1") else listOf("#4a1f33", "#b02e63", "#8a4a1e")
            "glass" -> if (d) listOf("#e8ecf7", "#a9c1ff", "#d9b8ff") else listOf("#1d2233", "#3b4fb8", "#7a3fa8")
            "witch" -> if (d) listOf("#f0e2c6", "#f3c983", "#e6a46a") else listOf("#3b2a1c", "#7a3b2e", "#9a6a1e")
            "neon" -> if (d) listOf("#e9e6ff", "#7ff6ff", "#ff8ad0") else listOf("#1b1730", "#c2177a", "#007f8c")
            "abyss" -> if (d) listOf("#e9fffc", "#4ff0e0", "#9ab8ff") else listOf("#14343a", "#e0603a", "#0f8f86")
            "pixel" -> if (d) listOf("#ffe2a6", "#ffc94a", "#ff9a3c") else listOf("#1f3318", "#3d7a2c", "#8a4a1e")
            "meteor" -> if (d) listOf("#ffffff", "#b9ccff", "#d6b8ff") else listOf("#241d3a", "#5a3fd0", "#b0427a")
            "rain" -> listOf("#ffffff", "#ff9ad8", "#6fe8ff")
            else -> return null
        }
        return hex.map { Color.parseColor(it) }.toIntArray()
    }

    /** 给一个正文 TextView 挂彩字：按它自己的宽度横向渐变；没开就什么都不做 */
    fun paintText(tv: TextView, p: CxPalette) {
        if (!textOn(p)) return
        val cols = rainbow(p) ?: return
        tv.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            var lastW = -1
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, oldL: Int, oldT: Int, oldR: Int, oldB: Int) {
                val w = r - l
                if (w <= 0 || w == lastW) return
                lastW = w
                (v as TextView).paint.shader = LinearGradient(0f, 0f, w.toFloat(), 0f, cols, null, Shader.TileMode.CLAMP)
                v.invalidate()
            }
        })
        if (p.fx == "star" || (wallOn(p) && p.dark && (p.fx == "aurora" || p.fx == "fubuki"))) tv.setShadowLayer(3f * tv.resources.displayMetrics.density, 0f, tv.resources.displayMetrics.density,
            if (p.dark) 0x80000010.toInt() else 0xb3ffffff.toInt())
    }
}

/**
 * ✦ 特效风格在 HarkTabs 自己的原生界面上（侧边栏抽屉、设置页、底栏）：
 * 壁纸（静态图）+ 半透明卡片 + 各风格的描边 / 选中样式 + 标题和选中项渐变字。没有动画，没有实时模糊。
 * 壁纸受 Store.fxWall、彩字受 Store.fxText 控制；描边和选中样式只要是 ✦ 风格就有（不耗性能）。
 */
object UiFx {
    fun on(p: Palette) = p.b.fx.isNotEmpty()
    fun wallOn(p: Palette) = on(p) && Store.fxWall
    fun textOn(p: Palette) = on(p) && Store.fxText

    private fun col(hex: String, a: Float): Int { val c = Color.parseColor(hex); return Color.argb((a * 255).toInt().coerceIn(0, 255), Color.red(c), Color.green(c), Color.blue(c)) }
    private fun col(c: Int, a: Float): Int = Color.argb((a * 255).toInt().coerceIn(0, 255), Color.red(c), Color.green(c), Color.blue(c))

    fun alpha(p: Palette): Float = if (!wallOn(p)) 1f else when (p.b.fx) { "glass" -> 0.58f; "star" -> 0.68f; "aurora" -> 0.72f; else -> 0.84f }
    fun surf(p: Palette, color: Int, k: Float = 1f): Int = col(color, (alpha(p) * k).coerceIn(0f, 1f))

    /** 各风格卡片的描边：颜色、宽度（dp）、是否虚线 */
    private fun stroke(p: Palette): Triple<Int, Float, Boolean> {
        val d = p.dark
        return when (p.b.fx) {
            "aurora" -> Triple(if (d) col("#3fe6a6", 0.3f) else col("#11a07a", 0.24f), 1f, false)
            "star" -> Triple(if (d) col("#9fb4ff", 0.26f) else col("#b4689f", 0.22f), 1f, false)
            "witch" -> Triple(col(p.txt, 0.3f), 1f, true)
            "glass" -> Triple(if (d) col("#ffffff", 0.16f) else col("#ffffff", 0.7f), 1f, false)
            "neon" -> if (d) Triple(col("#2ef2ff", 0.4f), 1f, false) else Triple(col("#1b1730", 1f), 1.5f, false)
            "fubuki" -> Triple(col(p.acc, if (d) 0.34f else 0.28f), 1f, false)
            else -> Triple(p.line, 1f, false)
        }
    }

    /** 卡片 / 列表行 / 按钮的底 */
    fun card(c: Context, p: Palette, r: Float, fill: Int = p.card): Drawable {
        val dp = c.resources.displayMetrics.density
        val g = GradientDrawable().apply { cornerRadius = r; setColor(surf(p, fill)) }
        if (!on(p)) { g.setStroke(maxOf(1, dp.toInt()), p.line); return g }
        val (sc, sw, dash) = stroke(p)
        if (dash) g.setStroke(maxOf(1, (sw * dp).toInt()), sc, 4 * dp, 3 * dp) else g.setStroke(maxOf(1, (sw * dp).toInt()), sc)
        return g
    }

    /** 选中项（当前账号、选中的设置值）的底 */
    fun active(c: Context, p: Palette, r: Float): Drawable {
        val dp = c.resources.displayMetrics.density
        val d = p.dark
        val base = GradientDrawable().apply { cornerRadius = r; setColor(surf(p, p.active, 1.15f)) }
        if (!on(p)) return base
        fun ring(color: Int, w: Float) = GradientDrawable().apply { cornerRadius = r; setColor(Color.TRANSPARENT); setStroke(maxOf(1, (w * dp).toInt()), color) }
        return when (p.b.fx) {
            "aurora" -> LayerDrawable(arrayOf(base,
                GradientDrawable(GradientDrawable.Orientation.TL_BR, if (d) intArrayOf(col("#3fe6a6", 0.26f), col("#38d3e8", 0.12f), col("#9b7bff", 0.24f))
                    else intArrayOf(col("#3fe6a6", 0.2f), col("#38d3e8", 0.08f), col("#9b7bff", 0.14f))).apply { cornerRadius = r },
                ring(if (d) col("#3fe6a6", 0.75f) else col("#11a07a", 0.6f), 1.5f)))
            "star" -> LayerDrawable(arrayOf(base, ring(if (d) col("#b9c6ff", 0.6f) else col("#e7a940", 0.7f), 1.5f)))
            "witch" -> LayerDrawable(arrayOf(base, GradientDrawable().apply { cornerRadius = r; setColor(Color.TRANSPARENT); setStroke(maxOf(1, (1.5f * dp).toInt()), col(p.acc, 0.8f), 5 * dp, 3 * dp) }))
            "glass" -> LayerDrawable(arrayOf(base, ring(if (d) col("#ffffff", 0.3f) else col("#ffffff", 0.95f), 1.5f)))
            "neon" -> LayerDrawable(arrayOf(base, if (d) ring(col("#ff3ea5", 0.95f), 1.5f) else ring(col("#1b1730", 1f), 2f)))
            "fubuki" -> LayerDrawable(arrayOf(base,
                GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(col(p.acc, if (d) 0.3f else 0.2f), Color.TRANSPARENT)).apply { cornerRadius = r },
                ring(col(p.acc, 0.7f), 1.5f)))
            else -> base
        }
    }

    /** 底栏：侧边色 + 顶部一条风格色的细线 */
    fun bar(c: Context, p: Palette): Drawable {
        if (!on(p)) return android.graphics.drawable.ColorDrawable(p.side)
        val dp = c.resources.displayMetrics.density
        val cols = lineColors(p)
        val ld = LayerDrawable(arrayOf(android.graphics.drawable.ColorDrawable(p.side), GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, cols)))
        ld.setLayerGravity(1, Gravity.TOP or Gravity.FILL_HORIZONTAL)
        ld.setLayerHeight(1, ((if (p.b.fx == "neon" && !p.dark) 2f else 1.5f) * dp).toInt().coerceAtLeast(2))
        return ld
    }
    private fun lineColors(p: Palette): IntArray = when (p.b.fx) {
        "aurora" -> intArrayOf(Color.parseColor("#3fe6a6"), Color.parseColor("#38d3e8"), Color.parseColor("#9b7bff"))
        "star" -> intArrayOf(Color.parseColor("#5ff0ff"), Color.parseColor("#c09bff"), Color.parseColor("#ff8ad8"), Color.parseColor("#ffd36b"))
        "neon" -> if (p.dark) intArrayOf(Color.parseColor("#ff3ea5"), Color.parseColor("#2ef2ff")) else intArrayOf(Color.parseColor("#1b1730"), Color.parseColor("#1b1730"))
        "fubuki" -> intArrayOf(p.acc, Color.parseColor("#ffd2a1"), p.acc)
        "glass" -> intArrayOf(col("#ff9ccf", 0.8f), col("#9cc8ff", 0.8f), col("#c8b6ff", 0.8f))
        else -> intArrayOf(p.acc, p.acc)
    }

    /** 侧边栏抽屉的底：壁纸（按抽屉大小裁）+ 一层侧边色薄纱；没开壁纸就是纯色 */
    fun sheet(c: Context, p: Palette, w: Int, h: Int): Drawable {
        val wall = if (wallOn(p)) fxWallpaper(c, p, w, h) else null
        if (wall == null) return android.graphics.drawable.ColorDrawable(p.side)
        return LayerDrawable(arrayOf(wall, android.graphics.drawable.ColorDrawable(col(p.side, if (p.b.fx == "glass") 0.3f else 0.45f))))
    }

    /** 标题 / 选中项名字上渐变字；off = true 时撤掉（列表复用时用） */
    fun shade(tv: TextView, p: Palette, off: Boolean = false) {
        val cols = if (off || !textOn(p)) null else (CodexFx.rainbow(p.b.fx, p.dark) ?: return)
        if (cols == null) { if (tv.paint.shader != null) { tv.paint.shader = null; tv.invalidate() }; return }
        fun apply(v: TextView) {
            val end = minOf(v.width.toFloat(), v.paddingLeft + v.paint.measureText(v.text.toString())).coerceAtLeast(v.paddingLeft + 1f)
            v.paint.shader = LinearGradient(v.paddingLeft.toFloat(), 0f, end, 0f, cols, null, Shader.TileMode.CLAMP)
            v.invalidate()
        }
        if (tv.width > 0) apply(tv)
        tv.addOnLayoutChangeListener(object : View.OnLayoutChangeListener {
            override fun onLayoutChange(v: View, l: Int, t: Int, r: Int, b: Int, ol: Int, ot: Int, or: Int, ob: Int) {
                v.removeOnLayoutChangeListener(this)
                if ((v as TextView).paint.shader != null || r - l > 0) apply(v)
            }
        })
    }
}
