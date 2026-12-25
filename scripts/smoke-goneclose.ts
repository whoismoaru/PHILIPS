/**
 * Closing a position that is ALREADY gone must be quiet.
 *
 * On 15 Sep 2026 a seven-leg v4 ladder produced fourteen "TRANSACTION ERROR" cards in
 * Telegram: v4 reverts with NOT_MINTED, isGoneErr only knew v3's 'invalid token id', so
 * each leg raised a generic error AND the retry fired against a revert that can never
 * change. Two bugs, one symptom.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bsc, done, limitTap, start } from './fixtures/bot.js';
import { WBNB, addToken, broadcast, vanish } from './fixtures/market.js';

const mon = readFileSync('src/monitor.ts', 'utf8'); // before start() moves away
await start();
const { isGoneErr } = await import('../src/core.js');
const { retryOnce } = await import('../src/retry.js');
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const { open } = await import('./fixtures/positions.js');

// 1) Both protocols' wording is recognised.
assert.ok(isGoneErr(new Error('execution reverted: "NOT_MINTED"')), 'v4 NOT_MINTED is not read as gone');
assert.ok(isGoneErr(new Error('invalid token id')), 'v3 wording regressed');
assert.ok(!isGoneErr(new Error('insufficient funds for gas')), 'a real failure must not be swallowed as gone');

// 2) A gone position is NOT retried: the revert is deterministic, so a second attempt is
//    only a second error card.
let calls = 0;
await assert.rejects(
  retryOnce('close v4', async () => 0n, async () => {
    calls++;
    throw new Error('execution reverted: "NOT_MINTED"');
  }, { log: () => {} }),
  /NOT_MINTED/,
);
assert.equal(calls, 1, `a gone position was attempted ${calls} times; once is the maximum`);

// 3) A genuinely transient failure IS still retried -- this guard must not disable retries.
let t = 0;
const out = await retryOnce('close v4', async () => 0n, async () => {
  if (++t === 1) throw new Error('server response 503');
  return 'ok';
}, { log: () => {} });
assert.equal(out, 'ok');
assert.equal(t, 2, 'a transient failure is no longer retried');

// 4) The button of a position that was closed somewhere else answers "already closed": one card, no
//    revert, nothing sent, and nothing left on the books. So does the stop step before it.
let skipped = 0;
{
  const now = Date.now;
  Date.now = () => now() + skipped;
}
const v3 = (id: string) => store.active().some((r) => r.tokenId === id);
const v4 = (id: string) => !!v4store.getV4(id);
for (const [kind, step, has] of [['v3', 'close', v3], ['v3', 'stop', v3], ['v4', 'close', v4], ['v4 ladder', 'close', v4]] as const) {
  const what = `${step} on a ${kind}`;
  const p = open(kind, addToken(), WBNB, 10n ** 18n);
  assert.ok(has(p.id));
  skipped += 120_000; // right after it was opened, a node that does not know a position is only behind
  for (let id = Number(p.id); has(String(id)); id++) vanish(String(id));
  const { texts } = step === 'stop' ? await limitTap(`stop:${p.id}`) : await p.close();
  assert.equal(texts.filter((t) => t.includes('ALREADY CLOSED')).length, 1, `${what}: ${texts.join(' | ')}`);
  assert.doesNotMatch(texts.join('\n'), /TRANSACTION ERROR|retrying|POSITION CLOSED/, what);
  assert.deepEqual([has(p.id), broadcast.length], [false, 0], what);
}

// 5) A node that says nothing is not a position that is gone: the button is there to be tapped again.
{
  const p = open('v4', addToken(), WBNB, 10n ** 18n);
  v4store.removeV4(p.id); // a position nobody tracks is looked for on the chain first
  let down = true;
  bsc.push((method) => {
    if (down && method === 'eth_call') throw new Error('not now');
  });
  const { texts } = await limitTap(`closev4go:${p.id}`);
  down = false;
  assert.match(texts.join('\n'), /TRANSACTION ERROR[^]*Could not read v4 position/);
  assert.doesNotMatch(texts.join('\n'), /ALREADY CLOSED/);
}

// 6) The monitor reaps dead v4 records using the same wording, so a position that vanished
//    outside the bot stops being tracked instead of failing forever.
assert.match(mon, /NOT_MINTED\|invalid token id\|nonexistent/, 'the v4 reaper no longer recognises a vanished position');

done('ok: closing a vanished position is reported once, calmly, and never retried -- v3 and v4');
