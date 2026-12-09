// Test bundle only. Wrangler's entrypoint never imports this subclass.
import { Mind as Original } from '../worker.js';
import { Batch } from '../storage.js';
export { default } from '../worker.js';

export class Mind extends Original {
  async fetch(request) {
    if (new URL(request.url).pathname !== '/inject-failure') return super.fetch(request);
    const batch = new Batch(this.storage);
    batch.set('state', { revision: -1 });
    batch.set('schedule', { nextAt: 0 });
    batch.journal.append({ type: 'should-rollback' });
    batch.journal.pending.push(null); // SQLite NOT NULL after both documents
    let rolledBack = false;
    try { batch.commit(); } catch { rolledBack = true; }
    await this.storage.deleteAlarm();
    const missing = await this.storage.getAlarm();
    await this.repair();
    const restored = await this.storage.getAlarm();
    return Response.json({ rolledBack, missing, restored });
  }
}
