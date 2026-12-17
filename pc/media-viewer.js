'use strict';
// 图片无级放缩查看器（滚轮以鼠标为中心缩放 0.5x–8x、双指捏合缩放、双击放大/还原、拖拽平移）
// 与文本/代码文件即时预览浮层。零外部依赖，供 sessions.html、preview.html 与 Hark 页面内图片查看复用。
(function (root) {
  const FILE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|py|js|mjs|cjs|ts|tsx|jsx|kt|kts|java|go|rs|c|cc|cpp|h|hpp|cs|json|ya?ml|toml|ini|cfg|conf|md|txt|log|sql|sh|ps1|bat|cmd|html?|css|scss|vue|svelte|xml|gradle|diff|patch)(?:#L\d+(?:[-:]L?\d+)?|:\d+(?::\d+)?)?$/i;

  function looksLikeFileToken(raw) {
    const s = String(raw || '').trim();
    if (!s || s.length > 240 || /[\r\n`$<>|;&]/.test(s)) return false;
    if (/^(https?|mailto|data|blob|javascript):/i.test(s)) return false;
    if (/\s/.test(s) && !/^[A-Za-z]:[\\/]/.test(s) && !/^file:\/\//i.test(s)) return false;
    return FILE_EXT_RE.test(s);
  }

  const CSS = `
.ht-mv-ov{position:fixed;inset:0;z-index:2147483646;background:rgba(8,10,16,.88);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);display:flex;flex-direction:column;color:#f3f4f8;font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;user-select:none;-webkit-user-select:none;touch-action:none}
.ht-mv-bar{display:flex;align-items:center;gap:8px;padding:10px 14px;background:rgba(14,17,26,.78);border-bottom:1px solid rgba(255,255,255,.1);z-index:2}
.ht-mv-ttl{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#eef0f6}
.ht-mv-sub{font-size:12px;color:rgba(235,238,248,.62);margin-left:6px;font-weight:400}
.ht-mv-btn{appearance:none;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#f3f4f8;border-radius:8px;padding:5px 11px;font:12.5px/1.2 inherit;cursor:pointer;white-space:nowrap}
.ht-mv-btn:hover{background:rgba(255,255,255,.16)}
.ht-mv-stage{flex:1;position:relative;overflow:hidden;display:flex;align-items:center;justify-content:center;cursor:grab;touch-action:none}
.ht-mv-stage.dragging{cursor:grabbing}
.ht-mv-img{max-width:92vw;max-height:calc(100vh - 64px);object-fit:contain;transform-origin:0 0;will-change:transform;pointer-events:none;border-radius:4px;box-shadow:0 12px 40px rgba(0,0,0,.55)}
.ht-mv-codebox{flex:1;overflow:auto;padding:16px 20px;user-select:text;-webkit-user-select:text;touch-action:auto;background:rgba(12,14,22,.95)}
.ht-mv-pre{margin:0;font:12.5px/1.6 Consolas,"JetBrains Mono",monospace;color:#e6e9f2;white-space:pre;tab-size:4}
.ht-mv-ln{display:inline-block;min-width:38px;padding-right:12px;margin-right:12px;text-align:right;color:rgba(230,233,242,.36);border-right:1px solid rgba(255,255,255,.1);user-select:none}
.ht-mv-hl{background:rgba(255,208,76,.16);display:inline-block;min-width:100%}
code.ht-file-chip{cursor:pointer;text-decoration:underline dotted rgba(140,170,255,.65);text-underline-offset:3px}
code.ht-file-chip:hover{background:rgba(120,160,255,.18)!important}
`;

  function ensureStyle(doc) {
    if (doc.getElementById('ht-mv-style')) return;
    const st = doc.createElement('style');
    st.id = 'ht-mv-style';
    st.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(st);
  }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function install(opts = {}) {
    const doc = opts.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    ensureStyle(doc);
    let overlay = null;

    function close() {
      if (!overlay) return false;
      overlay.remove();
      overlay = null;
      return true;
    }

    function openImage({ src, title = '图片预览', path = '', onOpenFile = null, onCopyPath = null, onSave = null } = {}) {
      if (!src) return;
      close();
      const ov = doc.createElement('div');
      ov.className = 'ht-mv-ov';
      ov.innerHTML = `<div class="ht-mv-bar"><div class="ht-mv-ttl" title="${esc(path || title)}">${esc(title)}<span class="ht-mv-sub" id="ht-mv-pct">100%</span></div>` +
        `<button class="ht-mv-btn" data-a="out" title="缩小">−</button><button class="ht-mv-btn" data-a="reset" title="适应窗口">1:1</button><button class="ht-mv-btn" data-a="in" title="放大">＋</button>` +
        (path && onCopyPath ? `<button class="ht-mv-btn" data-a="copy">复制路径</button>` : '') +
        (path && onOpenFile ? `<button class="ht-mv-btn" data-a="open">系统打开</button>` : '') +
        (onSave ? `<button class="ht-mv-btn" data-a="save">保存</button>` : '') +
        `<button class="ht-mv-btn" data-a="close">✕ 关闭</button></div>` +
        `<div class="ht-mv-stage"><img class="ht-mv-img" alt="${esc(title)}"></div>`;
      const stage = ov.querySelector('.ht-mv-stage');
      const img = ov.querySelector('.ht-mv-img');
      const pct = ov.querySelector('#ht-mv-pct');
      img.src = src;

      let scale = 1, tx = 0, ty = 0;
      const MIN = 0.4, MAX = 8;
      function apply() {
        img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        if (pct) pct.textContent = Math.round(scale * 100) + '%';
      }
      function zoomAt(factor, cx, cy) {
        const rect = img.getBoundingClientRect();
        const next = Math.max(MIN, Math.min(MAX, scale * factor));
        const ratio = next / scale;
        if (rect.width > 0 && rect.height > 0) {
          const ox = cx - (rect.left - tx), oy = cy - (rect.top - ty);
          tx = cx - ox * ratio - (rect.left - tx);
          ty = cy - oy * ratio - (rect.top - ty);
        }
        scale = next;
        if (Math.abs(scale - 1) < 0.03 && factor < 1) { scale = 1; tx = 0; ty = 0; }
        apply();
      }
      function reset() { scale = 1; tx = 0; ty = 0; apply(); }

      stage.addEventListener('wheel', e => {
        e.preventDefault();
        const cx = e.clientX, cy = e.clientY;
        zoomAt(e.deltaY < 0 ? 1.18 : 1 / 1.18, cx, cy);
      }, { passive: false });

      let dragging = false, sx = 0, sy = 0, stx = 0, sty = 0, moved = false;
      stage.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        dragging = true; moved = false; sx = e.clientX; sy = e.clientY; stx = tx; sty = ty;
        stage.classList.add('dragging');
      });
      doc.defaultView?.addEventListener('mousemove', e => {
        if (!dragging || overlay !== ov) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        tx = stx + dx; ty = sty + dy; apply();
      });
      doc.defaultView?.addEventListener('mouseup', () => { dragging = false; stage.classList.remove('dragging'); });

      stage.addEventListener('dblclick', e => {
        e.preventDefault();
        if (scale > 1.2) reset(); else zoomAt(2.6 / scale, e.clientX, e.clientY);
      });
      stage.addEventListener('click', e => { if (!moved && e.target === stage && scale <= 1.05) close(); });

      // 触摸：单指拖动 + 双指捏合放缩 + 双击放大
      let pinchDist = 0, lastTap = 0;
      stage.addEventListener('touchstart', e => {
        if (e.touches.length === 2) {
          pinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
          dragging = false;
        } else if (e.touches.length === 1) {
          const now = Date.now();
          if (now - lastTap < 280) {
            e.preventDefault();
            if (scale > 1.2) reset(); else zoomAt(2.6 / scale, e.touches[0].clientX, e.touches[0].clientY);
            lastTap = 0;
            return;
          }
          lastTap = now;
          dragging = true; moved = false; sx = e.touches[0].clientX; sy = e.touches[0].clientY; stx = tx; sty = ty;
        }
      }, { passive: false });
      stage.addEventListener('touchmove', e => {
        e.preventDefault();
        if (e.touches.length === 2 && pinchDist > 0) {
          const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
          const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2, cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          if (d > 4) { zoomAt(d / pinchDist, cx, cy); pinchDist = d; }
        } else if (e.touches.length === 1 && dragging) {
          const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
          tx = stx + dx; ty = sty + dy; apply();
        }
      }, { passive: false });
      stage.addEventListener('touchend', e => { if (e.touches.length < 2) pinchDist = 0; if (!e.touches.length) dragging = false; });

      ov.querySelector('.ht-mv-bar').addEventListener('click', e => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const a = b.dataset.a, r = stage.getBoundingClientRect();
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (a === 'in') zoomAt(1.35, cx, cy);
        else if (a === 'out') zoomAt(1 / 1.35, cx, cy);
        else if (a === 'reset') reset();
        else if (a === 'close') close();
        else if (a === 'open' && onOpenFile) onOpenFile(path);
        else if (a === 'copy' && onCopyPath) { onCopyPath(path); b.textContent = '已复制 ✓'; setTimeout(() => { b.textContent = '复制路径'; }, 1200); }
        else if (a === 'save' && onSave) onSave(src, title);
      });

      doc.body.appendChild(ov);
      overlay = ov;
    }

    function openText({ title = '文件预览', path = '', text = '', line = 0, truncated = false, onOpenFile = null, onCopyPath = null, onCopyText = null } = {}) {
      close();
      const ov = doc.createElement('div');
      ov.className = 'ht-mv-ov';
      const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
      const html = lines.map((l, idx) => {
        const ln = idx + 1;
        const row = `<span class="ht-mv-ln">${ln}</span>${esc(l)}`;
        return ln === line ? `<span class="ht-mv-hl" id="ht-mv-target">${row}</span>` : row;
      }).join('\n');
      ov.innerHTML = `<div class="ht-mv-bar"><div class="ht-mv-ttl" title="${esc(path || title)}">${esc(title)}${truncated ? '<span class="ht-mv-sub">（文件较大，仅显示开头部分）</span>' : `<span class="ht-mv-sub">${lines.length} 行</span>`}</div>` +
        (onCopyText ? `<button class="ht-mv-btn" data-a="copy-text">复制内容</button>` : '') +
        (path && onCopyPath ? `<button class="ht-mv-btn" data-a="copy">复制路径</button>` : '') +
        (path && onOpenFile ? `<button class="ht-mv-btn" data-a="open">系统打开</button>` : '') +
        `<button class="ht-mv-btn" data-a="close">✕ 关闭</button></div>` +
        `<div class="ht-mv-codebox"><pre class="ht-mv-pre">${html}</pre></div>`;
      ov.querySelector('.ht-mv-bar').addEventListener('click', e => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const a = b.dataset.a;
        if (a === 'close') close();
        else if (a === 'open' && onOpenFile) onOpenFile(path);
        else if (a === 'copy' && onCopyPath) { onCopyPath(path); b.textContent = '已复制 ✓'; setTimeout(() => { b.textContent = '复制路径'; }, 1200); }
        else if (a === 'copy-text' && onCopyText) { onCopyText(text); b.textContent = '已复制 ✓'; setTimeout(() => { b.textContent = '复制内容'; }, 1200); }
      });
      doc.body.appendChild(ov);
      overlay = ov;
      const target = ov.querySelector('#ht-mv-target');
      if (target) target.scrollIntoView({ block: 'center' });
    }

    doc.addEventListener('keydown', e => { if (e.key === 'Escape' && overlay) { e.preventDefault(); e.stopPropagation(); close(); } }, true);

    function markCodeChips(container) {
      if (!container) return;
      for (const el of container.querySelectorAll('code:not(pre code):not(.ht-file-checked)')) {
        el.classList.add('ht-file-checked');
        const t = (el.textContent || '').trim();
        if (looksLikeFileToken(t)) { el.classList.add('ht-file-chip'); if (!el.title) el.title = '点击预览 ' + t; }
      }
    }

    return { openImage, openText, close, isOpen: () => Boolean(overlay), markCodeChips, looksLikeFileToken };
  }

  const api = { install, looksLikeFileToken, FILE_EXT_RE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.HarkMediaViewer = api;
})(typeof window !== 'undefined' ? window : globalThis);
