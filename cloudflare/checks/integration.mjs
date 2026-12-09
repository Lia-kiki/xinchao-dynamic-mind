import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newState, settleState, settleAndApplyConversationEvent, recordDream, dreamAllowed, topDrives } from '../../src/engine.js';
import { ModelClient } from '../../src/model-client.js';
import { recordHandoffNote } from '../../src/handoff-notes.js';
import { bearer, harness, origin, secret } from './harness.mjs';

const snapshot = documents => ({ version: 1, journalCount: 0, documents });
const mcp = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

async function authorize(app) {
  const redirect = 'https://phone.example.test/callback';
  const client = await app.json('/oauth/register', { redirect_uris: [redirect] }, {}, 201);
  const verifier = secret();
  const form = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state: 'mobile',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    resource: origin + '/mcp', scope: 'xinchao',
  });
  const consent = await app.request('/oauth/authorize?' + form);
  assert.equal(consent.status, 200);
  assert.ok(!(await consent.text()).includes(app.env.OAUTH_APPROVAL_TOKEN));
  const post = () => app.request('/oauth/authorize', form.toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  form.set('approval_token', 'invalid');
  assert.equal((await post()).status, 401);
  form.set('approval_token', app.env.OAUTH_APPROVAL_TOKEN);
  const approved = await post();
  assert.equal(approved.status, 302);
  const location = new URL(approved.headers.get('location'));
  assert.equal(location.searchParams.get('state'), 'mobile');
  const code = location.searchParams.get('code');
  assert.ok(code);
  assert.ok(!JSON.stringify(await app.ops('export')).includes(code));
  await app.restart();
  const exchange = { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id };
  const pair = await app.json('/oauth/token', exchange);
  await app.json('/oauth/token', exchange, {}, 400);
  await app.restart();
  const refresh = { grant_type: 'refresh_token', refresh_token: pair.refresh_token, client_id: client.client_id };
  const rotated = await app.json('/oauth/token', refresh);
  await app.json('/oauth/token', refresh, {}, 400);
  assert.ok(rotated.refresh_token && rotated.refresh_token !== pair.refresh_token);
  const stored = JSON.stringify(await app.ops('export'));
  for (const value of [pair.access_token, pair.refresh_token, rotated.access_token, rotated.refresh_token]) {
    assert.ok(value && !stored.includes(value));
  }
  return rotated.access_token;
}

test('OAuth across restarts, HTTP MCP, independent concurrent duplicate requests and windows', async t => {
  const app = await harness(t);
  assert.equal((await app.request('/health')).status, 503);
  await app.init();
  await app.ops('initialize', { fresh: true }, 409);
  const resource = await app.json('/.well-known/oauth-protected-resource/mcp');
  assert.equal(resource.resource, origin + '/mcp');
  const unauth = await app.request('/mcp', mcp('initialize'));
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate'), /resource_metadata/);
  const token = await authorize(app);
  const auth = bearer(token);
  await app.json('/v1/state', undefined, auth, 401);
  await app.json('/_ops/export', undefined, auth, 404);
  async function connect() {
    const res = await app.request('/mcp', mcp('initialize', { protocolVersion: '2025-06-18' }), auth);
    assert.equal((await res.json()).result.serverInfo.version, '3.2.0');
    const id = res.headers.get('mcp-session-id');
    assert.ok(id);
    return { ...auth, 'mcp-session-id': id };
  }
  const a = await connect();
  const b = await connect();
  assert.notEqual(a['mcp-session-id'], b['mcp-session-id']);
  const tools = await app.json('/mcp', mcp('tools/list'), a);
  assert.deepEqual(tools.result.tools.map(v => v.name), ['xinchao_context', 'xinchao_event', 'xinchao_handoff_note']);
  assert.equal((await app.request('/mcp', mcp('notifications/initialized'), a)).status, 202);
  const call = async (headers, name, args) => {
    const data = await app.json('/mcp', mcp('tools/call', { name: 'xinchao_' + name, arguments: args }), headers);
    assert.ok(!data.result.isError);
    return data.result.structuredContent;
  };
  const event = { event_id: 'fixture-event', tone: 'focused', interaction_type: 'task_progress' };
  const attempts = await Promise.all(Array.from({ length: 12 }, () => call(a, 'event', event)));
  assert.equal(attempts.filter(v => v.interaction.applied).length, 1);
  assert.equal(attempts.filter(v => v.duplicate).length, 11);
  const note = { event_id: 'fixture-note', note: 'synthetic-handoff', ttl_hours: 1 };
  assert.equal((await call(a, 'handoff_note', note)).duplicate, false);
  assert.equal((await call(a, 'handoff_note', note)).duplicate, true);
  const before = await app.api('state');
  await app.restart();
  assert.deepEqual(await app.api('state'), before);
  assert.equal((await call(a, 'event', event)).duplicate, true);
  const view = headers => call(headers, 'context', { mode: 'inspect' }).then(v => v.additionalContext);
  assert.match(await view(a), /tone=focused/);
  const other = await view(b);
  assert.doesNotMatch(other, /tone=focused/);
  assert.match(other, /synthetic-handoff/);
  assert.equal((await app.request('/mcp', undefined, a, 'DELETE')).status, 204);
  assert.equal((await app.request('/mcp', undefined, a)).status, 405);
});

test('replay 99 scheduled slots crossing dawn, midnight and sleep with expired handoff', async t => {
  const app = await harness(t);
  const step = 900000;
  const start = Date.now() - 100 * step - 30000;
  const moment = i => new Date(start + i * step);
  const event = { eventId: 'fixture-1', sessionId: 'window-A', sessionState: { tone: 'focused' }, interactionType: 'task_progress' };
  const first = settleAndApplyConversationEvent(newState(moment(0)), event, moment(1));
  const retry = settleAndApplyConversationEvent(first.state, event, moment(1));
  let state = recordHandoffNote(retry.state, {
    sessionId: 'window-A', eventId: 'fixture-note', note: 'expired-fixture', ttlHours: 2, now: moment(1),
  }).state;
  const initial = structuredClone(state);
  const model = new ModelClient({});
  for (let i = 2; i <= 100; i++) {
    const now = moment(i);
    state = settleState(state, now).state;
    if (dreamAllowed(state, now, 6, 4)) {
      state = recordDream(state, { id: 'normalized', createdAt: now.toISOString(), ...model.fallback(topDrives(state)), ombreBucketId: null });
    }
  }
  await app.init(snapshot({ state: initial }));
  for (let attempt = 0; attempt < 20; attempt++) {
    const r = await app.request('/v1/state', undefined, bearer(app.env.SERVICE_TOKEN));
    if (r.status === 200) break;
    assert.equal(r.status, 503);
  }
  const actual = await app.api('state');
  for (const dream of actual.recentDreams) dream.id = 'normalized';
  assert.deepEqual(actual, state);
  const status = await app.ops('status');
  assert.equal(status.schedule.ticks, 99);
  const history = await app.ops('journal', { after: 0 });
  assert.deepEqual(history.filter(row => row.type === 'settle').map(row => row.at),
    Array.from({ length: 99 }, (_, i) => moment(i + 2).toISOString()));
  const view = await app.api('context?mode=inspect&session_id=window-A');
  assert.doesNotMatch(view.additionalContext, /expired-fixture|tone=focused/);
});

test('dashboard, durable bridge queue, SSE IDs, acknowledgement, temporary context and audit', async t => {
  const app = await harness(t);
  await app.init();
  const login = await app.json('/dashboard/session', { access_token: app.env.DASHBOARD_ACCESS_TOKEN, mode: 'header' });
  const dash = bearer(login.token);
  const machine = bearer(app.env.BRIDGE_MACHINE_TOKEN);
  const payload = { event_id: 'note-bridge-1', message: 'private-bridge-fixture' };
  const endpoint = '/dashboard/api/bridge/deliveries';
  const queued = await app.json(endpoint, payload, dash, 201);
  assert.equal((await app.json(endpoint, payload, dash)).duplicate, true);
  await app.api('now-lines', { source: 'clock', text: '短时外接', minutes: 10 });
  await app.api('body', { key: 'walk', hr: 5, minutes: 10 });
  await app.api('call', { active: true });
  await app.api('heartbeat', { session_id: 'phone', event_id: 'heartbeat-1' });
  await app.restart();
  assert.equal((await app.api('now-lines')).lines[0].source, 'clock');
  assert.ok((await app.ops('export')).documents.call.active);
  assert.ok((await app.ops('export')).documents.offsets.length);
  const response = await app.request('/bridge/v1/events', undefined, machine);
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (!text.includes(queued.deliveryId)) {
    const item = await reader.read();
    assert.equal(item.done, false);
    text += item.value;
  }
  await reader.cancel();
  assert.match(text, /event: connected/);
  assert.ok(!text.includes(payload.message));
  const path = '/bridge/v1/deliveries/' + queued.deliveryId;
  await app.json(path, undefined, dash, 401);
  assert.equal((await app.json(path, undefined, machine)).message, payload.message);
  await app.json(path + '/ack', { status: 'retryable_failed' }, machine);
  await app.json(path + '/ack', { status: 'delivered' }, machine);
  await app.restart();
  await app.json(path, undefined, machine, 404);
  const items = (await app.json(endpoint, undefined, dash)).items;
  assert.equal(items[0].status, 'delivered');
  assert.equal(items[0].attempts, 1);
  const audit = await app.api('dashboard/timeline');
  assert.ok(audit.items.some(item => item.type === 'conversation_heartbeat'));
  const visible = JSON.stringify([audit, items, await app.json('/health'), await app.json('/dashboard/api/snapshot', undefined, dash)]);
  for (const value of [payload.message, '短时外接', login.token, ...Object.values(app.env).filter(v => v.length >= 32)]) {
    assert.ok(!visible.includes(value));
  }
});

test('file migration, partial upload resume, non-overwrite and logical backup restore', async t => {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { readLegacy, backup, restore } = await import('../transfer.mjs');
  const { files } = await import('../migration.js');
  const app = await harness(t);
  const root = app.directory;
  const documents = {
    state: { ...newState(), futureField: '测'.repeat(100000) },
    prompts: { hints: { share: '分享。' } }, promptsState: { count: 3 },
    call: { active: false }, pool: { pools: {}, recent: {} },
    'drive-pool.json': { pool: {} }, 'drive-mute.json': { entries: [] },
    'scripts-manifest.txt': 'fixture.sh', dreamPrompt: 'test template',
    heartbeat: { recordedAt: new Date().toISOString() },
    bridge: { schemaVersion: 1, deliveries: [] },
    oauth: { version: 1, clients: {}, accessTokens: {}, refreshTokens: {} },
  };
  for (const dir of ['state', 'configs', 'memory-data']) await mkdir(join(root, dir));
  for (const [key, file] of Object.entries(files)) {
    const dir = key === 'heartbeat' ? 'memory-data' : key === 'dreamPrompt' ? 'configs' : 'state';
    const value = documents[key];
    await writeFile(join(root, dir, file), typeof value === 'string' ? value : JSON.stringify(value));
  }
  const journal = Array.from({ length: 213 }, (_, i) => ({ type: 'settle', id: i, at: new Date().toISOString() }));
  await writeFile(join(root, 'state', 'transitions.jsonl'), journal.map(row => JSON.stringify(row)).join('\n'));
  const data = await readLegacy(root);
  assert.deepEqual(data.documents, documents);
  await app.ops('initialize', snapshot({ state: {} }), 400);
  await app.ops('journal', { after: 0, rows: journal.slice(0, 11) });
  await app.ops('journal', { after: 0, rows: journal.slice(0, 11) }, 409);
  await restore(app.ops, data);
  await app.restart();
  const copy = await backup(app.ops);
  assert.deepEqual(copy.documents, documents);
  assert.deepEqual(copy.journal, journal);
  await assert.rejects(restore(app.ops, data), /not empty/);
  const other = await harness(t);
  await restore(other.ops, copy);
  assert.deepEqual(await backup(other.ops), copy);
});

test('self_signal with imported prompts and durable cooldown, no suggested actions', async t => {
  const app = await harness(t, { BRIDGE_SELF_SIGNALS: 'true', DRIVE_PROMPT_NIGHT_START: '00:00', DRIVE_PROMPT_NIGHT_END: '00:00' });
  const state = newState(new Date(Date.now() - 16 * 60000));
  state.drives.share = 0.96;
  await app.init(snapshot({ state, prompts: { hints: { share: 'fixture-suggestion。' }, held: [] } }));
  await app.api('state');
  await app.restart();
  const { documents } = await app.ops('export');
  assert.equal(documents.promptsState.count, 1);
  assert.equal(documents.bridge.deliveries.length, 1);
  const item = documents.bridge.deliveries[0];
  assert.equal(item.reason, 'self_signal');
  assert.equal(Date.parse(item.expiresAt) - Date.parse(item.createdAt), 3600000);
  assert.ok(!item.message.includes('fixture-suggestion'));
});

test('SQLite fault rolls back documents and audit together, missing alarm is repaired', async t => {
  const app = await harness(t, {}, true);
  await app.init();
  const before = await app.ops('export');
  const result = await app.json('/inject-failure');
  assert.deepEqual(result, { rolledBack: true, missing: null, restored: before.schedule.nextAt });
  await app.restart();
  assert.deepEqual(await app.ops('export'), before);
});

test('separate operator capability, fail-closed configuration, migrations and settings', async t => {
  const app = await harness(t);
  await app.ops('initialize', snapshot({ state: { ...newState(), schemaVersion: 8 } }), 400);
  await app.ops('initialize', snapshot({ state: newState(), codes: [['plaintext', {}]] }), 400);
  await app.init();
  for (const token of [app.env.SERVICE_TOKEN, app.env.BRIDGE_MACHINE_TOKEN, app.env.DASHBOARD_ACCESS_TOKEN]) {
    await app.json('/_ops/export', undefined, bearer(token), 404);
  }
  await app.json('/v1/state', undefined, bearer(app.env.OPERATIONS_TOKEN), 401);
  await app.ops('settings', { state: newState() }, 400);
  const heartbeat = { recordedAt: new Date().toISOString() };
  await app.ops('settings', { heartbeat });
  await app.restart();
  assert.deepEqual((await app.ops('export')).documents.heartbeat, heartbeat);
  const key = secret();
  const unsafe = await harness(t, { SERVICE_TOKEN: key, OPERATIONS_TOKEN: key });
  assert.equal((await unsafe.request('/_ops/status', undefined, bearer(key))).status, 503);
  const disabled = await harness(t, { OPERATIONS_TOKEN: '' });
  assert.equal((await disabled.request('/_ops/export')).status, 404);
});

test('MCP rejects hostile origins and OAuth revocation survives restart', async t => {
  const app = await harness(t);
  await app.init();
  const auth = bearer(app.env.SERVICE_TOKEN);
  await app.json('/mcp', mcp('initialize'), { ...auth, origin: 'https://evil.example' }, 403);
  await app.json('/mcp', mcp('initialize'), { ...auth, origin });
  const token = await authorize(app);
  const clientId = Object.keys((await app.ops('export')).documents.oauth.clients)[0];
  await app.json('/mcp', mcp('initialize'), bearer(token));
  await app.request('/oauth/revoke', { token, client_id: 'wrong-client' });
  await app.json('/mcp', mcp('initialize'), bearer(token));
  assert.equal((await app.request('/oauth/revoke', { token, client_id: clientId })).status, 200);
  await app.restart();
  await app.json('/mcp', mcp('initialize'), bearer(token), 401);
  assert.equal((await app.request('/oauth/revoke', { token: 'unknown', client_id: clientId })).status, 200);
});
