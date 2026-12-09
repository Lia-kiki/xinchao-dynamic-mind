import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { buildSync } from 'esbuild';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const bundle = fault => buildSync({
  entryPoints: [fileURLToPath(new URL(fault ? './fault.mjs' : '../worker.js', import.meta.url))],
  format: 'esm', bundle: true, platform: 'neutral', write: false,
  external: ['node:*', 'cloudflare:*'], loader: { '.md': 'text' },
}).outputFiles[0].text;
const script = bundle(false);
export const origin = 'https://mind.example.test';
export const secret = () => randomBytes(32).toString('hex');
export const bearer = token => ({ authorization: 'Bearer ' + token });

export async function harness(t, overrides = {}, fault = false, extraWorker = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mind-free-'));
  const env = {
    MCP_ENABLED: 'true', SERVICE_TOKEN: secret(), OPERATIONS_TOKEN: secret(),
    OAUTH_ENABLED: 'true', OAUTH_PUBLIC_BASE_URL: origin, OAUTH_APPROVAL_TOKEN: secret(),
    DASHBOARD_ENABLED: 'true', DASHBOARD_PUBLIC_BASE_URL: origin, DASHBOARD_ACCESS_TOKEN: secret(),
    BRIDGE_ENABLED: 'true', BRIDGE_MACHINE_TOKEN: secret(), SHADOW_MODE: 'true', ...overrides,
  };
  const options = () => convertV4MiniflareOptions({
    workers: [{ ...extraWorker, name: 'mind-test', script: fault ? bundle(true) : script, modules: true, bindings: env,
      compatibilityDate: '2026-11-20', compatibilityFlags: ['nodejs_compat'],
      durableObjects: { MIND: { className: 'Mind', useSQLite: true } } }],
    host: '127.0.0.1', resourcePersistencePath: directory,
  });
  let mf = new Miniflare(options());
  t.after(async () => {
    await mf.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const request = (path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') =>
    mf.dispatchFetch(origin + path, {
      method, headers: { 'content-type': 'application/json', ...headers }, redirect: 'manual',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  async function json(path, body, headers, status = 200) {
    const response = await request(path, body, headers);
    assert.equal(response.status, status, path + ' returned ' + response.status);
    return response.json();
  }
  const ops = (path, data, status = path === 'initialize' ? 201 : 200) => json('/_ops/' + path, data, bearer(env.OPERATIONS_TOKEN), status);
  return {
    env, request, json, ops, directory,
    init: (data = { fresh: true }) => ops('initialize', data, 201),
    api: (path, body) => json('/v1/' + path, body, bearer(env.SERVICE_TOKEN)),
    async restart(next = {}) {
      await mf.dispose();
      Object.assign(env, next);
      mf = new Miniflare(options());
    },
  };
}
