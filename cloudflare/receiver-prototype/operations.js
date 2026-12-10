import { createHash, randomUUID } from 'node:crypto';

const MAX_ROWS = 12010;
const columns = {
  endpoints: ['id', 'fetchHash', 'submitHash', 'config'],
  events: ['endpoint', 'id', 'payload', 'created', 'ack', 'attempts', 'next', 'hintAccepted', 'lastCode', 'expires', 'expired', 'proofHash', 'processed'],
  audit: ['seq', 'at', 'type', 'endpoint', 'event'],
  acceptance: ['id', 'doc'],
  pairing: ['slot','tokenHash','issued','consumed'],
  devices: ['id','label','hash','issued','revoked'],
};
const checksum = lines => {
  const h = createHash('sha256');
  for (const line of lines) h.update(line + '\n');
  return h.digest('hex');
};
function fail(status, message) { const e = new Error(message); e.status = status; throw e; }
function empty(sql) {
  return !sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n
    && !sql.exec('SELECT COUNT(*) AS n FROM events').one().n
    && !sql.exec('SELECT COUNT(*) AS n FROM acceptance').one().n
    && !sql.exec('SELECT COUNT(*) AS n FROM devices').one().n
    && !sql.exec('SELECT COUNT(*) AS n FROM pairing').one().n
    && !sql.exec('SELECT enrollmentConsumed FROM schema_info').one().enrollmentConsumed;
}
export function restoring(sql) { return sql.exec("SELECT id FROM transfers WHERE kind='restore'").toArray().length > 0; }
export function pruneTransfers(sql) {
  for (const x of sql.exec("SELECT id FROM transfers WHERE kind='backup' AND created<?", Date.now() - 1800000)) {
    sql.exec('DELETE FROM transfer_rows WHERE id=?', x.id); sql.exec('DELETE FROM transfers WHERE id=?', x.id);
  }
}

export async function operations(box, path, url, body) {
  const sql = box.sql, reply = (v, status = 200) => Response.json(v, { status, headers: { 'Cache-Control': 'no-store' } });
  if (path === 'status') {
    return reply({ schema: sql.exec('SELECT version FROM schema_info').one().version, ...sql.exec('SELECT serverId,enrollmentConsumed,lastRepair,repairs FROM schema_info').one(),
      counts: sql.exec('SELECT COUNT(*) AS total,SUM(ack IS NOT NULL) AS acknowledged,SUM(expired IS NOT NULL) AS expired,SUM(processed IS NOT NULL) AS processed FROM events').one(),
      pairedDevices: sql.exec('SELECT COUNT(*) AS n FROM devices WHERE revoked IS NULL').one().n,
      endpoints: sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n, alarm: await box.ctx.storage.getAlarm(), restoring: restoring(sql) });
  }
  if (path === 'repair') { await box.reconcile(); return reply({ repaired: true }); }
  if (path === 'backup/start') {
    if (sql.exec('SELECT id FROM transfers').toArray().length) return reply({ error: 'transfer already active' }, 409);
    const id = randomUUID(), header = { format: 'aru-cloud-mailbox/2', origin: url.origin,
      schema: sql.exec('SELECT * FROM schema_info').one(), createdAt: Date.now() };
    let n = 0;
    const h = createHash('sha256');
    // Caller is serialized. Snapshot copies are immutable even if normal traffic resumes.
    box.ctx.storage.transactionSync(() => {
      sql.exec('INSERT INTO transfers VALUES(?,?,?,?,?,?)', id, 'backup', Date.now(), JSON.stringify(header), 0, '');
      for (const [table, fields] of Object.entries(columns)) {
        for (const row of sql.exec(`SELECT ${fields.join(',')} FROM ${table} ORDER BY ${fields[0]},${fields[1]}`)) {
          const line = JSON.stringify({ table, row }); h.update(line + '\n');
          sql.exec('INSERT INTO transfer_rows VALUES(?,?,?)', id, n++, line);
        }
      }
      sql.exec('UPDATE transfers SET count=?,hash=? WHERE id=?', n, h.digest('hex'), id);
    });
    await box.arm();
    return reply(sql.exec('SELECT id,header,count,hash FROM transfers WHERE id=?', id).one());
  }
  if (path === 'backup/page') {
    const id = url.searchParams.get('id'), after = Number(url.searchParams.get('after') ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) return reply({ error: 'invalid cursor' }, 400);
    const transfer = sql.exec("SELECT * FROM transfers WHERE id=? AND kind='backup'", id).toArray()[0];
    if (!transfer) return reply({ error: 'backup missing' }, 404);
    const lines = []; let bytes = 0;
    for (const row of sql.exec('SELECT seq,line FROM transfer_rows WHERE id=? AND seq>=? ORDER BY seq LIMIT 100', id, after)) {
      const size = new TextEncoder().encode(row.line).length;
      if (lines.length && bytes + size > 512 * 1024) break;
      bytes += size; lines.push(row.line);
    }
    return reply({ lines, next: after + lines.length, done: after + lines.length === transfer.count });
  }
  if (path === 'restore/start') {
    if (box.env.RESTORE_ENABLED !== 'true' || box.env.DELIVERY_PAUSED !== 'true') return reply({ error: 'restore requires enable switch and paused notifications' }, 403);
    if (!empty(sql)) return reply({ error: 'restore requires untouched empty destination' }, 409);
    if (body?.header?.format !== 'aru-cloud-mailbox/2' || ![2,3].includes(body.header.schema?.version)
        || !/^[a-f0-9-]{36}$/.test(body.header.schema?.serverId ?? '')
        || ![0, 1].includes(body.header.schema?.enrollmentConsumed)
        || !Number.isSafeInteger(body.header.schema?.repairs) || body.header.schema.repairs < 0
        || !/^[a-f0-9]{64}$/.test(body.hash ?? '') || !Number.isSafeInteger(body.count) || body.count < 0 || body.count > MAX_ROWS
        || (body.header.origin !== url.origin && body.confirmOriginChange !== url.origin)) return reply({ error: 'invalid restore header or origin confirmation' }, 400);
    const existing = sql.exec('SELECT * FROM transfers').toArray()[0];
    if (existing) {
      if (existing.kind !== 'restore' || existing.hash !== body.hash || existing.header !== JSON.stringify(body.header)) return reply({ error: 'another transfer is active' }, 409);
      return reply({ id: existing.id, next: sql.exec('SELECT COUNT(*) AS n FROM transfer_rows WHERE id=?', existing.id).one().n });
    }
    const id = randomUUID();
    sql.exec('INSERT INTO transfers VALUES(?,?,?,?,?,?)', id, 'restore', Date.now(), JSON.stringify(body.header), body.count, body.hash);
    return reply({ id, next: 0 });
  }
  if (path === 'restore/page') {
    const transfer = sql.exec("SELECT * FROM transfers WHERE id=? AND kind='restore'", body?.id ?? '').toArray()[0];
    if (!transfer || !Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100
        || !Number.isSafeInteger(body.after) || body.after < 0 || body.after + body.lines.length > transfer.count) return reply({ error: 'invalid restore page' }, 400);
    const count = sql.exec('SELECT COUNT(*) AS n FROM transfer_rows WHERE id=?', body.id).one().n;
    if (body.after > count) return reply({ error: 'restore prefix missing' }, 409);
    box.ctx.storage.transactionSync(() => {
      for (let n = 0; n < body.lines.length; n++) {
        const line = body.lines[n];
        if (typeof line !== 'string' || new TextEncoder().encode(line).length > 256 * 1024) fail(400, 'Invalid record');
        const v = JSON.parse(line), fields = columns[v.table];
        if (!fields || Object.keys(v.row ?? {}).sort().join(',') !== [...fields].sort().join(',')) fail(400, 'Invalid record schema');
        const seq = body.after + n;
        const old = sql.exec('SELECT line FROM transfer_rows WHERE id=? AND seq=?', body.id, seq).toArray()[0];
        if (old && old.line !== line) fail(409, 'Restore prefix differs');
        if (!old) sql.exec('INSERT INTO transfer_rows VALUES(?,?,?)', body.id, seq, line);
      }
    });
    return reply({ next: Math.max(count, body.after + body.lines.length) });
  }
  if (path === 'restore/commit') {
    const transfer = sql.exec("SELECT * FROM transfers WHERE id=? AND kind='restore'", body?.id ?? '').toArray()[0];
    if (!transfer || !empty(sql)) return reply({ error: 'restore not available' }, 409);
    const records = function* () { for (const row of sql.exec('SELECT line FROM transfer_rows WHERE id=? ORDER BY seq', body.id)) yield row.line; };
    const count = sql.exec('SELECT COUNT(*) AS n FROM transfer_rows WHERE id=?', body.id).one().n;
    if (count !== transfer.count || checksum(records()) !== transfer.hash) return reply({ error: 'incomplete or corrupt snapshot' }, 400);
    const header = JSON.parse(transfer.header);
    box.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM audit');
      for (const line of records()) {
        const { table, row } = JSON.parse(line), fields = columns[table];
        sql.exec(`INSERT INTO ${table}(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`, ...fields.map(k => row[k]));
      }
      // Cross-table validation is part of the same rollback boundary.
      if (sql.exec('SELECT e.id FROM events e LEFT JOIN endpoints p ON e.endpoint=p.id WHERE p.id IS NULL LIMIT 1').toArray().length) fail(400, 'Orphan event');
      for (const ep of sql.exec('SELECT * FROM endpoints')) {
        const c = JSON.parse(ep.config);
        if (ep.id !== c.endpointId || ep.fetchHash !== c.fetchHash || ep.submitHash !== c.submitHash
            || !/^[a-f0-9]{64}$/.test(ep.fetchHash) || !/^[a-f0-9]{64}$/.test(ep.submitHash)) fail(400, 'Invalid endpoint');
      }
      if (sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n && header.schema.enrollmentConsumed !== 1) fail(400, 'Invalid enrollment lock');
      for (const e of sql.exec('SELECT * FROM events')) {
        if (typeof e.id !== 'string' || !e.id || e.id.length > 128 || typeof e.payload !== 'string'
            || !Number.isSafeInteger(e.created) || !Number.isSafeInteger(e.attempts) || e.attempts < 0
            || (e.expires !== null && !Number.isSafeInteger(e.expires))
            || (e.proofHash !== null && !/^[a-f0-9]{64}$/.test(e.proofHash))) fail(400, 'Invalid event');
      }
      sql.exec("UPDATE events SET next=NULL,lastCode='expiry_unknown' WHERE ack IS NULL AND expires IS NULL");
      sql.exec('UPDATE schema_info SET enrollmentConsumed=?,serverId=?,lastRepair=?,repairs=?',
        header.schema.enrollmentConsumed, header.schema.serverId, header.schema.lastRepair, header.schema.repairs);
      sql.exec('DELETE FROM transfer_rows WHERE id=?', body.id); sql.exec('DELETE FROM transfers WHERE id=?', body.id);
    });
    await box.reconcile(); return reply({ restored: true });
  }
  if (path === 'transfer/abort' || path === 'backup/finish') {
    box.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM transfer_rows WHERE id=?', body?.id ?? ''); sql.exec('DELETE FROM transfers WHERE id=?', body?.id ?? '');
    });
    await box.arm(); return reply({ closed: true });
  }
  return reply({ error: 'not found' }, 404);
}
