package com.smile.harktabs

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Codex 远控的本地状态：事件合并、缓存存取、行展开（纯 JVM，用真正的 org.json） */
class CodexStateTest {
    private fun ev(seq: Long, type: String, data: String, thread: String = "t1", turn: String = "u1") =
        CxParse.event(JSONObject("""{"seq":$seq,"ts":1700000000,"type":"$type","threadId":"$thread","turnId":"$turn","data":$data}"""))!!

    private fun base(): CodexState = CodexState().apply {
        setThreads(listOf(CxThread("t1", "修复登录", "帮我看看", "E:\\code\\app", "vscode", 1_700_000_000_000, "idle", false)), "c2", false, 1L)
        setTurns("t1", emptyList(), null, false, 1L)
    }

    @Test fun streamingTurnMerges() {
        val s = base()
        val touched = s.applyEvents(listOf(
            ev(1, "turn.started", "{}"),
            ev(2, "item.completed", """{"item":{"id":"i1","kind":"user","text":"修一下"}}"""),
            ev(3, "item.delta", """{"itemId":"i2","kind":"agent","text":"好的，"}"""),
            ev(4, "item.started", """{"item":{"id":"i2","kind":"agent","text":"","status":"inProgress"}}"""),
            ev(5, "item.delta", """{"itemId":"i2","kind":"agent","text":"我来看看"}"""),
            ev(6, "item.started", """{"item":{"id":"i3","kind":"command","command":"npm test","status":"inProgress"}}"""),
            ev(7, "item.delta", """{"itemId":"i3","kind":"command","text":"ok 1\n"}"""),
        ), 2L)
        assertEquals(setOf("t1"), touched)
        assertEquals(7L, s.seq)
        val t = s.turnsOf("t1")!!.turns.single()
        assertTrue(t.running)
        assertEquals(listOf("i1", "i2", "i3"), t.items.map { it.id })
        assertEquals("好的，我来看看", t.items[1].text)   // item.started 的空文字没有盖掉增量
        assertEquals("ok 1\n", t.items[2].output)
        assertTrue(s.thread("t1")!!.isRunning)

        // 重复收到的事件忽略
        s.applyEvents(listOf(ev(5, "item.delta", """{"itemId":"i2","kind":"agent","text":"我来看看"}""")), 3L)
        assertEquals("好的，我来看看", s.turnsOf("t1")!!.turns.single().items[1].text)

        s.applyEvents(listOf(ev(8, "turn.completed", """{"status":"completed"}""")), 4L)
        val done = s.turnsOf("t1")!!.turns.single()
        assertFalse(done.running)
        assertFalse(done.items.any { it.inProgress })
        assertFalse(s.thread("t1")!!.isRunning)
    }

    @Test fun approvalsAndLimitsAndThreads() {
        val s = base()
        s.applyEvents(listOf(ev(1, "approval.request", """{"requestId":"r1","kind":"command","command":"rm -rf build","cwd":"E:\\code"}""")), 1L)
        assertEquals("rm -rf build", s.approvals.single().command)
        s.applyEvents(listOf(ev(2, "approval.resolved", """{"requestId":"r1","decision":"accept","by":"pc"}""")), 1L)
        assertTrue(s.approvals.isEmpty())

        s.applyEvents(listOf(ev(3, "limits.updated", """{"limits":{"planType":"plus","primary":{"usedPercent":37.5,"windowMins":300,"resetsAt":1700003600},"secondary":{"usedPercent":12,"windowMins":10080,"resetsAt":1700500000},"resetCredits":0,"updatedAt":1700000000}}""")), 1L)
        assertEquals(37.5, s.limits!!.primary!!.usedPercent, 0.001)
        assertEquals(1_700_003_600_000L, s.limits!!.primary!!.resetsAt)   // 秒 → 毫秒

        s.applyEvents(listOf(ev(4, "thread.updated", """{"thread":{"id":"t9","name":"","preview":"新的问题\n第二行","cwd":"D:\\work\\x","updatedAt":1800000000,"status":"idle","running":false}}""")), 1L)
        assertEquals("t9", s.threads.first().id)          // 最新的排在最前
        assertEquals("新的问题", s.threads.first().title)  // 没起名用预览第一行
        assertEquals("x", s.threads.first().folder)
    }

    @Test fun eventsForUncachedThreadAreIgnored() {
        val s = base()
        s.applyEvents(listOf(ev(1, "item.completed", """{"item":{"id":"z","kind":"agent","text":"hi"}}""", thread = "other")), 1L)
        assertNull(s.turnsOf("other"))
        assertEquals(1L, s.seq)
    }

    @Test fun cacheRoundTripAndPaging() {
        val s = base()
        val page1 = (5 downTo 1).map { CxTurn("u$it", "completed", 1_700_000_000_000L + it * 1000L, 0L, listOf(CxItem("x$it", "agent", text = "回复 $it"))) }
        s.setTurns("t1", page1, "cur-older", false, 9L)
        s.setTurns("t1", listOf(CxTurn("u0", "completed", 1_700_000_000_000L, 0L, emptyList()), CxTurn("u1", "completed", 1_700_000_000_000L, 0L, emptyList())), null, true, 10L)
        assertEquals(listOf("u5", "u4", "u3", "u2", "u1", "u0"), s.turnsOf("t1")!!.turns.map { it.id })   // 去重、接在后面
        s.epoch = "ep1"; s.seq = 42
        val copy = CodexState().apply { loadJson(JSONObject(s.toJson().toString())) }
        assertEquals("ep1", copy.epoch); assertEquals(42L, copy.seq)
        assertEquals("c2", copy.threadsCursor)
        // 时间统一存毫秒，读回来不变（秒 / 毫秒自动识别）
        assertEquals(s.turnsOf("t1")!!.turns, copy.turnsOf("t1")!!.turns)
        assertEquals(s.threads, copy.threads)

        copy.reset("ep2", 3)
        assertEquals("ep2", copy.epoch); assertEquals(3L, copy.seq)
    }

    @Test fun cacheKeepsOnlyRecentThreads() {
        val s = CodexState()
        for (i in 1..CodexState.MAX_CACHED_THREADS + 5) s.setTurns("t$i", emptyList(), null, false, i.toLong())
        assertEquals(CodexState.MAX_CACHED_THREADS, s.turns.size)
        assertNull(s.turnsOf("t1"))
    }

    // ---------- P1.1 ----------
    @Test fun threadV11FieldsParseAndRoundTrip() {
        val t = CxParse.thread(JSONObject("""{"id":"t1","name":"修复登录页白屏","preview":"p","cwd":"E:\\code\\harktabs","source":"vscode","updatedAt":1763300000,"createdAt":1763200000,
            "status":"idle","running":false,"section":{"id":"sec-a","name":"置顶","color":"#7b68ee"},"projectId":"proj-1","archived":false,"branch":"main","model":"gpt-5.5","effort":"high"}"""))!!
        assertEquals(CxSection("sec-a", "置顶", "#7b68ee"), t.section)
        assertEquals("proj-1", t.projectId); assertEquals("main", t.branch); assertEquals("gpt-5.5", t.model); assertEquals("high", t.effort)
        assertEquals(1_763_200_000_000L, t.createdAt)
        assertEquals(t, CxParse.thread(CxParse.threadJson(t)))
        // 老电脑版：没有这些字段 → 默认值
        val old = CxParse.thread(JSONObject("""{"id":"t2","name":"","preview":"x","cwd":"","source":"cli","updatedAt":1,"status":"idle","running":false}"""))!!
        assertNull(old.section); assertNull(old.projectId); assertFalse(old.archived); assertEquals("", old.branch)
    }

    @Test fun sectionChangedAndArchiveEvents() {
        val s = base()
        s.setSections(listOf(CxSection("sec-a", "置顶", "#7b68ee"), CxSection("sec-b", "cos 准备", "pink")), 1L)
        val touched = s.applyEvents(listOf(ev(1, "section.changed", """{"threadId":"t1","sectionId":"sec-b"}""", turn = "")), 2L)
        assertTrue("sections" in touched)
        assertEquals("cos 准备", s.thread("t1")!!.section!!.name)
        s.applyEvents(listOf(ev(2, "section.changed", """{"threadId":"t1","sectionId":null}""", turn = "")), 2L)
        assertNull(s.thread("t1")!!.section)

        // 分组被删了：setSections 把会话移出分组
        s.applyEvents(listOf(ev(3, "section.changed", """{"threadId":"t1","sectionId":"sec-a"}""", turn = "")), 2L)
        s.setSections(listOf(CxSection("sec-b", "cos 准备")), 3L)
        assertNull(s.thread("t1")!!.section)

        // 归档：从列表移到「已归档」（拉过的话）；取消归档再回来
        s.putArchived(emptyList())
        val th = s.thread("t1")!!
        s.applyEvents(listOf(ev(4, "thread.updated", CxParse.threadJson(th.copy(archived = true)).let { """{"thread":$it}""" }, turn = "")), 4L)
        assertTrue(s.threads.isEmpty())
        assertEquals(listOf("t1"), s.archived!!.map { it.id })
        s.applyEvents(listOf(ev(5, "thread.updated", CxParse.threadJson(th.copy(archived = false)).let { """{"thread":$it}""" }, turn = "")), 5L)
        assertEquals(listOf("t1"), s.threads.map { it.id })
        assertTrue(s.archived!!.isEmpty())
    }

    @Test fun oldBridgeThreadUpdatedKeepsKnownFields() {
        val s = base()
        s.upsertThread(s.thread("t1")!!.copy(section = CxSection("sec-a", "置顶"), branch = "main", model = "gpt-5.5", createdAt = 5L))
        // P1 电脑版发来的 thread.updated 没有 section / branch 这些字段：保留本地已知的
        s.applyEvents(listOf(ev(1, "thread.updated", """{"thread":{"id":"t1","name":"新名字","preview":"","cwd":"E:\\code\\app","updatedAt":1800000000,"status":"idle","running":false}}""", turn = "")), 1L)
        val t = s.thread("t1")!!
        assertEquals("新名字", t.name); assertEquals("置顶", t.section!!.name); assertEquals("main", t.branch); assertEquals(5L, t.createdAt)
    }

    @Test fun sectionsAndUnsupportedSurviveCache() {
        val s = base()
        s.setSections(listOf(CxSection("sec-a", "置顶", "#7b68ee", "star")), 9L)
        s.markUnsupported("thread.fork")
        s.putArchived(listOf(CxThread("old", "旧", "", "", "cli", 1L, "idle", false)))
        val copy = CodexState().apply { loadJson(JSONObject(s.toJson().toString())) }
        assertEquals(s.sections, copy.sections)
        assertFalse(copy.supports("thread.fork")); assertTrue(copy.supports("thread.rename"))
        assertNull(copy.archived)   // 已归档不进缓存，展开时再拉
        // Codex 升级了 / 电脑桥重启了：重新试
        copy.noteCodexVersion("0.167.0"); assertFalse(copy.supports("thread.fork"))
        copy.noteCodexVersion("0.168.0"); assertTrue(copy.supports("thread.fork"))
        copy.markUnsupported("thread.move"); copy.reset("ep9", 0)
        assertTrue(copy.supports("thread.move"))
    }
}
