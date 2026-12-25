import { ethers } from 'ethers';
import { basesFor, getChain, venueCtx, venuesFor, type ChainCtx } from './chains.js';
import { approveExact, multicall } from './chain.js';
import { sleep } from './core.js';
import { NATIVE, lifiPreferred, relayOffer, slipLadder } from './relay.js';
import { lifiOffer } from './lifi.js';
import { held, spendOnce, type SwapResult } from './spendOnce.js';

/**
 * Every swap on BSC, bought or sold, by /swap, by a close or by the monitor.
 *
 * All the ways to do it are quoted at once: LI.FI and Relay, which look for the best way through the
 * exchanges, and the pools of PancakeSwap v2, PancakeSwap v3 and Uniswap v3 themselves, direct or by
 * way of BNB or USDT. The best goes first, and the others are there for when it fails.
 *
 * For each of them holds: a pool gets no swap without a minimum taken from its own quote, what came
 * out is measured in the wallet, and an amount is spent once (spendOnce.ts).
 */

// The struct shape follows the DEX: PancakeSwap (the original v3 SwapRouter) takes a
// `deadline`, Uniswap's SwapRouter02 does not. The wrong shape reverts with no data.
export const ROUTER_ABI = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
  'function exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256 amountOut)',
];
export const ROUTER_ABI_DEADLINE = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
  'function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum)) payable returns (uint256 amountOut)',
];
const QUOTER = new ethers.Interface([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)',
]);

/**
 * PancakeSwap v2 on BSC: a new token's main pool is often v2 against WBNB, which no aggregator
 * indexes yet. WIRED (27 Sep 2026) sold through a thin v3 USDT pool for 71.10 USDT while v2 via
 * WBNB paid ~78.3.
 */
export const V2_ROUTER: Record<string, string> = { bsc: '0x10ED43C718714eb63d5aA57B78B54704E256024E' };
export const V2_FACTORY: Record<string, string> = { bsc: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73' };
export const V2_ABI = [
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)',
];
const V2 = new ethers.Interface(V2_ABI);

/** What a route pays, and the swap itself, which gives the hashes of what it sent. Only a pool minds `minOut`: the others bring their own. */
export type Offer = { out: bigint; swap: (minOut: bigint) => Promise<string[]> };
type Quote = Offer & { route: string };
type Order = [from: string, to: string, amountIn: bigint, ctx: ChainCtx];

const AGGREGATORS: Record<string, (...order: Order) => Promise<Offer>> = { lifi: lifiOffer, relay: relayOffer };

/** One way through the pools of an exchange: what it pays, and how to go through it. */
type PoolWay = { out: bigint; router: string; send: (minOut: bigint) => Promise<ethers.ContractTransactionResponse> };
const inTenMinutes = (): bigint => BigInt(Math.floor(Date.now() / 1000) + 600);

/** What the v2 pools along each of these paths pay. */
async function v2Ways(paths: string[][], amountIn: bigint, ctx: ChainCtx): Promise<PoolWay[]> {
  const router = V2_ROUTER[ctx.key];
  const answers = await multicall(ctx.provider, paths.map((path) => ({ to: router, data: V2.encodeFunctionData('getAmountsOut', [amountIn, path]) })));
  return paths.map((path, i) => ({
    out: answers[i].ok ? V2.decodeFunctionResult('getAmountsOut', answers[i].data)[0].at(-1) : 0n,
    router,
    send: (minOut) =>
      new ethers.Contract(router, V2_ABI, ctx.wallet).swapExactTokensForTokensSupportingFeeOnTransferTokens(amountIn, minOut, path, ctx.wallet.address, inTenMinutes()),
  }));
}

/**
 * What the v3 pools of an exchange pay along a path, going at each step through the fee tier that
 * pays the most.
 *
 * Every step is a request of its own. In a pool that is empty, or that the order empties, a quoter
 * goes on to the end of the price range. At the 0.01% tier that takes 25 million gas, and a node stops
 * a request at 50 million or so. That tier goes last, for when it is less.
 */
async function v3Way(path: string[], amountIn: bigint, dex: ChainCtx): Promise<PoolWay> {
  const tiers = [...dex.feeTiers].sort((a, b) => b - a);
  const fees: number[] = [];
  let out = amountIn;
  for (let i = 1; i < path.length && out > 0n; i++) {
    const [tokenIn, tokenOut] = [path[i - 1], path[i]];
    const asks = tiers.map((fee) => QUOTER.encodeFunctionData('quoteExactInputSingle', [{ tokenIn, tokenOut, amountIn: out, fee, sqrtPriceLimitX96: 0n }]));
    const answers = await multicall(dex.provider, asks.map((data) => ({ to: dex.quoterAddress, data })));
    const pays = answers.map(({ ok, data }) => (ok ? BigInt(ethers.dataSlice(data, 0, 32)) : 0n));
    out = pays.reduce((most, x) => (x > most ? x : most), 0n);
    fees.push(tiers[pays.indexOf(out)]);
  }
  const router = dex.routerAddress;
  return {
    out,
    router,
    send: (minOut) => {
      const c = new ethers.Contract(router, dex.routerHasDeadline ? ROUTER_ABI_DEADLINE : ROUTER_ABI, dex.wallet);
      const order = { recipient: dex.wallet.address, deadline: inTenMinutes(), amountIn, amountOutMinimum: minOut };
      return fees.length === 1
        ? c.exactInputSingle({ ...order, tokenIn: path[0], tokenOut: path[1], fee: fees[0], sqrtPriceLimitX96: 0n })
        : c.exactInput({ ...order, path: ethers.concat([path[0], ...fees.flatMap((fee, i) => [ethers.toBeHex(fee, 3), path[i + 1]])]) });
    },
  };
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const byOutput = (a: Quote, b: Quote): number => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0);

/** The best that the pools of each exchange pay, or those of one when `only` names its route. A pool that does not exist pays nothing. */
async function quotePools(from: string, to: string, amountIn: bigint, ctx: ChainCtx, only?: string): Promise<Quote[]> {
  const via = basesFor(ctx).map((b) => b.address).filter((b) => !same(b, from) && !same(b, to));
  const paths = [[from, to], ...via.map((b) => [from, b, to])];
  const routes: Record<string, () => Promise<PoolWay[]>> = { 'pancakeswap-v2': () => v2Ways(paths, amountIn, ctx) };
  for (const dex of [getChain(ctx.key), ...venuesFor(ctx.key).map((v) => venueCtx(ctx, v))])
    routes[`${dex.dexLabel.toLowerCase()}-v3`] = () => Promise.all(paths.map((path) => v3Way(path, amountIn, dex)));
  const quotes = await Promise.all(
    (only ? [only] : Object.keys(routes)).map(async (route): Promise<Quote> => {
      const { out, router, send } = (await routes[route]()).reduce((best, way) => (way.out > best.out ? way : best));
      const swap = async (minOut: bigint): Promise<string[]> => {
        if (minOut <= 0n) throw new Error('the pool quoted nothing, and without a minimum nothing is swapped');
        const approvals = await approveExact(from, router, amountIn, ctx.wallet);
        const tx = await send(minOut);
        await tx.wait();
        return [...approvals, tx.hash];
      };
      return { route, out, swap };
    }),
  );
  return quotes.filter((q) => q.out > 0n);
}

/** What one route pays now. */
async function quoteAgain(route: string, ...order: Order): Promise<Quote> {
  const q = AGGREGATORS[route] ? { route, ...(await AGGREGATORS[route](...order)) } : (await quotePools(...order, route))[0];
  if (!q) throw new Error('it gives no quote any more');
  return q;
}

/** What every route pays, in the order they are to be tried, and why the others do not say. */
async function quoteAll(from: string, to: string, amountIn: bigint, ctx: ChainCtx): Promise<{ quotes: Quote[]; missing: string[] }> {
  const missing: string[] = [];
  const answer = (who: string, q: Promise<Quote[]>): Promise<Quote[]> =>
    q.catch((e) => {
      missing.push(`${who}: ${(e as Error).message.slice(0, 80)}`);
      return [];
    });
  const found = await Promise.all([
    answer('pools', quotePools(from, wrapped(to, ctx), amountIn, ctx)),
    ...Object.keys(AGGREGATORS).map((route) => answer(route, quoteAgain(route, from, to, amountIn, ctx).then((q) => [q]))),
  ]);
  const quotes = found.flat().filter((q) => q.out > 0n).sort(byOutput);
  // LI.FI is the primary router: it goes first as long as its rate is as good as the best one.
  const at = quotes.findIndex((q) => q.route === 'lifi');
  if (at > 0 && lifiPreferred(quotes[at].out, quotes[0].out)) quotes.unshift(...quotes.splice(at, 1));
  return { quotes, missing };
}
/** A pool holds BNB in its wrapped form. */
const wrapped = (token: string, ctx: ChainCtx): string => (token === NATIVE ? ctx.wethAddress : token);

/** The route a swap would take now and what it pays. Null when there is none. */
export async function previewSwapOut(from: string, to: string, amountIn: bigint, ctx: ChainCtx): Promise<{ route: string; out: bigint } | null> {
  return (await quoteAll(from, to, amountIn, ctx)).quotes[0] ?? null;
}

/** What `amountIn` would bring in if its size did not move the price: ten times what a tenth of it does. Null when nobody says. */
async function fairOut(from: string, to: string, amountIn: bigint, ctx: ChainCtx): Promise<bigint | null> {
  // A TENTH, not a thousandth: aggregator routes carry fixed costs that make a dust-sized
  // quote read worse per unit than the real one (measured -15% at 1/1000 on LI.FI), while at
  // 1/10 the figure tracks size as it should (0.15% at 0.05 BNB, 2.33% at 1 BNB on $GPU).
  const ref = amountIn >= 10n ? await previewSwapOut(from, to, amountIn / 10n, ctx) : null;
  return ref && ref.out * 10n;
}

const impactOf = (out: bigint, fair: bigint | null): number => (fair === null ? 0 : Math.max(0, (Number(fair - out) / Number(fair)) * 100));

/**
 * Price impact alone, in %: how much worse this order's rate is than a tenth-sized order's.
 * Both quotes carry the same pool fee and the same pricing, so those cancel and only the size
 * effect is left. Zero when there is nothing to compare with: an order is not held back on a guess.
 *
 * It used to compare the fill against a market price feed, which folded the pool fee in:
 * on 24 Sep 2026 ten buys in a row were refused at exactly "3.1%", whatever the amount --
 * a 3% fee pool can never pass a 3% limit measured that way.
 */
export const swapImpactPct = async (from: string, to: string, amountIn: bigint, out: bigint, ctx: ChainCtx): Promise<number> =>
  impactOf(out, await fairOut(from, to, amountIn, ctx));

/**
 * Do a swap and see in the wallet what it brought in, BNB without the gas it cost.
 *
 * The balances afterwards are read AS OF the block it landed in. Read as "latest" right after the
 * receipt, a node one block behind still shows the old ones: 30 Sep 2026, #7592391, a LI.FI swap
 * that had landed was judged to have done nothing, the next routes then hit STF on an empty wallet,
 * and only the recount noticed. A node that has not reached the block errors, so it is asked again
 * rather than trusted.
 */
async function take({ route, swap }: Quote, minOut: bigint, ...[from, to, amountIn, ctx]: Order): Promise<{ outWei: bigint; txHashes: string[] }> {
  const balances = (block?: number) => Promise.all([held(from, ctx, block), held(to, ctx, block)]);
  const [from0, to0] = await balances();
  const txHashes = await swap(minOut);
  let paid = 0n;
  let outWei = 0n;
  for (let i = 0; ; i++) {
    try {
      const receipts = (await Promise.all(txHashes.map((h) => ctx.provider.getTransactionReceipt(h)))).filter((rc) => rc !== null);
      if (receipts.length < txHashes.length) throw new Error(`no receipt yet for ${txHashes[txHashes.length - 1]}`);
      const [from1, to1] = await balances(receipts.length ? Math.max(...receipts.map((rc) => rc.blockNumber)) : undefined);
      paid = from0 - from1;
      outWei = to1 - to0 + (to === NATIVE ? receipts.reduce((sum, rc) => sum + rc.fee, 0n) : 0n);
      break;
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(1_500);
    }
  }
  if (AGGREGATORS[route]) {
    // Relay sometimes "succeeds" without swapping.
    if (paid < (amountIn * 9n) / 10n) throw new Error('the amount never left the wallet');
  } else if (to === NATIVE && outWei > 0n) {
    const tx = await ctx.weth.withdraw(outWei);
    await tx.wait();
    txHashes.push(tx.hash);
  }
  return { outWei, txHashes };
}

/** Nothing was sent, by choice. Trying again at once would end the same way. */
const refused = (why: string, more: object = {}): Error => Object.assign(new Error(why), { refused: true, ...more });

/**
 * Swap `amountIn` of `from` over the best route. `to` can be BNB itself (NATIVE).
 *
 * `exit` is for a sale. It has to get out while the price is falling too, so a pool is asked for its
 * price again at every step of the slippage, and when everything has failed LI.FI and Relay get
 * another try.
 *
 * A route is passed over when it pays less than `minQuote`, or when the swap would move its price by
 * more than `maxImpactPct`. That is looked at for each of them: the first one failing must not send a
 * sale into a thin pool. When no other route is left this throws an error marked `refused`, with as
 * `impact` the smallest price impact there was, or as `best` the most that a route still pays.
 * Otherwise it throws when every route has failed, or when one may have spent the amount without
 * finishing (spendOnce.ts).
 */
export async function swapBest(
  from: string,
  to: string,
  amountIn: bigint,
  ctx: ChainCtx,
  { exit = false, minQuote = 0n, maxImpactPct = 100 }: { exit?: boolean; minQuote?: bigint; maxImpactPct?: number } = {},
): Promise<SwapResult> {
  const order: Order = [from, to, amountIn, ctx];
  const guard = spendOnce(from, to, amountIn, ctx);
  const climbed = new Set<string>();
  for (let again = exit; ; again = false) {
    const asked = Date.now();
    const [{ attempt, errors }, { quotes, missing }, fair] = await Promise.all([guard, quoteAll(...order), maxImpactPct < 100 ? fairOut(...order) : null]);
    const usable = quotes.filter((q) => q.out >= minQuote && impactOf(q.out, fair) <= maxImpactPct);
    for (const q of usable) {
      const { route } = q;
      if (AGGREGATORS[route]) {
        // What was just quoted is what is sent. After another route took its time it is quoted anew.
        const r = await attempt(route, async () => take(Date.now() - asked < 15_000 ? q : await quoteAgain(route, ...order), 0n, ...order));
        if (r) return r;
        continue;
      }
      if (climbed.has(route)) continue;
      climbed.add(route);
      for (const slip of slipLadder()) {
        const r = await attempt(`${route}(slip ${slip}%)`, async () => {
          const now = exit ? await quoteAgain(route, from, wrapped(to, ctx), amountIn, ctx) : q;
          return take(now, (now.out * BigInt(100 - slip)) / 100n, ...order);
        });
        if (r) return r;
      }
    }

    if (quotes.length && (!again || !usable.length)) {
      const over = quotes.map((q) => impactOf(q.out, fair)).filter((pct) => pct > maxImpactPct);
      if (over.length) {
        const impact = Math.min(...over);
        throw refused(`Price impact is ${impact.toFixed(1)}%, above the ${maxImpactPct}% sell limit. Nothing was sold.`, { impact });
      }
      if (!usable.length) throw refused('No route pays the minimum any more. Nothing was swapped.', { best: quotes[0].out });
    }
    if (!again) throw new Error(`${quotes.length ? 'All swap routes failed' : 'No route has a quote for this pair'}:\n${[...errors, ...missing].join('\n')}`);
    await sleep(2_000);
  }
}
