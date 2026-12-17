package com.smile.harktabs

import android.content.Context

/** 发给电脑的一张图片（base64，不带 data: 前缀） */
data class CxImage(val mimeType: String, val data: String)

/**
 * 会话页（CodexThreadActivity）用到的远控后端：Codex（CodexHub）、Antigravity（AgyHub）或 ZCode（ZcodeHub）。
 * 两边电脑桥发来的事件格式一样（turn.* / item.* / approval.* / thread.updated），本地状态都用 CodexState，
 * 所以会话页、折叠步骤、审批卡片、主题和缩放都是同一套代码。
 */
interface CxRemote {
    val brand: String
    /** "codex" / "agy" / "zcode" */
    val kind: String
    /** Antigravity / ZCode 这类「轻量」后端（LiteHub）：没有分组管理 / 归档 / 分叉，「⋯」只有新会话 / 停止，模型走 config.set */
    val isLite: Boolean get() = kind != "codex"
    /** 输入框能不能带图片（只有 Antigravity） */
    val supportsImages: Boolean
    val state: CodexState
    val blocked: CodexWire.CodexError?
    var mode: String
    var lastThread: String?
    fun addListener(l: CodexHub.Listener)
    fun removeListener(l: CodexHub.Listener)
    fun pageVisible(c: Context, threadId: String?)
    fun pageHidden(threadId: String?)
    fun ensureThreadSlot(threadId: String)
    fun loadTurns(threadId: String, older: Boolean, done: (CodexWire.CodexError?) -> Unit)
    fun send(threadId: String?, cwd: String?, text: String, images: List<CxImage>, mode: String, opts: CxSendOpts, done: (String?, CodexWire.CodexError?) -> Unit)
    fun interrupt(threadId: String, done: (CodexWire.CodexError?) -> Unit)
    fun answer(a: CxApproval, decision: String, done: (CodexWire.CodexError?) -> Unit)
    fun loadThreads(append: Boolean, done: (CodexWire.CodexError?) -> Unit)
    fun rememberCwd(cwd: String)
    fun flush()
    /** 打开会话时没能取回历史（只有 Antigravity 会这样） */
    fun historyMissing(threadId: String): Boolean = false

    companion object {
        fun of(kind: String?): CxRemote = when (kind) { "agy" -> AgyHub; "zcode" -> ZcodeHub; else -> CodexRemote }
        /** 轻量后端（Antigravity / ZCode）；不是的话给 null */
        fun lite(kind: String?): LiteHub? = of(kind) as? LiteHub
    }
}

/** Codex：直接转给 CodexHub / CodexStore（Codex 不收图片） */
object CodexRemote : CxRemote {
    override val brand = "Codex"
    override val kind = "codex"
    override val supportsImages = false
    override val state: CodexState get() = CodexStore.state
    override val blocked: CodexWire.CodexError? get() = CodexHub.blocked
    override var mode: String
        get() = CodexStore.mode
        set(v) { CodexStore.mode = v }
    override var lastThread: String?
        get() = CodexStore.lastThread
        set(v) { CodexStore.lastThread = v }
    override fun addListener(l: CodexHub.Listener) = CodexHub.addListener(l)
    override fun removeListener(l: CodexHub.Listener) = CodexHub.removeListener(l)
    override fun pageVisible(c: Context, threadId: String?) = CodexHub.pageVisible(c, threadId)
    override fun pageHidden(threadId: String?) = CodexHub.pageHidden(threadId)
    override fun ensureThreadSlot(threadId: String) = CodexHub.ensureThreadSlot(threadId)
    override fun loadTurns(threadId: String, older: Boolean, done: (CodexWire.CodexError?) -> Unit) = CodexHub.loadTurns(threadId, older, done)
    override fun send(threadId: String?, cwd: String?, text: String, images: List<CxImage>, mode: String, opts: CxSendOpts, done: (String?, CodexWire.CodexError?) -> Unit) =
        CodexHub.send(threadId, cwd, opts.projectId, opts.model, opts.effort, text, mode, done)
    override fun interrupt(threadId: String, done: (CodexWire.CodexError?) -> Unit) = CodexHub.interrupt(threadId, done)
    override fun answer(a: CxApproval, decision: String, done: (CodexWire.CodexError?) -> Unit) = CodexHub.answer(a, decision, done)
    override fun loadThreads(append: Boolean, done: (CodexWire.CodexError?) -> Unit) = CodexHub.loadThreads(append, done)
    override fun rememberCwd(cwd: String) = CodexStore.rememberCwd(cwd)
    override fun flush() = CodexStore.flush()
}
