package com.smile.harktabs

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/** 任务通知：分类、通知渠道、发通知 */
object TaskNotify {
    const val LV_NONE = 0
    const val LV_DONE = 1      // 绿：完成
    const val LV_INPUT = 2     // 橙：待输入
    const val LV_ERROR = 3     // 红：异常终止

    const val CH_DONE = "task_done"
    const val CH_INPUT = "task_input"
    const val CH_ERROR = "task_error"
    const val CH_KEEP = "keepalive"
    const val EXTRA_ACC = "com.smile.harktabs.ACC"
    const val KEEP_ID = 1

    private val RED = Regex(
        "失败|出错|错误|异常|中止|终止|已停止|停止了|报错|崩溃|超时|" +
            "error|fail|stopped|abort|crash|timed ?out|could ?n[o']t|unable to|went wrong",
        RegexOption.IGNORE_CASE
    )
    private val ORANGE = Regex(
        "需要|请|确认|批准|等待|待输入|待确认|验证码|登录|授权|输入|回复|选择|审批|" +
            "approv|confirm|needs? your|need you|waiting|input|question|sign[ -]?in|log ?in|verification|" +
            "one[- ]time code|2fa|permission|reply|respond|[?？]",
        RegexOption.IGNORE_CASE
    )

    /** 红 > 橙 > 绿（默认） */
    fun classify(text: String): Int = when {
        RED.containsMatchIn(text) -> LV_ERROR
        ORANGE.containsMatchIn(text) -> LV_INPUT
        else -> LV_DONE
    }

    fun label(lv: Int) = when (lv) { LV_ERROR -> "异常终止"; LV_INPUT -> "待输入"; else -> "完成" }
    fun color(lv: Int) = Color.parseColor(when (lv) { LV_ERROR -> "#e5484d"; LV_INPUT -> "#e8663a"; else -> "#22a861" })
    private fun channel(lv: Int) = when (lv) { LV_ERROR -> CH_ERROR; LV_INPUT -> CH_INPUT; else -> CH_DONE }

    fun ensureChannels(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannels(listOf(
            NotificationChannel(CH_DONE, "任务完成", NotificationManager.IMPORTANCE_DEFAULT).apply { description = "Hark 任务完成（绿色 ✓）" },
            NotificationChannel(CH_INPUT, "任务待输入", NotificationManager.IMPORTANCE_HIGH).apply { description = "Hark 任务在等你输入、确认或登录（橙色三角）" },
            NotificationChannel(CH_ERROR, "任务异常终止", NotificationManager.IMPORTANCE_HIGH).apply { description = "Hark 任务出错或被中止（红色 ✕）" },
            NotificationChannel(CH_KEEP, "后台保活", NotificationManager.IMPORTANCE_MIN).apply { description = "后台保活开启时的常驻通知"; setShowBadge(false) },
        ))
    }

    /** 能不能发通知：Android 13+ 看运行时权限，更低版本看总开关 */
    fun canPost(c: Context): Boolean =
        if (Build.VERSION.SDK_INT >= 33)
            ContextCompat.checkSelfPermission(c, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        else NotificationManagerCompat.from(c).areNotificationsEnabled()

    fun notifId(accId: String) = 1000 + (accId.hashCode() and 0x7fff)

    fun openIntent(c: Context, accId: String?): PendingIntent {
        val i = Intent(c, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            if (accId != null) putExtra(EXTRA_ACC, accId)
        }
        val code = if (accId == null) 1 else notifId(accId)
        return PendingIntent.getActivity(c, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    fun post(c: Context, acc: Account, lv: Int, webTitle: String, webBody: String) {
        if (!canPost(c)) return
        ensureChannels(c)
        val lab = label(lv)
        val head = webTitle.ifBlank { webBody }.ifBlank { "任务有新动态" }
        val big = if (webBody.isNotBlank() && webBody != head) "$lab · $head\n$webBody" else "$lab · $head"
        val n = NotificationCompat.Builder(c, channel(lv))
            .setSmallIcon(R.drawable.ic_stat_task)
            .setContentTitle(acc.name)
            .setContentText("$lab · $head")
            .setStyle(NotificationCompat.BigTextStyle().bigText(big))
            .setColor(color(lv))
            .setSubText(lab)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(if (lv == LV_DONE) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openIntent(c, acc.id))
            .setNumber(Store.badgeCount().coerceAtLeast(1))
            .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
            .build()
        try { NotificationManagerCompat.from(c).notify(notifId(acc.id), n) } catch (_: SecurityException) {}
    }

    /**
     * v0.5.0 桌面图标角标：标准 Android 用通知的 setNumber（上面）；
     * vivo / iQOO（OriginOS）桌面另外认一个广播，这里顺便发一下（不支持的桌面会忽略）
     */
    private var lastBadge = -1
    fun updateAppBadge(c: Context) {
        val n = Store.badgeCount()
        if (n == lastBadge) return
        lastBadge = n
        try {
            val cls = c.packageManager.getLaunchIntentForPackage(c.packageName)?.component?.className ?: return
            c.sendBroadcast(Intent("launcher.action.CHANGE_APPLICATION_NOTIFICATION_NUM").apply {
                putExtra("packageName", c.packageName); putExtra("className", cls); putExtra("notificationNum", n)
                addFlags(0x01000000) // FLAG_RECEIVER_INCLUDE_BACKGROUND
            })
        } catch (_: Exception) {}
    }

    fun cancel(c: Context, accId: String) {
        try { NotificationManagerCompat.from(c).cancel(notifId(accId)) } catch (_: Exception) {}
    }
}

/** 后台保活：前台服务 + 常驻通知，让进程（和里面的账号页面）不被系统回收。默认关闭 */
class KeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        TaskNotify.ensureChannels(this)
        val n = NotificationCompat.Builder(this, TaskNotify.CH_KEEP)
            .setSmallIcon(R.drawable.ic_stat_task)
            .setContentTitle("HarkTabs 正在后台运行")
            .setContentText("保持账号页面在线，以便接收任务通知")
            .setOngoing(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(TaskNotify.openIntent(this, null))
            .build()
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        try {
            ServiceCompat.startForeground(this, TaskNotify.KEEP_ID, n, type)
        } catch (_: Exception) {
            stopSelf()
        }
        // 进程被杀后页面也没了，重启服务没有意义
        return START_NOT_STICKY
    }

    companion object {
        fun start(c: Context) {
            try { ContextCompat.startForegroundService(c, Intent(c, KeepAliveService::class.java)) } catch (_: Exception) {}
        }
        fun stop(c: Context) {
            try { c.stopService(Intent(c, KeepAliveService::class.java)) } catch (_: Exception) {}
        }
    }
}
