// Optional staging-only acceptance surface. No model, personal state or AES key.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { audit } from './schema.js';
const sha = x => createHash('sha256').update(x).digest('hex');
const reply = (x, status = 200) => Response.json(x, { status, headers: { 'Cache-Control': 'no-store' } });
function allowed(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return false;
  const a = Buffer.from(sha(request.headers.get('authorization') ?? '')), b = Buffer.from(sha('Bearer ' + secret));
  return timingSafeEqual(a, b);
}
const tool = { name: 'aru_cloud_receipt', title: '确认隔离云端邮箱测试已实际处理',
  description: '仅在当前窗口真实收到明确标注的隔离验收消息后调用。传输测试不是真实互动，不调用 xinchao_event。不猜测收件凭证。',
  inputSchema: { type: 'object', additionalProperties: false,
    properties: { endpoint_id: { type: 'string' }, event_id: { type: 'string' }, receipt_token: { type: 'string' } },
    required: ['endpoint_id', 'event_id', 'receipt_token'] },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } };

export async function prepareProbe(box, body) {
  if (box.env.STAGING_ACCEPTANCE !== 'true') return reply({ error: 'not found' }, 404);
  if (!/^probe-[a-zA-Z0-9-]{8,100}$/.test(body?.envelope?.eventId ?? '') || !/^[a-f0-9]{64}$/.test(body?.envelope?.receiptProofHash ?? '')
      || typeof body.envelope.sealedPayload !== 'string' || body.envelope.sealedPayload.length > 192 * 1024
      || body.envelope.schema !== 'aru.wake-bridge.sealed-event.v1' || Date.parse(body.envelope.expiresAt) <= Date.now()
      || !Number.isFinite(Date.parse(body.envelope.expiresAt))) return reply({ error: 'invalid probe' }, 400);
  box.endpoint(body.endpoint);
  const id = body.envelope.eventId;
  const existing = box.sql.exec('SELECT doc FROM acceptance WHERE id=?', id).toArray()[0];
  const doc = { endpoint: body.endpoint, envelope: body.envelope, fireAt: body.fireAt ?? null, preparedAt: Date.now(), firedAt: null };
  if (doc.fireAt !== null && (!Number.isSafeInteger(doc.fireAt) || doc.fireAt < Date.now() || doc.fireAt >= Date.parse(doc.envelope.expiresAt))) return reply({ error: 'invalid schedule' }, 400);
  if (existing) return reply({ error: 'probe already prepared' }, 409);
  if (box.sql.exec('SELECT COUNT(*) AS n FROM acceptance').one().n >= 20) return reply({ error: 'probe limit' }, 429);
  box.sql.exec('INSERT INTO acceptance VALUES(?,?)', id, JSON.stringify(doc));
  await box.arm(); return reply({ id, prepared: true });
}

export async function fireProbe(box, id) {
  const found = box.sql.exec('SELECT doc FROM acceptance WHERE id=?', id).toArray()[0];
  if (!found) return reply({ error: 'probe missing' }, 404);
  const doc = JSON.parse(found.doc);
  if (doc.firedAt) return reply({ fired: true, duplicate: true });
  if (Date.parse(doc.envelope.expiresAt) <= Date.now()) return reply({ error: 'probe expired' }, 410);
  await box.admit(doc.endpoint, doc.envelope);
  doc.firedAt = Date.now();
  box.sql.exec('UPDATE acceptance SET doc=? WHERE id=?', JSON.stringify(doc), id);
  audit(box.sql, 'staging_probe_fired', doc.endpoint, id);
  return reply({ fired: true, duplicate: false });
}

export async function acceptanceRoute(box, request, url, readBody) {
  if (box.env.STAGING_ACCEPTANCE !== 'true') return null;
  if (url.pathname === '/_acceptance' && request.method === 'GET') {
    const nonce = randomBytes(18).toString('base64url');
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>心潮独立云邮箱验收</title><style>body{font:17px system-ui;max-width:50rem;margin:2rem auto;padding:1rem}button,input,select{font:inherit;margin:.5rem;padding:.7rem;max-width:95%}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>独立云邮箱验收</h1><p>这是隔离测试，不修改生产心潮。请勿粘贴生产 Token。关机与通知是否出现由本人如实记录，不由 HTTP 成功推断。</p><input id="key" type="password" placeholder="隔离验收口令" autocomplete="off"><button id="refresh">查看证据</button><p><input id="probe" placeholder="测试编号 probe-…"><button id="fire">发送已准备的测试</button></p><p>Mac 当前状态 <select id="mac"><option value="on">开机</option><option value="off">本人确认已真正关机</option></select></p><p>手机状态 <select id="mode"><option>foreground</option><option>background</option><option>force-quit</option><option>offline-recovery</option></select></p><label><input id="notification" type="checkbox">本人看到了 iOS 通知</label><label><input id="window" type="checkbox">本人在 Aru 窗口看到消息</label><button id="attest">记录本人观察</button><pre id="out"></pre><script nonce="${nonce}">const el=id=>document.getElementById(id);async function call(p,b){const r=await fetch('/_acceptance/'+p,{method:b?'POST':'GET',headers:{authorization:'Bearer '+el('key').value,'content-type':'application/json'},body:b?JSON.stringify(b):undefined});el('out').textContent=JSON.stringify(await r.json(),null,2)}el('refresh').onclick=()=>call('status');el('fire').onclick=()=>call('fire',{id:el('probe').value});el('attest').onclick=()=>call('attest',{id:el('probe').value,macOff:el('mac').value==='off',mode:el('mode').value,notificationSeen:el('notification').checked,windowSeen:el('window').checked});</script></html>`;
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, 'Referrer-Policy': 'no-referrer' } });
  }
  if (url.pathname.startsWith('/_acceptance/')) {
    if (!allowed(request, box.env.ACCEPTANCE_TOKEN)) return reply({ error: 'unauthorized' }, 401);
    if (url.pathname.endsWith('/status') && request.method === 'GET') {
      return reply({ serverTime: Date.now(), probes: box.sql.exec('SELECT id,doc FROM acceptance').toArray().map(x => {
        const doc = JSON.parse(x.doc), event = box.sql.exec('SELECT created,ack,hintAccepted,expired,processed,lastCode FROM events WHERE endpoint=? AND id=?', doc.endpoint, x.id).toArray()[0];
        return { id: x.id, preparedAt: doc.preparedAt, fireAt: doc.fireAt, firedAt: doc.firedAt, observedByUser: doc.observedByUser ?? null, evidence: event ?? null };
      }) });
    }
    if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
    const body = await readBody(request, 4096);
    if (url.pathname.endsWith('/fire')) return fireProbe(box, body.id);
    if (url.pathname.endsWith('/attest')) {
      const found = box.sql.exec('SELECT doc FROM acceptance WHERE id=?', String(body.id)).toArray()[0];
      if (!found || !['foreground','background','force-quit','offline-recovery'].includes(body.mode)
          || ['macOff','notificationSeen','windowSeen'].some(k => typeof body[k] !== 'boolean')) return reply({ error: 'invalid observation' }, 400);
      const doc = JSON.parse(found.doc);
      doc.observedByUser = { at: Date.now(), mode: body.mode, macOff: body.macOff, notificationSeen: body.notificationSeen, windowSeen: body.windowSeen };
      box.sql.exec('UPDATE acceptance SET doc=? WHERE id=?', JSON.stringify(doc), body.id);
      return reply({ observationSaved: true, source: 'user-attestation' });
    }
    return reply({ error: 'not found' }, 404);
  }
  if (url.pathname !== '/mcp') return null;
  if (!allowed(request, box.env.PROCESS_RECEIPT_TOKEN)) return reply({ error: 'unauthorized' }, 401);
  if (request.method !== 'POST') return reply({ error: 'method not allowed' }, 405);
  const payload = await readBody(request, 16384);
  if (payload?.jsonrpc !== '2.0') return reply({ error: 'invalid request' }, 400);
  if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 });
  const respond = result => reply({ jsonrpc: '2.0', id: payload.id, result });
  if (payload.method === 'initialize') return respond({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'aru-mailbox-staging-receipt', version: '1.0.0' } });
  if (payload.method === 'tools/list') return respond({ tools: [tool] });
  if (payload.method !== 'tools/call' || payload.params?.name !== tool.name) return reply({ jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'Method not found' } });
  const a = payload.params.arguments;
  const found = a && typeof a.endpoint_id === 'string' && typeof a.event_id === 'string' && typeof a.receipt_token === 'string' && a.receipt_token.length <= 128
    && box.sql.exec('SELECT * FROM events WHERE endpoint=? AND id=?', a.endpoint_id, a.event_id).toArray()[0];
  const ok = found && found.proofHash && timingSafeEqual(Buffer.from(sha(a.receipt_token)), Buffer.from(found.proofHash));
  let result, isError = false;
  if (!ok || !found.ack || (!found.processed && (found.expired || found.expires <= Date.now()))) { result = { error: 'Receipt denied or expired' }; isError = true; }
  else {
    result = { accepted: true, duplicate: !!found.processed };
    if (!found.processed) box.ctx.storage.transactionSync(() => {
      box.sql.exec('UPDATE events SET processed=? WHERE endpoint=? AND id=?', Date.now(), a.endpoint_id, a.event_id);
      audit(box.sql, 'staging_model_receipt', a.endpoint_id, a.event_id);
    });
  }
  return respond({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError });
}
