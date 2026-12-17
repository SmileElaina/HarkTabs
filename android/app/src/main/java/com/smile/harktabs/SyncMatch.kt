package com.smile.harktabs

import java.util.Locale

/**
 * 电脑同步时把电脑的账号对上手机的账号（纯逻辑，不用 Android API，有单元测试）。
 *
 * 电脑和手机各自给账号起 ID，同一个 Hark 账号两边 ID 往往不一样。以前只按 ID 对，对不上就把手机的账号删掉、
 * 换成电脑的新 ID（新的空配置文件），结果手机上已登录的账号全部要重新登录。现在按下面的顺序对，每个手机账号最多对上一个：
 *   1. 上次同步记下的对应关系（手机 ID ↔ 电脑 ID）
 *   2. ID 相同
 *   3. 身份相同：两边都查到了这个配置文件登录的 Hark 用户（用户 ID / 邮箱的哈希），有一个相同就算
 *      ——手机上「之前被同步移出列表、但登录还留着」的配置文件也参加这一步，能找回来
 *   4. 名称相同（去空格、不分大小写），并且两边各只有一个这个名字
 * 不管哪一步，两边都查到了身份而身份不同，就绝不对上（宁可当新账号，也不把别人的登录接过来）。
 * 对上的账号保留手机原来的 ID（也就保留原来的配置文件和登录），只更新名称、头像、分组等。
 */
object SyncMatch {
    /** 手机这边的候选：列表里的账号，以及列表外但手机上还有配置文件（登录）的账号 */
    data class Local(val id: String, val name: String, val who: Set<String>, val listed: Boolean, val pcId: String = "")
    data class Remote(val id: String, val name: String, val who: Set<String>)

    fun normName(s: String): String = s.lowercase(Locale.ROOT).replace(Regex("\\s+"), "")

    private fun conflict(a: Set<String>, b: Set<String>) = a.isNotEmpty() && b.isNotEmpty() && a.intersect(b).isEmpty()

    /** 返回 电脑 ID → 手机 ID；没对上的电脑账号不在结果里（当新账号） */
    fun plan(remote: List<Remote>, local: List<Local>): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        val used = HashSet<String>()
        fun take(r: Remote, l: Local) { out[r.id] = l.id; used.add(l.id) }
        fun free(r: Remote) = r.id !in out
        // 1. 上次的对应关系
        for (r in remote) if (free(r)) local.firstOrNull { it.id !in used && it.pcId == r.id && !conflict(it.who, r.who) }?.let { take(r, it) }
        // 2. 同 ID
        for (r in remote) if (free(r)) local.firstOrNull { it.id !in used && it.id == r.id && !conflict(it.who, r.who) }?.let { take(r, it) }
        // 3. 同一个 Hark 用户（列表里的优先，其次是列表外还留着登录的）
        for (r in remote) if (free(r) && r.who.isNotEmpty()) {
            val hits = local.filter { it.id !in used && it.who.intersect(r.who).isNotEmpty() }
            (hits.firstOrNull { it.listed } ?: hits.firstOrNull())?.let { take(r, it) }
        }
        // 4. 名称唯一相同（只看列表里的账号）
        val rCount = remote.filter { free(it) }.groupingBy { normName(it.name) }.eachCount()
        for (r in remote) if (free(r)) {
            val n = normName(r.name)
            if (n.isEmpty() || rCount[n] != 1) continue
            val hits = local.filter { it.listed && it.id !in used && normName(it.name) == n }
            if (hits.size == 1 && !conflict(hits[0].who, r.who)) take(r, hits[0])
        }
        return out
    }

    /**
     * 没对上的电脑账号在手机上用什么 ID：尽量用电脑的 ID；但如果这个 ID 已经被手机上别的账号占了，
     * 或者手机上还留着同名的配置文件（可能是别人的登录），就换一个新 ID，免得接到错的登录。
     */
    fun freshId(pcId: String, taken: Set<String>, gen: () -> String): String {
        if (pcId !in taken) return pcId
        var id: String
        do id = gen() while (id in taken)
        return id
    }
}
