import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { files } from './migration.js';

const locations = {
  state: 'STATE_PATH', oauth: 'OAUTH_STATE_PATH', bridge: 'BRIDGE_STATE_PATH',
  prompts: 'DRIVE_PROMPTS_FILE', promptsState: 'DRIVE_PROMPTS_STATE_PATH',
  call: 'CALL_STATE_PATH', pool: 'DRIVE_POOL_PATH', dreamPrompt: 'DREAM_PUSH_PROMPT_PATH',
  heartbeat: 'OMBRE_HEARTBEAT_FILE',
};

function parse(text) {
  try { return JSON.parse(text); } catch { throw new Error('Invalid snapshot or data file'); }
}

async function optionalFile(path, required = false) {
  try { return await readFile(path, 'utf8'); } catch (err) {
    if (!required && err.code === 'ENOENT') return undefined;
    throw new Error('Cannot read source file: ' + path);
  }
}

export async function readLegacy(root, env = {}) {
  const documents = {};
  const stateDir = join(root, 'state');
  const promptsDir = env.DRIVE_PROMPTS_FILE ? dirname(env.DRIVE_PROMPTS_FILE) : stateDir;
  for (const [name, file] of Object.entries(files)) {
    const custom = locations[name] && env[locations[name]];
    let folder = stateDir;
    if (name === 'dreamPrompt') folder = join(root, 'configs');
    if (name === 'heartbeat') folder = env.MEMORY_DATA_HOST_PATH || join(root, 'memory-data');
    if (!locations[name]) folder = promptsDir;
    const text = await optionalFile(custom || join(folder, file), name === 'state' || !!custom);
    if (text !== undefined) documents[name] = file.endsWith('.json') ? parse(text) : text;
  }
  const log = await optionalFile(env.TRANSITION_JOURNAL_PATH || join(stateDir, 'transitions.jsonl'), !!env.TRANSITION_JOURNAL_PATH);
  const journal = (log || '').split('\n').filter(Boolean).map(parse);
  return { version: 1, documents, journalCount: journal.length, journal };
}

function digest(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export async function backup(ops) {
  const data = await ops('export');
  const journal = [];
  while (journal.length < data.journalCount) {
    const page = await ops('journal', { after: journal.length });
    if (!page.length) throw new Error('Incomplete journal');
    journal.push(...page.slice(0, data.journalCount - journal.length));
  }
  return { ...data, journal };
}

export async function restore(ops, snapshot) {
  const { journal, ...header } = snapshot;
  if (header.version !== 1 || !header.documents?.state || journal?.length !== header.journalCount) {
    throw new Error('Invalid snapshot');
  }
  const status = await ops('status');
  if (status.initialized || status.journalCount > journal.length) throw new Error('Destination is not empty');
  // A failed upload may have left a committed prefix. Verify it before resuming.
  for (let i = 0; i < status.journalCount; i += 200) {
    const rows = await ops('journal', { after: i });
    if (digest(rows) !== digest(journal.slice(i, Math.min(i + 200, status.journalCount)))) {
      throw new Error('Staged journal differs');
    }
  }
  for (let i = status.journalCount; i < journal.length; i += 200) {
    await ops('journal', { after: i, rows: journal.slice(i, i + 200) });
  }
  return ops('initialize', header);
}

async function main() {
  const [action, path, output] = process.argv.slice(2);
  const save = async (target, data) => {
    if (!target?.endsWith('.snapshot.json')) throw new Error('Use a new .snapshot.json file');
    await writeFile(target, JSON.stringify({ data, sha256: digest(data) }), { flag: 'wx', mode: 0o600 });
  };
  if (action === 'pack') return save(output, await readLegacy(resolve(path), process.env));
  const url = new URL(process.env.MIND_ORIGIN);
  const token = process.env.OPERATIONS_TOKEN;
  if (url.protocol !== 'https:' || url.origin !== process.env.MIND_ORIGIN || !token || token.length < 32) {
    throw new Error('Provide MIND_ORIGIN and OPERATIONS_TOKEN through the environment');
  }
  async function ops(route, body) {
    const res = await fetch(new URL('/_ops/' + route, url), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(route + ' failed: HTTP ' + res.status);
    return res.json();
  }
  if (action === 'backup') return save(path, await backup(ops));
  if (action === 'restore') {
    const { data, sha256 } = parse(await readFile(path, 'utf8'));
    if (digest(data) !== sha256) throw new Error('Checksum mismatch');
    await restore(ops, data);
  } else if (action === 'fresh') {
    await ops('initialize', { fresh: true });
  } else if (action !== 'status') {
    throw new Error('Expected pack, fresh, backup, restore or status');
  }
  console.log(await ops('status'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
