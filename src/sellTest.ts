import { ethers } from 'ethers';
import { basesFor, isStableBase, venueCtx, venuesFor, type BaseAsset, type ChainCtx } from './chains.js';
import { ROUTER_ABI, ROUTER_ABI_DEADLINE, V2_ABI, V2_FACTORY, V2_ROUTER } from './swapRoute.js';

/**
 * THE TEST SELL: buy a little of a token and sell it back, inside one simulated call.
 *
 * A quote cannot answer "can this be sold". The Quoter works out what a swap would pay and
 * reverts before the pool asks for its input, so the token being sold never moves, and a
 * contract that refuses every sale quotes exactly like a healthy one.
 *
 * Here the tokens do move. Multicall3 runs the steps one after another in a single eth_call:
 * wrap BNB, buy the token, sell half of it back, send a little straight into the pool. No key
 * is involved, nothing is signed or broadcast, and the node drops the result when it answers.
 *
 * The holder in the simulation is a CONTRACT that buys and sells in one transaction. A token
 * that refuses contracts, or a sale in the same block as the buy, fails here too although a
 * wallet might get out later. It is reported as blocked all the same: with money at stake
 * the doubt counts against the token.
 */

/** Multicall3, at the same address on every chain that carries it. It holds the tokens during the simulation. */
const HOLDER = '0xcA11bde05977b3631167028862bE2a173976CA11';
const M3 = new ethers.Interface([
  'function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);
const TOKEN = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)',
  'function deposit() payable',
]);
const FACTORY = new ethers.Interface([
  'function getPool(address,address,uint24) view returns (address)',
  'function getPair(address,address) view returns (address)',
]);
const V2 = new ethers.Interface(V2_ABI);
const V3 = new ethers.Interface(ROUTER_ABI);
const V3_DEADLINE = new ethers.Interface(ROUTER_ABI_DEADLINE);

/** What the simulated buyer spends. Small, so the pool's own price impact stays out of the answer. */
const SPEND_NATIVE = ethers.parseEther('0.01');
const SPEND_STABLE = '5';
/** A stablecoin pool is entered with stablecoins, bought with this much BNB first. */
const FUND_NATIVE = ethers.parseEther('0.05');
/** Below this on the base side, a sale that works proves nothing about the pools that hold the
 *  money: anyone can open a tiny pool. A sale that FAILS still counts, whatever the size. */
const MIN_PROOF_USD = 500;
/** Fewer base units than this and rounding alone could pass for a tax. */
const MIN_UNITS = 1_000n;

export type SellStatus = 'ok' | 'blocked' | 'costly' | 'unknown';
export type SellTest = {
  /** ok: sold back. costly: sold, at a heavy loss. blocked: the token refused the sale. unknown: not tested. */
  status: SellStatus;
  /** Share of the tokens that never arrived, measured on the transfer itself. Null when not measured. */
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  /** Lost on the way in and out, fees, impact and tax together. */
  lossPct: number | null;
};
const UNKNOWN: SellTest = { status: 'unknown', buyTaxPct: null, sellTaxPct: null, lossPct: null };

type Call = { to: string; data: string; value?: bigint };
type Step = { ok: boolean; data: string };

/** Run the named steps in order, as one simulated transaction. A failing step does not stop the rest. */
async function simulate(ctx: ChainCtx, steps: Array<[string, Call]>): Promise<Record<string, Step>> {
  const calls = steps.map(([, c]) => [c.to, true, c.value ?? 0n, c.data]);
  const raw = await ctx.provider.call({
    to: HOLDER,
    // The sender only has to own the BNB being spent, and the WBNB contract always does.
    from: ctx.wethAddress,
    value: steps.reduce((s, [, c]) => s + (c.value ?? 0n), 0n),
    data: M3.encodeFunctionData('aggregate3Value', [calls]),
    // A real transaction pays for gas. A contract can read a zero gas price as "this is a
    // simulation" and behave, so the call carries one.
    gasPrice: ethers.parseUnits('1', 'gwei'),
    gasLimit: 15_000_000n,
  });
  const res = M3.decodeFunctionResult('aggregate3Value', raw)[0] as Array<[boolean, string]>;
  return Object.fromEntries(steps.map(([name], i) => [name, { ok: res[i][0], data: res[i][1] }]));
}

const uint = (s: Step | undefined): bigint => (s?.ok && s.data.length >= 66 ? BigInt(s.data.slice(0, 66)) : 0n);
const addr = (s: Step | undefined): string | null => {
  const v = uint(s);
  return v === 0n ? null : ethers.getAddress(ethers.toBeHex(v, 20));
};

/** One pool the token trades in against a base asset, with its router's own call shape. */
type Market = {
  kind: 'v2' | 'v3';
  base: BaseAsset;
  pool: string;
  router: string;
  /** The pool's fee, one way, as a fraction. */
  fee: number;
  /** Calldata for an exact-in swap, paid by and paid out to the holder. */
  swap: (from: string, to: string, amount: bigint) => string;
  /** The base side of the pool in dollars. */
  usd: number;
};

const v2Swap = (from: string, to: string, amount: bigint): string =>
  V2.encodeFunctionData('swapExactTokensForTokensSupportingFeeOnTransferTokens', [amount, 0n, [from, to], HOLDER, ethers.MaxUint256]);

const v3Swap =
  (vc: ChainCtx, fee: number) =>
  (from: string, to: string, amount: bigint): string =>
    (vc.routerHasDeadline ? V3_DEADLINE : V3).encodeFunctionData('exactInputSingle', [
      vc.routerHasDeadline ? [from, to, fee, HOLDER, ethers.MaxUint256, amount, 0n, 0n] : [from, to, fee, HOLDER, amount, 0n, 0n],
    ]);

/** Every pool of `token` against this chain's bases on the DEXes the bot trades on, deepest first. */
async function markets(token: string, ctx: ChainCtx): Promise<Market[]> {
  const venues = [ctx, ...venuesFor(ctx.key).map((v) => venueCtx(ctx, v))];
  const v2Router = V2_ROUTER[ctx.key];
  const v2Factory = V2_FACTORY[ctx.key];
  const cands: Array<{ find: Call; m: Omit<Market, 'pool' | 'usd'> }> = [];
  for (const base of basesFor(ctx)) {
    if (base.address.toLowerCase() === token.toLowerCase()) continue;
    for (const vc of venues)
      for (const fee of vc.feeTiers)
        cands.push({
          find: { to: vc.factory.target as string, data: FACTORY.encodeFunctionData('getPool', [base.address, token, fee]) },
          m: { kind: 'v3', base, router: vc.routerAddress, fee: fee / 1_000_000, swap: v3Swap(vc, fee) },
        });
    if (v2Router && v2Factory)
      cands.push({
        find: { to: v2Factory, data: FACTORY.encodeFunctionData('getPair', [base.address, token]) },
        m: { kind: 'v2', base, router: v2Router, fee: 0.0025, swap: v2Swap },
      });
  }
  const one = ethers.parseEther('1');
  const found = await simulate(ctx, [
    ...cands.map((c, i): [string, Call] => [`p${i}`, c.find]),
    // The BNB price, so that a WBNB pool and a USDT pool can be ranked against each other.
    ['bnb', { to: v2Router, data: V2.encodeFunctionData('getAmountsOut', [one, [ctx.wethAddress, ctx.usdtAddress]]) }],
  ]);
  if (!found.bnb.ok) return [];
  const amounts = V2.decodeFunctionResult('getAmountsOut', found.bnb.data)[0] as bigint[];
  const stable = basesFor(ctx).find((b) => isStableBase(b.kind))!;
  const nativeUsd = Number(ethers.formatUnits(amounts[1], stable.decimals));

  const live = cands.flatMap((c, i) => {
    const pool = addr(found[`p${i}`]);
    return pool ? [{ ...c.m, pool }] : [];
  });
  if (!live.length) return [];
  const held = await simulate(
    ctx,
    live.map((m, i): [string, Call] => [`r${i}`, { to: m.base.address, data: TOKEN.encodeFunctionData('balanceOf', [m.pool]) }]),
  );
  return live
    .map((m, i): Market => {
      const amt = Number(ethers.formatUnits(uint(held[`r${i}`]), m.base.decimals));
      return { ...m, usd: isStableBase(m.base.kind) ? amt : amt * nativeUsd };
    })
    .filter((m) => m.usd > 0)
    .sort((a, b) => b.usd - a.usd);
}

/** A fraction of `whole` that did not arrive, in percent. Dust from rounding counts as none. */
const missingPct = (whole: bigint, arrived: bigint): number => {
  const pct = Number(((whole - arrived) * 1_000_000n) / whole) / 10_000;
  return pct < 0.01 ? 0 : pct;
};

/** Buy and sell back in one market. `taxedV3` means the token arrives short, which no v3 pool accepts as payment. */
async function tryMarket(token: string, m: Market, ctx: ChainCtx): Promise<SellTest & { taxedV3?: boolean }> {
  const native = !isStableBase(m.base.kind);
  const spend = native ? SPEND_NATIVE : ethers.parseUnits(SPEND_STABLE, m.base.decimals);
  const max = ethers.MaxUint256;
  const holds = (t: string, who: string): Call => ({ to: t, data: TOKEN.encodeFunctionData('balanceOf', [who]) });
  const approve = (t: string, spender: string): Call => ({ to: t, data: TOKEN.encodeFunctionData('approve', [spender, max]) });

  const buy: Array<[string, Call]> = [
    ['wrap', { to: ctx.wethAddress, data: TOKEN.encodeFunctionData('deposit'), value: native ? spend : FUND_NATIVE }],
    ...(native
      ? []
      : ([
          ['fundApprove', approve(ctx.wethAddress, V2_ROUTER[ctx.key])],
          ['fund', { to: V2_ROUTER[ctx.key], data: v2Swap(ctx.wethAddress, m.base.address, FUND_NATIVE) }],
        ] as Array<[string, Call]>)),
    ['baseApprove', approve(m.base.address, m.router)],
    // v3 returns what the pool paid out; the v2 call returns nothing, so its own quote stands in.
    ...(m.kind === 'v2'
      ? ([['quote', { to: m.router, data: V2.encodeFunctionData('getAmountsOut', [spend, [m.base.address, token]]) }]] as Array<[string, Call]>)
      : []),
    ['buy', { to: m.router, data: m.swap(m.base.address, token, spend) }],
    ['got', holds(token, HOLDER)],
  ];

  // First the buy alone: how much really arrives decides what there is to sell.
  const b = await simulate(ctx, buy);
  if (!b.buy.ok) return UNKNOWN; // nobody can buy here, so there is nothing to sell and nothing was learned
  const paidOut = m.kind === 'v3' ? uint(b.buy) : b.quote.ok ? (V2.decodeFunctionResult('getAmountsOut', b.quote.data)[0] as bigint[])[1] : 0n;
  const got = uint(b.got);
  if (paidOut < MIN_UNITS) return UNKNOWN;
  const buyTaxPct = missingPct(paidOut, got);
  if (got < MIN_UNITS) return { status: 'blocked', buyTaxPct, sellTaxPct: null, lossPct: null };

  const half = got / 2n;
  const quarter = got / 4n;
  const s = await simulate(ctx, [
    ...buy,
    ['tokenApprove', approve(token, m.router)],
    ['base0', holds(m.base.address, HOLDER)],
    ['sell', { to: m.router, data: m.swap(token, m.base.address, half) }],
    ['base1', holds(m.base.address, HOLDER)],
    // The bare transfer, apart from any router: it shows the tax, and it tells a token that
    // refuses to be sold from a pool that refuses a payment arriving short.
    ['pool0', holds(token, m.pool)],
    ['move', { to: token, data: TOKEN.encodeFunctionData('transfer', [m.pool, quarter]) }],
    ['pool1', holds(token, m.pool)],
  ]);
  if (!s.buy.ok) return UNKNOWN; // the price moved between the two calls
  const back = uint(s.base1) - uint(s.base0);
  const arrived = uint(s.pool1) - uint(s.pool0);
  const sellTaxPct = s.move.ok && arrived > 0n ? missingPct(quarter, arrived) : null;
  if (!s.sell.ok || back <= 0n) {
    console.log(`[selltest] ${ctx.key}/${token} ${m.kind} pool ${m.pool}: the sale failed (${s.sell.data.slice(0, 138)})`);
    return { status: 'blocked', buyTaxPct, sellTaxPct, lossPct: null, taxedV3: m.kind === 'v3' && !!sellTaxPct };
  }
  const lossPct = Math.max(0, (1 - Number(back) / Number(spend / 2n)) * 100);
  const costly = lossPct > Math.max(20, m.fee * 2 * 4 * 100);
  return { status: m.usd < MIN_PROOF_USD ? 'unknown' : costly ? 'costly' : 'ok', buyTaxPct, sellTaxPct, lossPct };
}

/**
 * Test-sell `token` in its deepest pool. Fails open: a node that does not answer, or a token
 * with no pool this bot's own DEXes can reach (v4 only, for one), comes back 'unknown' and is
 * left to the other sources.
 */
export async function testSell(token: string, ctx: ChainCtx): Promise<SellTest> {
  try {
    const pools = await markets(token, ctx);
    if (!pools.length) return UNKNOWN;
    const first = await tryMarket(token, pools[0], ctx);
    if (!first.taxedV3) return first;
    // A token that takes a cut of every transfer cannot be sold into ANY v3 pool. Its exit is
    // v2, so that is the pool that answers for it.
    const v2 = pools.find((m) => m.kind === 'v2');
    const second = v2 ? await tryMarket(token, v2, ctx) : UNKNOWN;
    return second.status === 'ok' || second.status === 'costly' ? second : first;
  } catch (e) {
    console.log(`[selltest] ${ctx.key}/${token} not tested: ${(e as Error).message.slice(0, 120)}`);
    return UNKNOWN;
  }
}
