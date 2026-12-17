package com.smile.harktabs

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** P1.2 桌面版项目（解析、存取、事件）；P1.3 选模型（解析、胶囊文字、换模型时的推理强度） */
class CodexProjectsModelsTest {
    @Test fun projectsFromThreadsList() {
        val o = JSONObject("""{"threads":[{"id":"t1","cwd":"E:\\work\\a","project":"p1"},{"id":"t2","cwd":"C:\\x","project":null}],
            "projects":[{"id":"p1","name":"HarkTabs","roots":["E:\\work\\a"]},{"id":"p2","name":"","roots":["E:\\work\\quant\\"]},{"name":"无 id"}],"projectsSource":"app-server"}""")
        val ps = CxParse.projects(o)!!
        assertEquals(listOf("p1", "p2"), ps.map { it.id })
        assertEquals("quant", ps[1].title)
        val list = (0 until 2).map { CxParse.thread(o.getJSONArray("threads").getJSONObject(it))!! }
        assertEquals("p1", list[0].project); assertNull(list[1].project)
        // 拿不到（source none）或老电脑版（没带 projects）→ null
        assertNull(CxParse.projects(JSONObject("""{"projects":[],"projectsSource":"none"}""")))
        assertNull(CxParse.projects(JSONObject("""{"threads":[]}""")))
    }

    @Test fun projectsSurviveCacheAndEvents() {
        val s = CodexState()
        s.setThreads(listOf(CxThread("t1", "a", "", "E:\\a", "vscode", 10, "idle", false, project = "p1")), null, false, 1L)
        s.projects = listOf(CxProject("p1", "A", listOf("E:\\a")))
        val n = CodexState().apply { loadJson(s.toJson()) }
        assertEquals(s.projects, n.projects)
        assertEquals("p1", n.thread("t1")!!.project)
        // 老电脑版的 thread.updated 不带 project：保留本地的；新版带 null：移出项目
        val e1 = CxParse.event(JSONObject("""{"seq":1,"type":"thread.updated","threadId":"t1","data":{"thread":{"id":"t1","name":"b","cwd":"E:\\a","updatedAt":20}}}"""))!!
        n.applyEvents(listOf(e1), 2L)
        assertEquals("p1", n.thread("t1")!!.project)
        val e2 = CxParse.event(JSONObject("""{"seq":2,"type":"thread.updated","threadId":"t1","data":{"thread":{"id":"t1","name":"b","cwd":"E:\\a","updatedAt":30,"section":null,"project":null}}}"""))!!
        n.applyEvents(listOf(e2), 3L)
        assertNull(n.thread("t1")!!.project)
        // 桌面版项目变了 → 让 Hub 重拉
        val e3 = CxParse.event(JSONObject("""{"seq":3,"type":"projects.changed","data":{}}"""))!!
        assertEquals(setOf("projects"), n.applyEvents(listOf(e3), 4L))
        // 没拉到过项目：存取后还是 null
        assertNull(CodexState().apply { loadJson(CodexState().toJson()) }.projects)
    }

    private val models = CxModels.parse(JSONObject("""{"models":[
        {"id":"gpt-5.5","model":"gpt-5.5","displayName":"GPT-5.5","isDefault":true,"defaultEffort":"medium","efforts":["low","medium","high","xhigh"]},
        {"id":"gpt-5.5-mini","model":"gpt-5.5-mini","displayName":"","isDefault":false,"defaultEffort":"low","efforts":["low","bogus"]},
        {"model":"无 id"}]}"""))

    @Test fun parseModels() {
        assertEquals(listOf("gpt-5.5", "gpt-5.5-mini"), models.map { it.id })
        assertEquals(listOf("low"), models[1].efforts)
        assertEquals("gpt-5.5-mini", models[1].title)
        assertEquals("gpt-5.5", CxModels.default(models)!!.id)
    }

    @Test fun chipText() {
        val t = CxThread("t", "", "", "E:\\a", "vscode", 1, "idle", false, model = "gpt-5.5-mini", effort = "low")
        assertEquals("gpt-5.5-mini · 低", CxModels.chip(t, CxPick(), models))                      // 会话当前的
        assertEquals("GPT-5.5 · 高", CxModels.chip(t, CxPick("gpt-5.5", "high"), models))          // 手机选的优先
        assertEquals("GPT-5.5 · 中", CxModels.chip(null, CxPick(), models))                        // 新会话：Codex 默认 + 它的默认强度
        assertEquals("默认模型", CxModels.chip(null, CxPick(), null))
        assertEquals("gpt-x", CxModels.chip(null, CxPick("gpt-x"), null))
    }

    @Test fun effortFollowsModel() {
        assertEquals("low", CxModels.fixEffort(models, "gpt-5.5-mini", "xhigh"))   // 新模型不支持 → 它的默认
        assertEquals("high", CxModels.fixEffort(models, "gpt-5.5", "high"))
        assertEquals("high", CxModels.fixEffort(models, "unknown", "high"))
        assertEquals("", CxModels.fixEffort(models, "gpt-5.5", ""))
    }
}
