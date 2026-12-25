import assert from 'node:assert/strict';
import { retryOnce } from '../src/retry.js';

const quiet = { sleepMs: 0, log: () => {} };

let n = 0;
assert.equal(await retryOnce('ok', async () => 1n, async () => { n++; return 'done'; }, quiet), 'done');
assert.equal(n, 1, 'never call again after a success');

n = 0;
const out = await retryOnce('retry', async () => 7n, async () => {
  n++;
  if (n === 1) throw new Error('RPC hiccup');
  return 'sukses kedua';
}, quiet);
assert.equal(out, 'sukses kedua');
assert.equal(n, 2, 'the state did not move, so it gets one more attempt');

n = 0;
let probe = 5n;
await assert.rejects(
  retryOnce('moved', async () => probe, async () => { n++; probe = 4n; throw new Error('failed after the transaction landed'); }, quiet),
  /failed after the transaction landed/,
);
assert.equal(n, 1, 'the money already moved, so a retry is forbidden');

n = 0;
await assert.rejects(
  retryOnce('unknown', async () => { throw new Error('RPC down'); }, async () => { n++; throw new Error('boom'); }, quiet),
  /boom/,
);
assert.equal(n, 1, 'in doubt, stop rather than retry');

n = 0;
await assert.rejects(
  retryOnce('minus', async () => -1n, async () => { n++; throw new Error('boom'); }, quiet),
  /boom/,
);
assert.equal(n, 1, '-1n means unknowable, so do not retry');

n = 0;
await assert.rejects(
  retryOnce('twice', async () => 1n, async () => { n++; throw new Error(`failed-${n}`); }, quiet),
  /failed-2/,
);
assert.equal(n, 2);

// A node a block behind still shows the old number, so it is asked after the pause.
n = 0;
probe = 5n;
await assert.rejects(
  retryOnce('late', async () => probe, async () => { n++; setTimeout(() => void (probe = 4n), 20); throw new Error('boom'); }, { ...quiet, sleepMs: 80 }),
  { landed: true },
);
assert.equal(n, 1, 'the probe ran before the node had caught up');

// Where gas moves the number too, only what the amount explains counts.
const spent = (before: bigint, after: bigint) => before - after > 50n;
for (const [left, tries] of [[997n, 2], [899n, 1]] as const) {
  n = 0;
  probe = 1000n;
  await assert.rejects(retryOnce('gas', async () => probe, async () => { n++; probe = left; throw new Error('boom'); }, { ...quiet, moved: spent }), /boom/);
  assert.equal(n, tries, `${1000n - left} gone`);
}

// A swap that has asked the chain itself is believed, whatever the probe says.
for (const flag of ['landed', 'unsettled']) {
  n = 0;
  await assert.rejects(retryOnce(flag, async () => 1n, async () => { n++; throw Object.assign(new Error('boom'), { [flag]: true }); }, quiet), { [flag]: true });
  assert.equal(n, 1, `${flag} was tried again`);
}

console.log('ok: a retry happens only when the chain really did not move.');
