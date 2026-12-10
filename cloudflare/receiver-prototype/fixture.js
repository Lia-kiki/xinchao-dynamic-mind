// Only bundled by local tests, never by the prototype build entrypoint.
import { Mailbox as Base } from './worker.js';
export { default } from './worker.js';
export class Mailbox extends Base {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/_fixture/')) return super.fetch(request);
    if (path.endsWith('/provision')) { await this.provision(await request.json()); return Response.json({ ok: true }); }
    return this.serial(async () => {
      if (path.endsWith('/snapshot')) return Response.json({ version: 1,
        enrollmentConsumed: this.sql.exec('SELECT enrollmentConsumed FROM schema_info').one().enrollmentConsumed,
        endpoints: this.sql.exec('SELECT * FROM endpoints').toArray(),
        events: this.sql.exec('SELECT * FROM events').toArray() });
      if (path.endsWith('/restore')) {
        const copy = await request.json();
        if (copy.version !== 1 || this.sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n) {
          return Response.json({ error: 'restore requires empty store' }, { status: 409 });
        }
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('UPDATE schema_info SET enrollmentConsumed=?', copy.enrollmentConsumed);
          for (const ep of copy.endpoints) this.sql.exec('INSERT INTO endpoints VALUES(?,?,?,?)', ep.id, ep.fetchHash, ep.submitHash, ep.config);
          for (const e of copy.events) this.sql.exec('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)',
            e.endpoint, e.id, e.payload, e.created, e.ack, e.attempts, e.next, e.hintAccepted, e.lastCode);
        });
        await this.arm(); return Response.json({ restored: true });
      }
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
      return Response.json({ events: this.sql.exec('SELECT endpoint,id,created,ack,attempts,next,hintAccepted,lastCode FROM events ORDER BY endpoint,id').toArray(),
        alarm: await this.ctx.storage.getAlarm(), endpointCount: this.sql.exec('SELECT COUNT(*) AS n FROM endpoints').one().n });
    });
  }
}
