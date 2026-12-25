/**
 * A v4 close never leaves without a minimum price, and what it cannot read it does not guess.
 *
 * A withdrawal without a floor can be sandwiched: the price is pushed to the edge of the range, the
 * position exits as the asset being pushed down, and the price is put back, with the transaction
 * still reporting success. The floors were computed all along, but one failed read of the pool sent
 * the close out without them.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, limitTap, start } from './fixtures/bot.js';
import { BNB, WBNB, addPosition, addToken, broadcast, chain, holding } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const { config } = await import('../src/config.js');
const v4store = await import('../src/v4store.js');
const { open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;
const coder = ethers.AbiCoder.defaultAbiCoder();

let node: ((method: string, p: any[]) => any) | undefined;
bsc.push((method, p) => node?.(method, p));
const [PRICE, FEES, LIQUIDITY] = ['extsload(bytes32)', 'extsload(bytes32[])', 'getPositionLiquidity(uint256)'].map((f) => ethers.id(f).slice(0, 10));
/** A read of a pool's storage. */
const readsPool = (method: string, p: any[]): boolean => method === 'eth_call' && [PRICE, FEES].some((read) => p[0].data?.startsWith(read));

/** The minimums in the newest close that was sent, one pair for each position in it. */
function minimums(): Array<[bigint, bigint]> {
  const { tx } = chain.mined.filter((m) => m.call === 'modifyLiquidities').at(-1)!;
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], coder.decode(['bytes', 'uint256'], `0x${tx.data.slice(10)}`)[0]);
  return [...ethers.getBytes(actions)].flatMap((action, i): Array<[bigint, bigint]> => {
    if (action !== 0x03) return [];
    const [, min0, min1] = coder.decode(['uint256', 'uint128', 'uint128', 'bytes'], params[i]);
    return [[min0, min1]];
  });
}
/** What a position here holds of either side, at the price of its pool. */
const SIDE = 221_189_482_506_922n;

for (const kind of ['v4', 'v4 ladder'] as const) {
  const legs = kind === 'v4' ? 1 : 2;
  const p = open(kind, addToken(), WBNB, 40n * COIN);
  const ids = v4store.allV4().map((r) => r.tokenId);

  // The pool cannot be read: for a moment, for as long as it takes, or it answers with a price of zero.
  for (const [what, answer] of [
    ['no answer', () => assert.fail('not now')],
    ['no price', () => ethers.ZeroHash],
  ] as const) {
    const txs = broadcast.length;
    node = (method, q) => (readsPool(method, q) ? answer() : undefined);
    const r = await p.close();
    node = undefined;
    assert.match(r.last, new RegExp(`TRANSACTION ERROR[^]*The price of v4 position #(${ids.join('|')}) could not be read[^]*Nothing was sent`), `${kind}, ${what}: ${r.last}`);
    assert.deepEqual([broadcast.length, v4store.allV4().map((x) => x.tokenId)], [txs, ids], `${kind}, ${what}`);
  }

  // The price is asked for three times before the close stops, 0.8 seconds apart. For the first two
  // there is nobody to answer.
  let since = 0;
  node = (method, q) => {
    if (method !== 'eth_call' || !q[0].data?.startsWith(PRICE)) return undefined;
    since ||= Date.now();
    if (Date.now() - since < 1_200) throw new Error('not now');
  };
  const { texts } = await p.close();
  node = undefined;
  assert.match(texts.join('\n'), /POSITION CLOSED/, kind);
  assert.doesNotMatch(texts.join('\n'), /retrying/, kind);
  const sent = minimums();
  assert.equal(sent.length, legs, kind);
  for (const min of sent.flat()) assert.ok(min > (SIDE * 90n) / 100n && min < SIDE, `${kind}: a minimum of ${min} on a side of ${SIDE}`);
  assert.deepEqual(v4store.allV4(), []);
}
{
  // One leg of a ladder that cannot be read keeps all of them in: they leave in one transaction.
  const p = open('v4 ladder', addToken(), WBNB, 40n * COIN, 4);
  const [ids, txs] = [v4store.allV4().map((r) => r.tokenId), broadcast.length];
  node = (method, q) => {
    if (method === 'eth_call' && q[0].data?.startsWith(LIQUIDITY) && BigInt(`0x${q[0].data.slice(10)}`) === BigInt(ids[2])) throw new Error('not now');
  };
  assert.match((await p.close()).last, new RegExp(`The price of v4 position #${ids[2]} could not be read`));
  node = undefined;
  assert.deepEqual([broadcast.length, v4store.allV4().length], [txs, 4]);
  // DRY RUN goes as far as the simulation.
  config.safety.dryRun = true;
  assert.match((await p.close()).last, /DRY RUN/);
  config.safety.dryRun = false;
  assert.deepEqual([broadcast.length, v4store.allV4().length], [txs, 4]);
  assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/);
}
{
  // An empty position has nothing a price could take, so its minimum is zero.
  const p = open('v4', addToken(), WBNB, 40n * COIN);
  node = (method, q) => (method === 'eth_call' && q[0].data?.startsWith(LIQUIDITY) ? coder.encode(['uint128'], [0n]) : undefined);
  assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/);
  node = undefined;
  assert.deepEqual(minimums(), [[0n, 0n]]);
}
{
  // A pair without BNB or USDT was not opened here, and can be closed all the same. There is nothing
  // to sell either side into, so both go to the wallet.
  const [a, b] = [addToken(), addToken()];
  const id = addPosition([a, 5n * COIN], [b, 7n * COIN]);
  const bnb = holding(BNB);
  const { texts } = await limitTap(`closev4go:${id}`);
  assert.match(texts.join('\n'), /POSITION CLOSED[^]*Received —[^]*Result could not be measured/);
  assert.doesNotMatch(texts.join('\n'), /swapped|not sold|could not be sold/);
  assert.deepEqual([holding(a), holding(b)], [5n * COIN, 7n * COIN]);
  assert.ok(bnb - holding(BNB) < COIN / 1000n);
}

done('ok: a v4 close always carries its minimums, and is not sent when they cannot be known');
