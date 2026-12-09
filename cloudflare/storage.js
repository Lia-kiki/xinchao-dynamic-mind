import { TransitionJournal } from '../src/transition-journal.js';

// Keep the original JSON representation. Chunks bound SQLite row size even
// for large queues, multi-byte text and OAuth registries.
const encoder = new TextEncoder();
const CHUNK = 256 * 1024;

export function migrate(storage) {
  const sql = storage.sql;
  storage.transactionSync(() => {
    sql.exec('CREATE TABLE IF NOT EXISTS schema_info(version INTEGER PRIMARY KEY)');
    const version = sql.exec('SELECT version FROM schema_info').toArray()[0]?.version;
    if (version === 1) return;
    if (version !== undefined) throw new Error('Unsupported storage version');
    sql.exec('CREATE TABLE documents(name TEXT, part INTEGER, data BLOB NOT NULL, PRIMARY KEY(name, part))');
    sql.exec('CREATE TABLE journal(seq INTEGER PRIMARY KEY, line TEXT NOT NULL)');
    sql.exec('INSERT INTO schema_info VALUES (1)');
  });
}

export function readDocument(sql, name, fallback) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let raw = '';
  let count = 0;
  for (const row of sql.exec('SELECT part,data FROM documents WHERE name=? ORDER BY part', name)) {
    if (row.part !== count++) throw new Error('Missing document chunk');
    raw += decoder.decode(row.data, { stream: true });
  }
  if (!count) {
    if (fallback !== undefined) return fallback;
    throw new Error('Missing required document');
  }
  return JSON.parse(raw + decoder.decode());
}

function writeDocument(sql, name, raw) {
  const bytes = encoder.encode(raw);
  let part = 0;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    sql.exec('INSERT OR REPLACE INTO documents VALUES (?,?,?)', name, part++, bytes.slice(offset, offset + CHUNK).buffer);
  }
  sql.exec('DELETE FROM documents WHERE name=? AND part>=?', name, part);
}

export class SqlJournal extends TransitionJournal {
  constructor(sql) {
    super();
    this.sql = sql;
    this.pending = [];
  }

  append(record) {
    this.pending.push(JSON.stringify(record));
    return record;
  }

  list({ limit = 50, since = '', types = [], maxBytes = 512 * 1024 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    let remaining = Math.max(16384, Math.min(2097152, Number(maxBytes) || 524288));
    const sinceMs = Date.parse(since);
    const items = [];
    for (const { line } of this.sql.exec('SELECT line FROM journal ORDER BY seq DESC')) {
      remaining -= encoder.encode(line).length + 1;
      if (remaining < 0) break;
      const item = JSON.parse(line);
      if (types.length && !types.includes(item.type)) continue;
      if (Number.isFinite(sinceMs) && Date.parse(item.at) < sinceMs) continue;
      items.push(item);
      if (items.length === cap) break;
    }
    return items;
  }
}

// A request or one scheduled cycle gets a private working set. Only commit
// after its asynchronous logic finishes. Nothing awaits inside transactionSync.
export class Batch {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.journal = new SqlJournal(this.sql);
    this.original = new Map();
    this.values = new Map();
  }

  get(name, fallback) {
    if (!this.values.has(name)) {
      const value = readDocument(this.sql, name, fallback);
      this.original.set(name, JSON.stringify(value));
      this.values.set(name, value);
    }
    return this.values.get(name);
  }

  set(name, value) {
    this.values.set(name, value);
  }

  store(name, fallback) {
    const read = () => structuredClone(this.get(name, fallback));
    const write = value => this.set(name, value);
    return {
      read, write,
      update: async mutate => {
        const value = await mutate(read());
        write(value);
        return value;
      },
    };
  }

  commit() {
    const pending = this.journal.pending;
    this.storage.transactionSync(() => {
      for (const [name, value] of this.values) {
        const raw = JSON.stringify(value);
        if (raw !== this.original.get(name)) writeDocument(this.sql, name, raw);
      }
      for (const line of pending) this.sql.exec('INSERT INTO journal(line) VALUES (?)', line);
    });
  }
}
