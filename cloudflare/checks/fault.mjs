// Test bundle only. Wrangler's entrypoint never imports this subclass.
import { Mind as Original } from '../worker.js';
import { dispatchAru } from '../aru-adapter.js';
import { Batch } from '../storage.js';
export { default } from '../worker.js';

export class Mind extends Original {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/test-aru-retry' || path === '/test-aru-expire') {
      return this.serial(async () => {
        const batch = new Batch(this.storage);
        const data = batch.get('aruOutbox', { version: 1, items: [] });
        for (const row of data.items) {
          if (path.endsWith('expire')) row.expiresAt = new Date(0).toISOString();
          else row.nextAt = 0;
        }
        batch.set('aruOutbox', data); batch.commit();
        if (path.endsWith('retry')) await dispatchAru(this.storage, this.config);
        return Response.json({ ok: true });
      });
    }
    if (path !== '/inject-failure') return super.fetch(request);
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
