'use strict';
// 只读 SQLite 小读取器（纯 JS，不依赖原生模块）：给手机远控读 Antigravity / ZCode 桌面版的索引库用。
// 为什么不用 node:sqlite：HarkTabs 跑在 Electron 33（Node 20.18）里，没有 node:sqlite（Node 22.5 起才有）；
// 而且就算有，打开 WAL 模式的库时 SQLite 也可能顺手建 -shm / -wal 文件，等于往 ~/.zcode、~/.gemini 里写东西。
// 这里只用 fs.readFileSync 读主库文件和 -wal 文件（绝不写、不加锁），自己解析 B 树：
//   - 表（rowid 表、WITHOUT ROWID 表）全表扫描，返回 [{列名: 值}]；INTEGER PRIMARY KEY 列用 rowid 补上
//   - WAL：校验 salt 和校验和，取最后一个提交帧为止的页（和 SQLite 恢复时的规则一样）
//   - 文本编码 UTF-8 / UTF-16LE / UTF-16BE；溢出页
// 读的同时对方可能正在写：读到不一致的页会抛错，调用方一律 try/catch 退回「全部放最近」。
const fs = require('node:fs');

const MAX_DB_BYTES = 256 * 1024 * 1024;
const MAX_WAL_BYTES = 256 * 1024 * 1024;

class SqliteReadError extends Error {}
const fail = msg => { throw new SqliteReadError(msg); };

// varint（大端，最多 9 字节）→ [值, 长度]；值超过 2^53 时精度丢失（这里只用于长度 / rowid，够用）
function varint(buf, off) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[off + i];
    if (b === undefined) fail('varint 越界');
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) return [v, i + 1];
  }
  const b = buf[off + 8];
  if (b === undefined) fail('varint 越界');
  return [v * 256 + b, 9];
}

// WAL 校验和（sqlite3 walChecksumBytes）：native=大端时按大端读 32 位字
function walChecksum(buf, start, end, bigEndian, s0 = 0, s1 = 0) {
  for (let i = start; i < end; i += 8) {
    const x0 = bigEndian ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const x1 = bigEndian ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

// -wal 文件 → Map(页号 → Buffer)，只要最后一个有效提交帧为止的帧
function readWal(wal, pageSize) {
  const pages = new Map();
  if (!wal || wal.length < 32) return { pages, dbSize: 0 };
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return { pages, dbSize: 0 };
  const big = (magic & 1) === 1;
  const ps = wal.readUInt32BE(8);
  if (ps !== pageSize) return { pages, dbSize: 0 };
  const salt1 = wal.readUInt32BE(16), salt2 = wal.readUInt32BE(20);
  let [s0, s1] = walChecksum(wal, 0, 24, big);
  if (s0 !== wal.readUInt32BE(24) || s1 !== wal.readUInt32BE(28)) return { pages, dbSize: 0 };
  const pending = new Map();
  let dbSize = 0;
  for (let off = 32; off + 24 + ps <= wal.length; off += 24 + ps) {
    if (wal.readUInt32BE(off + 8) !== salt1 || wal.readUInt32BE(off + 12) !== salt2) break;
    [s0, s1] = walChecksum(wal, off, off + 8, big, s0, s1);
    [s0, s1] = walChecksum(wal, off + 24, off + 24 + ps, big, s0, s1);
    if (s0 !== wal.readUInt32BE(off + 16) || s1 !== wal.readUInt32BE(off + 20)) break;
    pending.set(wal.readUInt32BE(off), wal.subarray(off + 24, off + 24 + ps));
    const commit = wal.readUInt32BE(off + 4);
    if (commit) { for (const [k, v] of pending) pages.set(k, v); pending.clear(); dbSize = commit; }
  }
  return { pages, dbSize };
}

// CREATE TABLE 语句 → { cols:[名字], ipk: rowid 别名列的下标 | -1, withoutRowid, pk:[主键列名] }
function parseCreate(sql) {
  const s = String(sql || '');
  const open = s.indexOf('('), close = s.lastIndexOf(')');
  if (open < 0 || close < open) fail('表定义看不懂');
  const body = s.slice(open + 1, close), tail = s.slice(close + 1);
  const parts = [];
  let depth = 0, cur = '', q = '';
  for (const ch of body) {
    if (q) { cur += ch; if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === '[') { q = ']'; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  const unq = n => n.replace(/^["`[]|["`\]]$/g, '');
  const cols = [], pk = [];
  let ipk = -1;
  for (const p of parts) {
    if (/^(constraint|primary\s+key|unique|check|foreign\s+key)\b/i.test(p)) {
      const m = /^(?:constraint\s+\S+\s+)?primary\s+key\s*\(([^)]*)\)/i.exec(p);
      if (m) for (const c of m[1].split(',')) pk.push(unq(c.trim().split(/\s+/)[0]));
      continue;
    }
    const m = /^("[^"]*"|`[^`]*`|\[[^\]]*\]|\S+)\s*(.*)$/s.exec(p);
    if (!m) continue;
    const name = unq(m[1]), rest = m[2];
    if (/\bprimary\s+key\b/i.test(rest)) {
      pk.push(name);
      if (/^integer\b/i.test(rest.trim()) && !/\bdesc\b/i.test(rest.split(/primary\s+key/i)[1] || '')) ipk = cols.length;
    }
    cols.push(name);
  }
  const withoutRowid = /without\s+rowid/i.test(tail);
  return { cols, ipk: withoutRowid ? -1 : ipk, withoutRowid, pk };
}

class SqliteFile {
  constructor(file, { fsm = fs } = {}) {
    const st = fsm.statSync(file);
    if (!st.isFile() || st.size > MAX_DB_BYTES) fail('数据库文件太大或不是文件');
    this.buf = fsm.readFileSync(file);
    const b = this.buf;
    if (b.length < 100 || b.toString('latin1', 0, 16) !== 'SQLite format 3\u0000') fail('不是 SQLite 数据库');
    let ps = b.readUInt16BE(16);
    if (ps === 1) ps = 65536;
    if (ps < 512 || (ps & (ps - 1))) fail('页大小不对');
    this.pageSize = ps;
    this.usable = ps - b[20];
    this.enc = b.readUInt32BE(56) || 1;
    let wal = null;
    try { const ws = fsm.statSync(file + '-wal'); if (ws.isFile() && ws.size > 0 && ws.size <= MAX_WAL_BYTES) wal = fsm.readFileSync(file + '-wal'); } catch {}
    const w = readWal(wal, ps);
    this.wal = w.pages;
    // WAL 里第 1 页可能改了文本编码（新库）
    const p1 = this.wal.get(1);
    if (p1 && p1.length >= 100) this.enc = p1.readUInt32BE(56) || this.enc;
    this.pageCount = w.dbSize || Math.floor(b.length / ps);
    this.schema = null;
  }
  page(n) {
    if (!Number.isInteger(n) || n < 1 || n > Math.max(this.pageCount, Math.floor(this.buf.length / this.pageSize))) fail('页号越界');
    const w = this.wal.get(n);
    if (w) return w;
    const off = (n - 1) * this.pageSize;
    if (off + this.pageSize > this.buf.length) fail('页号越界');
    return this.buf.subarray(off, off + this.pageSize);
  }
  text(b) {
    if (this.enc === 2) return b.toString('utf16le');
    if (this.enc === 3) { const c = Buffer.from(b); c.swap16?.(); return c.toString('utf16le'); }
    return b.toString('utf8');
  }
  // 一个单元格的负载（含溢出页）
  payload(pg, off, size, index) {
    const U = this.usable, X = index ? Math.floor((U - 12) * 64 / 255) - 23 : U - 35;
    if (size <= X) return pg.subarray(off, off + size);
    const M = Math.floor((U - 12) * 32 / 255) - 23;
    let K = M + ((size - M) % (U - 4));
    if (K > X) K = M;
    const parts = [pg.subarray(off, off + K)];
    let got = K, next = pg.readUInt32BE(off + K), guard = 0;
    while (got < size && next) {
      if (++guard > 100000) fail('溢出页链太长');
      const o = this.page(next);
      const take = Math.min(size - got, U - 4);
      parts.push(o.subarray(4, 4 + take)); got += take;
      next = o.readUInt32BE(0);
    }
    if (got < size) fail('溢出页不完整');
    return Buffer.concat(parts, size);
  }
  record(p) {
    const [hsize, hl] = varint(p, 0);
    const types = [];
    for (let o = hl; o < hsize;) { const [t, l] = varint(p, o); types.push(t); o += l; }
    const vals = [];
    let o = hsize;
    for (const t of types) {
      let v = null, n = 0;
      switch (t) {
        case 0: break;
        case 1: v = p.readInt8(o); n = 1; break;
        case 2: v = p.readInt16BE(o); n = 2; break;
        case 3: v = p.readIntBE(o, 3); n = 3; break;
        case 4: v = p.readInt32BE(o); n = 4; break;
        case 5: v = p.readIntBE(o, 6); n = 6; break;
        case 6: { const x = p.readBigInt64BE(o); v = x >= BigInt(Number.MIN_SAFE_INTEGER) && x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x; n = 8; break; }
        case 7: v = p.readDoubleBE(o); n = 8; break;
        case 8: v = 0; break;
        case 9: v = 1; break;
        default:
          if (t >= 12) { n = Math.floor((t - (t % 2 ? 13 : 12)) / 2); const b = p.subarray(o, o + n); v = t % 2 ? this.text(b) : Buffer.from(b); }
      }
      if (o + n > p.length) fail('记录越界');
      o += n; vals.push(v);
    }
    return vals;
  }
  // 遍历一棵 B 树，按顺序回调 (rowid|null, 记录值数组)
  walk(root, cb) {
    const stack = [root];
    let guard = 0;
    while (stack.length) {
      if (++guard > 1000000) fail('B 树太大');
      const n = stack.pop();
      if (typeof n === 'object') { cb(null, n.rec); continue; } // 内部索引页的单元格本身也是一行（WITHOUT ROWID 表）
      const pg = this.page(n), h = n === 1 ? 100 : 0, type = pg[h];
      const cells = pg.readUInt16BE(h + 3);
      const leaf = type === 13 || type === 10, index = type === 10 || type === 2;
      if (![2, 5, 10, 13].includes(type)) fail('页类型不对');
      const ptrs = h + (leaf ? 8 : 12);
      const kids = [];
      for (let i = 0; i < cells; i++) {
        let off = pg.readUInt16BE(ptrs + i * 2);
        if (type === 5) { kids.push(pg.readUInt32BE(off)); continue; }
        if (type === 2) kids.push(pg.readUInt32BE(off)), off += 4;
        const [size, l1] = varint(pg, off); off += l1;
        let rowid = null;
        if (type === 13) { const [r, l2] = varint(pg, off); rowid = r; off += l2; }
        const rec = this.record(this.payload(pg, off, size, index));
        if (type === 2) kids.push({ rec });
        else cb(rowid, rec);
      }
      if (!leaf) kids.push(pg.readUInt32BE(h + 8));
      // 倒序压栈 → 按顺序出栈；内部索引页的记录夹在子树之间
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  tables() {
    if (this.schema) return this.schema;
    const out = new Map();
    this.walk(1, (rowid, r) => { if (r[0] === 'table' && typeof r[1] === 'string') out.set(r[1].toLowerCase(), { name: r[1], root: r[3], sql: r[4] }); });
    return (this.schema = out);
  }
  hasTable(name) { return this.tables().has(String(name).toLowerCase()); }
  columns(name) { const t = this.tables().get(String(name).toLowerCase()); return t ? parseCreate(t.sql).cols : []; }
  // 整张表 → [{列名: 值}]（最多 maxRows 行）
  rows(name, { maxRows = 200000 } = {}) {
    const t = this.tables().get(String(name).toLowerCase());
    if (!t) fail(`没有表 ${name}`);
    const def = parseCreate(t.sql);
    // WITHOUT ROWID：记录里先放主键列，再按声明顺序放其余列
    const order = def.withoutRowid ? [...def.pk, ...def.cols.filter(c => !def.pk.includes(c))] : def.cols;
    const out = [];
    this.walk(t.root, (rowid, rec) => {
      if (out.length >= maxRows) return;
      const o = {};
      order.forEach((c, i) => { o[c] = rec[i] === undefined ? null : rec[i]; });
      if (def.ipk >= 0 && rowid !== null) o[def.cols[def.ipk]] = rowid;
      out.push(o);
    });
    return out;
  }
}

// 便捷：打开 → 读表；文件不存在 / 读不了 → 抛错
function readTable(file, table, opts = {}) { return new SqliteFile(file, opts).rows(table, opts); }

module.exports = { SqliteFile, SqliteReadError, readTable, parseCreate, readWal, varint };
