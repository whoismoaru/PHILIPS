/**
 * A close does not push the price of its own token down.
 *
 * What a closed BSC position brings back is sold at once, unless that would move the price by more
 * than 10%. Then the tokens stay in the wallet, the card says so, and there are three ways on: the
 * button on the card sells them anyway, the monitor sells them once the drop is within the limit,
 * and /swap is always there. Whichever it is, what they bring in belongs to the position they came
 * from. Every way to close is run here, against pools that a sale really moves.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { bsc, done, limitTap, noAnswer, say, sent, start, tap, telegram, web, type Reply } from './fixtures/bot.js';
import { imagesOf, usd } from './fixtures/images.js';
import { BNB, USDT, WBNB, addToken, bscTokens, chain, holding, mine, pools, quotes } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms, and hours are skipped.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
let skipped = 0;
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + skipped + (now() - t0) * FAST;
const MINUTE = 60_000;

await start();
chain.mining = true;
const { bot } = await import('../src/core.js');
const { config } = await import('../src/config.js');
const { startMonitor } = await import('../src/monitor.js');
const journal = await import('../src/journal.js');
const { ROUTER_ABI, ROUTER_ABI_DEADLINE } = await import('../src/swapRoute.js');
const { KINDS, open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;

/** The monitor looks when the test says so, after this much time has passed. */
let look: () => Promise<void> = async () => {};
{
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((f: typeof look) => void (look = f)) as unknown as typeof setInterval;
  startMonitor(bot);
  globalThis.setInterval = interval;
}
async function later(ms: number): Promise<string> {
  skipped += ms;
  const n = sent.length;
  await look();
  return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
}

/** Every swap that was sent, also when it failed. */
const swaps = (): number => chain.mined.filter((m) => /^(swap|exactInput)/.test(m.call)).length;
const near = (got: number, want: number, what: string): void => assert.ok(Math.abs(got - want) < 0.01, `${what}: ${got} instead of ${want}`);
const coins = (ca: string): number => Number(ethers.formatEther(holding(ca)));
const FILE = 'data/leftovers.json';
/** What is written down as still to sell: whose it is, how much, and how much is not for sale. */
const book = (): Array<[ca: string, id: string, amount: number, keep: number]> =>
  (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []).map((l: any) => [l.ca, l.tokenId, ...[l.amountWei, l.keepWei].map((wei) => Number(ethers.formatEther(wei)))]);
/** The newest entries of the journal, as [why, whose, what came in]. */
const entries = (n: number) => journal.readMine(n).map((e) => [e.reason, e.tokenId, Number(Number(ethers.formatEther(e.resultEthWei ?? 0)).toFixed(4))]);
const sellButton = (ca: string, upTo: number): string => `heldsell:bsc:${ca}:${upTo}`;
const received = (r: Reply): number => Number(/Received ([\d.,]+)/.exec(r.texts.join('\n'))![1].replace(',', '.'));
/** An image is drawn while the tap is over already. */
const drawn = (): Promise<unknown> => new Promise((over) => setTimeout(over, 5_000));
/** No swap route works: the pools have nothing, and the two websites refuse. */
const shut = (closed: boolean): void => {
  pools.open = !closed;
  refuse = closed;
};
let refuse = false;
web.push((url) => (refuse && /li\.quest|relay\.link/.test(url) ? new Response(JSON.stringify({ message: 'no', errorCode: 'NO_SWAP_ROUTES_FOUND' }), { status: 400 }) : undefined));
let node: ((method: string, p: any[]) => any) | undefined;
bsc.push((method, p) => node?.(method, p));
const SWAP = ethers.id('swapAt(address,address,uint256)').slice(0, 10);
const isSale = (method: string, p: any[]): boolean => method === 'eth_sendRawTransaction' && ethers.Transaction.from(p[0]).data.startsWith(SWAP);

/**
 * A position of 40 tokens, in a wallet that has 100 of them. Pools this deep pay 40 × 100 / 140 =
 * 28.57 for that, where a tenth of it pays 3.846, so it moves the price by 25.7%.
 */
const thin = (more: object = {}): string => addToken({ held: 100n * COIN, depth: 100n * COIN, ...more });
const PAYS = 28.5714;

// ── Held back, and sold with the button, whichever way it is closed and whatever it was paired with.
for (const kind of KINDS)
  for (const base of [WBNB, USDT]) {
    const [what, legs, coin] = [`${kind} against ${base === USDT ? 'USDT' : 'BNB'}`, kind.endsWith('ladder') ? 2 : 1, base === USDT ? 1 : 600];
    const ca = thin({ stable: base === USDT });
    const p = open(kind, ca, base, 40n * COIN);
    const n = swaps();
    const r = await p.close();
    const text = r.texts.join('\n');
    assert.match(text, /POSITION CLOSED[^]*Token not sold: that would move its price by 25\.7%, more than the 10% limit[^]*TOKEN NOT SOLD: selling it now would push its price down 25\.7%/, `${what}: ${text}`);
    assert.doesNotMatch(text, /was swapped|could not be sold/, what);
    assert.deepEqual([swaps() - n, coins(ca), book()], [0, 140, [[ca, p.id, 40, 100]]], what);
    near(received(r), legs / 10, `${what}: the card`);
    assert.ok(r.buttons.includes(sellButton(ca, 30)), `${what}: ${r.buttons}`);
    // An image now would show the unsold tokens as a loss.
    await drawn();
    assert.deepEqual(imagesOf(p.id), [], what);

    assert.match((await tap(sellButton(ca, 30))).last, new RegExp(`LEFTOVER SWEPT[^]*#${p.id}`), what);
    assert.deepEqual([coins(ca), book(), entries(1)], [100, [], [['recovery', p.id, PAYS]]], what);
    await drawn();
    assert.deepEqual(imagesOf(p.id).map((image) => [image.deposit, image.received]), [[usd(legs * coin), usd((40 * 100 / 140 + legs / 10) * coin)]], what);
  }

// ── The button sells up to what it says, asks again when that has changed, and sells once.
{
  const ca = thin();
  const p = open('v4', ca, WBNB, 40n * COIN);
  await p.close();
  bscTokens[ca].depth = 20n * COIN; // since then most of the liquidity has gone
  const r = await tap(sellButton(ca, 30));
  assert.match(r.last, /TRANSACTION ERROR[^]*Price impact is 60\.0%, above the 30% sell limit\. Nothing was sold/);
  assert.deepEqual([r.buttons, coins(ca)], [[sellButton(ca, 65)], 140]);

  // Tapped again while it is being sold: on the new card, and on the one of the close.
  const during: Reply[] = [];
  node = (method, q) => {
    if (!isSale(method, q) || during.length) return undefined;
    during.push(undefined as any);
    return Promise.all([tap(sellButton(ca, 30)), later(MINUTE)]).then(([again, swept]) => {
      during[0] = again;
      assert.equal(swept, '', 'the monitor sold along');
      return undefined;
    });
  };
  const n = swaps();
  assert.match((await tap(sellButton(ca, 65))).texts.join('\n'), /LEFTOVER SWEPT/);
  node = undefined;
  assert.match(during[0].texts.join('\n'), /being sold already/);
  assert.match((await tap(sellButton(ca, 30))).last, /nothing left to sell/);
  assert.deepEqual([swaps() - n, coins(ca), book()], [1, 100, []]);
}
{
  // No route at all is not the same as a price that moves too much, and the button comes along.
  const ca = thin({ depth: undefined });
  shut(true);
  const r = await open('v3', ca, WBNB, 40n * COIN).close();
  assert.match(r.texts.join('\n'), /Swap attempt 1 failed[^]*Some of the token could not be sold/);
  assert.doesNotMatch(r.texts.join('\n'), /TOKEN NOT SOLD/);
  assert.ok(r.buttons.includes(sellButton(ca, 10)));
  const again = await tap(sellButton(ca, 10));
  assert.match(again.last, /TRANSACTION ERROR[^]*No route has a quote/);
  assert.deepEqual([again.buttons, coins(ca)], [[sellButton(ca, 10)], 140]);
  shut(false);
  config.safety.dryRun = true;
  assert.match((await tap(sellButton(ca, 10))).last, /nothing is sold/);
  config.safety.dryRun = false;
  assert.equal(coins(ca), 140);
  assert.match((await tap(sellButton(ca, 10))).last, /LEFTOVER SWEPT/);
  assert.equal(coins(ca), 100);
}
{
  // The sale of the close may still go through: until that is clear the button sells nothing.
  const ca = thin({ depth: undefined });
  let late = '';
  node = (method, q) => {
    if (late && method === 'eth_getTransactionReceipt') skipped += 5_000; // it is waited for by the minute
    if (!isSale(method, q)) return undefined;
    late = q[0];
    throw noAnswer();
  };
  await open('v4', ca, WBNB, 40n * COIN).close();
  node = undefined;
  assert.match((await tap(sellButton(ca, 10))).last, /last sale may still go through, so nothing was sold twice/);
  mine(late);
  assert.match((await tap(sellButton(ca, 10))).last, /nothing left to sell/);
  assert.deepEqual([coins(ca), book()], [100, []]);
}

// ── The monitor looks again every half hour, and sells within the limit.
{
  const ca = thin();
  const p = open('v3', ca, WBNB, 40n * COIN);
  await p.close();
  assert.equal(await later(MINUTE), '');
  assert.equal(coins(ca), 140, 'the monitor sold it at any price');
  bscTokens[ca].depth = 1_000n * COIN; // 40 × 1,000 / 1,040, which is 3.5% off
  const n = quotes.length;
  for (let i = 0; i < 3; i++) await later(9 * MINUTE);
  assert.deepEqual([coins(ca), quotes.length], [140, n], 'it did not wait half an hour');
  assert.match(await later(5 * MINUTE), new RegExp(`LEFTOVER SWEPT[^]*#${p.id}`));
  assert.deepEqual([coins(ca), book(), entries(1)], [100, [], [['recovery', p.id, 38.4615]]]);
  await drawn();
  assert.deepEqual(imagesOf(p.id).map((image) => image.received), [usd((40_000 / 1_040 + 0.1) * 600)]);
}
{
  // Sold by hand in part: the image would show a result that is not the whole one, so there is none.
  const ca = thin();
  const p = open('v3', ca, WBNB, 40n * COIN);
  await p.close();
  chain.books.at(-1)!.set(`${ca}:${chain.mined[0].tx.from}`.toLowerCase(), -15n * COIN + (holding(ca) - 100n * COIN));
  assert.match((await tap(sellButton(ca, 30))).last, /LEFTOVER SWEPT/);
  await drawn();
  assert.deepEqual([coins(ca), imagesOf(p.id)], [100, []]);
}
{
  // After a restart: the amount is on disk, and so is when to try again.
  const ca = thin();
  await open('v4 ladder', ca, WBNB, 40n * COIN).close();
  const restarted: string = '../src/cashOut.js?restarted';
  const { sellLeftover } = await import(restarted);
  await assert.rejects(sellLeftover('bsc', ca, 10), /Price impact is 25\.7%/);
  assert.equal(coins(ca), 140);
  assert.equal((await sellLeftover('bsc', ca, 30)).amountLabel, `${PAYS.toFixed(4)}29 BNB`);
  assert.equal(coins(ca), 100);
}

// ── A first route that fails does not send the sale into a thin pool.
for (const kind of KINDS) {
  // LI.FI and Relay reach further than the pools, and lose the race.
  const ca = thin({ reach: 10_000n * COIN });
  chain.fails = (call) => call === 'swapAt';
  const r = await open(kind, ca, WBNB, 40n * COIN).close();
  chain.fails = () => false;
  // 28.57 against ten times the 3.998 that a tenth brings in at LI.FI.
  assert.match(r.texts.join('\n'), /Token not sold: that would move its price by 28\.5%/, kind);
  assert.equal(coins(ca), 140, `${kind}: sold at 28% below the price`);
  assert.ok(r.buttons.includes(sellButton(ca, 35)));
  assert.match((await tap(sellButton(ca, 35))).last, /LEFTOVER SWEPT/); // LI.FI is back
  assert.equal(entries(1)[0][2], Number(((40 * 10_000) / 10_040).toFixed(4)));
}
for (const [broken, route] of [[/^swapAt/, 'pancakeswap-v2'], [/^swap/, 'pancakeswap-v3']] as const) {
  // Pools that are deep enough take over for it, and those of one exchange for those of another.
  const ca = thin({ depth: 2_000n * COIN, reach: 10_000n * COIN });
  chain.fails = (call) => broken.test(call);
  const r = await open('v3', ca, WBNB, 40n * COIN).close();
  chain.fails = () => false;
  assert.match(r.texts.join('\n'), new RegExp(`Swap 1: token → BNB via ${route}`));
  assert.equal(coins(ca), 100);
}

// ── The price falls while it is being sold. A pool is asked again at every step and gets a little more
// room, and no step goes without a minimum taken from what the pool has just said.
{
  const V2 = new ethers.Interface(['function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256 min,address[],address,uint256)']);
  const ca = thin({ depth: undefined });
  const least = new Map<string, number>(); // by transaction, because each of the nodes gets it
  let price = 1;
  refuse = true; // only the pools are left
  node = (method, q) => {
    const { data } = method === 'eth_sendRawTransaction' ? ethers.Transaction.from(q[0]) : { data: '0x' };
    const swap = V2.parseTransaction({ data });
    if (!swap || least.has(q[0])) return undefined;
    least.set(q[0], Number(ethers.formatEther(swap.args.min)) / 40);
    price *= 0.96; // by the time it is in a block
    bscTokens[ca].depth = BigInt(Math.round((40 * price * 1e6) / (1 - price))) * 10n ** 12n;
  };
  const r = await open('v3', ca, WBNB, 40n * COIN).close();
  [node, refuse] = [undefined, false];
  assert.match(r.texts.join('\n'), /Swap 1: token → BNB via pancakeswap-v2/);
  // 1% below a price of 1, 3% below 0.96, 5% below 0.9216. That one gets through, at 0.8847.
  assert.deepEqual([...least.values()].map((x) => Number(x.toFixed(4))), [0.99, 0.9312, 0.8755]);
  assert.equal(coins(ca), 100);
  near(received(r), 40 * 0.96 ** 3 + 0.1, 'the card');
}
// ── Uniswap's router takes another order than PancakeSwap's, and through two pools it is another one again.
{
  const V3 = new ethers.Interface([...ROUTER_ABI, ...ROUTER_ABI_DEADLINE]);
  refuse = true;
  for (const [only, stable, pays] of [
    ['pancakeswap', false, 40 * 0.9975],
    ['pancakeswap', true, ((40 * 0.9975) / 600) * 0.9995], // to USDT, and on to BNB
    ['uniswap', false, 40 * 0.997],
    ['uniswap', true, ((40 * 0.997) / 600) * 0.9995],
  ] as const) {
    const what = `${only}, ${stable ? 'two pools' : 'one pool'}`;
    const ca = thin({ depth: undefined, only, stable });
    const r = await open('v4', ca, WBNB, 40n * COIN).close();
    assert.match(r.texts.join('\n'), new RegExp(`Swap 1: token → BNB via ${only}-v3\\(slip 1%\\)`), what);
    const { tx } = chain.mined.filter((m) => m.call.startsWith('exactInput')).at(-1)!;
    const least = Number(ethers.formatEther(V3.parseTransaction({ data: tx.data })!.args[0].amountOutMinimum));
    assert.deepEqual([coins(ca), least.toFixed(9), entries(1)[0][2]], [100, (pays * 0.99).toFixed(9), Number((pays + 0.1).toFixed(4))], what);
  }
  refuse = false;
}
{
  // Anybody can make empty pools of a token. A price from one takes a node so much work that a read
  // with a few of them fails as a whole, and no read with a good pool in it may.
  refuse = true;
  for (const most of [50_000_000, 25_000_000])
    for (const stable of [false, true]) {
      chain.gas = most;
      const ca = thin({ depth: undefined, only: 'pancakeswap', stable, empties: true });
      const r = await open('v3', ca, WBNB, 40n * COIN).close();
      assert.match(r.texts.join('\n'), /Swap 1: token → BNB via pancakeswap-v3/, `${most} gas, against ${stable ? 'USDT' : 'BNB'}`);
      assert.equal(coins(ca), 100);
    }
  chain.gas = 50_000_000;
  refuse = false;
}
{
  // Everything failed once: LI.FI and Relay are asked a second time before the close gives up.
  const ca = thin({ depth: undefined });
  let n = 0;
  pools.open = false;
  chain.fails = (call) => call === 'swapAt' && ++n <= 2;
  const r = await open('v4', ca, WBNB, 40n * COIN).close();
  chain.fails = () => false;
  pools.open = true;
  assert.match(r.texts.join('\n'), /Swap 1: token → BNB via lifi/);
  assert.deepEqual([coins(ca), n], [100, 3]);
}

// ── Two closes of the same token at once: each sells its own, and counts its own.
{
  const ca = thin({ depth: undefined });
  const two = [open('v3', ca, WBNB, 40n * COIN), open('v4', ca, WBNB, 10n * COIN)];
  await Promise.all(two.map((p) => p.close()));
  assert.equal(coins(ca), 100);
  assert.deepEqual(entries(2).map(([, id, got]) => [id, got]).sort(), [[two[0].id, 40.1], [two[1].id, 10.1]]);
}

// ── Turning WBNB back into BNB fails. That changes nothing about the result, which counts once.
for (const kind of ['v3', 'v4'] as const) {
  const ca = thin({ depth: undefined });
  const [bnb, wbnb] = [holding(BNB), holding(WBNB)];
  chain.fails = (call) => call === 'swapAt' || call === 'withdraw'; // so it goes through a pool, which pays WBNB
  const r = await open(kind, ca, WBNB, 40n * COIN).close();
  chain.fails = () => false;
  assert.match(r.texts.join('\n'), /Unwrap failed: the WBNB stays in your wallet/, kind);
  near(received(r), 40.1, `${kind}: the card`);
  assert.deepEqual([entries(1)[0][2], coins(ca)], [40.1, 100], kind);
  near(Number(ethers.formatEther(holding(BNB) + holding(WBNB) - bnb - wbnb)), 40.1, `${kind}: the wallet`);
  await open('v4', addToken(), WBNB, COIN).close(); // the next close turns it back
  assert.equal(holding(WBNB), 0n);
}

// ── The recap: until its tokens are sold the position is down, and what they bring in decides.
for (const kind of KINDS) {
  const legs = kind.endsWith('ladder') ? 2 : 1;
  skipped += 24 * 60 * MINUTE;
  const [ca, since] = [thin(), Date.now()];
  // All of it has turned into the token, so the pool pays nothing of the base.
  const p = open(kind, ca, WBNB, 40n * COIN, legs, 0n);
  const r = await p.close();
  near(received(r), 0, kind);
  assert.doesNotMatch(r.texts.join('\n'), /could not be measured/, kind);
  const recap = () => {
    const { positions, books, recovered, excluded } = journal.statsFor(since, 'bsc');
    return [positions, books.map((b) => [b.wins, b.losses, Number(b.net.toFixed(3))]), recovered, excluded];
  };
  assert.deepEqual(recap(), [1, [[0, 1, -legs]], 0, 0], kind);
  await drawn();
  assert.deepEqual(imagesOf(p.id), [], kind);
  await tap(sellButton(ca, 30));
  assert.deepEqual(recap(), [1, [[1, 0, Number((4_000 / 140 - legs).toFixed(3))]], 1, 0], kind);
  await drawn();
  assert.equal(imagesOf(p.id).length, 1, kind);
  const history = (await limitTap('history')).last;
  assert.match(history, new RegExp(`${p.id}[^\\n]*\\+28\\.57143[^\\n]*swept`), history);
}

// ── /swap holds the rate it showed: 3% less is refused, and nothing is sold for it.
{
  const ca = thin({ depth: undefined });
  /** Sell or buy, while the price falls between the card and the swap. */
  const swap = async (depth: bigint | undefined, run: () => Promise<Reply>): Promise<Reply> => {
    telegram.answer = (_, payload) => void (/swapping via/.test(payload?.text ?? '') && (bscTokens[ca].depth = depth));
    const r = await run();
    telegram.answer = undefined;
    bscTokens[ca].depth = undefined;
    return r;
  };
  const sell = async (): Promise<Reply> => {
    await say(ca);
    await tap(`ca:sell:${ca}`);
    return tap('sellpct:50');
  };
  const buy = async (): Promise<Reply> => tap('qba:0.05', (await say(ca)).id);
  let n = swaps();
  const refused = await swap(1_000n * COIN, sell); // 50 × 1,000 / 1,050
  assert.match(refused.last, /Price moved against you since the preview \(quoted ~?50[^)]*, now ~47\.619048 BNB\)\. Nothing was swapped/);
  assert.deepEqual([swaps() - n, coins(ca)], [0, 100]);
  assert.match((await swap(5_000n * COIN, sell)).texts.join('\n'), /ORDER FILLED/); // 1% less
  near(coins(ca), 50, 'half of it');
  n = swaps();
  const bnb = holding(BNB);
  assert.match((await swap(COIN, buy)).last, /Price moved against you since the preview/); // 0.05 / 1.05
  assert.deepEqual([swaps() - n, coins(ca), holding(WBNB)], [0, 50, 0n], 'a refused buy left the BNB wrapped');
  near(Number(ethers.formatEther(bnb - holding(BNB))), 0, 'a refused buy costs gas and nothing else');
  assert.match((await swap(undefined, buy)).texts.join('\n'), /ORDER FILLED/);
}

done('ok: a close sells within 10% of the price, or holds the tokens and says how to sell them');
