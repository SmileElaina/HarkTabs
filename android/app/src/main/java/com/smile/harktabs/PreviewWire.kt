package com.smile.harktabs

import org.json.JSONObject

/**
 * 文件与图片即时预览的纯逻辑（只用 Kotlin 标准库和 org.json，可在 JVM 单元测试里直接跑）：
 *  - 识别聊天回复中的 `preview-compare-r5-dark.png`、`build_r5.py`、`src/main.kt:42`、`file:///...` 等文件标记；
 *  - 组装发给电脑 `/harktabs/preview/rpc` 的 `file.preview` 参数并解析返回。
 */
object PreviewLogic {
    private val FILE_EXT_RE = Regex(
        "\\.(png|jpe?g|gif|webp|bmp|py|js|mjs|cjs|ts|tsx|jsx|kt|kts|java|go|rs|c|cc|cpp|h|hpp|cs|json|ya?ml|toml|ini|cfg|conf|md|txt|log|sql|sh|ps1|bat|cmd|html?|css|scss|vue|svelte|xml|gradle|diff|patch)(?:#L\\d+(?:[-:]L?\\d+)?|:\\d+(?::\\d+)?)?$",
        RegexOption.IGNORE_CASE
    )
    private val SCHEME_DENY_RE = Regex("^(https?|mailto|data|blob|javascript):", RegexOption.IGNORE_CASE)
    private val WIN_DRIVE_RE = Regex("^[A-Za-z]:[\\\\/]")
    private val FILE_URI_RE = Regex("^file://", RegexOption.IGNORE_CASE)

    fun looksLikeFileToken(raw: String?): Boolean {
        val s = (raw ?: "").trim()
        if (s.isEmpty() || s.length > 240) return false
        if (s.any { it == '\r' || it == '\n' || it == '`' || it == '$' || it == '<' || it == '>' || it == '|' || it == ';' || it == '&' }) return false
        if (SCHEME_DENY_RE.containsMatchIn(s)) return false
        if (s.any { it.isWhitespace() } && !WIN_DRIVE_RE.containsMatchIn(s) && !FILE_URI_RE.containsMatchIn(s)) return false
        return FILE_EXT_RE.containsMatchIn(s)
    }

    fun shortName(raw: String): String {
        val clean = raw.trim().substringBefore('#').replace(Regex(":\\d+(?::\\d+)?$"), "")
        return clean.substringAfterLast('\\').substringAfterLast('/').ifBlank { raw.take(40) }
    }

    fun buildArgsJson(path: String, cwd: String = ""): String {
        val p = ApprovalsWire.jsonString(path.trim())
        val c = cwd.trim()
        return if (c.isEmpty()) "{\"path\":$p}" else "{\"path\":$p,\"cwd\":${ApprovalsWire.jsonString(c)}}"
    }

    sealed class Item {
        data class Image(val name: String, val path: String, val mime: String, val size: Long, val base64: String) : Item()
        data class Text(val name: String, val path: String, val size: Long, val truncated: Boolean, val line: Int, val text: String) : Item()
    }

    fun parseReply(plainJson: String): Item {
        val root = JSONObject(plainJson)
        val r = root.optJSONObject("result") ?: throw IllegalArgumentException("返回缺少 result")
        val kind = r.optString("kind")
        val path = r.optString("path")
        val name = r.optString("name").ifBlank { shortName(path) }
        val size = r.optLong("size", 0L)
        return when (kind) {
            "image" -> {
                val dataUrl = r.optString("dataUrl")
                val comma = dataUrl.indexOf(',')
                require(dataUrl.startsWith("data:image/") && comma > 0) { "图片格式不支持" }
                val mime = r.optString("mime").ifBlank { dataUrl.substring(5, comma).substringBefore(';') }
                Item.Image(name, path, mime, size, dataUrl.substring(comma + 1))
            }
            "text" -> Item.Text(name, path, size, r.optBoolean("truncated", false), r.optInt("line", 0), r.optString("text"))
            else -> throw IllegalArgumentException("暂不支持预览这种内容")
        }
    }
}

/** 手机端即时只读预览电脑工作区内的图片与代码文件：POST /harktabs/preview/rpc，信封 kind = "preview" */
object PreviewWire : LiteWire(
    "preview", "文件预览", "/harktabs/preview/rpc", "/harktabs/preview/events",
    { s, m, p, b, ts, n -> SyncCrypto.previewAuthHeader(s, m, p, b, ts, n) },
    { s, plain, iv -> if (iv == null) SyncCrypto.encryptPreview(s, plain) else SyncCrypto.encryptPreview(s, plain, iv) },
    { s, iv, ct -> SyncCrypto.decryptPreview(s, iv, ct) },
    maxBytes = 16 * 1024 * 1024,
) {
    const val RPC_PATH = "/harktabs/preview/rpc"

    override fun httpError(code: Int): CodexWire.CodexError = when (code) {
        403 -> CodexWire.CodexError("disabled", "请先在电脑版 HarkTabs 打开「MCP 服务 → 本地连接」或任一「手机远控」开关", code)
        404 -> CodexWire.CodexError("old", "电脑版 HarkTabs 版本较旧，更新电脑版后即可在手机上直接打开文件", code)
        413 -> CodexWire.CodexError("http", "文件太大，暂不支持远程内联预览", code)
        else -> super.httpError(code)
    }
}
