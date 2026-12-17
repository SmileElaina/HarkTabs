package com.smile.harktabs

/**
 * v0.5.5 底栏按分组切换 + 隐藏账号过滤。全是纯函数（不碰 Android），方便单元测试。
 *
 * 规则：
 * - 分组顺序和侧边栏一样：置顶的组在前，再按 order；「未分组」放最后；没有账号可显示的组不出现；
 * - 组内按账号列表顺序；
 * - 隐藏的账号不出现，除非打开了「显示已隐藏账号」；keep（当前账号）即使隐藏了也保留，免得看不到自己在哪。
 * - autoHideFlagged（设置 → 常规「标记不可用的账号自动隐藏」）打开时，标记为不可用的账号也算隐藏；
 *   只是显示上的规则，不改 Account.hidden，取消标记后自动重新出现。
 */
object Switcher {
    /** 底栏右下角按钮（从左到右）：远控、GitHub；关着的不占位置 */
    fun cornerButtons(remote: Boolean, gh: Boolean): List<String> =
        listOfNotNull("remote".takeIf { remote }, "github".takeIf { gh })

    /** 远控页打开时的页签：上次离开时是 Antigravity / ZCode 就开 "agy" / "zcode"，其余（含没记过）都是 "codex" */
    fun remoteTab(saved: String?): String = if (saved == "agy" || saved == "zcode") saved else "codex"

    data class Section(val gid: String, val name: String, val accounts: List<Account>)

    /** 这个账号现在算不算隐藏：手动隐藏，或（打开自动隐藏时）标记为不可用 */
    fun isHidden(a: Account, autoHideFlagged: Boolean) = a.hidden || (autoHideFlagged && a.flagged)

    fun isShown(a: Account, showHidden: Boolean, keep: String? = null, autoHideFlagged: Boolean = false) =
        showHidden || a.id == keep || !isHidden(a, autoHideFlagged)

    fun visible(accounts: List<Account>, showHidden: Boolean, keep: String? = null, autoHideFlagged: Boolean = false) =
        accounts.filter { isShown(it, showHidden, keep, autoHideFlagged) }

    fun sortedGroups(groups: List<Group>) = groups.sortedWith(compareBy<Group>({ if (it.pinned) 0 else 1 }, { it.order }))

    fun sections(accounts: List<Account>, groups: List<Group>, showHidden: Boolean, keep: String? = null, autoHideFlagged: Boolean = false): List<Section> {
        val gs = sortedGroups(groups)
        val ids = gs.map { it.id }.toSet()
        val vis = visible(accounts, showHidden, keep, autoHideFlagged)
        val out = ArrayList<Section>()
        for (g in gs) {
            val l = vis.filter { it.groupId == g.id }
            if (l.isNotEmpty()) out.add(Section(g.id, g.name, l))
        }
        val ung = vis.filter { it.groupId !in ids }
        if (ung.isNotEmpty()) out.add(Section("", if (gs.isEmpty()) "全部" else "未分组", ung))
        return out
    }

    fun sectionIndex(secs: List<Section>, id: String?): Int = secs.indexOfFirst { s -> s.accounts.any { it.id == id } }

    /** 底栏左右滑：在当前账号所在的组里循环（d = +1 下一个 / -1 上一个）。组里只有一个账号时返回 null */
    fun step(secs: List<Section>, current: String?, d: Int): String? {
        val i = sectionIndex(secs, current)
        if (i < 0) return secs.firstOrNull()?.accounts?.firstOrNull()?.id
        val l = secs[i].accounts
        if (l.size < 2) return null
        val j = l.indexOfFirst { it.id == current }
        return l[((j + d) % l.size + l.size) % l.size].id
    }

    /** 跳到相邻的组（循环）；优先回到那个组里上次用过的账号，否则是组里第一个。只有一个组时返回 null */
    fun jumpGroup(secs: List<Section>, current: String?, d: Int, lastIn: Map<String, String> = emptyMap()): String? {
        if (secs.size < 2) return null
        val i = sectionIndex(secs, current)
        val t = if (i < 0) secs.first() else secs[((i + d) % secs.size + secs.size) % secs.size]
        return pickIn(t, lastIn)
    }

    fun pickIn(s: Section, lastIn: Map<String, String>): String =
        lastIn[s.gid]?.takeIf { id -> s.accounts.any { it.id == id } } ?: s.accounts.first().id

    /** 侧边栏拖动排序：只按 shownOrder 重排看得见的账号，其他账号（折叠的组、隐藏的账号）留在原来的位置 */
    fun reorderSubset(all: List<Account>, shownOrder: List<Account>): List<Account> {
        val ids = shownOrder.map { it.id }.toSet()
        if (ids.size != shownOrder.size || all.count { it.id in ids } != ids.size) return all
        val it = shownOrder.iterator()
        return all.map { a -> if (a.id in ids) it.next() else a }
    }
}
