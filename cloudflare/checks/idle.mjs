import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { harness } from './harness.mjs';

test('two real one-minute alarms without requests, including rearm', { timeout: 155000 }, async t => {
  const app = await harness(t, { SETTLE_INTERVAL_MINUTES: '1' });
  const { nextAt } = await app.init();
  await delay(125000);
  // Status does not invoke advance(). Only the alarm can have moved the cursor.
  const { schedule } = await app.ops('status');
  assert.equal(schedule.ticks, 2);
  assert.equal(schedule.nextAt, nextAt + 120000);
  const rows = await app.ops('journal', { after: 0 });
  assert.deepEqual(rows.filter(r => r.type === 'settle').map(r => Date.parse(r.at)), [nextAt, nextAt + 60000]);
});
