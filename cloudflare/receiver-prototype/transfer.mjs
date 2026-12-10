import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export function checksum(lines) {
  const h = createHash('sha256'); for (const line of lines) h.update(line + '\n'); return h.digest('hex');
}
export async function backup(ops) {
  const info = await ops('backup/start', {}), lines = [];
  try {
    for (;;) {
      const page = await ops('backup/page?id=' + encodeURIComponent(info.id) + '&after=' + lines.length);
      if (!Array.isArray(page.lines) || page.next !== lines.length + page.lines.length || (!page.lines.length && !page.done)) throw new Error('Invalid backup page');
      lines.push(...page.lines); if (page.done) break;
    }
    if (lines.length !== info.count || checksum(lines) !== info.hash) throw new Error('Backup checksum mismatch');
    return { header: JSON.parse(info.header), lines, count: info.count, hash: info.hash };
  } finally { await ops('backup/finish', { id: info.id }); }
}
export async function restore(ops, data, targetOrigin) {
  if (data.header?.format !== 'aru-cloud-mailbox/2' || data.lines?.length !== data.count || checksum(data.lines) !== data.hash) throw new Error('Invalid backup checksum or format');
  const session = await ops('restore/start', { header: data.header, count: data.count, hash: data.hash, confirmOriginChange: targetOrigin });
  let after = session.next;
  while (after < data.lines.length) {
    const lines = []; let size = 0;
    while (after + lines.length < data.lines.length && lines.length < 100) {
      const line = data.lines[after + lines.length], n = Buffer.byteLength(line);
      if (lines.length && size + n > 512 * 1024) break;
      lines.push(line); size += n;
    }
    const page = await ops('restore/page', { id: session.id, after, lines });
    if (page.next !== after + lines.length) throw new Error('Invalid restore cursor'); after = page.next;
  }
  return ops('restore/commit', { id: session.id });
}
const aad = Buffer.from('aru-cloud-mailbox.encrypted.v1');
export function encrypt(data, key) {
  if (key.length !== 32) throw new Error('A 32-byte backup key is required');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(aad);
  return { format: aad.toString(), algorithm: 'AES-256-GCM', iv: iv.toString('base64'),
    ciphertext: Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]).toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}
export function decrypt(envelope, key) {
  if (envelope.format !== aad.toString() || envelope.algorithm !== 'AES-256-GCM' || key.length !== 32) throw new Error('Invalid encrypted backup');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64')); d.setAAD(aad); d.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(envelope.ciphertext, 'base64')), d.final()]));
}
export async function saveBackupFile(file, data, key) {
  if (!file.endsWith('.snapshot.enc')) throw new Error('Private backup suffix required');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if ((await stat(dirname(file))).mode & 0o077) throw new Error('Backup directory must be private');
  await writeFile(file, JSON.stringify(encrypt(data, key)), { mode: 0o600, flag: 'wx' });
}
export async function readBackupFile(file, key) {
  if ((await stat(file)).mode & 0o077) throw new Error('Backup file must be private');
  return decrypt(JSON.parse(await readFile(file, 'utf8')), key);
}
async function main() {
  const [action, file, confirmationFlag, confirmation] = process.argv.slice(2);
  const origin = new URL(process.env.MAILBOX_ORIGIN), token = process.env.MAILBOX_OPERATIONS_TOKEN;
  if (origin.protocol !== 'https:' || origin.origin !== process.env.MAILBOX_ORIGIN || origin.username || !token || token.length < 32) throw new Error('Provide exact HTTPS MAILBOX_ORIGIN and private operations token via environment');
  const keyFile = process.env.MAILBOX_BACKUP_KEY_FILE;
  if (!keyFile || (await stat(keyFile)).mode & 0o077) throw new Error('Backup key file must be private (0600)');
  const key = await readFile(keyFile);
  if (key.length !== 32) throw new Error('Backup key must contain exactly 32 raw bytes');
  async function ops(path, body) {
    const res = await fetch(new URL('/_ops/' + path, origin), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: AbortSignal.timeout(60000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error('Mailbox operation failed: HTTP ' + res.status);
    return res.json();
  }
  if (action === 'status') { console.log(JSON.stringify(await ops('status'))); return; }
  if (!file?.endsWith('.snapshot.enc')) throw new Error('Use a private .snapshot.enc file');
  if (action === 'backup') {
    await saveBackupFile(file, await backup(ops), key);
    console.log('Encrypted consistent backup saved; checksum verified');
  } else if (action === 'restore') {
    if (confirmationFlag !== '--confirm-origin' || confirmation !== origin.origin) throw new Error('Restore requires --confirm-origin matching the empty destination');
    await restore(ops, await readBackupFile(file, key), origin.origin);
    console.log('Full snapshot restored into previously empty mailbox; repair scheduled');
  } else throw new Error('Expected status, backup or restore');
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(() => {
  console.error('Mailbox transfer failed; secrets and snapshot content suppressed. Check permissions, destination emptiness, key, checksum and HTTP status.');
  process.exitCode = 1;
});
