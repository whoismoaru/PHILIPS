/**
 * One ghost leg must not take down the close of a whole ladder.
 *
 * 29 Aug 2026: eight v4 legs sat in the store that had never existed on chain.
 * BURN_POSITION on an unminted id reverts with 'NOT_MINTED', and since they all
 * travelled in ONE multicall, the entire batch went down with them. Mix that group
 * with live legs and a perfectly healthy position becomes impossible to close.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { bsc, done, start } from './fixtures/bot.js';
import { BNB, WBNB, addToken, chain, holding, vanish } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

const mon = readFileSync(join(process.cwd(), 'src', 'monitor.ts'), 'utf8'); // before start() moves away
await start();
chain.mining = true;
const v4store = await import('../src/v4store.js');
const journal = await import('../src/journal.js');
const { open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;
const tracked = (): string[] => v4store.allV4().map((r) => r.tokenId);

{
  const p = open('v4 ladder', addToken(), WBNB, 40n * COIN, 4);
  const [a, b, c, d] = tracked();
  vanish(a);
  vanish(c);
  const bnb = holding(BNB);
  const { texts } = await p.close();
  assert.match(texts.join('\n'), /POSITION CLOSED[^]*Close 2-leg v4 ladder/);
  assert.match(texts.join('\n'), new RegExp(`Not on-chain any more, and no longer tracked: #${a}, #${c}\\.`));
  // Two legs of 10 tokens and 0.1 BNB.
  assert.ok(Math.abs(Number(ethers.formatEther(holding(BNB) - bnb)) - 20.2) < 0.001);
  assert.deepEqual(tracked(), [], 'the next close would fail for the same reason');
  assert.deepEqual(journal.readMine(9).map((e) => e.tokenId).sort(), [b, d], 'a leg that never was has a part in the result');
}
{
  // Nothing but ghosts.
  const p = open('v4 ladder', addToken(), WBNB, 40n * COIN, 3);
  tracked().forEach(vanish);
  const txs = chain.mined.length;
  assert.match((await p.close()).last, /ALREADY CLOSED/);
  assert.deepEqual([tracked(), chain.mined.length], [[], txs]);
}
{
  // A failed read over RPC must never count as a ghost: that is the very same bug as in v3.
  const p = open('v4 ladder', addToken(), WBNB, 40n * COIN, 3);
  const [ids, txs] = [tracked(), chain.mined.length];
  const OWNER = ethers.id('ownerOf(uint256)').slice(0, 10);
  let down = true;
  bsc.push((method, q) => {
    if (down && method === 'eth_call' && q[0].data.startsWith(OWNER) && BigInt(`0x${q[0].data.slice(10)}`) === BigInt(ids[1])) throw new Error('not now');
  });
  assert.match((await p.close()).last, new RegExp(`Could not read v4 position #${ids[1]} [^]*Nothing was closed`));
  assert.deepEqual([tracked(), chain.mined.length], [ids, txs]);
  down = false;
  assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED[^]*Close 3-leg v4 ladder/);
}

// The periodic reaper: a ghost record must not wait around for the user to try closing it.
assert.ok(/async function reapDeadV4/.test(mon), 'there is no reaper for dead v4 records');
assert.ok(/await reapDeadV4\(\);/.test(mon), 'the reaper is never called');
assert.ok(
  /if \(!\/NOT_MINTED\|invalid token id\|nonexistent\/i\.test\(m\)\) continue;/.test(mon),
  'the reaper deletes records when RPC fails, which is how positions get lost',
);

done('ok: ghost legs are filtered on close, reaped periodically, and an RPC failure never counts as gone.');
