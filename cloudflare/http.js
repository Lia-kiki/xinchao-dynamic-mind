import { BRIDGE_STREAM_PROTOCOL } from '../src/bridge-queue.js';
import { Batch } from './storage.js';
import { queueFor } from './runtime.js';

export async function boundedBody(request, limit) {
  if (!request.body) return '';
  let size = 0;
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > limit) throw new RangeError('Request too large');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

// Adapt the subset of Node's HTTP interfaces used by the upstream router.
export async function route(service, request, text) {
  const url = new URL(request.url);
  const incoming = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers),
    socket: { remoteAddress: request.headers.get('cf-connecting-ip') ?? 'unknown' },
    async *[Symbol.asyncIterator]() { if (text) yield text; },
  };
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  const outgoing = {
    status: 200,
    setHeader(key, value) { headers.set(key, value); },
    writeHead(status, fields = {}) {
      this.status = status;
      for (const [key, value] of Object.entries(fields)) headers.set(key, value);
      return this;
    },
    end(body) { this.body = body; },
  };
  await service.handle(incoming, outgoing);
  return new Response(outgoing.body ?? null, { status: outgoing.status, headers });
}

// Each stream reads its own durable queue. No cross-request stream handles
// survive eviction. Reconnects replay unacknowledged IDs only.
export function subscribe(storage, config, response) {
  const encoder = new TextEncoder();
  const frame = (event, value) => encoder.encode('event: ' + event + '\ndata: ' + JSON.stringify(value) + '\n\n');
  let timer;
  let wake;
  let closed = false;
  let pollAt = 0;
  let heartbeatAt = Date.now() + 20000;
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform' });
  response.end(new ReadableStream({
    start(controller) {
      controller.enqueue(frame('connected', { protocol: BRIDGE_STREAM_PROTOCOL }));
    },
    async pull(controller) {
      while (!closed) {
        const now = Date.now();
        if (now >= pollAt) {
          const ready = await queueFor(new Batch(storage), config).ready();
          pollAt = now + config.bridge.pollSeconds * 1000;
          if (closed) return;
          for (const item of ready) {
            controller.enqueue(frame('delivery', { protocol: BRIDGE_STREAM_PROTOCOL, deliveryId: item.id }));
          }
          if (ready.length) return;
        }
        if (now >= heartbeatAt) {
          controller.enqueue(encoder.encode(': heartbeat\n\n'));
          heartbeatAt = now + 20000;
          return;
        }
        await new Promise(resolve => {
          wake = resolve;
          timer = setTimeout(resolve, Math.min(pollAt, heartbeatAt) - now);
        });
      }
    },
    cancel() {
      closed = true;
      clearTimeout(timer);
      wake?.();
    },
  }));
}
