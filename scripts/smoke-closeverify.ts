/**
 * A close must be PROVEN, not assumed, on EVERY path.
 *
 * On 20 Sep 2026 a BSC v4 position was closed from the bot. The card said "✅ POSITION CLOSED" and
 * carried the hash of a transaction that had REVERTED: the simulation before it had passed, which is
 * the signature of a price floor being crossed between simulating and landing.
 *
 * The position was dropped from tracking anyway, because the close function returned without
 * throwing, and returning was treated as evidence. It stayed owned by the wallet with 9179886438878373473743
 * units of liquidity, and on BSC nothing could find it again: real money in a live LP the bot no
 * longer knew about. The journal also recorded a close that never happened, which would have
 * counted a phantom trade in /pnl.
 *
 * All FOUR close paths had the same shape, so all four run here: v3 single, v3 ladder, v4 single,
 * v4 ladder. The transactions go through and count as done, and the position is still there.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, start } from './fixtures/bot.js';
import { imagesOf } from './fixtures/images.js';
import { WBNB, addToken, chain, holding, mine, vanish } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const journal = await import('../src/journal.js');
const { getChain } = await import('../src/chains.js');
const { v3StillOpen } = await import('../src/uniswap.js');
const { v4StillOpen } = await import('../src/uniswapV4.js');
const { KINDS, open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;

/** Transactions are mined and change nothing, and their receipts look like any other. */
let idle = false;
bsc.push((method, p) => {
  if (!idle || method !== 'eth_sendRawTransaction') return undefined;
  const hash = mine(p[0]);
  chain.books[chain.books.length - 1] = new Map(chain.books.at(-2));
  return hash;
});
/** The nodes cannot say what is in a position any more once a transaction was sent. */
let blindFrom = Infinity;
const LIQUIDITY = ['positions(uint256)', 'getPositionLiquidity(uint256)'].map((f) => ethers.id(f).slice(0, 10));
bsc.push((method, p) => {
  if (method === 'eth_call' && chain.mined.length > blindFrom && LIQUIDITY.some((read) => p[0].data?.startsWith(read))) throw new Error('not now');
});
const journalled = (): number => journal.readMine(1_000).length;
const tracked = (): string[] => [...store.active(), ...v4store.allV4()].map((r) => r.tokenId);

for (const kind of KINDS) {
  const ca = addToken();
  const p = open(kind, ca, WBNB, 40n * COIN);
  const [before, closed] = [tracked(), journalled()];
  const ids = before.filter((id) => id >= p.id);
  idle = true;
  const { last, texts } = await p.close();
  idle = false;
  assert.match(last, /TRANSACTION ERROR[^]*The close did NOT take effect/, `${kind}: ${last}`);
  // Naming the position is what makes it findable again.
  for (const id of ids) assert.ok(last.includes(`#${id}`), `${kind}: #${id} is not named in ${last}`);
  assert.match(last, /still yours/, kind);
  assert.doesNotMatch(texts.join('\n'), /POSITION CLOSED/, kind);
  assert.deepEqual([tracked(), journalled(), holding(ca)], [before, closed, 0n], `${kind}: it was dropped, or put in the journal`);
  await new Promise((over) => setTimeout(over, 5_000));
  assert.deepEqual(imagesOf(p.id), [], `${kind}: a PnL image of a close that did not happen`);

  // Once the price has settled the same button closes it. After that nobody can read the position,
  // which looks the same whether it is gone or the node is down, so it says nothing against the close.
  blindFrom = chain.mined.length;
  assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/, kind);
  blindFrom = Infinity;
  assert.deepEqual([tracked().length, journalled()], [before.length - ids.length, closed + ids.length], kind);
}

// ── Of a ladder that closed in part, the legs that are left are named.
for (const [protocol, stillOpen] of [['v3', v3StillOpen], ['v4', v4StillOpen]] as const) {
  const [here, gone] = [open(protocol, addToken(), WBNB, COIN).id, open(protocol, addToken(), WBNB, COIN).id];
  vanish(gone);
  assert.deepEqual(await stillOpen(getChain('bsc'), [gone, here]), [here], protocol);
}

done(`ok: a close counts once the position is gone, on all ${KINDS.length} paths`);
