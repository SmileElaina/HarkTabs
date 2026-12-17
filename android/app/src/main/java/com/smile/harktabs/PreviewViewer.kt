package com.smile.harktabs

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Typeface
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextUtils
import android.text.style.BackgroundColorSpan
import android.text.style.ForegroundColorSpan
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.FileOutputStream
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 原生无级放缩图片视图：支持双指以焦点为中心捏合缩放（0.5x–8x）、双击放大/还原、单指拖拽平移（带边界回弹夹紧）。
 */
@SuppressLint("ClickableViewAccessibility")
class ZoomImageView(context: Context) : View(context) {
    var bitmap: Bitmap? = null
        set(value) { field = value; reset(); invalidate() }
    var onZoomChanged: ((Float) -> Unit)? = null
    var onTapBlank: (() -> Unit)? = null

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val drawMatrix = Matrix()
    private var zoom = 1f
    private var panX = 0f
    private var panY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var dragging = false

    private val scaleDetector = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(d: ScaleGestureDetector): Boolean {
            dragging = false
            parent?.requestDisallowInterceptTouchEvent(true)
            return true
        }
        override fun onScale(d: ScaleGestureDetector): Boolean {
            zoomAt(d.scaleFactor, d.focusX, d.focusY)
            return true
        }
    })

    private val gestureDetector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDoubleTap(e: MotionEvent): Boolean {
            if (zoom > 1.25f) reset() else zoomAt(2.8f / zoom, e.x, e.y)
            return true
        }
        override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
            if (zoom <= 1.04f) onTapBlank?.invoke()
            return true
        }
    })

    fun reset() {
        zoom = 1f; panX = 0f; panY = 0f
        onZoomChanged?.invoke(zoom)
        invalidate()
    }

    private fun baseFit(bmp: Bitmap): Float {
        if (width <= 0 || height <= 0 || bmp.width <= 0 || bmp.height <= 0) return 1f
        return min(width.toFloat() / bmp.width, height.toFloat() / bmp.height)
    }

    private fun clampPan(bmp: Bitmap) {
        val fit = baseFit(bmp) * zoom
        val dw = bmp.width * fit
        val dh = bmp.height * fit
        val maxX = max(0f, (dw - width) / 2f)
        val maxY = max(0f, (dh - height) / 2f)
        if (zoom >= 1f) {
            panX = panX.coerceIn(-maxX, maxX)
            panY = panY.coerceIn(-maxY, maxY)
        } else {
            panX = 0f; panY = 0f
        }
    }

    fun zoomAt(factor: Float, fx: Float, fy: Float) {
        val bmp = bitmap ?: return
        val next = (zoom * factor).coerceIn(0.5f, 8f)
        val ratio = next / zoom
        val cx = width / 2f + panX
        val cy = height / 2f + panY
        panX = fx - (fx - cx) * ratio - width / 2f
        panY = fy - (fy - cy) * ratio - height / 2f
        zoom = if (abs(next - 1f) < 0.03f && factor < 1f) 1f else next
        clampPan(bmp)
        onZoomChanged?.invoke(zoom)
        invalidate()
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        scaleDetector.onTouchEvent(event)
        gestureDetector.onTouchEvent(event)
        val bmp = bitmap ?: return true
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                lastX = event.x; lastY = event.y
                dragging = true
                if (zoom > 1.02f) parent?.requestDisallowInterceptTouchEvent(true)
            }
            MotionEvent.ACTION_MOVE -> {
                if (!scaleDetector.isInProgress && dragging && event.pointerCount == 1 && zoom > 1.02f) {
                    panX += event.x - lastX
                    panY += event.y - lastY
                    lastX = event.x; lastY = event.y
                    clampPan(bmp)
                    invalidate()
                }
            }
            MotionEvent.ACTION_POINTER_UP -> {
                val keep = if (event.actionIndex == 0) 1 else 0
                if (keep < event.pointerCount) { lastX = event.getX(keep); lastY = event.getY(keep) }
                dragging = false
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                dragging = false
                if (zoom < 1f) reset()
            }
        }
        return true
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val bmp = bitmap ?: return
        if (width <= 0 || height <= 0) return
        val s = baseFit(bmp) * zoom
        drawMatrix.reset()
        drawMatrix.postTranslate(-bmp.width / 2f, -bmp.height / 2f)
        drawMatrix.postScale(s, s)
        drawMatrix.postTranslate(width / 2f + panX, height / 2f + panY)
        canvas.drawBitmap(bmp, drawMatrix, paint)
    }
}

/**
 * 手机端全屏图片缩放查看器 & 代码/文本即时预览器。
 */
object PreviewViewer {
    @Volatile private var loadingSeq = 0

    private fun toast(c: Context, msg: String) = Toast.makeText(c, msg, Toast.LENGTH_SHORT).show()

    private fun copyClip(c: Context, labelText: String, text: String, okHint: String) {
        val cm = c.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        cm.setPrimaryClip(ClipData.newPlainText(labelText, text))
        toast(c, okHint)
    }

    fun saveBytesToDownloads(act: Activity, rawName: String, mime: String, bytes: ByteArray) {
        try {
            var name = rawName.substringAfterLast('\\').substringAfterLast('/')
                .replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().ifEmpty { "preview" }
            if (!name.contains('.')) {
                val ext = when {
                    mime.contains("png") -> "png"
                    mime.contains("jpeg") || mime.contains("jpg") -> "jpg"
                    mime.contains("webp") -> "webp"
                    mime.contains("gif") -> "gif"
                    else -> "bin"
                }
                name = "$name.$ext"
            }
            name = name.take(120)
            if (Build.VERSION.SDK_INT >= 29) {
                val cv = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, name)
                    put(MediaStore.Downloads.MIME_TYPE, mime.ifEmpty { "application/octet-stream" })
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = act.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv) ?: throw Exception("无法创建文件")
                act.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw Exception("无法写入")
                act.contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                toast(act, "已保存到「下载」：$name")
            } else {
                val dir = act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: act.filesDir
                FileOutputStream(File(dir, name)).use { it.write(bytes) }
                toast(act, "已保存：$name")
            }
        } catch (e: Exception) {
            toast(act, "保存失败：${e.message}")
        }
    }

    private fun makeFullscreenDialog(act: Activity): Pair<Dialog, LinearLayout> {
        val d = Dialog(act, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
        val root = LinearLayout(act).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFF0A0C12.toInt())
        }
        d.setContentView(root)
        d.window?.let { w ->
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT)
            WindowCompat.setDecorFitsSystemWindows(w, false)
            @Suppress("DEPRECATION")
            if (Build.VERSION.SDK_INT < 35) { w.statusBarColor = 0xFF0E111A.toInt(); w.navigationBarColor = 0xFF0A0C12.toInt() }
            WindowCompat.getInsetsController(w, root).apply { isAppearanceLightStatusBars = false; isAppearanceLightNavigationBars = false }
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, ins ->
            val sys = ins.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(sys.left, sys.top, sys.right, sys.bottom)
            WindowInsetsCompat.CONSUMED
        }
        return d to root
    }

    private fun barBtn(c: Context, text: String, onClick: () -> Unit): TextView =
        c.label(text, 12.5f, 0xFFF3F4F8.toInt(), true).apply {
            gravity = Gravity.CENTER; maxLines = 1
            background = roundRect(0x1FFFFFFF, c.dp(8).toFloat(), max(1, c.dp(1)), 0x33FFFFFF)
            setPadding(c.dp(10), c.dp(6), c.dp(10), c.dp(6))
            setOnClickListener { onClick() }
        }

    fun showImageDialog(act: Activity, title: String, path: String, bmp: Bitmap, rawBytes: ByteArray?, mime: String) {
        if (act.isFinishing || act.isDestroyed) return
        val (d, root) = makeFullscreenDialog(act)
        val bar = LinearLayout(act).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF0E111A.toInt())
            setPadding(act.dp(12), act.dp(8), act.dp(10), act.dp(8))
        }
        val titleCol = LinearLayout(act).apply { orientation = LinearLayout.VERTICAL }
        val ttl = act.label(title, 14f, 0xFFEEF0F6.toInt(), true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE }
        val sub = act.label("100% · 双指捏合或双击放缩", 11.5f, 0x99EBEEF8.toInt()).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.END }
        titleCol.addView(ttl); titleCol.addView(sub)
        bar.addView(titleCol, LinearLayout.LayoutParams(0, -2, 1f).apply { rightMargin = act.dp(8) })

        val viewer = ZoomImageView(act).apply {
            bitmap = bmp
            onZoomChanged = { z -> sub.text = "${(z * 100).roundToInt()}% · ${bmp.width}×${bmp.height}" }
            onTapBlank = { d.dismiss() }
        }
        sub.text = "100% · ${bmp.width}×${bmp.height}"

        bar.addView(barBtn(act, "1:1") { viewer.reset() }, LinearLayout.LayoutParams(-2, -2).apply { rightMargin = act.dp(6) })
        if (rawBytes != null) {
            bar.addView(barBtn(act, "保存") { saveBytesToDownloads(act, title, mime, rawBytes) },
                LinearLayout.LayoutParams(-2, -2).apply { rightMargin = act.dp(6) })
        }
        if (path.isNotBlank()) {
            bar.addView(barBtn(act, "路径") { copyClip(act, "文件路径", path, "已复制文件路径") },
                LinearLayout.LayoutParams(-2, -2).apply { rightMargin = act.dp(6) })
        }
        bar.addView(barBtn(act, "✕") { d.dismiss() }, LinearLayout.LayoutParams(-2, -2))

        root.addView(bar, LinearLayout.LayoutParams(-1, -2))
        root.addView(View(act).apply { setBackgroundColor(0x22FFFFFF) }, LinearLayout.LayoutParams(-1, max(1, act.dp(1))))
        root.addView(viewer, LinearLayout.LayoutParams(-1, 0, 1f))
        d.show()
        ViewCompat.requestApplyInsets(root)
    }

    fun showTextDialog(act: Activity, title: String, path: String, text: String, line: Int, truncated: Boolean) {
        if (act.isFinishing || act.isDestroyed) return
        val (d, root) = makeFullscreenDialog(act)
        val lines = text.replace("\r\n", "\n").split('\n')
        val bar = LinearLayout(act).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(0xFF0E111A.toInt())
            setPadding(act.dp(12), act.dp(8), act.dp(10), act.dp(8))
        }
        val titleCol = LinearLayout(act).apply { orientation = LinearLayout.VERTICAL }
        titleCol.addView(act.label(title, 14f, 0xFFEEF0F6.toInt(), true).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE })
        val subText = (if (truncated) "文件较大，仅显示开头 · ${lines.size} 行" else "${lines.size} 行") +
            (if (path.isNotBlank()) " · ${AgyLogic.shortPath(path, 38)}" else "")
        titleCol.addView(act.label(subText, 11.5f, 0x99EBEEF8.toInt()).apply { maxLines = 1; ellipsize = TextUtils.TruncateAt.MIDDLE })
        bar.addView(titleCol, LinearLayout.LayoutParams(0, -2, 1f).apply { rightMargin = act.dp(8) })

        bar.addView(barBtn(act, "复制") { copyClip(act, title, text, "已复制文件内容") },
            LinearLayout.LayoutParams(-2, -2).apply { rightMargin = act.dp(6) })
        if (path.isNotBlank()) {
            bar.addView(barBtn(act, "路径") { copyClip(act, "文件路径", path, "已复制文件路径") },
                LinearLayout.LayoutParams(-2, -2).apply { rightMargin = act.dp(6) })
        }
        bar.addView(barBtn(act, "✕") { d.dismiss() }, LinearLayout.LayoutParams(-2, -2))

        val sb = SpannableStringBuilder()
        val widthDigits = max(3, lines.size.toString().length)
        var targetLineIdx = -1
        for ((idx, l) in lines.withIndex()) {
            val ln = idx + 1
            val rowStart = sb.length
            val prefix = ln.toString().padStart(widthDigits, ' ') + " │ "
            sb.append(prefix)
            sb.setSpan(ForegroundColorSpan(0xFF6B7388.toInt()), rowStart, rowStart + prefix.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.append(l)
            val rowEnd = sb.length
            if (ln == line && rowEnd > rowStart) {
                targetLineIdx = idx
                sb.setSpan(BackgroundColorSpan(0x36FFD04C), rowStart, rowEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            if (idx < lines.lastIndex) sb.append('\n')
        }

        val tv = act.label("", 12.5f, 0xFFE6E9F2.toInt()).apply {
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            gravity = Gravity.TOP or Gravity.START
            setLineSpacing(0f, 1.32f)
            setPadding(act.dp(12), act.dp(12), act.dp(18), act.dp(24))
            this.text = sb
        }
        val hs = HorizontalScrollView(act).apply { isFillViewport = true; addView(tv) }
        val sv = ScrollView(act).apply {
            setBackgroundColor(0xFF0C0E16.toInt())
            isFillViewport = true
            addView(hs, FrameLayout.LayoutParams(-1, -2))
        }

        root.addView(bar, LinearLayout.LayoutParams(-1, -2))
        root.addView(View(act).apply { setBackgroundColor(0x22FFFFFF) }, LinearLayout.LayoutParams(-1, max(1, act.dp(1))))
        root.addView(sv, LinearLayout.LayoutParams(-1, 0, 1f))
        d.show()
        ViewCompat.requestApplyInsets(root)
        if (targetLineIdx > 0) {
            tv.post {
                val layout = tv.layout ?: return@post
                if (targetLineIdx < layout.lineCount) {
                    val y = max(0, layout.getLineTop(targetLineIdx) - sv.height / 3)
                    sv.scrollTo(0, y)
                }
            }
        }
    }

    /** 从配对的电脑读取工作区或当前会话里的图片/代码文件并弹出原生全屏查看器 */
    fun openRemoteFile(act: Activity, rawPath: String, cwd: String = "") {
        val clean = rawPath.trim()
        if (clean.isEmpty() || act.isFinishing || act.isDestroyed) return
        val p = PhoneSync.current()
        if (!Store.paired() || p == null) {
            toast(act, "请先在「设置 → 电脑同步」里扫码配对电脑，即可直接打开电脑上的文件与图片")
            return
        }
        val seq = ++loadingSeq
        val short = PreviewLogic.shortName(clean)
        toast(act, "正在打开 $short…")
        val route = ApprovalsWire.Route(p.lan, p.remote, p.key)
        val args = PreviewLogic.buildArgsJson(clean, cwd)
        Thread {
            try {
                val plain = PreviewWire.rpc(route, "file.preview", args, readTimeoutMs = 20_000)
                val item = PreviewLogic.parseReply(plain)
                when (item) {
                    is PreviewLogic.Item.Image -> {
                        val rawBytes = android.util.Base64.decode(item.base64, android.util.Base64.DEFAULT)
                        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
                        var sample = 1
                        while (max(bounds.outWidth, bounds.outHeight) / sample > 4096) sample *= 2
                        val bmp = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
                            ?: throw Exception("无法解码这张图片")
                        act.runOnUiThread {
                            if (seq != loadingSeq || act.isFinishing || act.isDestroyed) return@runOnUiThread
                            showImageDialog(act, item.name, item.path, bmp, rawBytes, item.mime)
                        }
                    }
                    is PreviewLogic.Item.Text -> {
                        act.runOnUiThread {
                            if (seq != loadingSeq || act.isFinishing || act.isDestroyed) return@runOnUiThread
                            showTextDialog(act, item.name, item.path, item.text, item.line, item.truncated)
                        }
                    }
                }
            } catch (e: CodexWire.CodexError) {
                act.runOnUiThread { if (seq == loadingSeq && !act.isFinishing && !act.isDestroyed) toast(act, e.message ?: "打不开这个文件") }
            } catch (e: Exception) {
                act.runOnUiThread { if (seq == loadingSeq && !act.isFinishing && !act.isDestroyed) toast(act, "读取文件失败：${e.message ?: "未知错误"}") }
            } catch (_: OutOfMemoryError) {
                act.runOnUiThread { if (seq == loadingSeq && !act.isFinishing && !act.isDestroyed) toast(act, "图片分辨率过大，内存不足") }
            }
        }.apply { name = "harktabs-preview"; isDaemon = true }.start()
    }
}
