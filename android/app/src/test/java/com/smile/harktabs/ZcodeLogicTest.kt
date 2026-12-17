package com.smile.harktabs

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** ZCode / Antigravity 按桌面版分组（置顶 / 项目 / 最近 / 已归档）、新会话的位置选项、ZCode 网络层测试向量 */
class ZcodeLogicTest {
    private fun th(id: String, up: Long, project: String? = null, pinned: Boolean = false, archived: Boolean = false, cwd: String = "E:\\work\\app") =
        CxThread(id, "会话 $id", "", cwd, "zcode", up, "idle", false,
            section = if (pinned) CxSection(AgyLogic.PINNED_SECTION, "置顶") else null, archived = archived, project = project)

    private val projects = listOf(CxProject("pj-app", "App", listOf("E:\\work\\app")), CxProject("pj-site", "", listOf("D:\\proj\\site")),
        CxProject("pj-empty", "空项目", emptyList()))

    @Test fun groupsLikeDesktop() {
        val list = listOf(th("a", 100, "pj-app"), th("b", 300, "pj-app"), th("c", 200, "pj-site"), th("d", 50), th("e", 400, "pj-gone"),
            th("p", 10, "pj-app", pinned = true), th("x", 500, "pj-app", archived = true))
        val rows = AgyLogic.groupRows(list, projects, emptySet(), emptySet(), "c", setOf("a"))
        val heads = rows.filterIsInstance<CxListRow.Head>()
        assertEquals(listOf("置顶", "App", "site", "空项目", "最近", "已归档"), heads.map { it.title })
        assertEquals(listOf(7, 1, 1, 1, 6, 2), heads.map { it.kind })
        assertEquals("E:\\work\\app", heads[1].sub)
        assertEquals(listOf(1, 2, 1, 0, 2, 1), heads.map { it.count })
        // 已归档默认折叠：里面的会话不显示
        assertTrue(heads.last().collapsed)
        val items = rows.filterIsInstance<CxListRow.Item>()
        assertEquals(listOf("p", "b", "a", "c", "e", "d"), items.map { it.t.id })
        assertEquals("p:pj-app", items[1].group)
        assertEquals("项目列表里没有的项目 → 最近", AgyLogic.RECENT, items.first { it.t.id == "e" }.group)
        assertTrue(items.first { it.t.id == "c" }.selected); assertTrue(items.first { it.t.id == "a" }.pending)
        assertTrue(rows.any { it is CxListRow.Note && it.group == "p:pj-empty" })
        // 展开已归档
        val open = AgyLogic.groupRows(list, projects, setOf(CxGroups.ARCHIVED), emptySet(), null, emptySet())
        assertEquals("x", open.filterIsInstance<CxListRow.Item>().last().t.id)
        // 折叠一个项目
        val col = AgyLogic.groupRows(list, projects, setOf("p:pj-app"), emptySet(), null, emptySet())
        assertFalse(col.filterIsInstance<CxListRow.Item>().any { it.group == "p:pj-app" })
    }

    @Test fun noProjectsMeansAllRecent() {
        val list = listOf(th("a", 100, "pj-app"), th("b", 300), th("x", 500, archived = true))
        val rows = AgyLogic.groupRows(list, null, emptySet(), emptySet(), null, emptySet())
        assertEquals(listOf("最近", "已归档"), rows.filterIsInstance<CxListRow.Head>().map { it.title })
        assertEquals(listOf("b", "a"), rows.filterIsInstance<CxListRow.Item>().map { it.t.id })
        // 没有置顶 / 归档时和旧版一样只有「最近」，空了也不加提示
        assertEquals(listOf("最近"), AgyLogic.groupRows(emptyList(), null, emptySet(), emptySet(), null, emptySet()).map { (it as CxListRow.Head).title })
        assertTrue(AgyLogic.groupRows(emptyList(), projects, emptySet(), emptySet(), null, emptySet()).any { it is CxListRow.Note && it.group == AgyLogic.RECENT })
    }

    @Test fun projectPreviewAndShowAll() {
        val many = (1..8).map { th("t$it", it.toLong(), "pj-app") }
        var rows = AgyLogic.groupRows(many, projects, emptySet(), emptySet(), null, emptySet())
        assertEquals(CxGroups.PREVIEW, rows.count { it is CxListRow.Item })
        assertEquals(3, (rows.first { it is CxListRow.More } as CxListRow.More).hidden)
        rows = AgyLogic.groupRows(many, projects, emptySet(), setOf("p:pj-app"), null, emptySet())
        assertEquals(8, rows.count { it is CxListRow.Item })
    }

    @Test fun newSessionChoices() {
        assertEquals(listOf(Triple<String?, String, String>("pj-app", "App", "E:\\work\\app"), Triple<String?, String, String>("pj-site", "site", "D:\\proj\\site")),
            AgyLogic.newChoices(projects))
        assertTrue(AgyLogic.newChoices(null).isEmpty())
    }

    @Test fun sessionsListWithProjects() {
        val o = JSONObject("""{"threads":[{"id":"z1","name":"修登录","cwd":"E:\\work\\app","updatedAt":1763287200,"project":"pj-app","section":{"id":"zcode:pinned","name":"置顶"},"archived":false},
            {"id":"z4","name":"杂事","cwd":"C:\\Users\\me","updatedAt":1763280000,"project":null,"archived":true}],
            "projects":[{"id":"pj-app","name":"App","roots":["E:\\work\\app"]}],"projectsSource":"desktop","nextCursor":null}""")
        val ps = CxParse.projects(o)!!
        assertEquals(listOf("pj-app"), ps.map { it.id })
        val t = (0 until 2).map { CxParse.thread(o.getJSONArray("threads").getJSONObject(it))!! }
        assertEquals("pj-app", t[0].project); assertEquals(AgyLogic.PINNED_SECTION, t[0].section?.id); assertNull(t[1].project); assertTrue(t[1].archived)
        assertNull(CxParse.projects(JSONObject("""{"threads":[],"projects":[],"projectsSource":"none"}""")))
    }

    @Test fun zcodeConfigsIncludingMode() {
        val o = JSONObject("""{"thread":{"id":"z1","cwd":"E:\\w"},"turns":[],"configOptions":[
            {"id":"model","name":"模型","category":"model","currentValue":"zai/glm-4.6","options":[{"value":"zai/glm-4.6","name":"GLM-4.6（Z.ai）"},{"value":"zai/glm-4.5-air","name":"GLM-4.5-Air（Z.ai）"}]},
            {"id":"thought_level","name":"思考强度","category":"thought_level","currentValue":"high","options":[{"value":"low","name":"低"},{"value":"high","name":"高"}]},
            {"id":"mode","name":"模式","category":"mode","currentValue":"build","options":[{"value":"build","name":"构建（改动前先问）"},{"value":"plan","name":"计划"}]}]}""")
        val r = AgyLogic.parseOpen(o)
        assertEquals(listOf("model", "thought_level", "mode"), AgyLogic.sortConfigs(r.configs).map { it.id })
        assertEquals("GLM-4.6（Z.ai） · 高", AgyLogic.configChip(r.configs, null))
        assertEquals("计划", AgyLogic.withValue(r.configs, "mode", "plan").first { it.id == "mode" }.currentName)
    }

    @Test fun zcodeApprovalOnlyOnceOrDeny() {
        val a = CxApproval("ap_1", "z1", "t1", "command", "rm -rf build", "E:\\w", "", emptyList(), 0L, allowSession = false, canAccept = true)
        assertEquals(listOf("accept", "decline"), AgyLogic.approvalButtons(a).map { it.decision })
        assertEquals(listOf("允许一次", "拒绝"), AgyLogic.approvalButtons(a).map { it.label })
        assertEquals("要让 ZCode 执行这个操作吗？", AgyLogic.approvalTitle(a.copy(kind = "permissions"), "ZCode"))
    }

    // ---------- 网络层（固定向量由 Node 按 pc/phone-sync.js 的 zcode 标签算出） ----------
    private val secret = "HarkTabsTestVectorSecret_0123456789abcdefXYZ"
    private val nonce = "nonce_ABCDEFGHIJKLMNOP"
    private val pcEnv = """{"app":"HarkTabs","kind":"zcode","v":1,"alg":"A256GCM","iv":"AAECAwQFBgcICQoL","ct":"RT8EbUkDWFYiDvf+9TFbuMzDjsmcPoq/7SP8QWdR6/4Jsk0rZNRAt0Zu0B3F0MErggyQ1IJkFOnv00igfe1z1MFAx3V1IpCl4KqvB/JpVcIg7qN/HnFbPEaSyJxFWEx67h1dLrjGMhP8DvjZQ0ILt0lV"}"""
    private val phoneEnv = """{"app":"HarkTabs","kind":"zcode","v":1,"alg":"A256GCM","iv":"DA0ODxAREhMUFRYX","ct":"u6RH7afnvkOnGN1o0mZixDi5AYv+Jq8JGeuAsYGKEygUWa14ihc+rlH7rlGWJigUqMAcyhXWw65kLQc5cv9Dfdg="}"""
    private fun hexToBytes(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    @Test fun wireMatchesNode() {
        val plain = CodexWire.rpcPlain("session.cancel", """{"sessionId":"z1"}""")
        assertEquals(phoneEnv, ZcodeWire.sealBody(secret, plain, hexToBytes("0c0d0e0f1011121314151617")))
        assertEquals("1700000000.$nonce.b73f5c20451e760721881a5d9eddf4a81e89b8ca0d6b71167aeb27c02d22099a",
            SyncCrypto.zcodeAuthHeader(secret, "GET", ZcodeWire.eventsPath(5, 10), ByteArray(0), 1700000000L, nonce))
        assertEquals("1700000000.$nonce.9894d7ad8eed94fc8db35e318e3092d0956dec385c1bafb4c02672cb8e2d3765",
            SyncCrypto.zcodeAuthHeader(secret, "POST", ZcodeWire.RPC_PATH, phoneEnv.toByteArray(Charsets.UTF_8), 1700000000L, nonce))
        assertTrue(SyncCrypto.zcodeAuthHeader(secret, "GET", "/x", ByteArray(0), 1L, nonce) != SyncCrypto.agyAuthHeader(secret, "GET", "/x", ByteArray(0), 1L, nonce))
        assertTrue(ZcodeWire.openReply(secret, pcEnv, nonce).contains("修登录"))
        try { ZcodeWire.openReply(secret, pcEnv, "another_nonce_123456"); fail("nonce") } catch (_: Exception) {}
        try { AgyWire.openReply(secret, pcEnv.replace("\"zcode\"", "\"agy\""), nonce); fail("agy 密钥不通用") } catch (_: Exception) {}
        try { ZcodeWire.openReply(secret, pcEnv.replace("\"zcode\"", "\"agy\""), nonce); fail("kind") } catch (_: Exception) {}
        try { ZcodeWire.openReply(secret, phoneEnv, nonce); fail("direction") } catch (_: Exception) {}
        assertEquals("disabled", ZcodeWire.httpError(403).code)
        assertTrue(ZcodeWire.httpError(403).message!!.contains("ZCode"))
        assertTrue(ZcodeWire.httpError(404).message!!.contains("ZCode"))
    }
}
