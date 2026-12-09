import { createHash } from 'node:crypto';
import { receiptTool, receiveAru, aruTools } from './aru-adapter.js';
import { basename } from 'node:path';
import { BridgeQueue } from '../src/bridge-queue.js';
import { DashboardAuth } from '../src/dashboard-auth.js';
import { DrivePool } from '../src/drive-pool.js';
import { CallStateStore } from '../src/drive-prompts.js';
import { NowLines } from '../src/now-lines.js';
import { OAuthProvider } from '../src/oauth-provider.js';
import { createService } from '../src/server.js';
import defaultPrompt from '../configs/dream_push_prompt.md';

class SqlOAuth extends OAuthProvider {
  constructor(config, batch) {
    super(config);
    this.batch = batch;
  }

  async init() {
    if (!this.enabled) return;
    this.state = this.batch.get('oauth', this.state);
    this.codes = new Map(this.batch.get('codes', []));
    this.cleanup();
  }

  authorizationServerMetadata() {
    return { ...super.authorizationServerMetadata(), revocation_endpoint: this.baseUrl + '/oauth/revoke' };
  }

  async handle(request, response, url) {
    if (!this.enabled || request.method !== 'POST' || url.pathname !== '/oauth/revoke') {
      return super.handle(request, response, url);
    }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    let body;
    try {
      body = request.headers['content-type']?.includes('application/json')
        ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    } catch {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'invalid_request' }));
      return true;
    }
    const hash = createHash('sha256').update(String(body?.token ?? '')).digest('hex');
    // Unknown tokens and client mismatches are indistinguishable.
    for (const registry of [this.state.accessTokens, this.state.refreshTokens]) {
      if (registry[hash] && registry[hash].clientId === body?.client_id) delete registry[hash];
    }
    await this.persist();
    response.writeHead(200, { 'Cache-Control': 'no-store' });
    response.end();
    return true;
  }

  // The batch commits token rotation and code consumption together, including
  // failed exchanges which consume the single-use code.
  async persist() {
    this.batch.set('oauth', this.state);
  }
}

class SqlPool extends DrivePool {
  constructor(batch) {
    super();
    this.batch = batch;
  }

  async read() {
    const data = this.batch.get('pool', {});
    return { pools: data.pools ?? {}, recent: data.recent ?? {} };
  }

  async write(value) {
    this.batch.set('pool', value);
  }
}

class SqlCall extends CallStateStore {
  constructor(batch) {
    super();
    this.batch = batch;
  }

  async read() {
    return this.batch.get('call', null);
  }

  async save(value) {
    this.batch.set('call', value);
    return value;
  }
}

export function queueFor(batch, config) {
  const store = batch.store('bridge', { schemaVersion: 1, deliveries: [] });
  return new BridgeQueue(null, config.bridge, store);
}

export async function runtimeFor(batch, config, subscribe) {
  const oauth = new SqlOAuth(config.oauth, batch);
  const dashboardAuth = new DashboardAuth({
    ...config.dashboard,
    ttlSeconds: config.dashboard.sessionTtlSeconds,
    secureCookies: true,
  });
  dashboardAuth.sessions = new Map(batch.get('sessions', []));
  dashboardAuth.failures = new Map(batch.get('failures', []));
  dashboardAuth.prune();
  for (const key of dashboardAuth.failures.keys()) dashboardAuth.rateLimited(key);

  const nowLines = new NowLines();
  nowLines.lines = new Map(batch.get('lines', []));
  nowLines.prune();
  const bodyOffsets = new Map(batch.get('offsets', []));
  for (const [key, value] of bodyOffsets) {
    if (value.until <= Date.now()) bodyOffsets.delete(key);
  }
  const memoryCauseShown = new Set(batch.get('shown', []));
  const service = await createService(config, {
    store: batch.store('state'),
    journal: batch.journal,
    oauth, dashboardAuth, nowLines, bodyOffsets, memoryCauseShown, subscribe,
    bridgeQueue: queueFor(batch, config),
    drivePool: new SqlPool(batch),
    drivePromptStore: batch.store('promptsState', null),
    callStateStore: new SqlCall(batch),
    dreamPrompt: batch.get('dreamPrompt', defaultPrompt),
    heartbeat() {
      const value = batch.get('heartbeat', null);
      return value ? new Date(value.recordedAt ?? value.recorded_at) : null;
    },
    readText(path) {
      const name = path === config.bridge.drivePromptsPath ? 'prompts' : basename(path);
      const value = batch.get(name, null);
      if (value === null) throw new Error('Optional file absent');
      return typeof value === 'string' ? value : JSON.stringify(value);
    },
    additionalTools: request => aruTools(config, oauth, request),
    async mcpExtension(payload, { request }) {
      if (!config.aru?.enabled || payload?.jsonrpc !== '2.0' || payload?.method !== 'tools/call'
          || payload?.params?.name !== receiptTool.name || payload.id === undefined
          || (payload.id !== null && !['string', 'number'].includes(typeof payload.id))) return null;
      let value;
      let isError = false;
      try { value = await receiveAru(batch, config, oauth, request, payload.params.arguments); }
      catch { value = { error: '收件确认被拒绝，请核对窗口实际收到的有效凭证。' }; isError = true; }
      return { status: 200, body: { jsonrpc: '2.0', id: payload.id,
        result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError } } };
    },
    publicError: 'invalid request',
    log(event) {
      if (event.endsWith('_failed')) console.warn(event);
    },
  });

  return {
    ...service,
    commit() {
      if (oauth.enabled) batch.set('codes', [...oauth.codes]);
      batch.set('sessions', [...dashboardAuth.sessions]);
      batch.set('failures', [...dashboardAuth.failures]);
      batch.set('lines', [...nowLines.lines]);
      batch.set('offsets', [...bodyOffsets]);
      batch.set('shown', [...memoryCauseShown]);
      batch.commit();
    },
  };
}
