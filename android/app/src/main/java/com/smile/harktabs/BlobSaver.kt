package com.smile.harktabs

import android.app.Activity
import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream

/** 页面开头注入：记下 <a download="名字"> 对应的文件名，并把 revokeObjectURL 推迟 2 分钟，免得还没读到内容链接就失效 */
const val DL_HOOK_JS = """(function(){
  if (window.__htDlHook) return; window.__htDlHook = true;
  var names = window.__htDlNames = {};
  document.addEventListener('click', function(e){
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (a && /^(blob|data):/.test(a.href) && a.download) names[a.href] = a.download;
  }, true);
  var click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function(){ try { if (/^(blob|data):/.test(this.href) && this.download) names[this.href] = this.download; } catch(_){} return click.apply(this, arguments); };
  var revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = function(u){ setTimeout(function(){ revoke.call(URL, u); }, 120000); };
})();"""

/** 在页面里读出 blob/data 的内容，按 256KB 一段转成 base64 交给 HarkTabsDl */
fun blobFetchJs(url: String, fallbackName: String, mime: String): String {
    val u = JSONObject.quote(url); val n = JSONObject.quote(fallbackName); val m = JSONObject.quote(mime)
    return """(async function(){
  var id = String(Date.now()) + Math.random().toString(36).slice(2);
  try {
    var r = await fetch($u); var b = await r.blob();
    var name = (window.__htDlNames || {})[$u] || $n;
    HarkTabsDl.begin(id, name, b.type || $m);
    var buf = new Uint8Array(await b.arrayBuffer()), step = 262144;
    for (var i = 0; i < buf.length; i += step) {
      var part = buf.subarray(i, i + step), s = '';
      for (var j = 0; j < part.length; j += 8192) s += String.fromCharCode.apply(null, part.subarray(j, j + 8192));
      HarkTabsDl.chunk(id, btoa(s));
    }
    HarkTabsDl.end(id);
  } catch (e) { HarkTabsDl.fail(id, String(e && e.message || e)); }
})();"""
}

/** 收到的内容写进系统「下载」文件夹：Android 10 起用 MediaStore，不需要存储权限；更老的系统存到本应用的下载目录 */
class BlobSaver(private val act: Activity) {
    private class Job(val out: OutputStream, val uri: Uri?, val name: String)
    private val jobs = HashMap<String, Job>()

    private fun toast(s: String) = act.runOnUiThread { Toast.makeText(act, s, Toast.LENGTH_SHORT).show() }

    private fun safeName(raw: String, mime: String): String {
        var n = raw.substringAfterLast('/').replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().ifEmpty { "download" }
        if (!n.contains('.')) android.webkit.MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { n += ".$it" }
        return n.take(120)
    }

    @JavascriptInterface @Synchronized fun begin(id: String, rawName: String, mime: String) {
        try {
            val name = safeName(rawName, mime)
            if (Build.VERSION.SDK_INT >= 29) {
                val cv = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, name)
                    put(MediaStore.Downloads.MIME_TYPE, mime.ifEmpty { "application/octet-stream" })
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val uri = act.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv) ?: throw Exception("无法创建文件")
                jobs[id] = Job(act.contentResolver.openOutputStream(uri) ?: throw Exception("无法写入"), uri, name)
            } else {
                val dir = act.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: act.filesDir
                jobs[id] = Job(FileOutputStream(File(dir, name)), null, name)
            }
        } catch (e: Exception) { toast("保存失败：${e.message}") }
    }

    @JavascriptInterface @Synchronized fun chunk(id: String, b64: String) {
        val j = jobs[id] ?: return
        try { j.out.write(Base64.decode(b64, Base64.DEFAULT)) } catch (e: Exception) { fail(id, e.message ?: "写入出错") }
    }

    @JavascriptInterface @Synchronized fun end(id: String) {
        val j = jobs.remove(id) ?: return
        try {
            j.out.close()
            if (j.uri != null && Build.VERSION.SDK_INT >= 29)
                act.contentResolver.update(j.uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
            toast(if (j.uri != null) "已保存到「下载」：${j.name}" else "已保存：${j.name}")
        } catch (e: Exception) { toast("保存失败：${e.message}") }
    }

    @JavascriptInterface @Synchronized fun fail(id: String, msg: String) {
        jobs.remove(id)?.let { j ->
            try { j.out.close() } catch (_: Exception) {}
            if (j.uri != null) try { act.contentResolver.delete(j.uri, null, null) } catch (_: Exception) {}
        }
        toast("保存失败：$msg")
    }
}
