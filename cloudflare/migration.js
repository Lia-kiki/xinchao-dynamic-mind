import { newState } from '../src/engine.js';
import { Batch, readDocument } from './storage.js';

export const files = {
  state: 'state.json',
  oauth: 'oauth.json',
  bridge: 'bridge-queue.json',
  prompts: 'drive-prompts.json',
  promptsState: 'drive-prompts-state.json',
  call: 'call-state.json',
  pool: 'drive-pool-lines.json',
  'drive-pool.json': 'drive-pool.json',
  'drive-mute.json': 'drive-mute.json',
  'scripts-manifest.txt': 'scripts-manifest.txt',
  dreamPrompt: 'dream_push_prompt.md',
  heartbeat: 'heartbeat.json',
};
const maps = ['codes', 'sessions', 'failures', 'lines', 'offsets'];
const names = new Set([...Object.keys(files), ...maps, 'shown', 'aruOutbox']);
const settings = new Set(['prompts', 'drive-pool.json', 'drive-mute.json', 'scripts-manifest.txt', 'dreamPrompt', 'heartbeat']);

function validDocuments(data, allowed) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  for (const [key, value] of Object.entries(data)) {
    if (!allowed.has(key)) return false;
    if (key === 'dreamPrompt' || key === 'scripts-manifest.txt') {
      if (typeof value !== 'string') return false;
    } else if (maps.includes(key)) {
      if (!Array.isArray(value) || value.some(pair => !Array.isArray(pair) || pair.length !== 2)) return false;
    } else if (key === 'shown') {
      if (!Array.isArray(value)) return false;
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  }
  for (const key of ['codes', 'sessions']) {
    if (data[key]?.some(([hash]) => !/^[0-9a-f]{64}$/.test(hash))) return false;
  }
  if (data.heartbeat && !Number.isFinite(Date.parse(data.heartbeat.recordedAt ?? data.heartbeat.recorded_at))) return false;
  if (data.bridge && (data.bridge.schemaVersion !== 1 || !Array.isArray(data.bridge.deliveries))) return false;
  if (data.oauth) {
    if (data.oauth.version !== 1 || !data.oauth.clients) return false;
    for (const field of ['accessTokens', 'refreshTokens']) {
      if (!data.oauth[field] || Object.keys(data.oauth[field]).some(key => !/^[0-9a-f]{64}$/.test(key))) return false;
    }
  }
  return true;
}

function validState(state) {
  return state && Number.isInteger(state.schemaVersion) && state.schemaVersion >= 1 && state.schemaVersion <= 7
    && Number.isInteger(state.revision) && Number.isFinite(Date.parse(state.lastSettledAt))
    && Date.parse(state.lastSettledAt) <= Date.now()
    && Number.isFinite(Date.parse(state.lastConversationAt))
    && state.revision >= 0 && Number.isFinite(state.fatigue)
    && Array.isArray(state.recentDreams) && state.dreamUsage && state.barkUsage
    && state.drives && Object.values(state.drives).every(Number.isFinite)
    && (state.schemaVersion < 7 || Object.keys(newState().drives).every(k => Number.isFinite(state.drives[k])));
}

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

// Journal uploads are append-only and allowed only before activation. An
// expected offset makes retry after an ambiguous transport failure safe.
export function operations(storage, path, method, input, interval) {
  const sql = storage.sql;
  const schedule = readDocument(sql, 'schedule', null);
  const count = sql.exec('SELECT coalesce(max(seq),0) AS n FROM journal').one().n;
  if (path === '/_ops/status' && method === 'GET') {
    return reply({ initialized: !!schedule, schedule, journalCount: count, version: 1 });
  }
  if (path === '/_ops/export' && method === 'GET' && schedule) {
    const documents = {};
    for (const { name } of sql.exec('SELECT DISTINCT name FROM documents')) {
      if (names.has(name)) documents[name] = readDocument(sql, name);
    }
    return reply({ version: 1, documents, schedule, journalCount: count });
  }
  if (path === '/_ops/journal' && method === 'POST') {
    const { after, rows } = input;
    if (!Number.isSafeInteger(after) || after < 0) return reply({ error: 'invalid offset' }, 400);
    if (!rows) {
      return reply(sql.exec('SELECT line FROM journal WHERE seq>? ORDER BY seq LIMIT 200', after)
        .toArray().map(row => JSON.parse(row.line)));
    }
    if (schedule || after !== count) return reply({ error: 'offset or activation conflict' }, 409);
    if (!Array.isArray(rows) || rows.length > 200 || rows.some(row => !row?.type || !row.at)) {
      return reply({ error: 'invalid journal' }, 400);
    }
    storage.transactionSync(() => {
      for (const row of rows) sql.exec('INSERT INTO journal(line) VALUES (?)', JSON.stringify(row));
    });
    return reply({ journalCount: count + rows.length });
  }
  const batch = new Batch(storage);
  if (path === '/_ops/settings' && method === 'POST' && schedule) {
    if (!validDocuments(input, settings)) return reply({ error: 'invalid settings' }, 400);
    for (const [key, value] of Object.entries(input)) batch.set(key, value);
    batch.commit();
    return reply({ updated: Object.keys(input) });
  }
  if (path !== '/_ops/initialize' || method !== 'POST') return reply({ error: 'not found' }, 404);
  if (schedule || sql.exec('SELECT 1 FROM documents LIMIT 1').toArray().length) {
    return reply({ error: 'already initialized' }, 409);
  }
  const fresh = input.fresh === true && Object.keys(input).length === 1;
  const docs = fresh ? { state: newState() } : input.documents;
  if ((fresh && count) || (!fresh && (input.version !== 1 || input.journalCount !== count))
      || !validDocuments(docs, names) || !validState(docs.state)) {
    return reply({ error: 'invalid snapshot or journal count' }, 400);
  }
  const last = Date.parse(docs.state.lastSettledAt);
  const nextAt = input.schedule?.nextAt ?? last + interval;
  if ((input.schedule && (input.schedule.interval !== interval || !Number.isSafeInteger(input.schedule.ticks)
      || input.schedule.ticks < 0)) || !Number.isSafeInteger(nextAt) || nextAt <= last || nextAt > last + interval) {
    return reply({ error: 'invalid schedule' }, 400);
  }
  for (const [key, value] of Object.entries(docs)) batch.set(key, value);
  batch.set('schedule', { nextAt, ticks: input.schedule?.ticks ?? 0, interval });
  batch.commit();
  return reply({ initialized: true, nextAt }, 201);
}
