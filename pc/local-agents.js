'use strict';
// 电脑本地 agent：直接接 Codex / Antigravity / ZCode 的已有会话（和手机远控用同一套 bridge），
// 把三家的操作名统一成 list / open / send / cancel / answer 五个，给 sessions.html 用。
// 这里只做转换，不读写任何会话文件（只会按页面要求读回复里引用的图片来显示）；会话内容、批准、模式都由各家 bridge 自己处理。

const KINDS = Object.freeze({
  codex: { name: 'Codex', list: 'threads.list', open: 'thread.turns', send: 'thread.send', cancel: 'thread.interrupt', idKey: 'threadId' },
  agy: { name: 'Antigravity', list: 'sessions.list', open: 'session.open', send: 'session.prompt', cancel: 'session.cancel', idKey: 'sessionId' },
  zcode: { name: 'ZCode', list: 'sessions.list', open: 'session.open', send: 'session.prompt', cancel: 'session.cancel', idKey: 'sessionId' },
});
const fs = require('fs');
const path = require('path');
const ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const IMG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const MAX_TEXT = 100000;

// 只给页面模型和思考强度两类（模式 / 自动批准不在这里改）
function pickConfig(list) {
  return (Array.isArray(list) ? list : []).filter(c => c && (c.category === 'model' || c.category === 'thought_level' || c.id === 'model'))
    .map(c => ({ id: c.id, name: c.name, category: c.category, currentValue: c.currentValue, options: (c.options || []).map(o => ({ value: o.value, name: o.name })) }));
}
function err(message, code = 'bad_args') { return { ok: false, error: message, code }; }

function createLocalAgents({ bridgeOf, log = () => {} } = {}) {
  if (typeof bridgeOf !== 'function') throw new Error('bridgeOf 必须是函数');
  const watchers = new Map(); // kind -> { bridge, fn }

  async function call(kind, op, args = {}) {
    const k = KINDS[kind];
    if (!k) return err('不认识的 agent');
    const b = bridgeOf(kind);
    if (!b) return err(`${k.name} 不可用（没装或没找到）`, 'unavailable');
    const a = args && typeof args === 'object' ? args : {};
    const id = typeof a.id === 'string' ? a.id : '';
    if (id && !ID_RE.test(id)) return err('会话 ID 不对');
    switch (op) {
      case 'status': return b.call('status', {});
      case 'list': {
        const r = await b.call(k.list, { limit: 50 });
        if (!r.ok) return r;
        const threads = (r.result.threads || []).map(t => ({ ...t, kind }));
        threads.sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
        return { ok: true, result: { threads, projects: (r.result.projects || []).map(p => ({ id: p.id, name: p.name })), projectsSource: r.result.projectsSource || 'none' } };
      }
      case 'open': {
        if (!id) return err('缺少会话 ID');
        const r = await b.call(k.open, { [k.idKey]: id, limit: 30 });
        if (!r.ok) return r;
        // 三家桥（Codex / Antigravity / ZCode）都按「新 → 旧」返回回合：这里统一反转成「旧 → 新」
        const turns = [...(r.result.turns || [])].reverse();
        return { ok: true, result: { turns, note: r.result.historyNote || r.result.cwdNote || '', thread: r.result.thread || null, configOptions: pickConfig(r.result.configOptions) } };
      }
      case 'send': {
        const text = typeof a.text === 'string' ? a.text : '';
        if (!text.trim()) return err('消息不能为空');
        if (text.length > MAX_TEXT) return err('消息太长');
        const p = { text };
        // Codex 的模型 / 推理强度跟着这一回合走（turn/start）；另外两家用 setConfig 先改好
        if (kind === 'codex') { if (typeof a.model === 'string' && a.model) p.model = a.model; if (typeof a.effort === 'string' && a.effort) p.effort = a.effort; }
        if (id) p[k.idKey] = id;
        else if (typeof a.cwd === 'string' && a.cwd) p.cwd = a.cwd;
        const r = await b.call(k.send, p);
        if (!r.ok) return r;
        return { ok: true, result: { id: r.result.threadId || r.result.sessionId || id, turnId: r.result.turnId || '' } };
      }
      case 'models': {
        // Codex：model/list；另外两家的模型在每个会话的 configOptions 里（open 时一起给）
        if (kind !== 'codex') return { ok: true, result: { models: [] } };
        const r = await b.call('models.list', {});
        if (!r.ok) return r;
        return { ok: true, result: { models: (r.result.models || []).map(m => ({ value: m.id, name: m.displayName || m.model || m.id, isDefault: !!m.isDefault, defaultEffort: m.defaultEffort || '', efforts: m.efforts || [] })) } };
      }
      case 'setConfig': {
        if (kind === 'codex') return err('Codex 的模型随下一条消息生效，不用单独设置');
        if (!id) return err('缺少会话 ID');
        const configId = typeof a.configId === 'string' ? a.configId : '', value = typeof a.value === 'string' ? a.value : '';
        if (!configId || !value) return err('缺少设置项');
        const r = await b.call('config.set', { sessionId: id, configId, value });
        if (!r.ok) return r;
        return { ok: true, result: { configOptions: pickConfig(r.result.configOptions) } };
      }
      case 'image': {
        // 回复里引用的本地图片（![说明](C:\\…\\x.png)）：只读本机盘符或根路径下的图片文件（拒绝 \\server\share 等 UNC 网络路径），最多 8MB
        let f = typeof a.path === 'string' ? a.path.trim() : '';
        if (/^file:\/\//i.test(f)) {
          if (/^file:\/\/(?![/\\]|localhost[/\\])[A-Za-z0-9._-]+[/\\]/i.test(f) && !/^file:\/\/[A-Za-z]:/i.test(f)) return err('不支持远程网络路径');
          try { f = decodeURIComponent(f.replace(/^file:\/\/(?:localhost)?\/?/i, process.platform === 'win32' ? '' : '/')); } catch { return err('图片路径不对'); }
        }
        f = f.replace(/[#?].*$/, '');
        if (/^[/\\]{2}/.test(f)) return err('不支持远程网络路径');
        const ext = (path.extname(f) || '').toLowerCase(), mime = IMG_MIME[ext];
        if (!f || f.length > 2000 || !path.isAbsolute(f) || !mime) return err('不是图片');
        try {
          const st = await fs.promises.stat(f);
          if (!st.isFile() || st.size > 8 * 1024 * 1024) return err('图片太大或不存在');
          return { ok: true, result: { url: `data:${mime};base64,` + (await fs.promises.readFile(f)).toString('base64') } };
        } catch { return err('读不到图片', 'not_found'); }
      }
      case 'quota': {
        // 额度：统一成 { plan, items: [{ label, left(剩余 %), resetsAt(秒) }] }。ZCode 不做
        if (kind === 'codex') {
          const r = await b.call('limits', {});
          if (!r.ok) return r;
          const L = r.result || {}, items = [];
          const win = (w, fb) => { if (!w || !Number.isFinite(w.usedPercent)) return; const m = w.windowMins; items.push({ label: m === 300 ? '5 小时' : m === 10080 ? '每周' : m ? (m % 1440 === 0 ? m / 1440 + ' 天' : m % 60 === 0 ? m / 60 + ' 小时' : m + ' 分钟') : fb, left: Math.max(0, Math.min(100, Math.round(100 - w.usedPercent))), resetsAt: w.resetsAt || null }); };
          win(L.primary, '短期'); win(L.secondary, '长期');
          return { ok: true, result: { plan: L.planType || '', items, updatedAt: L.updatedAt || 0, stale: L.source === 'rollout' } };
        }
        if (kind === 'agy') return b.call('quota.read', {});
        return err('ZCode 暂不显示额度', 'unsupported');
      }
      case 'cancel':
        if (!id) return err('缺少会话 ID');
        return b.call(k.cancel, { [k.idKey]: id });
      case 'answer': {
        const requestId = typeof a.requestId === 'string' ? a.requestId : '';
        if (!requestId) return err('缺少审批 ID');
        return b.call('approval.answer', { requestId, decision: a.decision });
      }
      default: return err('不认识的操作', 'unknown_op');
    }
  }

  // 把某家 bridge 的事件推给页面（只推页面要用的几类，内容原样）
  const WANT = new Set(['item.started', 'item.delta', 'item.completed', 'turn.started', 'turn.completed', 'thread.updated', 'approval.request', 'approval.resolved', 'bridge.status', 'config.updated']);
  function watch(kind, send) {
    const b = KINDS[kind] && bridgeOf(kind);
    if (!b || !b.events) return false;
    const old = watchers.get(kind);
    if (old && old.bridge === b) { old.send = send; return true; }
    if (old) old.bridge.events.off('event', old.fn);
    const w = { bridge: b, send, fn: e => { if (WANT.has(e.type)) try { w.send(e.type === 'config.updated' ? { kind, ...e, data: { configOptions: pickConfig(e.data?.configOptions) } } : { kind, ...e }); } catch (x) { log('WARN', '本地 agent：推送事件失败', x.message); } } };
    b.events.on('event', w.fn);
    watchers.set(kind, w);
    return true;
  }
  // 统筹中心用：另挂一个只收回合开始 / 结束的监听（不影响页面的 watch）。同一 kind 只挂一次；桥重建了就挂到新桥上。
  // 事件原样转给 fn（{ type, threadId, turnId, data }），fn 出错不影响桥
  const OBSERVE = new Set(['turn.started', 'turn.completed']);
  const observers = new Map(); // kind -> { bridge, fn, fns: Set }
  function observe(kind, fn) {
    const b = KINDS[kind] && bridgeOf(kind);
    if (!b || !b.events || typeof fn !== 'function') return false;
    let o = observers.get(kind);
    if (o && o.bridge !== b) { o.bridge.events.off('event', o.fn); o.bridge = b; b.events.on('event', o.fn); }
    if (!o) {
      o = { bridge: b, fns: new Set(), fn: e => { if (!OBSERVE.has(e?.type)) return; for (const f of o.fns) { try { f({ kind, ...e }); } catch (x) { log('WARN', '本地 agent：统筹监听出错', x.message); } } } };
      b.events.on('event', o.fn);
      observers.set(kind, o);
    }
    o.fns.clear(); o.fns.add(fn); // 统筹中心只有一个监听者：新的替换旧的
    return true;
  }
  function unobserveAll() { for (const o of observers.values()) o.bridge.events.off('event', o.fn); observers.clear(); }
  function unwatchAll() { for (const w of watchers.values()) w.bridge.events.off('event', w.fn); watchers.clear(); }
  function unwatch(kind) { const w = watchers.get(kind); if (w) { w.bridge.events.off('event', w.fn); watchers.delete(kind); } }
  function inUse(kind) { return watchers.has(kind); }

  return { call, watch, unwatch, unwatchAll, inUse, observe, unobserveAll, KINDS };
}

module.exports = { createLocalAgents, KINDS, pickConfig };
