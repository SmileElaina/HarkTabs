package com.smile.harktabs

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** Antigravity 远控的纯逻辑：「最近」分组、模型设置、回放 → 会话条目、审批按钮、网络层测试向量 */
class AgyLogicTest {
    private fun th(id: String, cwd: String, up: Long, running: Boolean = false) =
        CxThread(id, "对话 $id", "", cwd, "antigravity", up, if (running) "running" else "idle", running)

    @Test fun allInRecentNewestFirst() {
        val list = listOf(
            th("a", "E:\\work\\app", 100), th("b", "E:\\work\\app\\", 300), th("c", "D:\\proj\\site", 200),
            th("d", "e:\\WORK\\APP", 50), th("e", "/home/me/repo", 10))
        val rows = AgyLogic.groupRows(list, emptySet(), emptySet(), "c", setOf("a"))
        val heads = rows.filterIsInstance<CxListRow.Head>()
        assertEquals(listOf("最近"), heads.map { it.title })
        assertEquals(5, heads[0].count); assertEquals(6, heads[0].kind)
        val items = rows.filterIsInstance<CxListRow.Item>()
        assertEquals(listOf("b", "c", "a", "d", "e"), items.map { it.t.id })
        assertTrue(items.first { it.t.id == "c" }.selected)
        assertTrue(items.first { it.t.id == "a" }.pending)
    }

    @Test fun collapsedAndShowMore() {
        val many = (1..17).map { th("t$it", "E:\\work\\app", it.toLong()) }
        var rows = AgyLogic.groupRows(many, emptySet(), emptySet(), null, emptySet())
        assertEquals(15, rows.count { it is CxListRow.Item })
        assertEquals(2, (rows.first { it is CxListRow.More } as CxListRow.More).hidden)
        rows = AgyLogic.groupRows(many, emptySet(), setOf(AgyLogic.RECENT), null, emptySet())
        assertEquals(17, rows.count { it is CxListRow.Item })
        rows = AgyLogic.groupRows(many, setOf(AgyLogic.RECENT), emptySet(), null, emptySet())
        assertTrue((rows[0] as CxListRow.Head).collapsed)
        assertEquals(1, rows.size)
    }

    @Test fun configOptions() {
        val o = JSONObject("""{"thread":{"id":"s3","cwd":"E:\\w","model":"Gemini 3 Pro","effort":"medium"},"turns":[],
            "configOptions":[{"id":"thought","name":"Thinking","category":"thought_level","currentValue":"high","options":[{"value":"low","name":"low"},{"value":"high","name":"high"}]},
              {"id":"model","name":"Model","category":"model","currentValue":"claude","options":[{"value":"gemini","name":"Gemini 3 Pro"},{"value":"claude","name":"Claude Sonnet"}]},
              {"id":"empty","name":"E","options":[]}]}""")
        val r = AgyLogic.parseOpen(o)
        assertEquals(listOf("thought", "model"), r.configs.map { it.id })
        assertEquals(listOf("model", "thought"), AgyLogic.sortConfigs(r.configs).map { it.id })
        assertEquals("Claude Sonnet · 高", AgyLogic.configChip(r.configs, r.thread))
        assertEquals("Gemini 3 Pro · 中", AgyLogic.configChip(null, r.thread))
        assertEquals("", AgyLogic.configChip(emptyList(), null))
        val changed = AgyLogic.withValue(r.configs, "model", "gemini")
        assertEquals("Gemini 3 Pro · 高", AgyLogic.configChip(changed, null))
    }

    @Test fun folderNameAndShortPath() {
        assertEquals("app", AgyLogic.folderName("E:\\work\\app\\"))
        assertEquals("repo", AgyLogic.folderName("/home/me/repo"))
        assertEquals("E:\\", AgyLogic.folderName("E:\\"))
        assertEquals("未知文件夹", AgyLogic.folderName(""))
        assertEquals("E:\\work\\app", AgyLogic.shortPath("E:\\work\\app"))
        val s = AgyLogic.shortPath("E:\\very\\long\\path\\that\\goes\\on\\and\\on\\my-project", 30)
        assertEquals("E:\\…\\my-project", s)
        assertTrue(s.length <= 30)
    }

    @Test fun rowActionsOnlyNewAndStopWhenRunning() {
        assertEquals(listOf("new"), AgyLogic.rowActions(th("a", "E:\\w", 1)))
        assertEquals(listOf("new", "stop"), AgyLogic.rowActions(th("a", "E:\\w", 1, running = true)))
    }

    @Test fun openResultBecomesTurnsAndHistoryHint() {
        val o = JSONObject("""{"thread":{"id":"s1","name":"修登录","cwd":"E:\\work\\app","updatedAt":1763300000,"status":"idle","running":false},
            "turns":[{"id":"t2","status":"completed","items":[{"id":"t2-1","kind":"user","text":"第二句\n[图片]"},{"id":"t2-2","kind":"agent","text":"好的"}]},
                     {"id":"t1","status":"completed","items":[{"id":"t1-1","kind":"user","text":"第一句"},{"id":"tc-r","kind":"command","command":"npm test","status":"completed","output":"ok"},{"id":"t1-3","kind":"agent","text":"过了"}]}],
            "historyMissing":false,"modes":{"currentModeId":"default","available":[{"id":"default","name":"Default"},{"id":"plan","name":"Plan"}]}}""")
        val r = AgyLogic.parseOpen(o)
        assertEquals("修登录", r.thread?.title)
        assertEquals(listOf("t2", "t1"), r.turns.map { it.id })
        assertEquals(listOf("user", "command", "agent"), r.turns[1].items.map { it.kind })
        assertFalse(r.historyMissing)
        assertEquals("default", r.modeId)
        assertEquals(listOf("default" to "Default", "plan" to "Plan"), r.modes)
        // 和 Codex 的会话页同一套行：用户消息 → 折叠的过程 → 最后的回复
        val rows = CxRows.build(r.turns, emptyList(), emptySet(), null, emptySet())
        assertTrue(rows.any { it is CxRow.Process && it.turnId == "t1" && !it.open && it.steps == 1 })
        assertEquals("过了", (rows.filterIsInstance<CxRow.Agent>().first()).item.text)

        val empty = AgyLogic.parseOpen(JSONObject("""{"thread":{"id":"s2","cwd":"E:\\w"},"turns":[],"historyMissing":true}"""))
        assertTrue(empty.historyMissing)
        assertEquals("这段对话的历史只能在电脑上看，可以直接接着聊", AgyLogic.HISTORY_MISSING)
    }

    @Test fun approvalButtonsNeverOfferAlways() {
        val base = CxApproval("ap1", "s1", "t1", "command", "rm -rf build", "E:\\w", "", emptyList(), 0L)
        assertEquals(listOf("accept", "acceptForSession", "decline"), AgyLogic.approvalButtons(base).map { it.decision })   // Codex
        val agy = base.copy(allowSession = false)
        assertEquals(listOf("允许一次" to "accept", "拒绝" to "decline"), AgyLogic.approvalButtons(agy).map { it.label to it.decision })
        assertEquals(listOf("decline"), AgyLogic.approvalButtons(agy.copy(canAccept = false)).map { it.decision })
        assertEquals("要让 Antigravity 执行这个操作吗？", AgyLogic.approvalTitle(agy.copy(kind = "permissions"), "Antigravity"))
        assertEquals("要给 Codex 额外权限吗？", AgyLogic.approvalTitle(base.copy(kind = "permissions"), "Codex"))
    }

    @Test fun approvalEventFromAgyBridgeIsParsed() {
        val st = CodexState()
        st.applyEvents(listOf(CxEvent(1, 0, "approval.request", "s1", "t1", JSONObject(
            """{"requestId":"ap_x","kind":"command","command":"rm -rf build","allowSession":false,"canAccept":true,"options":[{"optionId":"o","kind":"allow_once"}]}"""))), 1000L)
        val a = st.approvals.single()
        assertFalse(a.allowSession); assertTrue(a.canAccept)
        // 存缓存再读回来字段不丢（待批准不跨进程保留，这里只测 JSON 往返）
        val back = CxParse.approval(CxParse.approvalJson(a), "s1", "t1", 1000L)!!
        assertFalse(back.allowSession)
        // 老格式（Codex 桥）没有这两个字段 → 默认都 true
        assertTrue(CxParse.approval(JSONObject("""{"requestId":"r","kind":"command"}"""), "", "", 0L)!!.allowSession)
    }

    @Test fun agyStreamEventsUseCodexState() {
        val st = CodexState()
        st.setThreads(listOf(th("s1", "E:\\work\\app", 1)), null, false, 0L)
        st.setTurns("s1", emptyList(), null, false, 0L)
        val ev = { seq: Long, type: String, d: String -> CxEvent(seq, 0, type, "s1", "abc-1", JSONObject(d)) }
        st.applyEvents(listOf(
            ev(1, "turn.started", """{"status":"inProgress"}"""),
            ev(2, "item.completed", """{"item":{"id":"abc-1-u","kind":"user","text":"你好"}}"""),
            ev(3, "item.started", """{"item":{"id":"abc-1-1","kind":"agent","text":"","status":"inProgress"}}"""),
            ev(4, "item.delta", """{"itemId":"abc-1-1","kind":"agent","text":"你好！"}"""),
            ev(5, "item.started", """{"item":{"id":"tc-1","kind":"command","command":"npm test","status":"inProgress","output":""}}"""),
            ev(6, "turn.completed", """{"status":"completed"}""")), 5000L)
        val t = st.turnsOf("s1")!!.turns.single()
        assertEquals("completed", t.status)
        assertEquals(listOf("user", "agent", "command"), t.items.map { it.kind })
        assertEquals("你好！", t.items[1].text)
        assertEquals("completed", t.items[2].status)
        assertFalse(st.thread("s1")!!.isRunning)
    }

    // ---------- 网络层（固定向量由 Node 按 pc/phone-sync.js 的 agy 标签算出） ----------
    private val secret = "HarkTabsTestVectorSecret_0123456789abcdefXYZ"
    private val nonce = "nonce_ABCDEFGHIJKLMNOP"
    private val pcEnv = """{"app":"HarkTabs","kind":"agy","v":1,"alg":"A256GCM","iv":"AAECAwQFBgcICQoL","ct":"+TmDM6jkt+fN3gU63QlD1jxSa82YMWjnKAxEgudpIXg5X1Mm5nI/qbghF0Wpuqwi1pBg6qfFZjzkP8yyoKPs+/re4nXFxGVSOHXA7Z0s44/0oyVrGTwTmDhLvuFp1aUiK7kp0VHUq/yA/BWi2uC2pvdCYyqg7m91O2EaLYDo3x6wug5xzv87A5gOivEjY47tJGRs1NmDjVnfbg=="}"""
    private val phoneEnv = """{"app":"HarkTabs","kind":"agy","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"exdLVeOvR8+JKk4Atk8B/tHor9iGQn1KGBUojMZQs8IhPA32QA50zy0itkblWVOsxO3XhzaK2+GzobtmyeuLz6w="}"""
    private fun hexToBytes(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test fun wireMatchesNode() {
        val plain = CodexWire.rpcPlain("session.cancel", """{"sessionId":"s1"}""")
        assertEquals(phoneEnv, AgyWire.sealBody(secret, plain, hexToBytes("0c0d0e0f1011121314151617")))
        assertEquals("1700000000.$nonce.3dcd857b79fa6665d08d30058c28e03bc8cb889eec7343ed14d9d4cdaf96c1d8",
            SyncCrypto.agyAuthHeader(secret, "GET", AgyWire.eventsPath(5, 10), ByteArray(0), 1700000000L, nonce))
        assertEquals("1700000000.$nonce.ed3d9a89ab585d644a509b3f9e8f5680b5e93fba0fe1b090ad08bdadb12947db",
            SyncCrypto.agyAuthHeader(secret, "POST", AgyWire.RPC_PATH, phoneEnv.toByteArray(Charsets.UTF_8), 1700000000L, nonce))
        assertTrue(SyncCrypto.agyAuthHeader(secret, "GET", "/x", ByteArray(0), 1L, nonce) != SyncCrypto.codexAuthHeader(secret, "GET", "/x", ByteArray(0), 1L, nonce))
        val reply = AgyWire.openReply(secret, pcEnv, nonce)
        assertTrue(reply.contains("修登录"))
        try { AgyWire.openReply(secret, pcEnv, "another_nonce_123456"); fail("nonce") } catch (_: Exception) {}
        try { AgyWire.openReply(secret, pcEnv.replace("\"agy\"", "\"codex\""), nonce); fail("kind") } catch (_: Exception) {}
        try { CodexWire.openReply(secret, pcEnv.replace("\"agy\"", "\"codex\""), nonce); fail("codex 密钥不通用") } catch (_: Exception) {}
        try { AgyWire.openReply(secret, phoneEnv, nonce); fail("direction") } catch (_: Exception) {}
        assertEquals("disabled", AgyWire.httpError(403).code)
        assertTrue(AgyWire.httpError(403).message!!.contains("Antigravity"))
    }
}
