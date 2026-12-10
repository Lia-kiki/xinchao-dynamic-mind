import { loadAru, nextAruAt, dispatchAru } from './aru-adapter.js';
import { BridgeQueue } from '../src/bridge-queue.js';
import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { loadConfig, validateConfig } from '../src/config.js';
import { migrate, Batch, readDocument } from './storage.js';
import { runtimeFor } from './runtime.js';
import { operations } from './migration.js';
import { boundedBody, route, subscribe } from './http.js';

function error(status) {
  return Response.json({ error: 'request unavailable' }, {
    status, headers: { 'Cache-Control': 'no-store' },
  });
}

function configuration(env) {
  const config = validateConfig(loadConfig(env));
  const required = [config.serviceToken];
  if (config.oauth.enabled) {
    const base = new URL(config.oauth.publicBaseUrl);
    if (base.protocol !== 'https:' || base.origin !== config.oauth.publicBaseUrl) throw new Error('Invalid OAuth origin');
    required.push(config.oauth.approvalToken);
  }
  if (config.dashboard.enabled) required.push(config.dashboard.accessToken);
  if (config.bridge.enabled) required.push(config.bridge.machineToken);
  if (config.mcp.pathToken) required.push(config.mcp.pathToken);
  if (env.OPERATIONS_TOKEN) required.push(env.OPERATIONS_TOKEN);
  if (new Set(required).size !== required.length ||
      required.some(value => !value || value.length < 32 || /^(replace-with|<redacted>)/i.test(value))) {
    throw new Error('Invalid or reused secret');
  }
  config.aru = loadAru(env, config);
  return config;
}

function authorized(request, token) {
  if (!token) return false;
  const actual = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function singleton(env) {
  return env.MIND.get(env.MIND.idFromName('personal-mind-v1'));
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== 'https:') return error(403);
      if ((url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) && request.headers.has('origin')) {
        const allowed = new Set([env.OAUTH_PUBLIC_BASE_URL, ...String(env.MCP_ALLOWED_ORIGINS ?? '').split(',')]);
        if (!allowed.has(request.headers.get('origin'))) return error(403);
      }
      if (url.pathname.startsWith('/_ops/') && !authorized(request, env.OPERATIONS_TOKEN)) return error(404);
      return await singleton(env).fetch(request);
    } catch {
      return error(503);
    }
  },
  async scheduled(_event, env) {
    await singleton(env).repair();
  },
};

export class Mind extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.config = configuration(env);
    this.interval = Math.round(this.config.settleIntervalMinutes * 60000);
    migrate(this.storage);
    this.tail = Promise.resolve();
  }

  // Keep external awaits out of SQLite transactions but prevent any other
  // command from observing or overwriting the same working set.
  serial(fn) {
    const pending = this.tail.then(fn);
    this.tail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  schedule() {
    return readDocument(this.storage.sql, 'schedule', null);
  }

  async arm() {
    const schedule = this.schedule();
    if (!schedule) return;
    const dueAt = Math.min(schedule.nextAt, nextAruAt(this.storage, this.config));
    const alarm = await this.storage.getAlarm();
    // An overdue alarm may already be queued. Rescheduling it on each HTTP
    // request can starve it during a long replay.
    if (alarm === null || (alarm > Date.now() && alarm > dueAt)) {
      await this.storage.setAlarm(Math.max(Date.now() + 1, dueAt));
    }
  }

  repair() {
    return this.serial(() => this.arm());
  }

  async advance() {
    const schedule = this.schedule();
    if (!schedule) return false;
    if (schedule.interval !== this.interval) throw new Error('Interval change requires migration');
    // Run bounded batches, one transaction for each elapsed slot. Never
    // collapse missed intervals into one large jump across day boundaries.
    for (let n = 0; n < 8 && schedule.nextAt <= Date.now(); n++) {
      const batch = new Batch(this.storage);
      const service = await runtimeFor(batch, this.config);
      const at = schedule.nextAt;
      await service.runCycle(new Date(at));
      schedule.nextAt += schedule.interval;
      schedule.ticks++;
      batch.set('schedule', schedule);
      service.commit();
    }
    return schedule.nextAt > Date.now();
  }

  alarm(info = {}) {
    // Lifecycle diagnostics contain counters only, never state or credentials.
    console.info('alarm_started', { retryCount: info.retryCount ?? 0, isRetry: info.isRetry ?? false });
    return this.serial(async () => {
      try {
        if (await this.advance()) await dispatchAru(this.storage, this.config);
      } catch {
        await this.storage.setAlarm(Date.now() + 30000);
        console.warn('cycle_retry_scheduled');
        return;
      }
      await this.arm();
      const next = this.schedule();
      console.info('alarm_completed', { ticks: next?.ticks ?? 0, nextAt: next?.nextAt ?? null });
    });
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const admin = path.startsWith('/_ops/');
    if (admin && !authorized(request, this.env.OPERATIONS_TOKEN)) return error(404);
    let text;
    try {
      text = await boundedBody(request, admin ? 16 * 1024 * 1024 : 256 * 1024);
    } catch {
      return error(413);
    }
    return this.serial(async () => {
      if (admin) {
        let input;
        try { input = JSON.parse(text || '{}'); } catch { return error(400); }
        if (!input || typeof input !== 'object') return error(400);
        if (path === '/_ops/bridge/enqueue' && request.method === 'POST' && this.config.aru?.enabled) {
          if (typeof input.event_id !== 'string' || typeof input.message !== 'string'
              || input.message.length > 4096) return error(400);
          const deliverAfter = input.deliver_after ?? null;
          if (deliverAfter !== null && (typeof deliverAfter !== 'string'
              || !deliverAfter.endsWith('Z') || !Number.isFinite(Date.parse(deliverAfter))
              || Date.parse(deliverAfter) <= Date.now()
              || Date.parse(deliverAfter) > Date.now() + 30 * 60000)) return error(400);
          const batch = new Batch(this.storage);
          const q = new BridgeQueue(null, this.config.bridge,
            batch.store('bridge', { schemaVersion: 1, deliveries: [] }));
          const queued = await q.enqueue({ eventId: input.event_id, reason: 'user_note',
            message: input.message, deliverAfter, ttlHours: 1 });
          batch.commit();
          await this.arm();
          return Response.json({ deliveryId: queued.delivery.id, duplicate: queued.duplicate });
        }
        const result = operations(this.storage, path, request.method, input, this.interval);
        await this.arm();
        return result;
      }
      if (!this.schedule()) return error(503);
      const ready = await this.advance();
      await this.arm();
      if (!ready) return error(503);
      const batch = new Batch(this.storage);
      const service = await runtimeFor(batch, this.config, response => subscribe(this.storage, this.config, response));
      const result = await route(service, request, text);
      service.commit();
      await this.arm();
      return result;
    });
  }
}
