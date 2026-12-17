'use strict';
// 本地 agent 页用的 Markdown 渲染（不依赖任何外部库）。
// 规则：所有原文先转义再包标签，绝不把原文当 HTML 插进页面；链接只放行 http / https / mailto。
// 支持：标题、段落、粗体 / 斜体 / 删除线、行内代码、链接、文件引用、列表（含嵌套、任务框）、引用、表格、分隔线、
//       代码块（语言标签、复制按钮、轻量高亮、diff 着色）。流式输出时没闭合的代码块按「到结尾」处理。
(function (root) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const safeUrl = u => /^(https?:\/\/|mailto:)/i.test(u) ? u : '';
  const baseName = p => String(p || '').replace(/[#:]L?\d+(?:[-:]\d+)?$/, '').split(/[\\/]/).filter(Boolean).pop() || p;

  // ---------- 行内 ----------
  // 粗体 / 斜体 / 删除线：在已转义的文字上做，只包标签
  function emph(h) {
    return h
      .replace(/\*\*\*(?=\S)([^*\n]*?\S)\*\*\*/g, '<b><i>$1</i></b>')
      .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^\w])__(?=\S)([^_\n]*?\S)__(?!\w)/g, '$1<b>$2</b>')
      .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, '$1<i>$2</i>')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '$1<i>$2</i>')
      .replace(/~~(?=\S)([^~\n]*?\S)~~/g, '<s>$1</s>');
  }
  // 图片 ![说明](路径)：页面不能直接加载本地文件，先画成占位，sessions.html 再按 data-img 去电脑上读出来换成图
  const INLINE_RE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|(!?)\[([^\]\n]*)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"\n]*")?\)|(https?:\/\/[^\s<>()\]]*[^\s<>().,;:!?'"\]）。，；：！？])/g;
  function inline(text) {
    const s = String(text ?? '');
    let out = '', last = 0, m;
    INLINE_RE.lastIndex = 0;
    while ((m = INLINE_RE.exec(s))) {
      out += emph(esc(s.slice(last, m.index)));
      if (m[1]) out += `<code>${esc(m[2].replace(/^ (.*) $/, '$1'))}</code>`;
      else if (m[3] === '!') out += `<span class="mdimg" data-img="${esc(m[5])}" title="${esc(m[5])}">${esc(m[4] || baseName(m[5]))}</span>`;
      else if (m[5] !== undefined && m[4]) {
        const url = safeUrl(m[5]);
        if (url) out += `<a href="${esc(url)}" title="${esc(url)}">${emph(esc(m[4]))}</a>`;
        else out += `<span class="fref" title="${esc(m[5])}" data-path="${esc(m[5])}">${esc(m[4] === m[5] ? baseName(m[5]) : m[4])}</span>`; // 文件引用：只显示名字，悬停看完整路径
      } else if (m[5] !== undefined) out += emph(esc(m[0]));
      else out += `<a href="${esc(m[6])}" title="${esc(m[6])}">${esc(m[6])}</a>`;
      last = INLINE_RE.lastIndex;
    }
    return out + emph(esc(s.slice(last)));
  }

  // ---------- 代码高亮（轻量，够看就行） ----------
  const KW = new Set(('abstract as async await break case catch class const continue def default del do elif else enum except export extends false final finally for from fun func function go if impl import in interface is lambda let match module mut new nil none not null object of or and override package pass private protected pub public raise return self static struct super switch this throw throws true try type typeof val var void when where while with yield None True False echo fi then esac done local readonly').split(' '));
  const LANG_ALIAS = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash', ps: 'powershell', ps1: 'powershell', kt: 'kotlin', yml: 'yaml', md: 'markdown', patch: 'diff', console: 'bash', cmd: 'bat' };
  const HASH_COMMENT = new Set(['python', 'bash', 'yaml', 'toml', 'ruby', 'powershell', 'perl', 'r', 'dockerfile', 'makefile', 'ini']);
  function highlight(code, lang) {
    const hash = HASH_COMMENT.has(lang);
    const re = hash
      ? /(#[^\n]*)|("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|(\b\d[\d_]*(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|(\b\d[\d_]*(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g;
    let out = '', last = 0, m;
    while ((m = re.exec(code))) {
      out += esc(code.slice(last, m.index));
      if (m[1]) out += `<span class="tk-c">${esc(m[1])}</span>`;
      else if (m[2]) out += `<span class="tk-s">${esc(m[2])}</span>`;
      else if (m[3]) out += `<span class="tk-n">${esc(m[3])}</span>`;
      else out += KW.has(m[4]) ? `<span class="tk-k">${esc(m[4])}</span>` : esc(m[4]);
      last = re.lastIndex;
    }
    return out + esc(code.slice(last));
  }
  const looksDiff = code => /^(diff --git |--- |\+\+\+ |@@ )/m.test(code) && /^[+-]/m.test(code);
  function codeBlock(code, rawLang) {
    const l = String(rawLang || '').toLowerCase();
    const lang = LANG_ALIAS[l] || l;
    const isDiff = lang === 'diff' || (!lang && looksDiff(code));
    let body;
    if (isDiff) body = code.split('\n').map(line => {
      const c = /^(\+\+\+|---)/.test(line) ? 'd-h' : line[0] === '+' ? 'd-add' : line[0] === '-' ? 'd-del' : /^@@/.test(line) ? 'd-hunk' : /^diff /.test(line) ? 'd-h' : '';
      return `<span class="dl ${c}">${esc(line) || ' '}</span>`;
    }).join('');
    else body = code.length > 60000 ? esc(code) : highlight(code, lang);
    const label = isDiff ? 'diff' : (rawLang || '代码');
    return `<div class="cb"><div class="cb-h"><span>${esc(label)}</span><button class="cb-copy" type="button" title="复制">复制</button></div><pre${isDiff ? ' class="diff"' : ''}><code>${body}</code></pre></div>`;
  }

  // ---------- 块 ----------
  const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
  const HEAD = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const QUOTE = /^ {0,3}>\s?/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const TSEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  const indentOf = s => { let n = 0; for (const c of s) { if (c === ' ') n++; else if (c === '\t') n += 4; else break; } return n; };
  const cells = line => { let s = line.trim(); if (s.startsWith('|')) s = s.slice(1); if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1); return s.split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|')); };
  const startsBlock = (line, next) => FENCE.test(line) || HEAD.test(line) || HR.test(line) || QUOTE.test(line) || ITEM.test(line) || (line.includes('|') && next !== undefined && TSEP.test(next));

  function blocks(lines) {
    let h = '', i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      let m;
      if ((m = FENCE.exec(line))) {
        const mark = m[1], body = [];
        i++;
        while (i < lines.length && !(lines[i].trim().startsWith(mark[0].repeat(mark.length)) && /^ {0,3}(`{3,}|~{3,})\s*$/.test(lines[i]))) body.push(lines[i++]);
        i++; // 跳过收尾的 ```（流式时可能还没有）
        const ind = indentOf(line);
        h += codeBlock(body.map(l => l.slice(Math.min(ind, indentOf(l)))).join('\n'), m[2]);
        continue;
      }
      if ((m = HEAD.exec(line))) { const n = m[1].length; h += `<h${n}>${inline(m[2])}</h${n}>`; i++; continue; }
      if (HR.test(line)) { h += '<hr>'; i++; continue; }
      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) body.push(lines[i++].replace(QUOTE, ''));
        h += `<blockquote>${blocks(body)}</blockquote>`;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && TSEP.test(lines[i + 1])) {
        const head = cells(line), al = cells(lines[i + 1]).map(c => /^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : '');
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
        const td = (tag, c, k) => `<${tag}${al[k] ? ` style="text-align:${al[k]}"` : ''}>${inline(c)}</${tag}>`;
        h += `<div class="tbl"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
        continue;
      }
      if (ITEM.test(line)) { const r = list(lines, i); h += r.html; i = r.next; continue; }
      // 段落：到空行或下一个块为止；单个换行保留成换行
      const para = [];
      while (i < lines.length && lines[i].trim() && !(para.length && startsBlock(lines[i], lines[i + 1]))) para.push(lines[i++].trim());
      h += `<p>${para.map(inline).join('<br>')}</p>`;
    }
    return h;
  }
  function list(lines, start) {
    const first = ITEM.exec(lines[start]), base = first[1].length, ordered = /\d/.test(first[2]);
    const items = [];
    let i = start;
    while (i < lines.length) {
      const m = ITEM.exec(lines[i]);
      if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered) break;
      const body = [m[3]], contentIndent = base + m[2].length + 1;
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) { // 空行之后还缩进着才算同一项
          const nx = lines[i + 1];
          if (nx !== undefined && nx.trim() && indentOf(nx) > base) { body.push(''); i++; continue; }
          const nm = nx !== undefined && ITEM.exec(nx);
          if (nm && nm[1].length === base) i++; // 项之间隔空行：仍是同一个列表
          break;
        }
        const ind = indentOf(l), im = ITEM.exec(l);
        if (ind > base) { body.push(l.slice(Math.min(ind, contentIndent))); i++; continue; }
        if (im || startsBlock(l, lines[i + 1])) break;
        body.push(l.trim()); i++; // 懒续行
      }
      items.push({ body, num: parseInt(m[2], 10) });
    }
    const li = it => {
      let first = it.body[0], task = '';
      const tm = /^\[([ xX])\]\s+(.*)$/.exec(first);
      if (tm) { task = `<span class="task${tm[1] === ' ' ? '' : ' done'}">${tm[1] === ' ' ? '' : '✓'}</span>`; first = tm[2]; }
      const rest = it.body.slice(1);
      // 第一段直接放行内，避免列表项被 <p> 撑开
      let lead = [first], k = 0;
      while (k < rest.length && rest[k].trim() && !startsBlock(rest[k], rest[k + 1])) lead.push(rest[k++].trim());
      return `<li${task ? ' class="has-task"' : ''}>${task}${lead.map(inline).join('<br>')}${blocks(rest.slice(k))}</li>`;
    };
    const startAt = ordered && items[0].num !== 1 ? ` start="${items[0].num}"` : '';
    return { html: ordered ? `<ol${startAt}>${items.map(li).join('')}</ol>` : `<ul>${items.map(li).join('')}</ul>`, next: i };
  }
  function render(text) { return blocks(String(text ?? '').replace(/\r\n?/g, '\n').split('\n')); }

  const api = { render, inline, esc, highlight };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MD = api;
})(typeof window !== 'undefined' ? window : globalThis);
