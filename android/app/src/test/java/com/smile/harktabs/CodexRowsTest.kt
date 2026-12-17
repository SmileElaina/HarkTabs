package com.smile.harktabs

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 会话详情页（类原版 Codex）的行：过程折叠、时间轴、改动文件汇总、markdown（纯 JVM） */
class CodexRowsTest {
    private val done = CxTurn("u1", "completed", 1_700_000_000_000L, 1_700_000_134_000L, listOf(
        CxItem("a", "user", text = "登录后偶尔白屏，帮我查一下 router 的守卫"),
        CxItem("b", "reasoning", text = "**想先确认构建目录**\n再清理"),
        CxItem("c", "command", command = "rg -n \"dist\" package.json", status = "completed", exitCode = 0, output = "3: dist"),
        CxItem("d", "agent", text = "我先看看守卫。"),
        CxItem("e", "fileChange", status = "completed", files = listOf(
            CxFile("src/router/guard.ts", "update", "--- a\n+++ b\n@@ -1 +1 @@\n+a\n+b\n-c"),
            CxFile("src/auth.ts", "update", "+x\n-y"))),
        CxItem("e2", "fileChange", status = "completed", files = listOf(CxFile("src/auth.ts", "update", "+z"))),
        CxItem("f", "agent", text = "问题出在 token 过期时。")))

    @Test fun completedTurnFoldsProcess() {
        val rows = CxRows.build(listOf(done), emptyList(), emptySet(), null, emptySet())
        assertTrue(rows[0] is CxRow.User)
        val p = rows[1] as CxRow.Process
        assertFalse(p.open); assertFalse(p.running); assertEquals(5, p.steps)   // 思考、命令、中间的说明、两次改文件
        assertEquals("已处理 2 分 14 秒", CxRows.processTitle(p, 0L))
        val agent = rows[2] as CxRow.Agent
        assertEquals("f", agent.item.id); assertFalse(agent.streaming)
        val files = rows[3] as CxRow.Files
        assertEquals(listOf("src/router/guard.ts", "src/auth.ts"), files.files.map { it.path })
        assertEquals(2 + 2, files.add); assertEquals(1 + 1, files.del)   // auth.ts 两次改动合并
        assertEquals(4, rows.size)
    }

    @Test fun openingProcessShowsTimeline() {
        val rows = CxRows.build(listOf(done), emptyList(), setOf(CxRows.processKey("u1"), "c"), null, emptySet())
        val steps = rows.filterIsInstance<CxRow.Step>()
        assertEquals(listOf("b", "c", "d", "e", "e2"), steps.map { it.item.id })
        assertTrue(steps.single { it.item.id == "c" }.open)
        assertTrue(steps.last().last); assertFalse(steps.first().last)
        assertEquals("想先确认构建目录", CxRows.stepText(steps[0].item))
        assertEquals("已运行 rg -n \"dist\" package.json", CxRows.stepText(steps[1].item))
        assertEquals("已编辑 guard.ts、auth.ts", CxRows.stepText(steps[3].item))
    }

    @Test fun runningTurnIsOpenByDefaultAndStreams() {
        val run = CxTurn("u2", "inProgress", 1_700_000_000_000L, 0L, listOf(
            CxItem("a", "user", text = "再把旧构建删了重跑测试"),
            CxItem("b", "command", command = "rm -rf dist", status = "inProgress"),
            CxItem("c", "agent", text = "正在", status = "inProgress")))
        val ap = CxApproval("r1", "t1", "u2", "command", "rm -rf dist", "", "", emptyList(), 0L)
        val rows = CxRows.build(listOf(run), listOf(ap), emptySet(), "上滑加载更早的内容", emptySet())
        assertTrue(rows[0] is CxRow.Older)
        val p = rows[2] as CxRow.Process
        assertTrue(p.open); assertTrue(p.running)
        assertEquals("正在处理 · 18 秒", CxRows.processTitle(p, 1_700_000_018_000L))
        assertEquals("正在运行 rm -rf dist", CxRows.stepText((rows[3] as CxRow.Step).item))
        assertTrue((rows[4] as CxRow.Agent).streaming)
        assertTrue(rows.last() is CxRow.Approval)
        // 用户点了收起
        val closed = CxRows.build(listOf(run), emptyList(), setOf(CxRows.processKey("u2")), null, emptySet())
        assertFalse((closed[1] as CxRow.Process).open)
        assertTrue(closed.none { it is CxRow.Step })
        // 运行中最后一条不是 AI 回复时，前面的 AI 说明算过程
        val mid = run.copy(items = run.items + CxItem("d", "command", command = "npm test", status = "inProgress"))
        assertTrue(CxRows.build(listOf(mid), emptyList(), emptySet(), null, emptySet()).none { it is CxRow.Agent })
    }

    @Test fun stoppedAndFailedTurns() {
        val stopped = done.copy(id = "s", status = "interrupted")
        val failed = done.copy(id = "x", status = "failed")
        val rows = CxRows.build(listOf(failed, stopped), emptyList(), emptySet(), null, emptySet())
        val foots = rows.filterIsInstance<CxRow.TurnFoot>()
        assertEquals(listOf("已停止", "这一轮出错了"), foots.map { it.text })
    }

    @Test fun declinedChangesNotCounted() {
        val items = listOf(CxItem("e", "fileChange", status = "declined", files = listOf(CxFile("a.txt", "add", "+1"))))
        assertTrue(CxRows.changedFiles(items).isEmpty())
    }

    @Test fun durationsAndDiff() {
        assertEquals("不到 1 秒", CxRows.duration(0))
        assertEquals("18 秒", CxRows.duration(18))
        assertEquals("2 分 14 秒", CxRows.duration(134))
        assertEquals("3 分钟", CxRows.duration(180))
        assertEquals("1 小时 3 分", CxRows.duration(3780))
        assertEquals(2 to 1, CxRows.diffStat("+++ b\n--- a\n+x\n+y\n-z\n context"))
        assertEquals(listOf(3, 1, 2, 3, 0), listOf("@@ -1", "+a", "-b", "+++ b", " c").map { CxRows.diffLineKind(it) })
    }

    @Test fun markdownBlocks() {
        val b = CxMd.blocks("# 结论\n问题出在 **token** 过期时，\n守卫放行了。\n\n**改动：**\n- guard.ts：先 `await` 刷新\n  - 子项\n1. 第一\n> 引用\n\n```ts\nconst a = 1\n```\n---\n尾巴")
        assertEquals(listOf(CxMd.Kind.HEADING, CxMd.Kind.PARA, CxMd.Kind.PARA, CxMd.Kind.BULLET, CxMd.Kind.BULLET, CxMd.Kind.BULLET,
            CxMd.Kind.QUOTE, CxMd.Kind.CODE, CxMd.Kind.RULE, CxMd.Kind.PARA), b.map { it.kind })
        assertEquals("问题出在 **token** 过期时，\n守卫放行了。", b[1].text)
        assertEquals(1, b[4].level); assertEquals("1.", b[5].marker)
        assertEquals("const a = 1", b[7].text); assertEquals("ts", b[7].lang)
        // 流式：代码块还没闭合
        assertEquals(CxMd.Kind.CODE, CxMd.blocks("看：\n```\nnpm test").last().kind)
    }

    @Test fun markdownInline() {
        assertEquals(listOf(CxMd.Span("先 "), CxMd.Span("await", code = true), CxMd.Span(" 再"), CxMd.Span("跳转", bold = true)),
            CxMd.spans("先 `await` 再**跳转**"))
        assertEquals(listOf(CxMd.Span("看 文档")), CxMd.spans("看 [文档](https://x.y)"))
        assertEquals(listOf(CxMd.Span("2 ** 3")), CxMd.spans("2 ** 3"))   // 没有闭合的 ** 原样保留
        assertEquals("• a\n  • b\nx", CxMd.plain("- a\n  - **b**\n\nx"))
    }
}
