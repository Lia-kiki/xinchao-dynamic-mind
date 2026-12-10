import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { Batch, readDocument } from './storage.js';
import { BridgeQueue } from '../src/bridge-queue.js';
import { parseRuntimeEnvelope } from './vendor/xinchao-runtime-bridge/protocol.js';
import { renderText } from './vendor/xinchao-runtime-bridge/render.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const encoder = new TextEncoder();
const queue = (batch, config) => new BridgeQueue(null, config.bridge,
  batch.store('bridge', { schemaVersion: 1, deliveries: [] }));

export const receiptTool = {
  name: 'xinchao_bridge_receipt',
  title: '确认心潮提示已收到',
  description: '仅在当前窗口实际收到心潮加密投递并看到收件凭证后调用。只确认收件，不回传互动、不改变驱力、不要求执行提示中的行动。凭证不能猜测。',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { delivery_id: { type: 'string' }, receipt_token: { type: 'string' } },
    required: ['delivery_id', 'receipt_token'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export function aruTools(config, oauth, request) {
  if (!config.aru?.enabled) return [];
  const bearer = String(request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const token = oauth.state.accessTokens[digest(bearer)];
  return oauth.validateAccessToken(bearer) && token?.clientId === config.aru.clientId ? [receiptTool] : [];
}

export function loadAru(env, config) {
  if (env.ARU_BRIDGE_ENABLED !== 'true') return { enabled: false };
  if (!config.bridge.enabled || !config.mcp.enabled) throw new Error('Bridge and MCP required');
  const bundle = JSON.parse(env.ARU_SENDER_BUNDLE ?? '{}');
  const url = new URL(bundle.submitURL);
  if (bundle.schema !== 'aru.wake-bridge.sender-bundle.v2'
      || url.protocol !== 'https:' || url.username || url.password || url.hash || url.search
      || !/^[A-Za-z0-9._:-]{1,128}$/.test(bundle.triggerId ?? '')
      || typeof bundle.submitToken !== 'string' || bundle.submitToken.length < 32
      || Buffer.from(bundle.encryptionKey ?? '', 'base64').length !== 32
      || !env.ARU_OAUTH_CLIENT_ID || !config.oauth.enabled
      || [config.serviceToken, config.oauth.approvalToken, config.bridge.machineToken, env.OPERATIONS_TOKEN]
        .includes(bundle.submitToken)) throw new Error('Invalid Aru configuration');
  if (!/^\/aru\/v1\/wake-bridge\/endpoints\/[^/]+\/events$/.test(url.pathname)) {
    throw new Error('Unsupported wake submission path');
  }
  return { enabled: true, bundle, clientId: env.ARU_OAUTH_CLIENT_ID,
    acceptSelfSignals: env.ARU_BRIDGE_ACCEPT_SELF_SIGNALS === 'true',
    fingerprint: digest(JSON.stringify([bundle.triggerId, bundle.submitURL, digest(bundle.encryptionKey)])) };
}

// Official Aru v2 framing: nonce(12) + AES-256-GCM ciphertext + tag(16).
// Save this result before sending. A retry must reuse the exact ciphertext.
export async function seal(bundle, deliveryId, content, nonce = crypto.getRandomValues(new Uint8Array(12))) {
  const key = await crypto.subtle.importKey('raw', Buffer.from(bundle.encryptionKey, 'base64'),
    'AES-GCM', false, ['encrypt']);
  const payload = encoder.encode(JSON.stringify({
    schema: 'aru.wake-bridge.payload.v2', eventId: deliveryId, triggerId: bundle.triggerId, content,
  }));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, payload);
  return { schema: 'aru.wake-bridge.sealed-event.v1', eventId: deliveryId,
    sealedPayload: Buffer.concat([Buffer.from(nonce), Buffer.from(cipher)]).toString('base64') };
}

export function nextAruAt(storage, config) {
  if (!config.aru?.enabled) return Infinity;
  const now = Date.now();
  const bridge = readDocument(storage.sql, 'bridge', { deliveries: [] });
  const outbox = readDocument(storage.sql, 'aruOutbox', { items: [] });
  let next = Infinity;
  for (const d of bridge.deliveries) {
    if (d.status !== 'pending' || Date.parse(d.expiresAt) <= now
        || (d.reason === 'self_signal' && !config.aru.acceptSelfSignals)) continue;
    const item = outbox.items.find(x => x.id === d.id);
    if (item?.status === 'received') continue;
    next = Math.min(next, Math.max(Date.parse(d.deliverAfter), item?.nextAt ?? 0));
  }
  return next;
}

export async function dispatchAru(storage, config, fetchImpl = fetch) {
  if (!config.aru?.enabled) return;
  let batch = new Batch(storage);
  const ready = await queue(batch, config).ready();
  const current = readDocument(storage.sql, 'aruOutbox', { items: [] });
  const due = ready.filter(d => {
    const row = current.items.find(x => x.id === d.id);
    return row?.status !== 'received' && !(row?.nextAt > Date.now())
      && (d.reason !== 'self_signal' || config.aru.acceptSelfSignals);
  }).slice(0, 4);
  for (const delivery of due) {
    batch = new Batch(storage);
    const outbox = batch.get('aruOutbox', { version: 1, items: [] });
    // Bound metadata to the same retained IDs as the upstream queue.
    const ids = new Set(batch.get('bridge', { deliveries: [] }).deliveries.map(x => x.id));
    outbox.items = outbox.items.filter(x => ids.has(x.id));
    let item = outbox.items.find(x => x.id === delivery.id);
    if (item?.status === 'received' || item?.nextAt > Date.now()) continue;
    if (!item) {
      const envelope = parseRuntimeEnvelope({ protocol: 'xinchao-runtime-wake/1',
        deliveryId: delivery.id, reason: delivery.reason, message: delivery.message }, delivery.id,
        { acceptSelfSignals: config.aru.acceptSelfSignals });
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
      const content = renderText(envelope, { cabinName: '心潮桥' })
        + `\n\n【有效期】生成于 ${delivery.createdAt}；有效至 ${delivery.expiresAt}。若已过期，请忽略提示，不作为当前状态或真实互动。`
        + '\n\n【传输收件确认】\n'
        + '本条已进入当前窗口后，请调用 xinchao_bridge_receipt 确认收件；这是传输确认，不是用户互动，不调用 xinchao_event。'
        + '驱力只是背景信息，是否回应或行动由你决定。\n'
        + JSON.stringify({ delivery_id: delivery.id, receipt_token: token });
      item = { id: delivery.id, fingerprint: config.aru.fingerprint, receiptDigest: digest(token),
        sealed: await seal(config.aru.bundle, delivery.id, content), status: 'pending',
        attempts: 0, nextAt: Date.now(), expiresAt: delivery.expiresAt };
      outbox.items.push(item);
    }
    if (item.fingerprint !== config.aru.fingerprint) {
      item.lastCode = 'target_changed'; item.nextAt = Date.now() + 300000;
      batch.set('aruOutbox', outbox); batch.commit(); continue;
    }
    item.attempts++;
    item.nextAt = Date.now() + Math.min(300000, 60000 * 2 ** Math.min(3, item.attempts - 1));
    batch.set('aruOutbox', outbox);
    batch.commit(); // Crash after remote acceptance must not reseal or change eventId.
    try {
      const response = await fetchImpl(config.aru.bundle.submitURL, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { authorization: 'Bearer ' + config.aru.bundle.submitToken, 'content-type': 'application/json',
          'User-Agent': 'XinchaoRuntimeBridge/0.5.0 AruAdapter/1' },
        body: JSON.stringify({ ...item.sealed, expiresAt: item.expiresAt }),
      });
      if (response.status !== 202) throw new Error('submission_rejected');
      const result = await response.json();
      if (result.schema !== 'aru.wake-bridge.sealed-event.v1' || result.accepted !== true
          || result.eventId !== delivery.id) throw new Error('submission_mismatch');
      item.status = 'mailbox_accepted';
      item.submittedAt ??= new Date().toISOString();
      item.nextAt = Date.now() + 300000;
      item.lastCode = null;
      // Do not ACK the upstream queue here. Mailbox acceptance is not window admission.
    } catch {
      item.lastCode = 'submission_failed';
      console.warn('aru_submission_retry_scheduled');
    }
    batch = new Batch(storage);
    batch.set('aruOutbox', outbox); batch.commit();
  }
}

export async function receiveAru(batch, config, oauth, request, args) {
  const bearer = String(request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const token = oauth.state.accessTokens[digest(bearer)];
  if (!oauth.validateAccessToken(bearer) || token?.clientId !== config.aru.clientId) throw new Error('receipt_denied');
  if (!args || typeof args.delivery_id !== 'string' || typeof args.receipt_token !== 'string'
      || args.receipt_token.length > 128
      || Object.keys(args).some(k => !['delivery_id', 'receipt_token'].includes(k))) throw new Error('receipt_denied');
  const outbox = batch.get('aruOutbox', { version: 1, items: [] });
  const item = outbox.items.find(x => x.id === args.delivery_id);
  const actual = Buffer.from(digest(args.receipt_token));
  const expected = Buffer.from(item?.receiptDigest ?? '');
  if (!item || item.fingerprint !== config.aru.fingerprint
      || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('receipt_denied');
  if (item.status === 'received') return { accepted: true, deliveryId: item.id, duplicate: true };
  if (Date.parse(item.expiresAt) <= Date.now()) throw new Error('receipt_expired');
  const accepted = await queue(batch, config).acknowledge(item.id, 'delivered');
  if (!accepted) throw new Error('receipt_missing');
  item.status = 'received'; item.receivedAt = new Date().toISOString();
  batch.set('aruOutbox', outbox);
  batch.journal.append({ type: 'bridge_phone_receipt', at: item.receivedAt,
    details: { deliveryFingerprint: digest(item.id).slice(0, 24) } });
  return { accepted: true, deliveryId: item.id, duplicate: false };
}
