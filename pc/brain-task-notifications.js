'use strict';

const muted = category => category === 'done' || category === 'input';
const origin = value => typeof value === 'string' ? value : value?.source;
const own = (object, key) => object && Object.hasOwn(object, key) ? object[key] : undefined;
const setOwn = (object, key, value) => Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });

// Status polling uses raw values while the generic task cache may contain their
// JSON serialization. Read the explicit status in both forms before classifying.
function categoryOf(value, classify) {
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try { const parsed = JSON.parse(value); if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'status')) value = parsed.status; } catch {}
  } else if (value && typeof value === 'object' && Object.hasOwn(value, 'status')) value = value.status;
  return classify(value);
}

class TaskNotificationPolicy {
  constructor({ store, legacySource = () => false, changed = () => {} }) {
    this.store = store; this.legacySource = legacySource; this.changed = changed;
    if (!store.taskOrigins || typeof store.taskOrigins !== 'object' || Array.isArray(store.taskOrigins)) store.taskOrigins = {};
  }
  mark(accountId, conversationId, source) {
    if (typeof accountId !== 'string' || !accountId || typeof conversationId !== 'string' || !conversationId) throw Error('通知来源必须绑定账号与会话');
    const sourceName = origin(source);
    if (!['direct', 'controlled'].includes(sourceName)) throw Error('任务通知来源无效');
    const record = { source: sourceName };
    for (const key of ['kind', 'turnId']) if (typeof source?.[key] === 'string') record[key] = source[key];
    if (typeof source?.order === 'number' && Number.isFinite(source.order)) record.order = source.order;
    let conversations = own(this.store.taskOrigins, accountId);
    if (!conversations || typeof conversations !== 'object' || Array.isArray(conversations)) {
      conversations = {}; setOwn(this.store.taskOrigins, accountId, conversations);
    }
    const previous = own(conversations, conversationId);
    if (typeof record.order === 'number' && typeof previous?.order === 'number' && record.order <= previous.order) return { ...previous };
    if (JSON.stringify(previous) !== JSON.stringify(record)) {
      setOwn(conversations, conversationId, record); this.changed(accountId, conversationId);
    }
    return { ...record };
  }
  controlled(accountId, conversationId) {
    const explicit = origin(own(own(this.store.taskOrigins, accountId), conversationId));
    if (explicit === 'direct' || explicit === 'controlled') return explicit === 'controlled';
    const legacy = this.legacySource(accountId, conversationId);
    return legacy === true || origin(legacy) === 'controlled';
  }
  filter(accountId, raw, classify) {
    return Object.fromEntries(Object.entries(raw || {}).filter(([conversationId, value]) =>
      !this.controlled(accountId, conversationId) || !muted(categoryOf(value, classify))));
  }
  // Only the generic notification cache is pruned. Callers decide whether to
  // push an updated view; calling changed here would recurse during rendering.
  prune(accountId, taskState, classify) {
    if (!taskState) return false;
    let changed = false;
    for (const [conversationId, value] of Object.entries(taskState.st || {})) {
      if (this.controlled(accountId, conversationId) && muted(categoryOf(value, classify))) {
        delete taskState.st[conversationId]; changed = true;
      }
    }
    for (const [conversationId, value] of Object.entries(taskState.ack || {})) {
      const category = typeof value === 'string' && ['done', 'input', 'running', 'error'].includes(value) ? value : categoryOf(value, classify);
      if (this.controlled(accountId, conversationId) && muted(category)) { delete taskState.ack[conversationId]; changed = true; }
    }
    return changed;
  }
}

module.exports = { TaskNotificationPolicy };
