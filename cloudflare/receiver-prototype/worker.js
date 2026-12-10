// Independent mailbox candidate. Not imported by the production mind Worker.
import { DurableObject } from 'cloudflare:workers';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { pairingRoute, pairingOperation } from './pairing.js';
import { migrate, audit } from './schema.js';
import { manifest, mailboxDisplayName } from './discovery.js';
import { operations, restoring, pruneTransfers } from './operations.js';
import { acceptanceRoute, prepareProbe, fireProbe } from './acceptance.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const ENVELOPE = 'aru.wake-bridge.sealed-event.v1';
const REGISTRATION = 'aru.wake-bridge.registration.v2';
const STATUS = 'aru.wake-bridge.registration-status.v2';
const MAX_EVENTS = 1000, MAX_BYTES = 32 * 1024 * 1024;
const instance = env => env.STAGING_ACCEPTANCE === 'true' && /^[a-z0-9-]{1,64}$/.test(env.MAILBOX_INSTANCE ?? '')
  ? env.MAILBOX_INSTANCE : 'isolated-mailbox-v1';
const reply = (body, status = 200) => Response.json(body, { status,
  headers: { 'Cache-Control': 'no-store' } });
class Failure extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
function requireValue(value, bytes) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > bytes) {
    throw new Failure(400, 'wake.invalid_request');
  }
  return value.trim();
}
function registration(body) {
  if (body?.schema !== REGISTRATION) throw new Failure(400, 'wake.registration_schema_unsupported');
  const endpointId = requireValue(body.endpointId, 128);
  const tokens = [body.fetchToken, body.submitToken, body.relayWakeToken];
  if (tokens.some(t => typeof t !== 'string' || Buffer.byteLength(t) < 32 || Buffer.byteLength(t) > 256)
      || new Set(tokens).size !== 3 || !/^[a-f0-9-]{36}$/.test(body.relayRouteId ?? '')
      || !/^[a-f0-9]{24}$/.test(body.encryptionKeyFingerprint ?? '')) {
    throw new Failure(400, 'wake.invalid_request');
  }
  return { endpointId, fetchHash: hash(body.fetchToken), submitHash: hash(body.submitToken),
    relayToken: body.relayWakeToken, relayId: body.relayRouteId, fingerprint: body.encryptionKeyFingerprint };
}
async function readBody(request, max) {
  if (Number(request.headers.get('content-length')) > max) throw new Failure(413, 'wake.body_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new Failure(400, 'wake.invalid_json');
  const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel(); throw new Failure(413, 'wake.body_too_large'); }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Failure(400, 'wake.invalid_json'); }
}
function authorize(request, expected) {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
  const actual = Buffer.from(hash(token));
  const wanted = Buffer.from(expected ?? '');
  if (!token || actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) {
    throw new Failure(401, 'wake.endpoint_unauthorized');
  }
}

export default {
  async fetch(request, env) {
    if (env.ISOLATED_PROTOTYPE !== 'true' && env.MAILBOX_ENABLED !== 'true') return reply({ error: 'mailbox disabled' }, 503);
    const url = new URL(request.url);
    if (env.MAILBOX_PUBLIC_ORIGIN && env.MAILBOX_PUBLIC_ORIGIN !== url.origin) return reply({ error: 'origin rejected' }, 403);
    if (request.headers.has('origin') && request.headers.get('origin') !== url.origin) return reply({ error: 'origin rejected' }, 403);
    if (url.protocol !== 'https:') return reply({ error: 'HTTPS required' }, 403);
    return env.MAILBOX.get(env.MAILBOX.idFromName(instance(env))).fetch(request);
  },
  async scheduled(_event, env) {
    if (env.MAILBOX_ENABLED === 'true' || env.ISOLATED_PROTOTYPE === 'true') await env.MAILBOX.get(env.MAILBOX.idFromName(instance(env))).repair();
  },
};

export class Mailbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql; this.tail = Promise.resolve();
    const secrets = [env.MAILBOX_OPERATIONS_TOKEN, env.ACCEPTANCE_TOKEN, env.PROCESS_RECEIPT_TOKEN].filter(x => x !== undefined);
    if (secrets.some(x => typeof x !== 'string' || x.length < 32) || new Set(secrets).size !== secrets.length) throw new Error('Invalid or reused mailbox secret');
    if (env.MAILBOX_ENABLED === 'true') {
      for (const value of [env.MAILBOX_PUBLIC_ORIGIN, env.RELAY_BASE_URL]) {
        const u = new URL(value);
        if (u.protocol !== 'https:' || u.origin !== value) throw new Error('Invalid mailbox origin');
      }
    }
    migrate(ctx.storage);
  }
  serial(fn) { const p = this.tail.then(fn); this.tail = p.catch(() => {}); return p; }
  endpoint(id) {
    const row = this.sql.exec('SELECT config FROM endpoints WHERE id=?', id).toArray()[0];
    if (!row) throw new Failure(404, 'wake.endpoint_missing');
    return JSON.parse(row.config);
  }
  status(ep) {
    return { schema: STATUS, endpointId: ep.endpointId, encryptionKeyFingerprint: ep.fingerprint,
      relayConfigured: true, updatedAt: ep.updatedAt, lastAttemptAt: ep.lastAttemptAt ?? null,
      lastDeliveredAt: ep.lastDeliveredAt ?? null, lastFailure: ep.lastFailure ?? null };
  }
  store(ep) {
    this.sql.exec('INSERT INTO endpoints VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET fetchHash=excluded.fetchHash,submitHash=excluded.submitHash,config=excluded.config',
      ep.endpointId, ep.fetchHash, ep.submitHash, JSON.stringify(ep));
  }
  // Private binding/RPC fixture provisioning, never routed through public HTTP.
  // A real deployment needs an approved enrollment design, not anonymous first-write.
  provision(body) {
    return this.serial(async () => {
      if (this.env.ISOLATED_PROTOTYPE !== 'true') throw new Error('disabled');
      const ep = registration(body);
      if (this.sql.exec('SELECT id FROM endpoints WHERE id=?', ep.endpointId).toArray().length) throw new Error('Already provisioned');
      this.ctx.storage.transactionSync(() => {
        this.store({ ...ep, updatedAt: Date.now() });
        this.sql.exec('UPDATE schema_info SET enrollmentConsumed=1');
      });
    });
  }
  fetch(request) {
    return this.serial(async () => {
      try { return await this.route(request); }
      catch (e) { return reply({ error: e instanceof Failure ? e.message : 'wake.unavailable' }, e.status ?? 503); }
    });
  }
  async route(request) {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    const current = '/aru/v1/wake-bridge/endpoints/current';
    if (path === '/health' && method === 'GET') return reply({ ok: true, service: 'aru-cloud-mailbox', schema: this.sql.exec('SELECT version FROM schema_info').one().version });
    if (path === '/.well-known/aru.json' && method === 'GET') return reply(manifest(url.origin,
      this.sql.exec('SELECT serverId FROM schema_info').one().serverId, this.env.RELAY_BASE_URL, mailboxDisplayName(this.env)));
    if (path.startsWith('/_ops/')) {
      if (!this.env.MAILBOX_OPERATIONS_TOKEN || this.env.MAILBOX_OPERATIONS_TOKEN.length < 32) return reply({ error: 'not found' }, 404);
      try { authorize(request, hash(this.env.MAILBOX_OPERATIONS_TOKEN)); } catch { return reply({ error: 'not found' }, 404); }
      const action = path.slice(6);
      if (method !== (['status','backup/page'].includes(action) ? 'GET' : 'POST')) return reply({ error: 'method not allowed' }, 405);
      const body = method === 'POST' ? await readBody(request, 1024 * 1024) : undefined;
      if (action.startsWith('pairing/')) return pairingOperation(this, action, body, url.origin) ?? reply({error:'not found'},404);
      if (action === 'probe') return prepareProbe(this, body);
      return operations(this, action, url, body);
    }
    if (restoring(this.sql)) return reply({ error: 'wake.restore_in_progress' }, 503);
    const paired = await pairingRoute(this, request, url, readBody);
    if (paired) return paired;
    const acceptance = await acceptanceRoute(this, request, url, readBody);
    if (acceptance) return acceptance;
    if (path === current && method === 'PUT') {
      const ep = registration(await readBody(request, 64 * 1024));
      let old;
      try { old = this.endpoint(ep.endpointId); } catch (e) { if (e.status !== 404) throw e; }
      if (!old) {
        if (this.env.REQUIRE_PAIRING === 'true') {
          const credential = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
          const paired = this.sql.exec('SELECT COUNT(*) AS n FROM devices WHERE revoked IS NULL').one().n > 0;
          const pinned = this.env.ENROLLMENT_APPROVAL !== undefined;
          let approved;
          if (pinned) {
            try { approved = JSON.parse(this.env.ENROLLMENT_APPROVAL); }
            catch { throw new Failure(503, 'wake.enrollment_configuration_invalid'); }
          }
          // Native registration uses its endpoint fetch token, not necessarily the
          // paired device bearer. An operator may pre-bind exactly one exported
          // sender capability. Never admit arbitrary first-writer registrations.
          const authorized = pinned
            ? approved && approved.endpointId === ep.endpointId && /^[a-f0-9]{64}$/.test(approved.submitHash ?? '') && approved.submitHash === ep.submitHash
            : credential && this.sql.exec('SELECT id FROM devices WHERE hash=? AND revoked IS NULL', hash(credential)).toArray().length > 0;
          if (!paired || !authorized) {
            throw new Failure(403, 'wake.pairing_required');
          }
        }
        // Optional one-shot invitation origin, supplied privately by the operator.
        // No custom mobile header required. Default is closed, and deletion never reopens it.
        const start = Date.parse(this.env.ENROLLMENT_OPENS_AT ?? '');
        const end = Date.parse(this.env.ENROLLMENT_CLOSES_AT ?? '');
        const consumed = this.sql.exec('SELECT enrollmentConsumed FROM schema_info').one().enrollmentConsumed;
        if (consumed || !Number.isFinite(start) || !Number.isFinite(end) || start > Date.now()
            || end <= Date.now() || end <= start || end - start > 15 * 60000
            || this.env.ENROLLMENT_ORIGIN !== url.origin) throw new Failure(403, 'wake.enrollment_closed');
      } else authorize(request, old.fetchHash);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM events WHERE ack IS NOT NULL AND ack<?', Date.now() - 30 * 86400000);
        this.store({ ...old, ...ep, updatedAt: Date.now(), lastFailure: null });
        this.sql.exec('UPDATE schema_info SET enrollmentConsumed=1');
        this.sql.exec('UPDATE events SET next=?,attempts=0,lastCode=NULL,hintAccepted=NULL WHERE endpoint=? AND ack IS NULL AND expired IS NULL AND expires>?', Date.now(), ep.endpointId, Date.now());
        audit(this.sql, old ? 'registration_updated' : 'enrolled', ep.endpointId);
      });
      await this.arm(); return reply(this.status(this.endpoint(ep.endpointId)));
    }
    if (path === current && method === 'DELETE') {
      const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      const found = this.sql.exec('SELECT id FROM endpoints WHERE fetchHash=?', hash(token)).toArray()[0];
      if (!found) throw new Failure(401, 'wake.endpoint_unauthorized');
      const ep = this.endpoint(found.id); authorize(request, ep.fetchHash);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM events WHERE endpoint=?', found.id);
        this.sql.exec('DELETE FROM endpoints WHERE id=?', found.id);
      });
      await this.arm(); return reply(this.status(ep));
    }
    const match = path.match(/^\/aru\/v1\/wake-bridge\/endpoints\/([^/]+)\/events(?:\/([^/]+)(\/ack)?)?$/);
    if (!match) return reply({ error: 'not found' }, 404);
    let id, eventId;
    try { id = decodeURIComponent(match[1]); eventId = match[2] && decodeURIComponent(match[2]); }
    catch { throw new Failure(400, 'wake.invalid_request'); }
    const ep = this.endpoint(id);
    authorize(request, !eventId && method === 'POST' ? ep.submitHash : ep.fetchHash);
    if (eventId) {
      if (method === 'POST' && match[3]) {
        this.sql.exec('UPDATE events SET ack=COALESCE(ack,?),next=NULL WHERE endpoint=? AND id=?', Date.now(), id, eventId);
      } else if (method === 'DELETE' && !match[3]) {
        // Keep an ACK tombstone: otherwise an ambiguous sender retry can resurrect a rejected row.
        this.sql.exec('UPDATE events SET ack=COALESCE(ack,?),next=NULL WHERE endpoint=? AND id=?', Date.now(), id, eventId);
      } else return reply({ error: 'method not allowed' }, 405);
      audit(this.sql, method === 'DELETE' ? 'discarded' : 'phone_ack', id, eventId);
      await this.arm(); return reply(this.status(ep));
    }
    if (method === 'POST') {
      const body = await readBody(request, 256 * 1024);
      return this.admit(id, body);
    }
    if (method === 'GET') {
      let cursor = { createdAt: -1, eventId: '' };
      if (url.searchParams.has('after')) {
        try { cursor = JSON.parse(Buffer.from(url.searchParams.get('after'), 'base64url').toString()); }
        catch { throw new Failure(400, 'wake.cursor_invalid'); }
        if (!Number.isSafeInteger(cursor?.createdAt) || typeof cursor?.eventId !== 'string' || cursor.eventId.length > 128) throw new Failure(400, 'wake.cursor_invalid');
      }
      const rows = this.sql.exec('SELECT id,payload,created FROM events WHERE endpoint=? AND ack IS NULL AND expired IS NULL AND (expires>? OR (expires IS NULL AND ?)) AND (created>? OR (created=? AND id>?)) ORDER BY created,id LIMIT 33',
        id, Date.now(), this.env.REQUIRE_EXPIRY !== 'true' ? 1 : 0, cursor.createdAt, cursor.createdAt, cursor.eventId).toArray();
      const page = rows.slice(0, 32), last = page.at(-1);
      return reply({ schema: 'aru.wake-bridge.event-inventory.v1', endpointId: id,
        nextCursor: rows.length > 32 ? Buffer.from(JSON.stringify({ createdAt: last.created, eventId: last.id })).toString('base64url') : null,
        events: page.map(x => ({ schema: ENVELOPE, eventId: x.id, sealedPayload: x.payload, createdAt: x.created })) });
    }
    return reply({ error: 'method not allowed' }, 405);
  }
  async admit(id, body) {
    if (body?.schema !== ENVELOPE) throw new Failure(400, 'wake.event_schema_unsupported');
    const eventId = requireValue(body.eventId, 128), payload = requireValue(body.sealedPayload, 192 * 1024);
    const expires = body.expiresAt === undefined ? null : Date.parse(body.expiresAt);
    if ((this.env.REQUIRE_EXPIRY === 'true' && expires === null) || (expires !== null && !Number.isFinite(expires))) throw new Failure(400, 'wake.expiry_required');
    const proofHash = body.receiptProofHash ?? null;
    if (proofHash !== null && (this.env.STAGING_ACCEPTANCE !== 'true' || !/^[a-f0-9]{64}$/.test(proofHash))) throw new Failure(400, 'wake.invalid_receipt');
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM events WHERE (ack IS NOT NULL AND ack<?) OR (expired IS NOT NULL AND expired<?)', Date.now() - 30 * 86400000, Date.now() - 30 * 86400000);
      const old = this.sql.exec('SELECT payload,expires,proofHash FROM events WHERE endpoint=? AND id=?', id, eventId).toArray()[0];
      if (old) { if (old.payload !== payload || old.expires !== expires || old.proofHash !== proofHash) throw new Failure(409, 'wake.event_identity_conflict'); return; }
      if (expires !== null && expires <= Date.now()) throw new Failure(410, 'wake.event_expired');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || Buffer.from(payload, 'base64').length < 28) throw new Failure(400, 'wake.invalid_sealed_payload');
      // Reject new writes, never prune an unread event to admit another.
      const usage = this.sql.exec('SELECT COUNT(*) AS n,COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS bytes FROM events WHERE endpoint=?', id).one();
      if (usage.n >= MAX_EVENTS || usage.bytes + Buffer.byteLength(payload) > MAX_BYTES) throw new Failure(507, 'wake.mailbox_full');
      const recent = this.sql.exec('SELECT COUNT(*) AS n FROM events WHERE endpoint=? AND created>=?', id, Date.now() - 60000).one();
      if (recent.n >= 120) throw new Failure(429, 'wake.event_rate_limited');
      this.sql.exec('INSERT INTO events(endpoint,id,payload,created,next,expires,proofHash) VALUES(?,?,?,?,?,?,?)', id, eventId, payload, Date.now(), Date.now(), expires, proofHash);
      audit(this.sql, 'admitted', id, eventId);
    });
    await this.arm(); return reply({ schema: ENVELOPE, eventId, accepted: true }, 202);
  }
  expire() {
    this.ctx.storage.transactionSync(() => {
      for (const row of this.sql.exec('SELECT endpoint,id FROM events WHERE ack IS NULL AND expired IS NULL AND expires<=?', Date.now())) {
        this.sql.exec("UPDATE events SET expired=?,next=NULL,lastCode='expired' WHERE endpoint=? AND id=?", Date.now(), row.endpoint, row.id);
        audit(this.sql, 'expired', row.endpoint, row.id);
      }
      pruneTransfers(this.sql);
    });
  }
  async arm() {
    this.expire();
    const candidates = [
      this.env.DELIVERY_PAUSED === 'true' ? null : this.sql.exec('SELECT MIN(next) AS n FROM events WHERE ack IS NULL AND expired IS NULL').one().n,
      this.sql.exec('SELECT MIN(expires) AS n FROM events WHERE ack IS NULL AND expired IS NULL').one().n,
      this.sql.exec("SELECT MIN(created)+1800000 AS n FROM transfers WHERE kind='backup'").one().n,
      ...(this.env.STAGING_ACCEPTANCE === 'true' ? this.sql.exec('SELECT doc FROM acceptance').toArray().map(x => JSON.parse(x.doc)).filter(x => !x.firedAt && x.fireAt !== null && Date.parse(x.envelope.expiresAt) > Date.now()).map(x => x.fireAt) : []),
    ].filter(v => v !== null);
    const next = candidates.length ? Math.min(...candidates) : null;
    const current = await this.ctx.storage.getAlarm();
    if (next === null) { if (current !== null) await this.ctx.storage.deleteAlarm(); }
    else if (current === null || (current > Date.now() && current > next)) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
    }
  }
  repair() { return this.serial(() => this.reconcile()); }
  async reconcile() {
    this.sql.exec('UPDATE schema_info SET lastRepair=?,repairs=repairs+1', Date.now());
    await this.arm();
  }
  alarm() { return this.serial(() => this.deliverHints()); }
  async deliverHints() {
    this.expire();
    if (this.env.STAGING_ACCEPTANCE === 'true') {
      for (const row of this.sql.exec('SELECT id,doc FROM acceptance').toArray()) {
        const doc = JSON.parse(row.doc);
        if (!doc.firedAt && doc.fireAt !== null && doc.fireAt <= Date.now() && Date.parse(doc.envelope.expiresAt) > Date.now()) await fireProbe(this, row.id);
      }
    }
    const due = this.env.DELIVERY_PAUSED === 'true' ? [] : this.sql.exec('SELECT * FROM events WHERE ack IS NULL AND expired IS NULL AND next<=? ORDER BY next LIMIT 4', Date.now()).toArray();
    for (const row of due) {
      const ep = this.endpoint(row.endpoint);
      const requestId = createHmac('sha256', ep.relayToken).update(`${row.endpoint}:${row.id}`).digest('base64url');
      const attempts = row.attempts + 1;
      // Persist retry identity before network. Unknown outcomes retry the same relay identity.
      const retryAt = Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(6, attempts - 1));
      this.sql.exec('UPDATE events SET attempts=?,next=? WHERE endpoint=? AND id=?', attempts, retryAt, row.endpoint, row.id);
      ep.lastAttemptAt = Date.now(); let status = 0;
      try {
        const base = new URL(this.env.RELAY_BASE_URL);
        if (base.protocol !== 'https:' || base.origin !== this.env.RELAY_BASE_URL) throw new Error('Invalid relay');
        const response = await fetch(`${base.origin}/aru/v1/wake-relay/routes/${ep.relayId}/requests`, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
          headers: { authorization: `Bearer ${ep.relayToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ schema: 'aru.wake-relay.request.v1', requestId }),
        });
        status = response.status;
        if (!response.ok) throw new Error('Relay rejected');
        this.sql.exec('UPDATE events SET hintAccepted=?,next=NULL,lastCode=NULL WHERE endpoint=? AND id=?', Date.now(), row.endpoint, row.id);
        ep.lastDeliveredAt = Date.now(); ep.lastFailure = null;
        // This is only relay acceptance, never phone admission or mind MCP receipt.
      } catch {
        const permanent = status > 0 && status !== 429 && status < 500;
        this.sql.exec('UPDATE events SET next=?,lastCode=? WHERE endpoint=? AND id=?', permanent ? null : retryAt,
          permanent ? 'relay_paused' : 'relay_retry', row.endpoint, row.id);
        ep.lastFailure = permanent ? 'relay_paused' : 'relay_retry';
      }
      this.store(ep);
    }
    await this.arm();
  }
}
