package com.smile.harktabs

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

/**
 * HarkTabs 专属批准卡片（手机这边）：电脑 MCP 要批准时，电脑版 HarkTabs 在发起请求的那个账号窗口里显示卡片，
 * 同时通过手机同步服务发给配对的手机；手机上在同一个账号里显示原生卡片（不在网页里），电脑和手机谁先回答算谁的。
 *
 * 这里只做两件事：后台线程长轮询电脑的卡片列表、把回答发回去（网络和加密在 ApprovalsWire / SyncCrypto）。
 * 卡片内容是电脑给的固定字段（message / detail / buttons），手机只显示，不做别的 MCP / Agent 功能。
 * 电脑账号 → 手机账号：用电脑同步记下的对应关系（Store.syncMap：手机 ID → 电脑 ID），对不上时 ID 相同也算；
 * 都对不上的卡片显示在当前账号里，并写明是电脑上的哪个账号。
 */
object PhoneApprovals {
    data class Card(
        val id: String, val pcAccountId: String, val phoneId: String, val kind: String, val message: String, val detail: String,
        val buttons: List<String>, val defaultId: Int, val cancelId: Int, val expiresAt: Long,  // expiresAt：手机本机时间
        val noTrust: Boolean = false  // 电脑标了 noTrust：不显示「信任此账号」
    )

    private val main = Handler(Looper.getMainLooper())
    @Volatile private var cards: List<Card> = emptyList()
    @Volatile private var thread: Thread? = null
    @Volatile private var gen = 0
    private var app: Context? = null
    private val notified = HashSet<String>()   // 已经发过通知的卡片
    @Volatile private var preferLan = true

    /** 主界面挂上的回调（主线程）：卡片变了就重画 */
    var listener: (() -> Unit)? = null
    /** 主界面现在正显示的账号（不在前台时为 ""）：正看着的账号不发通知 */
    @Volatile var shownFor: String = ""

    fun all(): List<Card> = cards
    /** 这个手机账号要显示的卡片：对上这个账号的，以及哪个账号都没对上的 */
    fun cardsFor(phoneId: String): List<Card> { val now = System.currentTimeMillis(); return cards.filter { (it.phoneId == phoneId || it.phoneId.isEmpty()) && it.expiresAt > now } }
    fun hasFor(phoneId: String): Boolean { val now = System.currentTimeMillis(); return cards.any { it.phoneId == phoneId && it.expiresAt > now } }

    /** 已配对就开始（重复调用没关系）。进程活着就一直轮询；取消配对后自己停下 */
    @Synchronized fun start(ctx: Context) {
        app = ctx.applicationContext
        if (!Store.paired()) return
        if (thread?.isAlive == true) return
        val my = ++gen
        thread = Thread { loop(my) }.apply { name = "harktabs-approvals"; isDaemon = true; start() }
    }

    @Synchronized fun stop() {
        gen++
        thread?.interrupt(); thread = null
        publish(emptyList())
    }

    private fun sleep(ms: Long): Boolean = try { Thread.sleep(ms); true } catch (_: InterruptedException) { false }

    private fun loop(my: Int) {
        var version: Long? = null
        var fails = 0
        while (my == gen && Store.paired()) {
            val p = PhoneSync.current() ?: break
            val route = ApprovalsWire.Route(p.lan, p.remote, p.key)
            var wait = 0L
            try {
                val (res, plain) = ApprovalsWire.poll(route, version, preferLan)
                preferLan = res.via == "局域网"
                when {
                    plain != null -> { val o = JSONObject(plain); version = o.optLong("version", 0L); main.post { apply(parse(o)) }; fails = 0 }
                    res.code == 403 -> { publish(emptyList()); version = null; wait = 60_000 }            // 电脑上关掉了「发到手机」
                    res.code == 404 -> { publish(emptyList()); version = null; wait = 5 * 60_000 }        // 电脑版太旧，没有这个接口
                    // 401：配对失效或手机时间差太多；电脑 10 分钟内失败 5 次会锁住（连账号同步一起），所以等久一点
                    res.code == 401 || res.code == 429 -> { publish(emptyList()); version = null; wait = 10 * 60_000 }
                    else -> { fails++; wait = backoff(fails) }
                }
            } catch (_: InterruptedException) { break
            } catch (_: Exception) {
                fails++; wait = backoff(fails); preferLan = !preferLan   // 换一条路试试
                if (fails >= 3) { publish(emptyList()); version = null }  // 连不上电脑：卡片多半已经超时了
            }
            if (wait > 0 && !sleep(wait)) break
        }
        if (my == gen) publish(emptyList())
    }

    private fun backoff(fails: Int) = minOf(60_000L, 2_000L shl minOf(fails, 5))

    /** 主线程：读账号列表和对应关系，把电脑的卡片换成手机的 */
    private fun parse(o: JSONObject): List<Card> {
        val pcNow = o.optLong("now", System.currentTimeMillis())
        val now = System.currentTimeMillis()
        val rev = HashMap<String, String>(); Store.syncMap.forEach { (phone, pc) -> rev[pc] = phone }
        val ids = Store.accounts.map { it.id }.toSet()
        val arr = o.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<Card>()
        for (i in 0 until minOf(arr.length(), 20)) {
            val x = arr.optJSONObject(i) ?: continue
            val id = x.optString("id")
            if (!Regex("^[A-Za-z0-9_-]{8,100}$").matches(id)) continue
            val ba = x.optJSONArray("buttons") ?: continue
            val buttons = (0 until minOf(ba.length(), 4)).map { ba.optString(it).take(40) }.filter { it.isNotEmpty() }
            if (buttons.size < 2 || buttons.size != minOf(ba.length(), 4)) continue
            fun idx(k: String) = x.optInt(k, 0).takeIf { it in buttons.indices } ?: 0
            val pcId = x.optString("accountId").take(200)
            val phoneId = rev[pcId]?.takeIf { it in ids } ?: pcId.takeIf { it in ids } ?: ""
            val left = (x.optLong("expiresAt", pcNow + 120_000) - pcNow).coerceIn(0L, 30 * 60_000L)
            out.add(Card(id, pcId, phoneId, x.optString("kind").take(40), x.optString("message").take(300), x.optString("detail").take(8000),
                buttons, idx("defaultId"), idx("cancelId"), now + left, x.optBoolean("noTrust", false)))
        }
        return out
    }

    private fun publish(list: List<Card>) { main.post { apply(list) } }

    /** 主线程：换上新的卡片列表，发 / 撤通知，通知主界面 */
    private fun apply(list: List<Card>) {
        run {
            val old = cards
            cards = list
            val c = app
            if (c != null) {
                val live = list.map { it.id }.toSet()
                // 不在了的卡片（已在电脑上回答、过期）：撤掉通知
                for (k in old.map { it.phoneId }.toSet()) if (list.none { it.phoneId == k }) cancelNotify(c, k)
                notified.retainAll(live)
                for (card in list) if (card.id !in notified) {
                    notified.add(card.id)
                    if (shownFor.isEmpty() || (card.phoneId.isNotEmpty() && card.phoneId != shownFor)) notify(c, card)  // 正看着这张卡片时不发
                }
            }
            if (old != list) { listener?.invoke(); app?.let { TaskNotify.updateAppBadge(it) } }
        }
    }

    private fun notifId(phoneId: String) = 9000 + (phoneId.hashCode() and 0x7fff)

    private fun notify(c: Context, card: Card) {
        if (!TaskNotify.canPost(c)) return
        TaskNotify.ensureChannels(c)
        val acc = Store.accounts.firstOrNull { it.id == card.phoneId }
        val name = acc?.name ?: "电脑上的账号"
        val n = NotificationCompat.Builder(c, TaskNotify.CH_INPUT)
            .setSmallIcon(R.drawable.ic_stat_task)
            .setContentTitle("「$name」请求批准")
            .setContentText(card.message.ifBlank { "电脑 MCP 需要你批准" })
            .setStyle(NotificationCompat.BigTextStyle().bigText(card.message.ifBlank { "电脑 MCP 需要你批准" } + "\n点这里打开查看，在卡片上选择。"))
            .setColor(TaskNotify.color(TaskNotify.LV_INPUT))
            .setSubText("待批准")
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setTimeoutAfter(maxOf(1_000L, card.expiresAt - System.currentTimeMillis()))
            .setContentIntent(TaskNotify.openIntent(c, acc?.id))
            .build()
        try { NotificationManagerCompat.from(c).notify(notifId(card.phoneId), n) } catch (_: SecurityException) {}
    }

    fun cancelNotify(c: Context, phoneId: String) {
        try { NotificationManagerCompat.from(c).cancel(notifId(phoneId)) } catch (_: Exception) {}
    }

    /**
     * 回答（后台发送，结果在主线程回调）：ok=true 电脑收到了；false 时 msg 是原因。
     * trustMs > 0：同时信任这个账号 15 / 60 / 240 分钟（choice 必须是 1「允许一次」），由电脑执行，只在电脑内存里，重启失效
     */
    fun answer(card: Card, choice: Int, trustMs: Long = 0L, done: (Boolean, String) -> Unit) {
        val p = PhoneSync.current()
        if (p == null) { done(false, "还没有和电脑配对"); return }
        if (choice !in card.buttons.indices) return
        if (trustMs != 0L && !(ApprovalsWire.validTrustMs(trustMs) && choice == ApprovalsWire.ALLOW_ONCE && ApprovalsWire.canTrust(card.buttons.size, card.cancelId, card.noTrust))) return
        Thread {
            val (ok, msg) = try {
                when (val code = ApprovalsWire.answer(ApprovalsWire.Route(p.lan, p.remote, p.key), card.id, choice, preferLan, trustMs = trustMs)) {
                    200 -> true to ""
                    400 -> false to "电脑没有接受这个信任时长（电脑版可能太旧）"
                    409 -> false to "这个请求已经在电脑上处理了，或者已经超时"
                    403 -> false to "电脑上关掉了「批准卡片也发到手机」"
                    401 -> false to "配对已失效或手机时间不准，请在电脑上重新扫码配对"
                    else -> false to "电脑没有收到（HTTP $code）"
                }
            } catch (e: Exception) { false to "连不上电脑（${e.javaClass.simpleName}）" }
            main.post {
                if (ok || msg.startsWith("这个请求")) { cards = cards.filter { it.id != card.id }; listener?.invoke(); app?.let { cancelNotify(it, card.phoneId) } }
                done(ok, msg)
            }
        }.apply { name = "harktabs-approval-answer"; isDaemon = true }.start()
    }
}
