/**
 * One swap spends its amount once, whatever goes wrong between the bot and the node.
 *
 * A swap has several routes, and a route can fail after its transaction went through: the send gets
 * no answer, the receipt cannot be read, the node is a block behind. The next route would then sell
 * the same amount again. Each case here breaks one of those, on a BSC node that keeps books and a
 * wallet that holds plenty, and then looks at what is left.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, noAnswer, say, start, tap, telegram, web } from './fixtures/bot.js';
import { BNB, DIAMOND, USDT, WBNB, addToken, broadcast, chain, count, holding, mine, pools, swapAt } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const { getChain } = await import('../src/chains.js');
const { swapBest } = await import('../src/swapRoute.js');
const cc = getChain('bsc');
const COIN = 10n ** 18n;
const TKN = addToken({ held: 100n * COIN });
const OTHER = addToken();
await (await cc.weth.deposit({ value: COIN })).wait();

// ── What can go wrong. Each fault works on the first swap sent, LI.FI's.
const isSwap = (raw: string): boolean => SWAP.test(ethers.Transaction.from(raw).data);
/** The functions that swap: an aggregator's, PancakeSwap v2's and v3's, for one pool and for a path. */
const SWAP = /^0x(800403d9|5c11d795|414bf389|c04b8d59)/;
/** Swaps that went through. */
const swapped = (): number => chain.mined.filter((m) => m.ok && SWAP.test(m.tx.data)).length;
let node: ((method: string, p: any[]) => any) | undefined;
let lifi: ((q: { from: string; to: string; amount: bigint }) => any) | undefined;
bsc.push((method, p) => node?.(method, p));
web.push((url) => {
  if (!lifi || !url.includes('li.quest')) return undefined;
  const q = new URL(url).searchParams;
  return lifi({ from: q.get('fromToken')!, to: q.get('toToken')!, amount: BigInt(q.get('fromAmount')!) });
});
/** A rate that puts LI.FI first, and an amount no wallet here has. */
const RICH = 10n ** 6n;
const answer = (to: bigint, tx?: object) => ({ estimate: { toAmount: String(to), approvalAddress: DIAMOND }, transactionRequest: tx });
/** Do `then` to the first swap that is sent, as each of the nodes gets it. */
const onSwap = (then: (raw: string) => any) => {
  let first: string | undefined;
  const fault: typeof node = (method, p) => {
    if (method !== 'eth_sendRawTransaction' || !isSwap(p[0]) || p[0] !== (first ??= p[0])) return undefined;
    broadcast.push(p[0]);
    return then(p[0]);
  };
  node = fault;
};
/** From here on the nodes do not answer this question for a few of the bot's seconds. */
const silent = (question: string, seconds: number) => {
  const [until, before] = [Date.now() + seconds * 1000, node];
  node = (method, p) => {
    if (method === question && Date.now() < until) throw noAnswer();
    return before?.(method, p);
  };
};

const LANDED: Array<[string, () => void]> = [
  ['nothing goes wrong', () => {}],
  ['the send gets no answer', () => onSwap((raw) => { mine(raw); throw noAnswer(); })],
  ['the send gets no answer, and the node is gone for a while', () => onSwap((raw) => {
    mine(raw);
    silent('eth_getTransactionByHash', 5);
    throw noAnswer();
  })],
  ['the receipt cannot be read for a while', () => onSwap((raw) => {
    silent('eth_getTransactionReceipt', 6);
    return mine(raw);
  })],
  ['the node is a block behind', () => onSwap((raw) => {
    chain.behind = 1;
    setTimeout(() => void (chain.behind = 0), 4_000);
    return mine(raw);
  })],
];
const NOT_SPENT: Array<[string, () => void]> = [
  ['LI.FI has no transaction', () => void (lifi = ({ amount }) => answer(amount * RICH))],
  ['LI.FI asks for more than there is', () => void (lifi = ({ from, to, amount }) => answer(amount * RICH, swapAt(DIAMOND, from, to, amount * RICH)))],
  ['the swap reverts on the chain', () => void (lifi = ({ from, to, amount }) => answer(amount * RICH, { ...swapAt(DIAMOND, from, to, amount * RICH), gasLimit: '0x30d40' }))],
  ['only the approval goes through', () => {
    lifi = ({ from, to, amount }) => answer(amount * RICH, swapAt(DIAMOND, from, to, amount * RICH));
    node = (method, p) => (method === 'eth_call' && String(p[0].data).startsWith('0xdd62ed3e') ? ethers.ZeroHash : undefined); // allowance: none
  }],
  ['the node turns the swap down', () => onSwap(() => { throw new Error('transaction underpriced'); })],
];
/** A swap that is still on its way when the bot gives up on it. */
let late: string | undefined;
const STOPPED: Array<[string, () => void, 'landed' | 'unsettled', sold: (amount: bigint) => bigint]> = [
  ['nobody can say what became of the swap', () => onSwap((raw) => ethers.Transaction.from((late = raw)).hash), 'unsettled', (n) => n],
  ['the money left and something else came back', () => void (lifi = ({ from, amount }) => answer(amount * RICH, swapAt(DIAMOND, from, OTHER, amount))), 'landed', (n) => n],
  ['only half was swapped', () => void (lifi = ({ from, to, amount }) => answer(amount * RICH, swapAt(DIAMOND, from, to, amount / 2n))), 'landed', (n) => n / 2n],
];
/** Everything works again, and what was still on its way lands. */
const reset = () => {
  node = lifi = undefined;
  chain.behind = 0;
  if (late) mine(late);
  late = undefined;
};

const AMOUNT = COIN / 100n;
const GAS = COIN / 1000n; // far more than these cost
const SWAPS = [
  { name: 'a buy', from: WBNB, to: TKN, run: () => swapBest(WBNB, TKN, AMOUNT, cc) },
  { name: 'a sell', from: TKN, to: BNB, run: () => swapBest(TKN, BNB, AMOUNT, cc, { exit: true }) },
  { name: 'a sell into USDT', from: TKN, to: USDT, run: () => swapBest(TKN, USDT, AMOUNT, cc, { exit: true }) },
];
/** Swaps handed to the nodes, each counted once. */
const swapsSent = () => new Set(broadcast.filter(isSwap)).size;
/** What the wallet holds, WBNB counted as BNB where a swap pays out in either. */
const has = (t: string) => holding(t) + (t === BNB ? holding(WBNB) : 0n);

for (const { name, from, to, run } of SWAPS) {
  for (const [fault, set] of [...LANDED, ...NOT_SPENT]) {
    const [paid, got, swaps] = [has(from), has(to), swapped()];
    set();
    const r = await run();
    reset();
    assert.equal(paid - has(from), AMOUNT, `${name}, ${fault}: spent ${ethers.formatEther(paid - has(from))}`);
    assert.equal(swapped() - swaps, 1, `${name}, ${fault}`);
    const gain = has(to) - got;
    assert.ok(gain > 0n && r.outWei - gain <= GAS && gain - r.outWei <= GAS, `${name}, ${fault}: said ${r.outWei}, got ${gain}`);
  }
  for (const [fault, set, flag, sold] of STOPPED) {
    const [paid, sent] = [has(from), swapsSent()];
    set();
    await assert.rejects(run(), (e: any) => e[flag] === true, `${name}, ${fault}`);
    reset();
    assert.equal(paid - has(from), sold(AMOUNT), `${name}, ${fault}`);
    assert.equal(swapsSent() - sent, 1, `${name}, ${fault}: another route was tried`);
  }
}
{
  // A token with nothing but USDT pools, and nobody but those pools to sell it to. The way to BNB is
  // two swaps in one transaction, so it cannot stop at the USDT.
  const ca = addToken({ stable: true, held: 1_000n * COIN });
  web.push((url) => (/li\.quest|relay\.link/.test(url) ? {} : undefined));
  const sell = async (set: () => void) => {
    const before = [holding(ca), has(BNB), holding(USDT)];
    set();
    const r = await swapBest(ca, BNB, 60n * COIN, cc, { exit: true });
    reset();
    chain.fails = () => false;
    assert.deepEqual([before[0] - holding(ca), holding(USDT) - before[2], holding(WBNB)], [60n * COIN, 0n, wbnb]);
    assert.ok(r.outWei > (COIN * 98n) / 1000n && has(BNB) - before[1] > (COIN * 98n) / 1000n, `60 of it brought in ${r.outWei}`);
    return r.route;
  };
  const wbnb = holding(WBNB);
  assert.match(await sell(() => {}), /pancakeswap-v2/);
  // v2 fails on the chain at every slippage. v3 takes the same path.
  assert.match(await sell(() => void (chain.fails = (call) => call.startsWith('swapExact'))), /pancakeswap-v3/);
  for (const [fault, set] of LANDED.slice(1)) assert.match(await sell(set), /pancakeswap-v2/, fault);
  // Every route is down: nothing is sold, and nothing is left halfway.
  pools.open = false;
  const all = holding(ca);
  await assert.rejects(swapBest(ca, BNB, COIN, cc, { exit: true }), /No route has a quote/);
  assert.equal(holding(ca), all);
  pools.open = true;
  web.pop();
}

// ── The whole buy, paid in BNB. After a failure it is tried again, unless the money is gone.
const buy = async (fault: () => void) => {
  await say(TKN);
  const [bnb, token] = [has(BNB), holding(TKN)];
  fault();
  const card = await tap('qba:0.005');
  reset();
  return { card, spent: bnb - has(BNB), got: holding(TKN) - token };
};
const PRICE = COIN / 200n;
for (const [fault, set] of LANDED) {
  const { card, spent, got } = await buy(set);
  assert.match(card.last, /ORDER FILLED/, fault);
  assert.ok(got === PRICE && spent - PRICE < GAS, `a buy, ${fault}: paid ${spent}, got ${got}`);
}
{
  // Every route fails, after the BNB was wrapped. Gas is all that is gone, so the buy goes again.
  await (await cc.weth.withdraw(holding(WBNB))).wait();
  const wraps = count('deposit');
  const { card, spent, got } = await buy(() => {
    node = (method, p) => {
      if (method === 'eth_estimateGas' && !/^0xd0e30db0/.test(p[0].data)) throw new Error('execution reverted');
    };
    telegram.fail = (_, payload) => {
      if (/retrying/.test(payload.text)) node = undefined;
    };
  });
  telegram.fail = undefined;
  assert.ok(card.texts.some((t) => /retrying/.test(t)), 'it never came to a second attempt');
  assert.match(card.last, /ORDER FILLED/);
  assert.equal(count('deposit') - wraps, 1);
  assert.ok(got === PRICE && spent - PRICE < GAS, `paid ${spent}, got ${got}`);
}
{
  // The retry looks at the money itself too: BNB and WBNB together, because the buy turns one into
  // the other first. Here the routes cannot tell that anything was sent.
  await (await cc.weth.withdraw(holding(WBNB))).wait();
  const [known, swaps] = [cc.sent, count('swapAt')];
  cc.sent = [];
  const { card, spent } = await buy(STOPPED[1][1]);
  cc.sent = known;
  assert.match(card.last, /DID land/);
  assert.ok(count('swapAt') - swaps === 1 && spent - PRICE < GAS, `paid ${spent}`);
}
{
  const sent = swapsSent();
  const { card, got } = await buy(STOPPED[0][1]);
  assert.match(card.last, /TRANSACTION ERROR[\s\S]*may still land[\s\S]*before retrying/);
  assert.equal(got, PRICE);
  assert.equal(swapsSent() - sent, 1, 'a buy that may still land was tried again');
}

done('ok: whichever route fails, and however, an amount is spent once');
