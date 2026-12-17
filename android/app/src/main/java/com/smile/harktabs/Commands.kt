package com.smile.harktabs

import org.json.JSONObject

/**
 * 账号「指令」：和电脑版右键「指令」一样，把预设的转接 Prompt 发到这个账号当前打开的 Hark 对话。
 * 文字与电脑版 pc/main.js 的 COMMAND_PROMPTS 保持一致；输入框查找 / 填写 / 发送用电脑版 pc/pc-link.js 的 composerPage 同一段脚本。
 */
object Commands {
    class Prompt(val key: String, val title: String, val confirm: String, val text: String)

    val TASK = Prompt("task", "任务转接Prompt", "", """【任务转接】请把你最近在做、还没完成的任务整理成一份简洁的「转接 Prompt」，我会交给另一个有额度的 Hark 账号继续做。不用覆盖所有窗口或全部在途工作，也不用让对方完全像你。

只整理，不要继续做任务，也不要改动任何项目或文件。把转接 Prompt 放在一个代码块里输出，方便我整段复制。内容包括：
- 任务目标和用户需求
- 已完成的
- 进行中 / 卡住的（卡在哪里）
- 下一步
- 关键文件、链接、仓库和分支（不写密码、密钥或验证码）
- 用户定的规矩和偏好
拿不准的地方标「待确认」，不要编造。尽量简短。""")

    val HANDOFF = Prompt("handoff", "账号转接Prompt", """它会让这个账号逐个查看所有未归档项目和主对话，把全部在途工作整理成一份转接 Prompt（只整理，不改动项目）。

会发到这个账号当前打开的对话里（建议先切到主对话），并消耗这个账号的额度。""", """【账号转接】请把这个账号的全部在途工作整理成一份「转接 Prompt」，我会把它交给另一个全新的 Hark 账号，让新账号接手后就像你本人在继续工作。

请这样做：
1. 用 projects 工具列出我所有未归档的项目，逐个查看项目说明（project skill）、重要文件和最近的对话，弄清每个项目还在进行的事情；主对话里还没做完的事情也算一项。
2. 这一步只整理：不要修改、归档或新建任何项目，也不要开始新任务。
3. 最后把完整的转接 Prompt 放在一个代码块里输出，方便我整段复制。内容包括：
   - 总体说明：这是从旧账号转来的工作，接手后沿用原来的项目名称、分工和工作方式；我的称呼、语言和长期偏好。
   - 项目清单：每个项目的名称（与原来完全一致）、目标和范围、完整的项目说明（可直接作为新项目的 project skill）、规则和约定、用到的文件、仓库、网站和账号（只写名称和位置，不写密码、密钥或验证码）。
   - 每个项目的当前进度：已完成、进行中、下一步、在等谁或等什么、未决问题。
   - 定时任务和提醒：名称、时间和内容，供新账号重新建立。
   - 主对话中未完成的事项。
   - 接手步骤：新账号先按清单逐个创建同名项目并写入项目说明，再重建定时任务，最后回复一份核对清单给我确认。
4. 拿不准的信息在 Prompt 里标「待确认」，不要编造。""")

    val ALL = listOf(TASK, HANDOFF)

    /** 电脑版 composerPage(op, data) 原样搬过来；op：state / fill / send-target / click-send */
    private val COMPOSER = """function composerPage(op, data) {
  const visible = el => !!el && !el.hidden && getComputedStyle(el).visibility !== 'hidden' && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const all = s => [...document.querySelectorAll(s)].filter(visible);
  const label = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  let editors = all('textarea[data-testid="chat-input"]');
  if (!editors.length) editors = all('[contenteditable="true"][role="textbox"],textarea[placeholder]');
  editors = editors.filter(el => !el.closest('[role="dialog"]') && !/search|搜索/i.test(el.getAttribute('placeholder') || ''));
  const el = editors.length === 1 ? editors[0] : null;
  const draft = el ? (el.tagName === 'TEXTAREA' ? el.value : (el.innerText || el.textContent || '')) : '';
  if (op === 'state') return { found: !!el, empty: !norm(draft), matching: !!el && norm(draft) === norm(data.message) };
  if (op === 'fill') {
    if (!el) return false;
    if (norm(draft) === norm(data.message)) return true;
    if (norm(draft)) return 'busy';
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, data.message);
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      document.execCommand('insertText', false, data.message);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: data.message }));
    }
    return true;
  }
  let send = all('[data-testid="send-button"],[data-testid="composer-send"]').find(e => /^(?:send|send message|send prompt|发送|发送消息)${'$'}/i.test(label(e)))
    || all('button,[role="button"]').find(e => /^(?:send|send message|send prompt|发送|发送消息)${'$'}/i.test(label(e)));
  if (send && /dictat|听写|录音/i.test(label(send))) send = null;
  const usable = send && !send.disabled && send.getAttribute('aria-disabled') !== 'true' && !send.closest('[inert]');
  if (op === 'send-target') { if (!usable) return null; const r = send.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }
  if (op === 'click-send') { if (!usable) return false; send.click(); return true; }
  return false;
}"""

    fun js(op: String, message: String = ""): String =
        "(" + COMPOSER + ")(" + JSONObject.quote(op) + ", {\"message\": " + JSONObject.quote(message) + "})"
}
