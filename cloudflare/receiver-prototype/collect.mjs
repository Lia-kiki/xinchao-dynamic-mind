// Read-only collector. Persists across the Mac reboot; no /_ops dependency.
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function assessShutdown(status, baseline, currentBootSeconds) {
  const probe = status.probes.find(p => p.id.startsWith('probe-macoff-'));
  const e = probe?.evidence ?? {};
  const userReportedOff = [...(probe?.observations ?? []), probe?.observedByUser].some(x => x?.macOff === true);
  const rebootObserved = Number.isFinite(currentBootSeconds) && currentBootSeconds > baseline.bootTimeSeconds;
  const during = n => rebootObserved && Number.isFinite(n) && n >= baseline.recordedAt && n < currentBootSeconds * 1000;
  return {
    method: 'user observation plus reboot and independent cloud timestamps; not hardware attestation',
    userReportedOff, rebootObserved,
    cloudAdmissionBeforeReboot: during(e.created),
    phoneAckBeforeReboot: during(e.ack),
    aruReceiptBeforeReboot: during(e.processed),
    evidenceSupportsMacOffTransport: userReportedOff && during(e.created) && during(e.ack),
    evidenceSupportsMacOffProcessing: userReportedOff && during(e.created) && during(e.ack) && during(e.processed),
  };
}
async function main() {
  const args = Object.fromEntries(Array.from({ length: process.argv.slice(2).length / 2 }, (_, n) => process.argv.slice(2 + n * 2, 4 + n * 2)));
  const config = JSON.parse(await readFile(args['--config'], 'utf8'));
  const keys = JSON.parse(await readFile(args['--keys'], 'utf8'));
  const baseline = JSON.parse(await readFile(args['--baseline'], 'utf8'));
  const origin = config.vars.MAILBOX_PUBLIC_ORIGIN, url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !keys.ACCEPTANCE_TOKEN || keys.ACCEPTANCE_TOKEN.length < 32) throw Error('Invalid private collector configuration');
  const response = await fetch(origin + '/_acceptance/status', { redirect: 'manual',
    headers: { authorization: 'Bearer ' + keys.ACCEPTANCE_TOKEN }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error('Read-only collection failed: HTTP ' + response.status);
  const status = await response.json();
  let boot = null;
  if (process.platform === 'darwin') {
    const text = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' });
    boot = Number(text.match(/sec\s*=\s*(\d+)/)?.[1]);
  }
  const output = { collectedAt: Date.now(), source: 'actual isolated cloud acceptance API',
    assessment: assessShutdown(status, baseline, boot), status };
  if (!args['--output']?.endsWith('.json')) throw Error('An explicit JSON evidence output is required');
  await writeFile(args['--output'], JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(output.assessment));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main().catch(() => {
  console.error('Read-only evidence collection failed; credential and private configuration details suppressed.'); process.exitCode = 1;
});
