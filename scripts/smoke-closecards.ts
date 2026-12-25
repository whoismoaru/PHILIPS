/**
 * Every CLOSE ends with a PnL image, or says why its outcome could not be measured.
 *
 * There are four: v3 single, v3 ladder, v4 single, v4 ladder. The two ladder paths used to send no
 * image at all: the user got a single "Total cashed out" line and nothing more.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, noAnswer, start, telegram } from './fixtures/bot.js';
import { imagesOf, usd } from './fixtures/images.js';
import { USDT, WBNB, addToken, chain } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const journal = await import('../src/journal.js');
const { KINDS, open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;

/** What a v3 position earned is what a collect would pay out before anything else happens. */
const COLLECT = ethers.id('collect((uint256,address,uint128,uint128))').slice(0, 10);
bsc.push((method, p) =>
  method === 'eth_call' && p[0].data?.startsWith(COLLECT) ? ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [COIN / 100n, COIN / 100n]) : undefined,
);
let node: ((method: string, p: any[]) => any) | undefined;
bsc.push((method, p) => node?.(method, p));
/** An image is drawn while the close is over already. */
const drawn = (): Promise<unknown> => new Promise((over) => setTimeout(over, 5_000));

for (const kind of KINDS)
  for (const base of [WBNB, USDT]) {
    const [what, legs, coin] = [`${kind} against ${base === USDT ? 'USDT' : 'BNB'}`, kind.endsWith('ladder') ? 2 : 1, base === USDT ? 1 : 600];
    const ca = addToken({ stable: base === USDT, v4: { earned: 10n << 128n } }); // 0.01 of either side, the same as on v3
    const p = open(kind, ca, base, 40n * COIN);
    await p.close();
    await drawn();
    // The 40 are sold, and every leg pays out 0.1 by itself. The gas is not part of what a position came to.
    const came = journal.readMine(legs).reduce((sum, e) => sum + BigInt(e.resultEthWei ?? 0), 0n);
    assert.equal(came, 40n * COIN + (BigInt(legs) * COIN) / 10n, `${what}: the journal`);
    // One of the base went into each leg.
    assert.deepEqual(imagesOf(p.id), [{ deposit: usd(legs * coin), received: usd((40 + legs / 10) * coin), fees: usd(0.02 * legs * coin) }], what);
  }

// ── The balance from before the close cannot be read, so nobody knows what the position came to. An
// image would show that as a loss of everything.
for (const kind of KINDS) {
  const txs = chain.mined.length;
  const p = open(kind, addToken(), WBNB, 40n * COIN);
  node = (method, q) => {
    const read = method === 'eth_getBalance' || (method === 'eth_call' && q[0].to.toLowerCase() === WBNB.toLowerCase() && q[0].data.startsWith('0x70a08231'));
    if (read && chain.mined.length === txs) throw noAnswer();
  };
  const { texts } = await p.close();
  node = undefined;
  assert.match(texts.join('\n'), /POSITION CLOSED[^]*Received —[^]*Result could not be measured, so no PnL card/, kind);
  await drawn();
  assert.deepEqual(imagesOf(p.id), [], `${kind}: an image of a result nobody knows`);
  assert.equal(journal.readMine(1)[0].resultEthWei, undefined, `${kind}: the journal has a result nobody knows`);
}

// ── The image is sent, never waited for. Its upload held the tap, and with it every other button and
// the next close of a Close All (15 Nov 2026: 122 s, until Telegram's 504).
telegram.answer = (method) => (method === 'sendDocument' ? new Promise(() => {}) : undefined);
for (const kind of KINDS) {
  const closed = open(kind, addToken(), WBNB, 40n * COIN).close();
  const late = new Promise<never>((_, no) => setTimeout(() => no(new Error(`${kind}: the upload holds the tap`)), 60_000));
  assert.match((await Promise.race([closed, late])).texts.join('\n'), /POSITION CLOSED/);
}

done('ok: every close ends with a PnL image of what it came to, or says why there is none.');
