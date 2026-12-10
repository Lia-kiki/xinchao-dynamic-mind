// Only bundled by local tests, never by the prototype build entrypoint.
import { Mailbox as Base } from './worker.js';
export { default } from './worker.js';
export class Mailbox extends Base {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/_fixture/')) return super.fetch(request);
    if (path.endsWith('/provision')) { await this.provision(await request.json()); return Response.json({ ok: true }); }
    return this.serial(async () => {
      if (path.endsWith('/seed-v1')) {
        const eps = this.sql.exec('SELECT * FROM endpoints').toArray();
        this.ctx.storage.transactionSync(() => {
          for (const name of ['schema_info','events','endpoints','audit','transfers','transfer_rows','acceptance','pairing','devices']) this.sql.exec('DROP TABLE ' + name);
          this.sql.exec('CREATE TABLE schema_info(version INTEGER PRIMARY KEY,enrollmentConsumed INTEGER NOT NULL DEFAULT 0)');
          this.sql.exec('INSERT INTO schema_info VALUES(1,1)');
          this.sql.exec('CREATE TABLE endpoints(id TEXT PRIMARY KEY,fetchHash TEXT UNIQUE,submitHash TEXT,config TEXT NOT NULL)');
          this.sql.exec('CREATE TABLE events(endpoint TEXT,id TEXT,payload TEXT NOT NULL,created INTEGER NOT NULL,ack INTEGER,attempts INTEGER NOT NULL DEFAULT 0,next INTEGER,hintAccepted INTEGER,lastCode TEXT,PRIMARY KEY(endpoint,id))');
          this.sql.exec('CREATE INDEX pending ON events(endpoint,ack,created,id)');
          this.sql.exec('CREATE INDEX retries ON events(next)');
          for (const e of eps) this.sql.exec('INSERT INTO endpoints VALUES(?,?,?,?)', e.id,e.fetchHash,e.submitHash,e.config);
          this.sql.exec('INSERT INTO events(endpoint,id,payload,created,next) VALUES(?,?,?,?,?)',eps[0].id,'legacy-unknown-expiry','opaque',Date.now(),Date.now());
        });
        await this.ctx.storage.deleteAlarm(); return Response.json({ legacySeeded: true });
      }
      if (path.endsWith('/snapshot')) return Response.json({ version: 2,
        enrollmentConsumed: this.sql.exec('SELECT enrollmentConsumed FROM schema_info').one().enrollmentConsumed,
        endpoints: this.sql.exec('SELECT * FROM endpoints').toArray(),
        events: this.sql.exec('SELECT * FROM events').toArray() });
      if (path.endsWith('/restore')) {
        const copy = await request.json();
        if (copy.version !== 2 || this.sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n) {
          return Response.json({ error: 'restore requires empty store' }, { status: 409 });
        }
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('UPDATE schema_info SET enrollmentConsumed=?', copy.enrollmentConsumed);
          for (const ep of copy.endpoints) this.sql.exec('INSERT INTO endpoints VALUES(?,?,?,?)', ep.id, ep.fetchHash, ep.submitHash, ep.config);
          for (const e of copy.events) this.sql.exec('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            e.endpoint, e.id, e.payload, e.created, e.ack, e.attempts, e.next, e.hintAccepted, e.lastCode, e.expires, e.expired, e.proofHash, e.processed);
        });
        await this.arm(); return Response.json({ restored: true });
      }
      if (path.endsWith('/expire-pairing')) this.sql.exec('UPDATE pairing SET issued=0');
      if (path.endsWith('/lose-alarm')) await this.ctx.storage.deleteAlarm();
      if (path.endsWith('/expire')) this.sql.exec('UPDATE events SET expires=0 WHERE ack IS NULL');
      if (path.endsWith('/repair')) await this.reconcile();
      if (path.endsWith('/retry')) {
        this.sql.exec('UPDATE events SET next=0 WHERE ack IS NULL AND lastCode IS NOT NULL');
        await this.deliverHints();
      }
      if (path.endsWith('/capacity')) {
        const id = (await request.json()).endpoint;
        this.ctx.storage.transactionSync(() => {
          for (let n = 0; n < 1000; n++) this.sql.exec('INSERT OR IGNORE INTO events(endpoint,id,payload,created) VALUES(?,?,?,?)', id, 'capacity-' + n, 'opaque', 0);
        });
      }
      if (path.endsWith('/rollback')) {
        try {
          this.ctx.storage.transactionSync(() => {
            this.sql.exec('UPDATE events SET ack=1,next=NULL');
            this.sql.exec('INSERT INTO events(endpoint,id,payload,created) VALUES(?,?,?,?)', 'broken', 'broken', null, 0);
          });
        } catch { /* Test expects SQLite NOT NULL to roll back the earlier update. */ }
      }
      return Response.json({ events: this.sql.exec('SELECT endpoint,id,created,ack,attempts,next,hintAccepted,lastCode,expires,expired,processed FROM events ORDER BY endpoint,id').toArray(),
        alarm: await this.ctx.storage.getAlarm(), endpointCount: this.sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n });
    });
  }
}
