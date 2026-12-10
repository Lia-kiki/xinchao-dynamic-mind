// Actual production entrypoint, with no test fixture or staging routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { buildSync } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { sealWakeEvent } from '../vendor/aru-host/wake-send.mjs';

const origin = 'https://production-mailbox.example.test';
const token = () => randomBytes(32).toString('base64url');
const code = buildSync({ entryPoints: [new URL('./worker.js', import.meta.url).pathname], bundle: true,
  write: false, format: 'esm', platform: 'neutral', external: ['node:*', 'cloudflare:*'] }).outputFiles[0].text;
async function app(t) {
  const dir = await mkdtemp(join(tmpdir(), 'aru-production-gates-'));
  const bindings = { MAILBOX_ENABLED: 'true', MAILBOX_PUBLIC_ORIGIN: origin,
    RELAY_BASE_URL: 'https://relay.example.test', REQUIRE_EXPIRY: 'true', REQUIRE_PAIRING: 'true',
    STAGING_ACCEPTANCE: 'false', MAILBOX_INSTANCE: 'phone-live', MAILBOX_OPERATIONS_TOKEN: token(),
    MAILBOX_DISPLAY_NAME: '心潮正式云邮箱（无需 Mac）' };
  const settings = () => convertV4MiniflareOptions({ workers: [{ name: 'production-gates', script: code, modules: true,
    compatibilityDate: '2026-11-20', compatibilityFlags: ['nodejs_compat'], bindings,
    durableObjects: { MAILBOX: { className: 'Mailbox', useSQLite: true } },
    outboundService: async () => Response.json({ accepted: true }, { status: 202 }),
  }], host: '127.0.0.1', resourcePersistencePath: dir });
  let mf = new Miniflare(settings());
  t.after(async () => { await mf.dispose(); await rm(dir, { recursive: true, force: true }); });
  const raw = (path, init) => mf.dispatchFetch(origin + path, init);
  async function request(path, { body, auth, method = body === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const r = await raw(path, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(r.status, status, path); return r.json();
  }
  return { request, raw, bindings, restart: async next => {
    await mf.dispose();
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete bindings[key]; else bindings[key] = value;
    }
    mf = new Miniflare(settings());
  } };
}

test('production entry rejects staging, fixture, foreign origin and unauthenticated management', async t => {
  const h = await app(t);
  assert.equal((await h.request('/.well-known/aru.json')).displayName, '心潮正式云邮箱（无需 Mac）');
  assert.equal((await h.request('/aru/v1/diagnostics')).displayName, '心潮正式云邮箱（无需 Mac）');
  for (const path of ['/_fixture/inspect', '/_fixture/provision', '/_acceptance', '/_acceptance/status', '/mcp', '/_ops/status']) {
    await h.request(path, { status: 404 });
  }
  assert.equal((await h.raw('/health', { headers: { origin: 'https://foreign.example.test' } })).status, 403);
  await h.request('/aru/v1/wake-bridge/endpoints/current', { method: 'PUT', body: {
    schema: 'aru.wake-bridge.registration.v2', endpointId: 'unpaired', fetchToken: token(), submitToken: token(),
    encryptionKeyFingerprint: randomBytes(12).toString('hex'), relayRouteId: '11111111-1111-4111-8111-111111111111', relayWakeToken: token(),
  }, status: 403 });
  const id = (await h.request('/.well-known/aru.json')).serverId;
  await h.restart({ MAILBOX_INSTANCE: 'another-staging-slot', MAILBOX_OPERATIONS_TOKEN: undefined });
  assert.equal((await h.request('/.well-known/aru.json')).serverId, id);
  await h.request('/_ops/status', { status: 404 });
});

test('production pairing and one-shot registration persist ciphertext and ACK after admin removal and restart', async t => {
  const h = await app(t), admin = h.bindings.MAILBOX_OPERATIONS_TOKEN;
  const invite = await h.request('/_ops/pairing/start', { body: {}, auth: admin });
  const pairingToken = new URL(invite.pairingURL).searchParams.get('pairingToken');
  const grant = await h.request('/aru/v1/pair', { body: { pairingToken, deviceLabel: 'Synthetic phone, not a real device' } });
  await h.restart({ ENROLLMENT_ORIGIN: origin, ENROLLMENT_OPENS_AT: new Date(Date.now() - 1000).toISOString(),
    ENROLLMENT_CLOSES_AT: new Date(Date.now() + 60000).toISOString() });
  const r = { schema: 'aru.wake-bridge.registration.v2', endpointId: 'synthetic-production-gate', fetchToken: token(), submitToken: token(),
    encryptionKeyFingerprint: randomBytes(12).toString('hex'), relayRouteId: '11111111-1111-4111-8111-111111111111', relayWakeToken: token() };
  await h.request('/aru/v1/wake-bridge/endpoints/current', { method: 'PUT', body: r, status: 403 });
  await h.request('/aru/v1/wake-bridge/endpoints/current', { method: 'PUT', body: r, auth: token(), status: 403 });
  await h.request('/aru/v1/wake-bridge/endpoints/current', { method: 'PUT', body: r, auth: grant.credentialSecret });
  await h.restart({ MAILBOX_OPERATIONS_TOKEN: undefined, ENROLLMENT_ORIGIN: undefined, ENROLLMENT_OPENS_AT: undefined, ENROLLMENT_CLOSES_AT: undefined });
  await h.request('/_ops/status', { auth: admin, status: 404 });
  const path = '/aru/v1/wake-bridge/endpoints/' + r.endpointId + '/events';
  const bundle = { schema: 'aru.wake-bridge.sender-bundle.v2', triggerId: r.endpointId, submitURL: origin + path,
    submitToken: r.submitToken, encryptionKey: randomBytes(32).toString('base64') };
  const envelope = { ...sealWakeEvent(bundle, 'Synthetic transport only', 'production-gate-001'), expiresAt: new Date(Date.now() + 600000).toISOString() };
  await h.request(path, { body: envelope, auth: r.submitToken, status: 202 });
  await h.restart({});
  const events = (await h.request(path, { auth: r.fetchToken })).events;
  assert.equal(events.length, 1); assert.equal(events[0].sealedPayload, envelope.sealedPayload);
  await h.request(path + '/' + envelope.eventId + '/ack', { body: {}, auth: r.fetchToken });
  await h.restart({});
  await h.request(path, { body: envelope, auth: r.submitToken, status: 202 });
  assert.equal((await h.request(path, { auth: r.fetchToken })).events.length, 0);
});

test('operator-bound native registration cannot be claimed by another sender or reopened after restart', async t => {
  const h = await app(t), admin = h.bindings.MAILBOX_OPERATIONS_TOKEN;
  const r = { schema: 'aru.wake-bridge.registration.v2', endpointId: 'operator-bound-phone', fetchToken: token(), submitToken: token(),
    encryptionKeyFingerprint: randomBytes(12).toString('hex'), relayRouteId: '11111111-1111-4111-8111-111111111111', relayWakeToken: token() };
  const current = '/aru/v1/wake-bridge/endpoints/current';
  await h.restart({ ENROLLMENT_APPROVAL: JSON.stringify({ endpointId: r.endpointId,
    submitHash: createHash('sha256').update(r.submitToken).digest('hex') }),
    ENROLLMENT_ORIGIN: origin, ENROLLMENT_OPENS_AT: new Date(Date.now() - 1000).toISOString(),
    ENROLLMENT_CLOSES_AT: new Date(Date.now() + 60000).toISOString() });
  await h.request(current, { method: 'PUT', body: r, auth: r.fetchToken, status: 403 });
  const invitation = await h.request('/_ops/pairing/start', { body: {}, auth: admin });
  const grant = await h.request('/aru/v1/pair', { body: { pairingToken: new URL(invitation.pairingURL).searchParams.get('pairingToken') } });
  const approval = h.bindings.ENROLLMENT_APPROVAL;
  await h.restart({ ENROLLMENT_APPROVAL: 'null' });
  await h.request(current, { method: 'PUT', body: r, auth: grant.credentialSecret, status: 403 });
  await h.restart({ ENROLLMENT_APPROVAL: approval });
  await h.request(current, { method: 'PUT', body: { ...r, endpointId: 'attacker' }, auth: grant.credentialSecret, status: 403 });
  await h.request(current, { method: 'PUT', body: { ...r, submitToken: token() }, auth: r.fetchToken, status: 403 });
  await h.request(current, { method: 'PUT', body: r, auth: r.fetchToken });
  await h.restart({ ENROLLMENT_APPROVAL: undefined, ENROLLMENT_ORIGIN: undefined,
    ENROLLMENT_OPENS_AT: undefined, ENROLLMENT_CLOSES_AT: undefined });
  await h.request(current, { method: 'PUT', body: r, auth: r.submitToken, status: 401 });
  await h.request(current, { method: 'PUT', body: r, auth: r.fetchToken });
  await h.request(current, { method: 'PUT', body: { ...r, endpointId: 'another' }, auth: grant.credentialSecret, status: 403 });
});
