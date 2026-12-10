import { randomUUID } from 'node:crypto';

export function migrate(storage) {
  const sql = storage.sql;
  storage.transactionSync(() => {
    sql.exec('CREATE TABLE IF NOT EXISTS schema_info(version INTEGER PRIMARY KEY, enrollmentConsumed INTEGER NOT NULL DEFAULT 0)');
    const rows = sql.exec('SELECT version FROM schema_info').toArray();
    if (rows.length > 1 || (rows.length && ![1, 2, 3].includes(rows[0].version))) throw new Error('Unsupported mailbox schema');
    if (!rows.length) {
      sql.exec('CREATE TABLE endpoints(id TEXT PRIMARY KEY, fetchHash TEXT UNIQUE, submitHash TEXT, config TEXT NOT NULL)');
      sql.exec('CREATE TABLE events(endpoint TEXT, id TEXT, payload TEXT NOT NULL, created INTEGER NOT NULL, ack INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next INTEGER, hintAccepted INTEGER, lastCode TEXT, PRIMARY KEY(endpoint,id))');
      sql.exec('CREATE INDEX pending ON events(endpoint,ack,created,id)');
      sql.exec('CREATE INDEX retries ON events(next)');
      sql.exec('INSERT INTO schema_info(version) VALUES (1)');
    }
    if (!rows.length || rows[0].version === 1) {
      sql.exec('ALTER TABLE schema_info ADD COLUMN serverId TEXT');
      sql.exec('ALTER TABLE schema_info ADD COLUMN lastRepair INTEGER');
      sql.exec('ALTER TABLE schema_info ADD COLUMN repairs INTEGER NOT NULL DEFAULT 0');
      sql.exec('ALTER TABLE events ADD COLUMN expires INTEGER');
      sql.exec('ALTER TABLE events ADD COLUMN expired INTEGER');
      sql.exec('ALTER TABLE events ADD COLUMN proofHash TEXT');
      sql.exec('ALTER TABLE events ADD COLUMN processed INTEGER');
      sql.exec('CREATE TABLE audit(seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, type TEXT NOT NULL, endpoint TEXT, event TEXT)');
      sql.exec('CREATE TABLE transfers(id TEXT PRIMARY KEY, kind TEXT NOT NULL, created INTEGER NOT NULL, header TEXT NOT NULL, count INTEGER NOT NULL, hash TEXT NOT NULL)');
      sql.exec('CREATE TABLE transfer_rows(id TEXT, seq INTEGER, line TEXT NOT NULL, PRIMARY KEY(id,seq))');
      sql.exec('CREATE TABLE acceptance(id TEXT PRIMARY KEY, doc TEXT NOT NULL)');
      sql.exec('UPDATE schema_info SET version=2,serverId=?', randomUUID());
      // Legacy rows have unknown source TTL. Quarantine, do not invent validity.
      sql.exec("UPDATE events SET next=NULL,lastCode='expiry_unknown' WHERE ack IS NULL AND expires IS NULL");
    }
    if (sql.exec('SELECT version FROM schema_info').one().version === 2) {
      sql.exec('CREATE TABLE pairing(slot INTEGER PRIMARY KEY, tokenHash TEXT NOT NULL, issued INTEGER NOT NULL, consumed INTEGER)');
      sql.exec('CREATE TABLE devices(id TEXT PRIMARY KEY, label TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, issued INTEGER NOT NULL, revoked INTEGER)');
      sql.exec('UPDATE schema_info SET version=3');
    }
  });
}

export function audit(sql, type, endpoint = null, event = null) {
  sql.exec('INSERT INTO audit(at,type,endpoint,event) VALUES(?,?,?,?)', Date.now(), type, endpoint, event);
  sql.exec('DELETE FROM audit WHERE seq<=(SELECT COALESCE(MAX(seq),0)-10000 FROM audit)');
}
