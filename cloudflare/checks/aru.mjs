import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { newState } from '../../src/engine.js';
import { seal } from '../aru-adapter.js';
import { sealWakeEvent } from '../vendor/aru-host/wake-send.mjs';
import { harness, bearer, origin, secret } from './harness.mjs';
import { backup, restore } from '../transfer.mjs';

const sha = s => createHash('sha256').update(s).digest('hex');
const fixtureBundle = () => ({
  schema: 'aru.wake-bridge.sender-bundle.v2', triggerId: 'synthetic-trigger',
  submitURL: 'https://aru-fixture.example.test/aru/v1/wake-bridge/endpoints/synthetic-trigger/events',
  submitToken: secret(), encryptionKey: randomBytes(32).toString('base64'),
});
function decrypt(bundle, sealed) {
  const bytes = Buffer.from(sealed.sealedPayload, 'base64');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(bundle.encryptionKey, 'base64'), bytes.subarray(0, 12));
  d.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(bytes.subarray(12, -16)), d.final()]));
}
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
async function waitFor(fn) {
  for (let n = 0; n < 100; n++) { const v = await fn(); if (v) return v; await delay(25); }
  assert.fail('Timed out waiting for actual workerd transport alarm');
}

test('Workers encryption matches the official Aru v2 plaintext and GCM framing', async () => {
  const bundle = fixtureBundle(), id = 'delivery-synthetic-001', content = '【心潮】仅用于协议测试。';
  const reference = sealWakeEvent(bundle, content, id);
  const actual = await seal(bundle, id, content);
  assert.equal(actual.schema, reference.schema);
  assert.equal(actual.eventId, reference.eventId);
  assert.deepEqual(decrypt(bundle, actual), decrypt(bundle, reference));
  assert.notEqual(actual.sealedPayload, reference.sealedPayload);
});

async function appFor(t, receiver, bundle = fixtureBundle()) {
  const token = secret(), other = secret(), client = 'synthetic-phone-client';
  const hosts = [];
  const env = { ARU_BRIDGE_ENABLED: 'true', BRIDGE_SELF_SIGNALS: 'true',
    ARU_SENDER_BUNDLE: JSON.stringify(bundle), ARU_OAUTH_CLIENT_ID: client };
  const app = await harness(t, env, true, { outboundService: async request => {
    hosts.push(new URL(request.url).hostname);
    assert.equal(new URL(request.url).hostname, 'aru-fixture.example.test');
    return receiver(await request.json(), request);
  } });
  const record = clientId => ({ clientId, resource: origin + '/mcp', scope: 'xinchao', expiresAt: Date.now() + 3600000 });
  await app.init({ version: 1, journalCount: 0, documents: { state: newState(), oauth: {
    version: 1, clients: { [client]: { clientName: 'Aru fixture', expiresAt: Date.now() + 3600000 } },
    accessTokens: { [sha(token)]: record(client), [sha(other)]: record('another-client') }, refreshTokens: {},
  } } });
  const enqueue = (id = 'synthetic-note-001') => app.ops('bridge/enqueue', { event_id: id, message: '明确的合成传输测试，不代表真实互动。' });
  const receipt = (args, auth = token) => app.json('/mcp', rpc('tools/call', {
    name: 'xinchao_bridge_receipt', arguments: args,
  }), bearer(auth));
  return { ...app, enqueue, receipt, token, other, bundle, hosts };
}
const accepted = body => Response.json({ schema: 'aru.wake-bridge.sealed-event.v1', eventId: body.eventId, accepted: true }, { status: 202 });

test('admin-only delayed transport test uses original queue timing without changing mind state', async t => {
  const sent = [], app = await appFor(t, body => { sent.push(body); return accepted(body); });
  const before = await app.api('state');
  for (const deliver_after of ['invalid', new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 3600000).toISOString()]) {
    await app.ops('bridge/enqueue', { event_id: 'invalid-delayed-transport', message: 'Synthetic transport fixture', deliver_after }, 400);
  }
  const due = Date.now() + 750;
  const body = { event_id: 'delayed-transport-001', message: 'Synthetic delayed transport only, not an interaction.', deliver_after: new Date(due).toISOString() };
  const first = await app.ops('bridge/enqueue', body);
  assert.equal(sent.length, 0);
  assert.equal((await app.ops('bridge/enqueue', body)).duplicate, true);
  await app.restart();
  await waitFor(() => sent[0]);
  assert.ok(Date.now() >= due);
  assert.equal(sent[0].eventId, first.deliveryId);
  const d = (await app.ops('export')).documents.bridge.deliveries.find(x => x.id === first.deliveryId);
  assert.equal(Date.parse(d.expiresAt), due + 3600000);
  assert.deepEqual(await app.api('state'), before);
});

test('mailbox acceptance stays pending; only bound OAuth plus nonce ACKs once after restart', async t => {
  const sent = [];
  const app = await appFor(t, (body, request) => {
    assert.equal(request.headers.get('authorization'), 'Bearer ' + app.bundle.submitToken);
    sent.push(body); return accepted(body);
  });
  const before = await app.api('state');
  const { deliveryId } = await app.enqueue();
  await waitFor(() => sent[0]);
  const exported = await waitFor(async () => {
    const d = (await app.ops('export')).documents;
    return d.aruOutbox?.items[0]?.status === 'mailbox_accepted' && d;
  });
  assert.equal(exported.bridge.deliveries[0].status, 'pending');
  const text = decrypt(app.bundle, sent[0]).content;
  const args = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
  assert.equal(args.delivery_id, deliveryId);
  assert.ok(!JSON.stringify(exported).includes(args.receipt_token));
  await app.restart();
  const tools = await app.json('/mcp', rpc('tools/list'), bearer(app.token));
  assert.equal(tools.result.tools.length, 4);
  assert.equal((await app.json('/mcp', rpc('tools/list'), bearer(app.other))).result.tools.length, 3);
  assert.equal((await app.receipt(args, app.env.SERVICE_TOKEN)).result.isError, true);
  assert.equal((await app.receipt(args, app.other)).result.isError, true);
  assert.equal((await app.receipt({ ...args, receipt_token: secret() })).result.isError, true);
  const result = (await app.receipt(args)).result;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.duplicate, false);
  assert.equal((await app.receipt(args)).result.structuredContent.duplicate, true);
  await app.restart();
  const after = (await app.ops('export')).documents;
  assert.equal(after.bridge.deliveries[0].status, 'delivered');
  assert.equal(after.aruOutbox.items[0].status, 'received');
  assert.deepEqual(await app.api('state'), before);
  const rows = await app.ops('journal', { after: 0 });
  assert.equal(rows.filter(r => r.type === 'bridge_phone_receipt').length, 1);
});

test('ambiguous HTTP failure retries immutable ciphertext after restart and rejects expired receipts', async t => {
  const sent = [];
  const app = await appFor(t, body => { sent.push(body); return Response.json({}, { status: 503 }); });
  await app.enqueue();
  await waitFor(() => sent[0]);
  await app.restart();
  await app.json('/test-aru-retry', {});
  assert.ok(sent.length >= 2);
  assert.deepEqual(sent[0], sent[1]);
  const d = (await app.ops('export')).documents;
  assert.equal(d.bridge.deliveries[0].status, 'pending');
  const text = decrypt(app.bundle, sent[0]).content;
  const args = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
  await app.json('/test-aru-expire', {});
  assert.equal((await app.receipt(args)).result.isError, true);
});

test('new due delivery is not starved by four already-submitted items', async t => {
  const ids = new Set();
  const app = await appFor(t, body => { ids.add(body.eventId); return accepted(body); });
  for (let n = 0; n < 5; n++) await app.enqueue('synthetic-fairness-' + n);
  await waitFor(() => ids.size === 5);
  assert.equal((await app.ops('export')).documents.bridge.deliveries.filter(x => x.status === 'pending').length, 5);
});

test('outbox backup restores all metadata; a changed destination fails closed', async t => {
  const sent = [];
  const bundle = fixtureBundle();
  const app = await appFor(t, body => { sent.push(body); return accepted(body); }, bundle);
  await app.enqueue();
  await waitFor(async () => (await app.ops('export')).documents.aruOutbox?.items[0]?.status === 'mailbox_accepted');
  const copy = await backup(app.ops);
  const other = await harness(t, {
    ARU_BRIDGE_ENABLED: 'true', BRIDGE_SELF_SIGNALS: 'true', ARU_SENDER_BUNDLE: JSON.stringify(bundle),
    ARU_OAUTH_CLIENT_ID: 'synthetic-phone-client',
  });
  await restore(other.ops, copy);
  assert.deepEqual((await other.ops('export')).documents.aruOutbox, copy.documents.aruOutbox);
  const oldCount = sent.length;
  const replacement = { ...bundle, triggerId: 'different-trigger' };
  await app.restart({ ARU_SENDER_BUNDLE: JSON.stringify(replacement) });
  await app.json('/test-aru-retry', {});
  assert.equal(sent.length, oldCount);
  assert.equal((await app.ops('export')).documents.aruOutbox.items[0].lastCode, 'target_changed');
});


test('redirects and mismatched mailbox acknowledgements fail closed', async t => {
  let mode = 'redirect';
  const bodies = [];
  const app = await appFor(t, body => {
    bodies.push(body);
    if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://unexpected.example.test/events' } });
    if (mode === 'wrong-id') return Response.json({ schema: 'aru.wake-bridge.sealed-event.v1', accepted: true, eventId: 'different-event' }, { status: 202 });
    if (mode === 'not-accepted') return Response.json({ schema: 'aru.wake-bridge.sealed-event.v1', accepted: false, eventId: body.eventId }, { status: 202 });
    return accepted(body);
  });
  await app.enqueue();
  await waitFor(async () => (await app.ops('export')).documents.aruOutbox?.items[0]?.lastCode === 'submission_failed');
  assert.deepEqual([...new Set(app.hosts)], ['aru-fixture.example.test']);
  for (const value of ['wrong-id', 'not-accepted']) {
    mode = value;
    await app.json('/test-aru-retry', {});
    assert.equal((await app.ops('export')).documents.aruOutbox.items[0].lastCode, 'submission_failed');
  }
  mode = 'accepted';
  await app.json('/test-aru-retry', {});
  assert.equal((await app.ops('export')).documents.aruOutbox.items[0].status, 'mailbox_accepted');
  assert.equal((await app.ops('export')).documents.bridge.deliveries[0].status, 'pending');
  assert.ok(bodies.every(body => JSON.stringify(body) === JSON.stringify(bodies[0])));
});


test('self_signal requires receiver opt-in independently of the server switch', async t => {
  const bundle = fixtureBundle(), sent = [];
  const app = await harness(t, { ARU_BRIDGE_ENABLED: 'true', BRIDGE_SELF_SIGNALS: 'true',
    ARU_SENDER_BUNDLE: JSON.stringify(bundle), ARU_OAUTH_CLIENT_ID: 'synthetic-phone-client',
  }, true, { outboundService: async request => {
    const body = await request.json(); sent.push(body); return accepted(body);
  } });
  const now = new Date();
  await app.init({ version: 1, journalCount: 0, documents: { state: newState(now),
    bridge: { schemaVersion: 1, deliveries: [{
      id: 'delivery-synthetic-self-001', eventId: 'synthetic-self-001', reason: 'self_signal',
      message: '合成驱力状态，只用于隔离测试。', status: 'pending', createdAt: now.toISOString(),
      deliverAfter: now.toISOString(), expiresAt: new Date(now.getTime() + 3600000).toISOString(),
      attempts: 0, deliveredAt: null, lastFailureCode: null,
    }] },
  } });
  await app.json('/test-aru-retry', {});
  assert.equal(sent.length, 0);
  assert.equal((await app.ops('status')).schedule.ticks, 0);
  await app.restart({ ARU_BRIDGE_ACCEPT_SELF_SIGNALS: 'true' });
  await app.json('/test-aru-retry', {});
  assert.equal(sent.length, 1);
  assert.ok(decrypt(bundle, sent[0]).content.startsWith('【心潮】'));
  assert.equal((await app.ops('export')).documents.bridge.deliveries[0].status, 'pending');
});
