package com.smile.harktabs

/**
 * 记住已配对的电脑：连接状态、失败原因、局域网地址更新（纯逻辑，不碰 Android API，方便 JVM 单测）。
 *
 * 手机打开时自动连一次；连不上（网络原因）时稍后自动再试两次；设置 → 电脑同步 里有「连接」按钮可以随时手动重连。
 * 电脑换了局域网 IP：连得上（局域网的另一个地址或远程地址）时，电脑会把现在的局域网地址发过来，手机自己更新；
 * 都连不上、又没有远程地址时，才提示重新扫码。
 */
object PairLogic {
    enum class Phase { UNPAIRED, IDLE, CONNECTING, CONNECTED, FAILED }

    /** rescan = 建议重新扫码；retry = 值得自动再试（网络原因） */
    data class Status(val phase: Phase, val via: String = "", val reason: String = "", val rescan: Boolean = false,
                      val retry: Boolean = false, val at: Long = 0L) {
        val title: String get() = when (phase) {
            Phase.UNPAIRED -> "未配对"
            Phase.IDLE -> "未连接"
            Phase.CONNECTING -> "连接中…"
            Phase.CONNECTED -> if (via.isEmpty()) "已连接" else "已连接（$via）"
            Phase.FAILED -> "连不上"
        }
    }

    const val MAX_LANS = 4
    private val LAN_RE = Regex("^http://(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3}):(\\d{1,5})$")

    /** 局域网地址：只接受 http://私有IPv4:端口（和 PhoneSync.cleanLan 同样的规则，这里不用 Uri） */
    fun cleanLan(s: String?): String {
        val m = LAN_RE.find(s?.trim() ?: return "") ?: return ""
        val p = m.groupValues.drop(1).map { it.toIntOrNull() ?: return "" }
        if (p.take(4).any { it > 255 }) return ""
        if (p[4] !in 1024..65535) return ""
        val ok = p[0] == 10 || (p[0] == 172 && p[1] in 16..31) || (p[0] == 192 && p[1] == 168)
        return if (ok) "http://${p[0]}.${p[1]}.${p[2]}.${p[3]}:${p[4]}" else ""
    }

    /** 这次要试的局域网地址：配对时的地址在前，然后是电脑后来告诉我们的其他地址（去重，最多 4 个） */
    fun lanCandidates(lan: String, alts: List<String>): List<String> =
        (listOf(lan) + alts).map { cleanLan(it) }.filter { it.isNotEmpty() }.distinct().take(MAX_LANS)

    /**
     * 连上以后：电脑发来的现在的局域网地址 offered。返回新的 (主地址, 其他地址)。
     * - 这次是从某个局域网地址连上的（usedLan）→ 它当主地址；
     * - 原来的主地址还在电脑的列表里 → 不变；
     * - 否则（电脑换了 IP）→ 用电脑列表里的第一个。
     * offered 为空（旧版电脑没发）时什么都不改。
     */
    fun learnLan(current: String, offered: List<String>, usedLan: String = ""): Pair<String, List<String>> {
        val list = offered.map { cleanLan(it) }.filter { it.isNotEmpty() }.distinct().take(MAX_LANS)
        val used = cleanLan(usedLan)
        if (list.isEmpty()) return (if (used.isNotEmpty()) used else current) to emptyList()
        val main = when {
            used.isNotEmpty() -> used
            cleanLan(current).isNotEmpty() && cleanLan(current) in list -> cleanLan(current)
            else -> list.first()
        }
        return main to list.filter { it != main }
    }

    /**
     * 失败时给用户看的状态。code = 电脑回的 HTTP 状态码（null = 网络连不上）。
     * 401 = 密钥不对（电脑重新生成了密钥）→ 要重新扫码；429 = 失败太多被限流 → 等 10 分钟；网络原因 → 自动再试。
     */
    fun failure(code: Int?, hasLan: Boolean, hasRemote: Boolean, now: Long, detail: String = ""): Status = when (code) {
        401 -> Status(Phase.FAILED, reason = "配对已失效（电脑上可能点了「重新生成密钥」）", rescan = true, at = now)
        429 -> Status(Phase.FAILED, reason = "认证失败次数太多，电脑暂时拒绝连接，请 10 分钟后再试", at = now)
        null -> {
            val base = when {
                hasLan && hasRemote -> "局域网和远程地址都连不上。请确认电脑开着、HarkTabs 的「手机同步」已启动"
                hasRemote -> "远程地址连不上。请确认电脑开着、手机同步和隧道已启动"
                else -> "局域网连不上。请确认电脑开着、「手机同步」已启动、手机和电脑在同一个 Wi-Fi；" +
                    "如果电脑的局域网 IP 变了，需要重新扫码（在电脑上设置「远程地址」后，IP 变了也能连）"
            }
            Status(Phase.FAILED, reason = if (detail.isEmpty()) base else "$base（$detail）", rescan = !hasRemote, retry = true, at = now)
        }
        else -> Status(Phase.FAILED, reason = "电脑返回了错误（HTTP $code）", retry = true, at = now)
    }

    /** 打开 App 时自动连接：网络原因失败后再试的等待时间（毫秒）；null = 不再试 */
    fun retryDelay(st: Status, attempt: Int): Long? {
        if (st.phase != Phase.FAILED || !st.retry) return null
        return when (attempt) { 1 -> 4_000L; 2 -> 12_000L; else -> null }
    }

    /** 回到前台时要不要自动连一次：上次因为网络连不上、且离上次尝试超过 30 秒（密钥失效 / 限流不自动重试，免得触发电脑的失败限流） */
    fun shouldReconnectOnResume(st: Status, now: Long): Boolean =
        st.phase == Phase.FAILED && st.retry && now - st.at > 30_000L

    /** 显示用：去掉 http:// / https:// */
    fun showAddr(s: String): String = s.removePrefix("http://").removePrefix("https://")
}
