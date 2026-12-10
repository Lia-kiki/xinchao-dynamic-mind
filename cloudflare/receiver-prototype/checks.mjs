import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { buildSync } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash, createDecipheriv } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createWakeBridge } from '../vendor/aru-host/wake-bridge.mjs';
import { sealWakeEvent as referenceSeal } from '../vendor/aru-host/wake-send.mjs';
import { harness, bearer, origin } from '../checks/harness.mjs';
import { newState } from '../../src/engine.js';

const token = () => randomBytes(32).toString('base64url');
const registration = (id = 'synthetic-phone') => ({ schema: 'aru.wake-bridge.registration.v2', endpointId: id,
  fetchToken: token(), submitToken: token(), encryptionKeyFingerprint: randomBytes(12).toString('hex'),
  relayRouteId: '11111111-1111-4111-8111-111111111111', relayWakeToken: token() });
const base = 'https://mailbox.example.test';
const path = id => '/aru/v1/wake-bridge/endpoints/' + id + '/events';
const current = '/aru/v1/wake-bridge/endpoints/current';
const bundle = r => ({ schema: 'aru.wake-bridge.sender-bundle.v2', triggerId: r.endpointId,
  submitURL: base + path(r.endpointId), submitToken: r.submitToken, encryptionKey: randomBytes(32).toString('base64') });
const sealWakeEvent = (...args) => ({ ...referenceSeal(...args), expiresAt: new Date(Date.now() + 3600000).toISOString() });
const code = buildSync({ entryPoints: [new URL('./fixture.js', import.meta.url).pathname], bundle: true,
  write: false, format: 'esm', platform: 'neutral', external: ['node:*', 'cloudflare:*'] }).outputFiles[0].text;
async function waitFor(fn) {
  for (let n = 0; n < 160; n++) { const value = await fn(); if (value) return value; await delay(25); }
  assert.fail('Timed out waiting for real local workerd Alarm');
}
async function receiver(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'aru-mailbox-lab-')), relay = [];
  let mode = options.mode ?? 'ok';
  const bindings = { ISOLATED_PROTOTYPE: 'true', RELAY_BASE_URL: 'https://relay.example.test', MAILBOX_PUBLIC_ORIGIN: base, REQUIRE_EXPIRY: 'true', MAILBOX_OPERATIONS_TOKEN: token(), ...options.bindings };
  const settings = () => convertV4MiniflareOptions({ workers: [{ name: 'receiver-lab', script: code, modules: true,
    compatibilityDate: '2026-11-20', compatibilityFlags: ['nodejs_compat'],
    bindings,
    durableObjects: { MAILBOX: { className: 'Mailbox', useSQLite: true } },
    outboundService: async req => {
      const body = await req.json(); relay.push({ url: req.url, body, authorization: req.headers.get('authorization') });
      if (mode === 'ambiguous') throw new Error('Synthetic lost response after admission');
      const status = mode === 'redirect' ? 302 : mode === 'revoked' ? 401 : mode === 'offline' ? 503 : 202;
      return Response.json({ accepted: status === 202 }, { status,
        headers: status === 302 ? { location: 'https://untrusted.example.test' } : {} });
    } }], host: '127.0.0.1', resourcePersistencePath: dir });
  let mf = new Miniflare(settings());
  t.after(async () => { await mf.dispose(); await rm(dir, { recursive: true, force: true }); });
  async function request(p, { body, auth, method = body === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const response = await mf.dispatchFetch(base + p, { method, headers: { 'content-type': 'application/json', ...(auth ? bearer(auth) : {}) },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), redirect: 'manual' });
    assert.equal(response.status, status, `${method} ${p}`); return response.json();
  }
  return { request, relay, bindings, ops: (p, body, status = 200) => request('/_ops/' + p, {body, auth: bindings.MAILBOX_OPERATIONS_TOKEN, status}), setMode: value => { mode = value; },
    raw: (p, init) => mf.dispatchFetch(base + p, init),
    forward: req => mf.dispatchFetch(req),
    provision: r => request('/_fixture/provision', { body: r }),
    inspect: () => request('/_fixture/inspect'),
    retry: () => request('/_fixture/retry', { body: {} }),
    restart: async (next = {}) => { await mf.dispose(); Object.assign(bindings, next); mf = new Miniflare(settings()); } };
}

test('official v2 sender -> durable mailbox -> simulated phone decryption; not an agent wake', async t => {
  const h = await receiver(t), r = registration(), b = bundle(r);
  await h.provision(r);
  const envelope = sealWakeEvent(b, 'Synthetic content, no real interaction.', 'synthetic-event-001');
  await h.request(path(r.endpointId), { body: envelope, auth: r.submitToken, status: 202 });
  await waitFor(() => h.relay.length);
  const events = (await h.request(path(r.endpointId), { auth: r.fetchToken })).events;
  assert.equal(events.length, 1); assert.deepEqual(events[0].sealedPayload, envelope.sealedPayload);
  const bytes = Buffer.from(events[0].sealedPayload, 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(b.encryptionKey, 'base64'), bytes.subarray(0, 12));
  d.setAuthTag(bytes.subarray(-16));
  const payload = JSON.parse(Buffer.concat([d.update(bytes.subarray(12, -16)), d.final()]));
  assert.equal(payload.content, 'Synthetic content, no real interaction.');
  assert.deepEqual(Object.keys(h.relay[0].body).sort(), ['requestId', 'schema']);
  assert.equal(JSON.stringify(h.relay).includes('Synthetic content'), false);
  assert.equal((await h.inspect()).events[0].ack, null);
});

test('native Host protocol oracle: registration update, POST, conflict, GET, ACK', async t => {
  const h = await receiver(t), r = registration(), b = bundle(r); await h.provision(r);
  let input, result;
  class HttpError extends Error { constructor(status) { super(); this.status = status; } }
  const oracle = createWakeBridge({ state: {}, saveState() {}, async readJSONBody() { return input; },
    sendJSON(_res, status, body) { result = { status, body }; }, HttpError, relayBaseURL: 'https://relay.example.test',
    fetchImpl: async () => ({ ok: true }), now: () => 123 });
  async function reference(p, body, auth, method) {
    input = body; await oracle.route({ method, url: p, headers: bearer(auth) }, {}, p.split('?')[0]); return result;
  }
  await reference(current, r, '', 'PUT');
  const env = sealWakeEvent(b, 'oracle fixture', 'oracle-event-001');
  const flow = [[current, r, r.fetchToken, 'PUT', 200], [path(r.endpointId), env, r.submitToken, 'POST', 202],
    [path(r.endpointId), env, r.submitToken, 'POST', 202], [path(r.endpointId), undefined, r.fetchToken, 'GET', 200],
    [path(r.endpointId) + '/' + env.eventId + '/ack', {}, r.fetchToken, 'POST', 200]];
  for (const [p, body, auth, method, status] of flow) {
    const a = await h.request(p, { body, auth, method, status }); const e = await reference(p, body, auth, method);
    assert.equal(a.schema, e.body.schema); assert.equal(a.endpointId, e.body.endpointId);
    if (a.events) assert.deepEqual(a.events.map(({ createdAt, ...v }) => v), e.body.events.map(({ createdAt, ...v }) => v));
    if (status === 202) assert.deepEqual(a, e.body);
  }
  await h.request(path(r.endpointId), { body: { ...env, sealedPayload: 'different' }, auth: r.submitToken, status: 409 });
  await assert.rejects(reference(path(r.endpointId), { ...env, sealedPayload: 'different' }, r.submitToken, 'POST'), e => e.status === 409);
});

test('phone offline, persistent reopen, concurrent duplicate admission and ACK tombstone', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  const env = sealWakeEvent(bundle(r), 'offline synthetic', 'offline-event-001');
  await Promise.all(Array.from({ length: 8 }, () => h.request(path(r.endpointId), { body: env, auth: r.submitToken, status: 202 })));
  await waitFor(() => h.relay.length);
  await h.restart();
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 1);
  await h.request(path(r.endpointId) + '/' + env.eventId + '/ack', { body: {}, auth: r.fetchToken });
  await h.restart();
  await h.request(path(r.endpointId), { body: env, auth: r.submitToken, status: 202 });
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 0);
  assert.equal((await h.inspect()).alarm, null);
});

test('notification failure/lost response survives restart with the same HMAC identity', async t => {
  const h = await receiver(t, { mode: 'ambiguous' }), r = registration(); await h.provision(r);
  const env = sealWakeEvent(bundle(r), 'retry synthetic', 'retry-event-001');
  await h.request(path(r.endpointId), { body: env, auth: r.submitToken, status: 202 });
  await waitFor(async () => (await h.inspect()).events[0]?.lastCode === 'relay_retry');
  const first = h.relay[0]; await h.restart(); h.setMode('ok'); await h.retry();
  assert.deepEqual(h.relay[1], first);
  const row = (await h.inspect()).events[0]; assert.equal(row.attempts, 2); assert.ok(row.hintAccepted); assert.equal(row.ack, null);
});

test('relay revoke/redirect pauses without leaks; authenticated registration repairs route', async t => {
  for (const mode of ['revoked', 'redirect']) {
    const h = await receiver(t, { mode }), r = registration(); await h.provision(r);
    await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'pause fixture', mode + '-event'), auth: r.submitToken, status: 202 });
    await waitFor(async () => (await h.inspect()).events[0]?.lastCode === 'relay_paused');
    assert.equal((await h.inspect()).alarm, (await h.inspect()).events[0].expires);
    assert.ok(h.relay.every(x => new URL(x.url).hostname === 'relay.example.test'));
    h.setMode('ok'); await h.request(current, { body: r, auth: r.fetchToken, method: 'PUT' });
    await waitFor(async () => (await h.inspect()).events[0]?.hintAccepted);
    assert.equal((await h.inspect()).events[0].ack, null);
  }
});

test('fetch/submit isolation, endpoint isolation, closed enrollment and bounded body errors', async t => {
  const h = await receiver(t), a = registration('synthetic-a'), b = registration('synthetic-b');
  await h.provision(a); await h.provision(b);
  await h.request(current, { body: registration('unknown'), method: 'PUT', status: 403 });
  await h.request(path(a.endpointId), { auth: a.submitToken, status: 401 });
  await h.request(path(a.endpointId), { auth: b.fetchToken, status: 401 });
  await h.request(path(a.endpointId), { body: {}, auth: a.fetchToken, status: 401 });
  await h.request(path(a.endpointId), { body: '{', auth: a.submitToken, status: 400 });
  await h.request(path(a.endpointId), { body: 'x'.repeat(256 * 1024 + 1), auth: a.submitToken, status: 413 });
  await h.request(path(a.endpointId) + '?after=bad-cursor', { auth: a.fetchToken, status: 400 });
  assert.equal((await h.inspect()).events.length, 0);
});

test('pagination survives ACK of previous cursor and transactional failures roll back', async t => {
  const h = await receiver(t, { mode: 'revoked' }), r = registration(); await h.provision(r);
  const b = bundle(r);
  for (let n = 0; n < 35; n++) await h.request(path(r.endpointId), {
    body: sealWakeEvent(b, 'page fixture', `page-${String(n).padStart(3, '0')}`), auth: r.submitToken, status: 202 });
  const page = await h.request(path(r.endpointId), { auth: r.fetchToken }); assert.equal(page.events.length, 32);
  await h.request('/_fixture/rollback', { body: {} });
  assert.ok((await h.inspect()).events.every(e => e.ack === null));
  await h.request(path(r.endpointId) + '/' + page.events.at(-1).eventId + '/ack', { body: {}, auth: r.fetchToken });
  const next = await h.request(path(r.endpointId) + '?after=' + encodeURIComponent(page.nextCursor), { auth: r.fetchToken });
  assert.equal(next.events.length, 3);
});

test('capacity refuses new admissions rather than evicting unread ciphertext', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  await h.request('/_fixture/capacity', { body: { endpoint: r.endpointId } });
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'full fixture', 'extra'), auth: r.submitToken, status: 507 });
  assert.equal((await h.inspect()).events.length, 1000);
});

test('real Alarm makes notification progress without HTTP polling or a running Mac Host', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'no polling fixture', 'alarm-no-poll'), auth: r.submitToken, status: 202 });
  await delay(200); // No receiver request during this interval, no Host process in this fixture.
  assert.equal(h.relay.length, 1);
  assert.equal((await h.inspect()).events[0].ack, null);
});

test('complete mailbox snapshot restores into a new SQLite store, keeps retry identity, refuses overwrite', async t => {
  const h = await receiver(t, { mode: 'offline' }), r = registration(); await h.provision(r);
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'backup fixture', 'backup-event'), auth: r.submitToken, status: 202 });
  await waitFor(async () => (await h.inspect()).events[0]?.lastCode === 'relay_retry');
  const copy = await h.request('/_fixture/snapshot');
  assert.equal(copy.endpoints[0].fetchHash, createHash('sha256').update(r.fetchToken).digest('hex'));
  assert.equal(JSON.stringify(copy).includes(r.fetchToken), false);
  assert.equal(JSON.stringify(copy).includes(r.submitToken), false);
  const fresh = await receiver(t);
  await fresh.request('/_fixture/restore', { body: copy });
  await fresh.request('/_fixture/restore', { body: copy, status: 409 });
  await fresh.retry();
  assert.equal(fresh.relay[0].body.requestId, h.relay[0].body.requestId);
  assert.equal((await fresh.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 1);
});

test('one-shot invitation enrollment is bounded, race-safe, restart-safe and never reopened by deletion', async t => {
  const h = await receiver(t, { bindings: { ENROLLMENT_OPENS_AT: new Date(Date.now() - 1000).toISOString(), ENROLLMENT_CLOSES_AT: new Date(Date.now() + 60000).toISOString(), ENROLLMENT_ORIGIN: base } });
  const a = registration('invite-a'), b = registration('invite-b');
  // Two requests compete for exactly one invitation slot. No phone-specific extra header.
  const results = await Promise.all([a, b].map(r => h.raw(current, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
  const r = results[0].status === 200 ? a : b, other = r === a ? b : a;
  await h.restart();
  await h.request(current, { body: r, auth: r.fetchToken, method: 'PUT' });
  await h.request(current, { body: r, auth: other.fetchToken, method: 'PUT', status: 401 });
  await h.request(current, { auth: r.fetchToken, method: 'DELETE' });
  await h.restart();
  await h.request(current, { body: other, method: 'PUT', status: 403 });
  for (const bindings of [
    { ENROLLMENT_CLOSES_AT: new Date(Date.now() - 1).toISOString(), ENROLLMENT_ORIGIN: base },
    { ENROLLMENT_CLOSES_AT: new Date(Date.now() + 3600000).toISOString(), ENROLLMENT_ORIGIN: base },
    { ENROLLMENT_CLOSES_AT: new Date(Date.now() + 60000).toISOString(), ENROLLMENT_ORIGIN: 'https://wrong.example.test' },
  ]) {
    bindings.ENROLLMENT_OPENS_AT = new Date(Date.now() - 1000).toISOString();
    const closed = await receiver(t, { bindings });
    await closed.request(current, { body: registration(), method: 'PUT', status: 403 });
  }
});

test('two independent workerd services: unchanged mind outbox -> cloud mailbox -> simulated phone -> OAuth receipt', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  const b = bundle(r), auth = token(), client = 'synthetic-phone-client';
  const app = await harness(t, { ARU_BRIDGE_ENABLED: 'true', ARU_SENDER_BUNDLE: JSON.stringify(b), ARU_OAUTH_CLIENT_ID: client }, false,
    { outboundService: req => h.forward(req) });
  await app.init({ version: 1, journalCount: 0, documents: { state: newState(), oauth: {
    version: 1, clients: { [client]: { clientName: 'Synthetic phone', expiresAt: Date.now() + 3600000 } },
    accessTokens: { [createHash('sha256').update(auth).digest('hex')]: { clientId: client, resource: origin + '/mcp', scope: 'xinchao', expiresAt: Date.now() + 3600000 } }, refreshTokens: {} } } });
  const state = await app.api('state');
  await app.ops('bridge/enqueue', { event_id: 'synthetic-cloud-receiver-001', message: 'Synthetic integration test, not a real interaction.' });
  const inventory = await waitFor(async () => { const v = await h.request(path(r.endpointId), { auth: r.fetchToken }); return v.events.length && v; });
  const pending = (await app.ops('export')).documents;
  assert.equal(pending.bridge.deliveries[0].status, 'pending');
  const e = inventory.events[0], bytes = Buffer.from(e.sealedPayload, 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(b.encryptionKey, 'base64'), bytes.subarray(0, 12));
  d.setAuthTag(bytes.subarray(-16));
  const content = JSON.parse(Buffer.concat([d.update(bytes.subarray(12, -16)), d.final()])).content;
  await h.request(path(r.endpointId) + '/' + e.eventId + '/ack', { body: {}, auth: r.fetchToken });
  // Phone SQLite ACK still must not ACK the mind's model-visible receipt.
  assert.equal((await app.ops('export')).documents.bridge.deliveries[0].status, 'pending');
  const args = JSON.parse(content.slice(content.lastIndexOf('\n') + 1));
  const call = () => app.json('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'xinchao_bridge_receipt', arguments: args } }, bearer(auth));
  assert.equal((await call()).result.structuredContent.duplicate, false);
  assert.equal((await call()).result.structuredContent.duplicate, true);
  await app.restart(); await h.restart();
  assert.equal((await app.ops('export')).documents.bridge.deliveries[0].status, 'delivered');
  assert.deepEqual(await app.api('state'), state);
});

export { receiver, registration, bundle, sealWakeEvent, token, path, current, base, waitFor };
