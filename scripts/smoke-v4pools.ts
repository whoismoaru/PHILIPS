/**
 * Money goes into a v4 pool only when the pool passes, whichever button leads there.
 *
 * Anyone can make a v4 pool, with any price and any hook, and the websites list it like the others.
 * The checks sat on one of the lists only: the buttons on the token card, a limit order and a list
 * that had been open for a while went around them. Now they all ask the same question, and it is
 * asked once more right before the money leaves.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, say, sent, start, tap, web, type Reply } from './fixtures/bot.js';
import { WBNB, addToken, broadcast, bscTokens, chain, type BscToken, type V4Pool } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
let skipped = 0;
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + skipped + (now() - t0) * FAST;

await start();
chain.mining = true;
const { getChain } = await import('../src/chains.js');
const { geckoPools } = await import('../src/gecko.js');
const { v4PoolProblem } = await import('../src/poolCheck.js');
const pctPresets = await import('../src/pctPresets.js');
const v4store = await import('../src/v4store.js');
const limits = await import('../src/limits.js');
const cc = getChain('bsc');

/** An address with exactly these permissions in its last 14 bits. */
const hook = (...bits: number[]): string => ethers.getAddress(ethers.toBeHex((0xabn << 152n) | BigInt(bits.reduce((sum, bit) => sum | (1 << bit), 0)), 20));
/** What the bot says about the v4 pool of a new token. */
async function verdict(v4: V4Pool, more: Partial<BscToken> = {}): Promise<string | null> {
  const [pool] = (await geckoPools(cc, addToken({ v4, ...more })))!;
  assert.ok(pool.poolKey, 'the pool is not listed as one of v4');
  const why = await v4PoolProblem(cc, pool);
  assert.ok((why ?? '').length <= 200, `Telegram cuts this alert off: ${why}`);
  return why;
}
/** Turns the node off for everything it is asked about the pools. */
let down = false;
bsc.push((method, p) => {
  if (down && method === 'eth_call' && p[0].data?.startsWith(ethers.id('extsload(bytes32)').slice(0, 10))) throw new Error('not now');
});

// ── What is refused, and why.
for (const stable of [false, true]) {
  const against = stable ? 'USDT' : 'BNB';
  const pool = (v4: V4Pool, more: Partial<BscToken> = {}) => verdict(v4, { stable, ...more });
  assert.equal(await pool({}), null, `an ordinary pool against ${against}`);
  assert.match((await pool({ hook: hook(9) }))!, /^The hook of this pool can block a withdrawal/);
  assert.match((await pool({ hook: hook(8) }))!, /can block a withdrawal/);
  assert.match((await pool({ hook: hook(0, 8) }))!, /withdrawal/);
  assert.match((await pool({ hook: hook(1, 10) }))!, /can keep part of a deposit/);
  assert.equal(await pool({ hook: hook(7, 6, 3, 2, 12) }), null, 'a hook that only has to do with swaps sets the fee, and that is allowed');
  assert.match((await pool({ liquidity: 0n }))!, /no active liquidity/);
  assert.match((await pool({ earned: 0n }))!, /pays its liquidity providers no trading fees/);

  // One tick is 0.01%. In a pool against BNB more of them make the token cheaper, against USDT dearer.
  const cheaper = stable ? -1 : 1;
  for (const [ticks, says] of [
    [5_000, '39% below'],
    [2_400, '21% below'],
    [2_000, null],
    [-2_000, null],
    [-2_400, '27% above'],
    [-50_000, '14738% above'],
  ] as const) {
    const why = await pool({ tick: cheaper * ticks });
    if (says === null) assert.equal(why, null, `${ticks} ticks against ${against}`);
    else assert.match(why!, new RegExp(`^The price in this pool is ${says} the market`), `${ticks} ticks against ${against}: ${why}`);
  }
}
{
  const [pool] = (await geckoPools(cc, addToken({ v4: true })))!;
  down = true;
  assert.match((await v4PoolProblem(cc, pool))!, /could not be read right now/, 'a pool that cannot be read passed');
  down = false;
  assert.match((await v4PoolProblem(cc, { ...pool, poolKey: undefined }))!, /could not be verified/);
  // Its base has to be BNB itself: that is what the wallet pays with.
  const wrapped = { ...pool.poolKey!, currency0: WBNB };
  assert.match((await v4PoolProblem(cc, { ...pool, poolKey: wrapped }))!, /pairs wrapped BNB/);
}
{
  // What the token is worth is asked of the deepest pool, and one with next to nothing in it says
  // nothing. Then there is no market to hold this pool against.
  let pairs: Array<[priceUsd: number, liquidity: number]> | undefined;
  web.push((url) =>
    pairs && url.includes('api.dexscreener.com/latest/dex/tokens')
      ? { pairs: pairs.map(([priceUsd, usd]) => ({ chainId: 'bsc', baseToken: { address: url.split('/').at(-1) }, priceUsd: String(priceUsd), liquidity: { usd } })) }
      : undefined,
  );
  for (const [what, seen, says] of [
    ['only dust', [[60_000, 300]], null],
    ['dust next to a real pool', [[60_000, 300], [600, 50_000]], null],
    ['another price in the deepest pool', [[600, 2_000], [60_000, 50_000]], /99% below the market/],
    ['nobody trades it', [], null],
  ] as const) {
    pairs = seen.map(([usd, liq]) => [usd, liq]);
    const why = await verdict({});
    if (says) assert.match(why!, says, what);
    else assert.equal(why, null, what);
  }
  pairs = undefined;
}

// ── Every way in. The pool was fine when it was listed, and has died since.
const REASON = /This pool has no active liquidity right now\. Pick another pool\./;
const dies = (ca: string): void => void ((bscTokens[ca].v4 = { liquidity: 0n }), (skipped += 15_000));
const recovers = (ca: string): void => void ((bscTokens[ca].v4 = true), (skipped += 15_000));
const refused = (what: string, r: Reply): void => {
  assert.match(r.toasts.join(), REASON, `${what}: ${r.last}`);
  assert.deepEqual(r.texts, [], `${what} went on`);
};
const RANGE = /RANGE/i;
{
  // The token card.
  const ca = addToken({ v4: true });
  const card = await say(ca);
  dies(ca);
  refused('the pool button of the token card', await tap('hp:0', card.id));
  recovers(ca);
  assert.match((await tap('hp:0', card.id)).last, RANGE);
}
{
  // The list of /add_lp leaves it out.
  const [dead, alive] = [addToken({ v4: { liquidity: 0n } }), addToken({ v4: true })];
  await say(dead);
  const none = await tap(`ca:add:${dead}`);
  assert.match(none.last, /Choose Pool[^]*\(V3,/);
  assert.doesNotMatch(none.last, /\(V4,/);
  await say(alive);
  assert.match((await tap(`ca:add:${alive}`)).last, /\n2\. [^\n]*\(V4,/);
  // And a list that was open for a while.
  dies(alive);
  refused('the pool button of the list', await tap('pick:1'));
  recovers(alive);
  assert.match((await tap('pick:1')).last, RANGE);
}
for (const [shape, steps] of [['spot', ['rng:30']], ['bidask', ['rng:30', 'leg:8']]] as const) {
  // The amount is what sends the money, minutes after the pool was picked.
  pctPresets.setShape(shape);
  const ca = addToken({ v4: true });
  await say(ca);
  for (const step of ['hp:0', ...steps]) await tap(step);
  dies(ca);
  const [had, txs] = [v4store.allV4().length, broadcast.length];
  const r = await tap('addamt:0.05');
  assert.match(r.last, /TRANSACTION ERROR/, shape);
  assert.match(r.last, REASON, shape);
  assert.deepEqual([v4store.allV4().length, broadcast.length], [had, txs], `${shape}: money went into it`);
  // The step stays open, for when it comes back.
  recovers(ca);
  assert.match((await say('0.05')).texts.join('\n'), /POSITION OPENED/, shape);
  assert.equal(v4store.allV4().length, had + (shape === 'spot' ? 1 : 8), shape);
}
{
  // A limit order says why it was not filled.
  pctPresets.setShape('spot');
  const ca = addToken({ v4: true });
  const order = { kind: 'entry', chain: 'bsc', ca, symbol: 'T', poolRef: `v4:2500:BNB:50:${ethers.ZeroAddress}:`, poolLabel: 'T/BNB', rangePct: 30, amount: '0.05', unit: 'BNB', targetMcap: 2e6, dir: 'below' } as const;
  const fire = async (): Promise<string> => {
    limits.add(order);
    const n = sent.length;
    await (globalThis as any).__checkLimits();
    return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
  };
  const [had, txs] = [v4store.allV4().length, broadcast.length];
  dies(ca);
  const failed = await fire();
  assert.match(failed, /LIMIT ORDER FAILED/);
  assert.match(failed, REASON);
  assert.deepEqual([v4store.allV4().length, broadcast.length], [had, txs]);
  recovers(ca);
  assert.match(await fire(), /LIMIT ORDER FILLED/);
  assert.equal(v4store.allV4().length, had + 1);
}

done('ok: a v4 pool that can keep the money, has the wrong price or no life in it is refused on every button');
