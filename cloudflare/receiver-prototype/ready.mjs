import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { receiver, registration, bundle, sealWakeEvent, token, path, current, base, waitFor } from './checks.mjs';
import { backup, restore, checksum, encrypt, decrypt } from './transfer.mjs';
import { saveBackupFile, readBackupFile } from './transfer.mjs';
import { mkdtemp, rm, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { assessShutdown } from './collect.mjs';

test('discovery exposes only supported mailbox capability; identity survives reconstruction', async t => {
  const h = await receiver(t), manifest = await h.request('/.well-known/aru.json');
  assert.equal(manifest.schema, 'aru.selfhost.manifest.v1');
  assert.deepEqual(Object.keys(manifest.capabilities), ['external-wake-bridge']);
  assert.equal(manifest.transportProfiles[0].baseUrl, base);
  assert.deepEqual(manifest.pairing, { endpoint: '/aru/v1/pair', methods: ['qr-token'] });
  await h.restart(); assert.equal((await h.request('/.well-known/aru.json')).serverId, manifest.serverId);
  assert.equal((await h.request('/health')).schema, 3);
  const denied = await h.raw('/.well-known/aru.json', { headers: { origin: 'https://untrusted.example.test' } });
  assert.equal(denied.status, 403);
});

test('expiry is mandatory; missing, invalid and already-expired submissions cannot become phone messages', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  const b = sealWakeEvent(bundle(r), 'expires fixture', 'expires-fixture');
  for (const [expiresAt, status] of [[undefined,400],['bad',400],[new Date(0).toISOString(),410]]) {
    await h.request(path(r.endpointId), { body: { ...b, expiresAt }, auth: r.submitToken, status });
  }
  assert.equal((await h.inspect()).events.length, 0);
  await h.request(path(r.endpointId), { body: b, auth: r.submitToken, status: 202 });
  await h.request('/_fixture/expire', { body: {} });
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 0);
  await h.request('/_fixture/repair', { body: {} });
  const row = (await h.inspect()).events[0]; assert.ok(row.expired); assert.equal(row.lastCode, 'expired');
  await h.restart();
  await h.request(path(r.endpointId), { body: b, auth: r.submitToken, status: 409 }); // fixture forced a different stored TTL
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 0);
});

test('real expiry Alarm stops retries and keeps tombstone without any HTTP request during wait', async t => {
  const h = await receiver(t, { mode: 'offline' }), r = registration(); await h.provision(r);
  const b = { ...sealWakeEvent(bundle(r), 'short lifetime', 'short-lifetime'), expiresAt: new Date(Date.now() + 600).toISOString() };
  await h.request(path(r.endpointId), { body: b, auth: r.submitToken, status: 202 });
  await delay(900);
  assert.ok((await h.inspect()).events[0].expired); assert.equal((await h.inspect()).alarm, null);
  await h.request(path(r.endpointId), { body: b, auth: r.submitToken, status: 202 });
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 0);
});

test('repair recreates lost Alarm from durable retry schedule after restart', async t => {
  const h = await receiver(t, { mode: 'offline' }), r = registration(); await h.provision(r);
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'repair fixture', 'repair-fixture'), auth: r.submitToken, status: 202 });
  await waitFor(async () => (await h.inspect()).events[0]?.lastCode === 'relay_retry');
  await h.request('/_fixture/lose-alarm', { body: {} }); assert.equal((await h.inspect()).alarm, null);
  await h.restart(); await h.ops('repair', {});
  assert.ok((await h.inspect()).alarm); assert.ok((await h.ops('status')).repairs > 0);
});

test('production backup is immutable under traffic; encrypted roundtrip and full empty-store restore', async t => {
  const h = await receiver(t, { mode: 'offline' }), r = registration(); await h.provision(r);
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'backup one', 'backup-one'), auth: r.submitToken, status: 202 });
  await waitFor(async () => (await h.inspect()).events[0]?.lastCode === 'relay_retry');
  const info = await h.ops('backup/start', {});
  await h.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'backup two', 'backup-two'), auth: r.submitToken, status: 202 });
  const page = await h.ops('backup/page?id=' + info.id + '&after=0');
  assert.equal(page.lines.filter(x => JSON.parse(x).table === 'events').length, 1);
  await h.ops('backup/finish', { id: info.id });
  const copy = await backup(h.ops), key = randomBytes(32), encrypted = encrypt(copy, key);
  assert.equal(JSON.stringify(encrypted).includes(r.relayWakeToken), false);
  assert.deepEqual(decrypt(encrypted, key), copy);
  assert.throws(() => decrypt(encrypted, randomBytes(32)));
  assert.throws(() => decrypt({ ...encrypted, tag: randomBytes(16).toString('base64') }, key));
  const fresh = await receiver(t, { bindings: { RESTORE_ENABLED: 'true', DELIVERY_PAUSED: 'true' } });
  await restore(fresh.ops, copy, base);
  assert.equal((await fresh.ops('status')).serverId, (await h.ops('status')).serverId);
  assert.equal((await fresh.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 2);
  await fresh.ops('restore/start', { header: copy.header, count: copy.count, hash: copy.hash }, 409);
});

test('restore resumes after restart; mismatched prefix and corrupt cross-table records never commit', async t => {
  const source = await receiver(t), r = registration(); await source.provision(r);
  await source.request(path(r.endpointId), { body: sealWakeEvent(bundle(r), 'restore fixture', 'restore-fixture'), auth: r.submitToken, status: 202 });
  const copy = await backup(source.ops);
  const h = await receiver(t, { bindings: { RESTORE_ENABLED: 'true', DELIVERY_PAUSED: 'true' } });
  const start = await h.ops('restore/start', { header: copy.header, count: copy.count, hash: copy.hash });
  await h.ops('restore/page', { id: start.id, after: 0, lines: copy.lines.slice(0,1) });
  await h.restart();
  await h.request(current, { method: 'PUT', body: r, status: 503 });
  const changed = JSON.parse(copy.lines[0]); changed.row.config += ' ';
  await h.ops('restore/page', { id: start.id, after: 0, lines: [JSON.stringify(changed)] }, 409);
  await restore(h.ops, copy, base);
  assert.equal((await h.ops('status')).endpoints, 1);
  const broken = structuredClone(copy), row = broken.lines.findIndex(x => JSON.parse(x).table === 'events');
  const event = JSON.parse(broken.lines[row]); event.row.endpoint = 'orphan'; broken.lines[row] = JSON.stringify(event); broken.hash = checksum(broken.lines);
  const fresh = await receiver(t, { bindings: { RESTORE_ENABLED: 'true', DELIVERY_PAUSED: 'true' } });
  await assert.rejects(restore(fresh.ops, broken, base));
  assert.equal((await fresh.ops('status')).endpoints, 0); assert.equal((await fresh.ops('status')).counts.total, 0);
  assert.equal((await fresh.ops('status')).restoring, true);
});

test('management defaults closed; restore requires separate switch and exact origin confirmation', async t => {
  const h = await receiver(t); await h.request('/_ops/status', { status: 404 });
  await h.request('/_ops/status', { auth: token(), status: 404 });
  await h.ops('restore/start', {}, 403);
  const r = registration(); await h.provision(r); const copy = await backup(h.ops);
  const fresh = await receiver(t, { bindings: { RESTORE_ENABLED: 'true', DELIVERY_PAUSED: 'true' } });
  await fresh.ops('restore/start', { header: { ...copy.header, origin: 'https://another.example.test' }, count: copy.count, hash: copy.hash }, 400);
});

test('staging proof distinguishes relay acceptance, native phone ACK and actual model tool receipt', async t => {
  const processToken = token(), acceptanceToken = token();
  const h = await receiver(t, { bindings: { STAGING_ACCEPTANCE: 'true', PROCESS_RECEIPT_TOKEN: processToken, ACCEPTANCE_TOKEN: acceptanceToken } });
  const r = registration(); await h.provision(r);
  const receipt = token(), envelope = { ...sealWakeEvent(bundle(r), 'staging proof fixture', 'probe-synthetic-001'), receiptProofHash: createHash('sha256').update(receipt).digest('hex') };
  await h.ops('probe', { endpoint: r.endpointId, envelope });
  const body = { id: envelope.eventId };
  await h.request('/_acceptance/fire', { body, auth: acceptanceToken });
  await waitFor(async () => (await h.inspect()).events[0]?.hintAccepted);
  const args = { endpoint_id: r.endpointId, event_id: envelope.eventId, receipt_token: receipt };
  const rpc = a => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aru_cloud_receipt', arguments: a } });
  const call = a => h.request('/mcp', { body: rpc(a), auth: processToken });
  assert.equal((await call(args)).result.isError, true);
  await h.request(path(r.endpointId) + '/' + envelope.eventId + '/ack', { body: {}, auth: r.fetchToken });
  assert.equal((await call({ ...args, receipt_token: token() })).result.isError, true);
  assert.equal((await call(args)).result.structuredContent.duplicate, false);
  assert.equal((await call(args)).result.structuredContent.duplicate, true);
  await h.request('/_acceptance/attest', { body: { ...body, macOff: true, mode: 'background', notificationSeen: true, windowSeen: true }, auth: acceptanceToken });
  const status = await h.request('/_acceptance/status', { auth: acceptanceToken });
  assert.ok(status.probes[0].evidence.processed); assert.equal(status.probes[0].observedByUser.macOff, true);
  assert.equal(JSON.stringify(status).includes(receipt), false);
});

test('released v1 storage migrates once, retains credentials and quarantines unknown expiry', async t => {
  const h = await receiver(t), r = registration(); await h.provision(r);
  await h.request('/_fixture/seed-v1', { body: {} }); await h.restart();
  assert.equal((await h.ops('status')).schema, 3);
  const row = (await h.inspect()).events[0]; assert.equal(row.lastCode, 'expiry_unknown');
  assert.equal((await h.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 0);
  await h.restart(); await h.ops('repair', {});
  assert.equal((await h.inspect()).events.length, 1); assert.equal((await h.inspect()).alarm, null);
});

test('multi-page encrypted backup keeps private filesystem modes and refuses overwrite', async t => {
  const h = await receiver(t, { mode: 'revoked' }), r = registration(); await h.provision(r);
  const b = bundle(r);
  for (let n = 0; n < 6; n++) await h.request(path(r.endpointId), {
    body: sealWakeEvent(b, 'synthetic'.repeat(12000), 'large-page-' + n), auth: r.submitToken, status: 202 });
  const copy = await backup(h.ops); assert.ok(copy.lines.join('\n').length > 512 * 1024);
  const dir = await mkdtemp(join(tmpdir(), 'mailbox-backup-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'backup.snapshot.enc'), key = randomBytes(32);
  await saveBackupFile(file, copy, key);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readBackupFile(file, key), copy);
  await assert.rejects(saveBackupFile(file, copy, key));
  await chmod(file, 0o644); await assert.rejects(readBackupFile(file, key));
  const fresh = await receiver(t, { bindings: { RESTORE_ENABLED: 'true', DELIVERY_PAUSED: 'true' } });
  await restore(fresh.ops, copy, base);
  assert.equal((await fresh.request(path(r.endpointId), { auth: r.fetchToken })).events.length, 6);
});

test('real pairing URL shape, single-use exchange, durable device credential and distinct expiry errors', async t => {
  const h=await receiver(t,{bindings:{REQUIRE_PAIRING:'true'}}),r=registration();
  await h.request(current,{body:r,method:'PUT',status:403});
  const invitation=await h.ops('pairing/start',{}),u=new URL(invitation.pairingURL);
  assert.equal(u.protocol,'aru:');assert.equal(u.hostname,'pair');
  assert.equal(u.searchParams.get('canonicalUrl'),base);
  assert.equal(u.searchParams.get('serverId'),(await h.request('/.well-known/aru.json')).serverId);
  const body={pairingToken:u.searchParams.get('pairingToken'),deviceLabel:'synthetic iPhone'};
  await h.request('/aru/v1/pair',{body:{...body,pairingToken:token()},status:401});
  const grant=await h.request('/aru/v1/pair',{body});
  assert.equal(grant.schema,'aru.selfhost.pairing-grant.v1');assert.equal(grant.credentialScope,'device');
  assert.equal((await h.request('/aru/v1/pair',{body,status:401})).error,'pairing.token_used');
  await h.restart();assert.equal((await h.request('/aru/v1/diagnostics',{auth:grant.credentialSecret})).auth,'ok');
  assert.equal((await h.ops('status')).pairedDevices,1);
  const snap=await backup(h.ops);assert.ok(!JSON.stringify(snap).includes(grant.credentialSecret));
  assert.ok(!JSON.stringify(snap).includes(body.pairingToken));
  await h.ops('pairing/revoke',{deviceId:grant.deviceId});
  assert.equal((await h.request('/aru/v1/diagnostics',{auth:grant.credentialSecret})).auth,'credential.revoked');
  const next=await h.ops('pairing/start',{});
  await h.request('/_fixture/expire-pairing',{body:{}});
  assert.equal((await h.request('/aru/v1/pair',{body:{pairingToken:new URL(next.pairingURL).searchParams.get('pairingToken')},status:401})).error,'pairing.token_expired');
});

test('pairing token race issues one grant; schema-v3 backup restores device auth and consumed token', async t => {
  const h=await receiver(t);const inv=await h.ops('pairing/start',{});
  const body={pairingToken:new URL(inv.pairingURL).searchParams.get('pairingToken')};
  const results=await Promise.all([1,2].map(()=>h.raw('/aru/v1/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})));
  assert.deepEqual(results.map(x=>x.status).sort(),[200,401]);
  const grant=await results.find(x=>x.status===200).json();const copy=await backup(h.ops);
  const fresh=await receiver(t,{bindings:{RESTORE_ENABLED:'true',DELIVERY_PAUSED:'true'}});
  await restore(fresh.ops,copy,base);
  assert.equal((await fresh.request('/aru/v1/diagnostics',{auth:grant.credentialSecret})).auth,'ok');
  assert.equal((await fresh.request('/aru/v1/pair',{body,status:401})).error,'pairing.token_used');
});

test('offline schedules survive restart, never extend source expiry; user observations remain distinct', async t => {
  const key=token(),h=await receiver(t,{bindings:{STAGING_ACCEPTANCE:'true',ACCEPTANCE_TOKEN:key}}),r=registration();await h.provision(r);
  const b=bundle(r);
  for(const id of ['probe-offline-synthetic-001','probe-expiry-synthetic-001']) {
    const envelope={...sealWakeEvent(b,'Synthetic offline test, not a drive event.',id),receiptProofHash:createHash('sha256').update(token()).digest('hex')};
    await h.ops('probe',{endpoint:r.endpointId,envelope});
    const plan=await h.request('/_acceptance/schedule',{body:{id},auth:key});
    assert.ok(plan.fireAt>Date.now());
    assert.equal((await h.request('/_acceptance/schedule',{body:{id},auth:key})).fireAt,plan.fireAt);
  }
  await h.restart();const state=await h.request('/_acceptance/status',{auth:key});
  assert.ok(state.probes.every(p=>p.fireAt));
  const repairCount=state.repairCount;
  assert.equal((await h.request('/_acceptance/status',{auth:key})).repairCount,repairCount);
  await h.ops('repair',{});
  assert.equal((await h.request('/_acceptance/status',{auth:key})).repairCount,repairCount+1);
  const id=state.probes[0].id;
  for(const mode of ['force-quit','offline-recovery'])await h.request('/_acceptance/attest',{body:{id,macOff:true,mode,notificationSeen:false,windowSeen:mode==='offline-recovery'},auth:key});
  const observations=(await h.request('/_acceptance/status',{auth:key})).probes[0].observations;
  assert.deepEqual(observations.map(x=>x.mode),['force-quit','offline-recovery']);
  const page=await h.raw('/_acceptance');const html=await page.text();
  assert.ok(html.includes('仅在本标签页记住口令'));
  assert.ok(page.headers.get('content-security-policy').includes("default-src 'none'"));
  assert.ok(!html.includes(key));
  assert.doesNotThrow(()=>new Script(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]));
});

test('shutdown evidence cannot mistake sleep, later receipts or missing observation for off-Mac success', () => {
  const baseline={bootTimeSeconds:10,recordedAt:20000};
  const status={probes:[{id:'probe-macoff-synthetic',observations:[{macOff:true}],evidence:{created:30000,ack:31000,processed:32000}}]};
  assert.equal(assessShutdown(status,baseline,40).evidenceSupportsMacOffProcessing,true);
  assert.equal(assessShutdown(status,baseline,10).evidenceSupportsMacOffProcessing,false);
  const after=structuredClone(status);after.probes[0].evidence.processed=41000;
  const result=assessShutdown(after,baseline,40);assert.equal(result.evidenceSupportsMacOffTransport,true);assert.equal(result.evidenceSupportsMacOffProcessing,false);
  const unconfirmed=structuredClone(status);unconfirmed.probes[0].observations=[];
  assert.equal(assessShutdown(unconfirmed,baseline,40).evidenceSupportsMacOffTransport,false);
});
