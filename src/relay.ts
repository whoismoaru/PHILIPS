import { ethers } from 'ethers';
import { approveExact } from './chain.js';
import { getChain, type ChainCtx } from './chains.js';
import { config } from './config.js';
import { spendOnce, type SwapResult } from './spendOnce.js';
import { SLIP_MAX_PCT } from './tradeLimit.js';

export const NATIVE = '0x0000000000000000000000000000000000000000';
export const RELAY_API = 'https://api.relay.link';

/** What a wallet has to do for a quote, in order. `data` is the transaction itself. */
export type RelayStep = { kind: string; status: string; data?: any };
export type RelayQuote = { requestId: string; steps: RelayStep[]; details?: any };

/** One quote from Relay (relay.link), good to execute. When there is none it throws, with Relay's reason. */
export async function relayQuote(order: {
  user: string;
  recipient: string;
  originChainId: number;
  destinationChainId: number;
  originCurrency: string;
  destinationCurrency: string;
  amount: bigint;
}): Promise<RelayQuote> {
  if (!config.relay.apiKey) throw new Error('Relay needs RELAY_API_KEY in .env.');
  const res = await fetch(`${RELAY_API}/quote/v3`, {
    method: 'POST',
    // A hung quote must not hold up the command, and every tap after it.
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', 'x-api-key': config.relay.apiKey },
    body: JSON.stringify({ ...order, amount: order.amount.toString(), tradeType: 'EXACT_INPUT' }),
  });
  const q: any = await res.json().catch(() => ({}));
  // The code goes first: a failed route keeps only the start of its reason, and the monitor looks for it.
  if (!res.ok || !q.steps) throw new Error(`Relay gave no quote. ${q.errorCode ?? `HTTP ${res.status}`}: ${String(q.message ?? 'no reason given').slice(0, 120)}`);
  return q;
}

/**
 * The transactions a quote still needs, in order: with `to` for BSC, with `instructions` for Solana.
 * Relay can also ask for a signed message, which this bot does not give. Then nothing is sent,
 * rather than the part before it.
 */
export function relayTxs(q: RelayQuote, field: 'to' | 'instructions'): any[] {
  const todo = q.steps.filter((s) => s.status !== 'complete');
  if (!todo.length || todo.some((s) => s.kind !== 'transaction' || !s.data?.[field])) throw new Error('Relay asked for something this bot does not send.');
  return todo.map((s) => s.data);
}

/** A swap within one chain, paid by and to the bot's own wallet. */
const swapOrder = (from: string, to: string, amount: bigint, ctx: ChainCtx) => ({
  user: ctx.wallet.address,
  recipient: ctx.wallet.address,
  originChainId: ctx.chainId,
  destinationChainId: ctx.chainId,
  originCurrency: ethers.getAddress(from),
  destinationCurrency: ethers.getAddress(to),
  amount,
});

/** Swap same-chain lewat Relay: token → currency tujuan. */
export async function swapTokenViaRelay(
  tokenAddress: string,
  amountWei: bigint,
  destinationCurrency: string,
  ctx: ChainCtx = getChain(),
): Promise<{ txHashes: string[]; outWei: bigint }> {
  const wallet = ctx.wallet;
  const quote = await relayQuote(swapOrder(tokenAddress, destinationCurrency, amountWei, ctx));

  const txHashes: string[] = [];
  for (const d of relayTxs(quote, 'to')) {
    // Selling a token on one chain means ERC20 in and NO native. A step carrying
    // value > 0 is an anomaly -- unexpected relay calldata could drain the native
    // balance -- so refuse it. The caller has a Uniswap fallback, which makes refusing
    // here safe rather than fatal.
    const value = d.value ? BigInt(d.value) : 0n;
    if (value > 0n) {
      throw new Error(`relay step unexpectedly requires ${value} native on a token sell: aborted for safety`);
    }
    const tx = await sendTxNonceSafe(wallet as ethers.Wallet, { to: d.to, data: d.data, value });
    const rc = await tx.wait();
    if (rc) txHashes.push(rc.hash);
  }

  // The estimated output from the quote, when it carries one.
  let outWei = 0n;
  try {
    const raw = quote.details?.currencyOut?.amount;
    if (raw) outWei = BigInt(raw);
  } catch {
    /* ignored */
  }

  return { txHashes, outWei };
}

export async function swapTokenToEthViaRelay(
  tokenAddress: string,
  amountWei: bigint,
  ctx: ChainCtx = getChain(),
): Promise<{ txHashes: string[]; outEthWei: bigint }> {
  const r = await swapTokenViaRelay(tokenAddress, amountWei, NATIVE, ctx);
  return { txHashes: r.txHashes, outEthWei: r.outWei };
}

/** A Relay quote only, same chain, from -> to. Never executes. null when there is no route. */
export async function relayQuoteOut(
  fromCurrency: string,
  toCurrency: string,
  amountWei: bigint,
  ctx: ChainCtx = getChain(),
): Promise<bigint | null> {
  try {
    const raw = (await relayQuote(swapOrder(fromCurrency, toCurrency, amountWei, ctx))).details?.currencyOut?.amount;
    return raw ? BigInt(raw) : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a transaction, recovering from a NONCE collision. A swap route that fails has
 * sometimes already SENT a transaction (consuming a nonce) before reverting, so the next
 * send reuses it and dies with "nonce has already been used" -- taking the whole cash-out
 * with it and leaving the token behind, which then reports the wrong PnL (see LIGER
 * #774283). On a nonce error, read a fresh nonce from the chain and retry, a few times
 * with a short pause so the RPC can catch up.
 */
async function sendTxNonceSafe(
  wallet: ethers.Wallet,
  req: { to: string; data: string; value: bigint },
): Promise<ethers.TransactionResponse> {
  let nonce: number | undefined;
  for (let attempt = 0; attempt <= 3; attempt++) {
    try {
      return await wallet.sendTransaction(nonce === undefined ? req : { ...req, nonce });
    } catch (e) {
      const msg = (e as Error).message ?? '';
      if (attempt < 3 && /nonce|already been used|nonce too low|replacement/i.test(msg)) {
        await sleep(800);
        nonce = await wallet.provider!.getTransactionCount(wallet.address, 'pending');
        continue;
      }
      throw e;
    }
  }
  throw new Error('unreachable');
}

// Two shapes of exactInputSingle are in the wild. Uniswap's SwapRouter02 dropped
// `deadline`; the original v3 SwapRouter, which PancakeSwap uses, still takes it. Calling
// with the wrong shape reverts with no data -- expensive and baffling.
const ROUTER_ABI = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];
const ROUTER_ABI_DEADLINE = [
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];

/** The router contract plus exactInputSingle parameters shaped for this chain's struct. */
function routerCall(
  ctx: ChainCtx,
  wallet: ethers.Signer,
  p: { tokenIn: string; tokenOut: string; fee: number; recipient: string; amountIn: bigint; amountOutMinimum: bigint },
): { router: ethers.Contract; params: Record<string, unknown> } {
  const router = new ethers.Contract(
    ctx.routerAddress,
    ctx.routerHasDeadline ? ROUTER_ABI_DEADLINE : ROUTER_ABI,
    wallet,
  );
  return {
    router,
    params: {
      ...p,
      ...(ctx.routerHasDeadline ? { deadline: BigInt(Math.floor(Date.now() / 1000) + 600) } : {}),
      sqrtPriceLimitX96: 0n,
    },
  };
}
const QUOTER_ABI = [
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)',
];

/**
 * The slippage band for every swap the bot sends to a router itself: start at 1%, step to 3%,
 * 5%, then 10%, and never past it. 10 is a hard ceiling -- a caller asking for more is clamped
 * down, not honoured. It replaced a 5%-then-15% ladder that close and sweep used uncapped.
 * LI.FI takes the ceiling as its one tolerance.
 *
 * Relay is left out of this: its own default is already 1% (verified 2 Aug 2026 -- sending
 * slippageTolerance=300 actually loosened it to 3%), so it is left alone.
 */
export function slipLadder(max: number = SLIP_MAX_PCT): number[] {
  const cap = Math.min(max, SLIP_MAX_PCT);
  return [...new Set([1, 3, 5, 10].map((s) => Math.min(s, cap)))].filter((s) => s > 0);
}

/** Fallback: swap the token straight into WETH through Uniswap's SwapRouter02, on the deepest pool. */
async function swapViaUniswap(
  tokenAddress: string,
  amountWei: bigint,
  slippagePct: number,
  ctx: ChainCtx,
): Promise<{ txHashes: string[]; outWei: bigint }> {
  const { ethers: e } = await import('ethers');
  const { discoverPools } = await import('./uniswap.js');
  const { wallet, weth } = ctx;

  // This route is specifically token -> WETH/WBNB. A token whose only liquidity is in a
  // stablecoin pool fails HERE, and that is correct: route 3 (the stable hop) recovers it.
  const pools = (await discoverPools(tokenAddress, ctx)).filter((p) => p.baseReserve > 0n);
  if (pools.length === 0)
    throw new Error(`no ${ctx.bases.find((b) => b.kind === 'weth')?.symbol ?? 'WETH'} pool for the fallback swap`);
  const fee = pools[0].fee;

  const txHashes: string[] = [];
  const routerAddr = ctx.routerAddress;
  txHashes.push(...(await approveExact(tokenAddress, routerAddr, amountWei, wallet)));

  // minOut comes from the quoter, less slippage. If the quoter fails or returns 0, ABORT
  // this route -- never swap with minOut=0, which is bait for a sandwich.
  // swapTokenToEthRobust will try the others; if they all fail the token is held as a
  // leftover and the sweep retries later, which beats selling at any price at all.
  let minOut: bigint;
  try {
    const quoter = new e.Contract(ctx.quoterAddress, QUOTER_ABI, wallet);
    const q = await quoter.quoteExactInputSingle.staticCall({
      tokenIn: tokenAddress,
      tokenOut: ctx.wethAddress,
      amountIn: amountWei,
      fee,
      sqrtPriceLimitX96: 0n,
    });
    minOut = (BigInt(q[0]) * BigInt(Math.floor((100 - slippagePct) * 100))) / 10000n;
  } catch (err) {
    throw new Error(`quoter failed (${(err as Error).message.slice(0, 60)}). Swap cancelled to avoid minOut=0`);
  }
  if (minOut <= 0n) {
    throw new Error('quoter returned 0. Swap cancelled (sandwich protection)');
  }

  const { router, params } = routerCall(ctx, wallet as unknown as ethers.Signer, {
    tokenIn: tokenAddress,
    tokenOut: ctx.wethAddress,
    fee,
    recipient: wallet.address,
    amountIn: amountWei,
    amountOutMinimum: minOut,
  });
  const beforeWeth: bigint = await weth.balanceOf(wallet.address);
  const tx = await router.exactInputSingle(params);
  await tx.wait();
  txHashes.push(tx.hash);

  // Unwrap the WETH the swap produced into native ETH.
  const gotWeth: bigint = (await weth.balanceOf(wallet.address)) - beforeWeth;
  if (gotWeth > 0n) {
    const wtx = await weth.withdraw(gotWeth);
    await wtx.wait();
    txHashes.push(wtx.hash);
  }
  return { txHashes, outWei: gotWeth };
}

async function tokenBalance(tokenAddress: string, ctx: ChainCtx): Promise<bigint> {
  const c = new ethers.Contract(
    tokenAddress,
    ['function balanceOf(address) view returns (uint256)'],
    ctx.provider,
  );
  return (await c.balanceOf(ctx.wallet.address)) as bigint;
}

/** Relay, plus a CHECK that the token balance really fell: Relay sometimes "succeeds" without swapping. */
async function relayVerified(
  tokenAddress: string,
  amountWei: bigint,
  ctx: ChainCtx,
): Promise<{ txHashes: string[]; outWei: bigint }> {
  const before = await tokenBalance(tokenAddress, ctx);
  const ethBefore = await ctx.provider.getBalance(ctx.wallet.address).catch(() => null);
  const r = await swapTokenToEthViaRelay(tokenAddress, amountWei, ctx);
  const after = await tokenBalance(tokenAddress, ctx);
  // The balance must fall by at least 90% of what was asked; otherwise Relay did nothing.
  if (before - after < (amountWei * 9n) / 10n) {
    throw new Error(`relay did not reduce the token balance (before=${before} after=${after})`);
  }
  // The quote's outEthWei is an ESTIMATE, sometimes 0 -- and that number is recorded as
  // the close result in the journal. Measure it from the native balance delta instead.
  const ethAfter = await ctx.provider.getBalance(ctx.wallet.address).catch(() => null);
  const measured = ethBefore !== null && ethAfter !== null && ethAfter > ethBefore ? ethAfter - ethBefore : 0n;
  return { txHashes: r.txHashes, outWei: measured > 0n ? measured : r.outEthWei };
}

/**
 * LI.FI is the primary router everywhere (swap in, swap out, bridge). A backup is
 * only used when LI.FI's rate is genuinely worse -- more than this tolerance below
 * the best alternative -- or when LI.FI cannot quote at all. Kept here so the swap
 * and bridge selectors cannot drift apart.
 */
export const LIFI_TOL = 0.015; // 1.5%
export const lifiPreferred = (lifi: bigint, bestOther: bigint): boolean =>
  lifi > 0n && lifi * 1000n >= bestOther * BigInt(Math.floor((1 - LIFI_TOL) * 1000));

/**
 * LI.FI token → `toAddr`, verified: the token balance must really drop, and the
 * output is measured from the destination balance rather than trusted from the
 * quote. `toAddr` = NATIVE swaps to the chain's native coin; any other address is
 * an ERC20 (the stablecoin side uses this too).
 *
 * It has no deadline of its own. It used to be left behind after 12 seconds, and could then
 * still send its swap while the next route was selling the same tokens. A slow quote ends
 * after 8 seconds inside swapViaLifi, before anything is sent.
 */
async function lifiVerified(
  tokenAddress: string,
  toAddr: string,
  amountWei: bigint,
  ctx: ChainCtx,
  maxSlipPct?: number,
): Promise<{ txHashes: string[]; outWei: bigint }> {
  const { swapViaLifi } = await import('./lifi.js'); // dynamic → hindari circular import
  const isNative = toAddr === NATIVE;
  const outBal = () =>
    isNative ? ctx.provider.getBalance(ctx.wallet.address) : tokenBalance(toAddr, ctx);
  const before = await tokenBalance(tokenAddress, ctx);
  const outBefore = await outBal().catch(() => null);
  const r = await swapViaLifi(tokenAddress, toAddr, amountWei, ctx, Math.min(maxSlipPct ?? SLIP_MAX_PCT, SLIP_MAX_PCT));
  const after = await tokenBalance(tokenAddress, ctx);
  if (before - after < (amountWei * 9n) / 10n) {
    throw new Error(`lifi did not reduce the token balance (before=${before} after=${after})`);
  }
  const outAfter = await outBal().catch(() => null);
  const measured = outBefore !== null && outAfter !== null && outAfter > outBefore ? outAfter - outBefore : 0n;
  return { txHashes: r.txHashes, outWei: measured > 0n ? measured : r.outWei };
}

/**
 * A token -> native swap built to survive: LI.FI, Relay, Uniswap up its slippage ladder, then
 * through the stablecoin. This throws only when every route has failed, or when one may have
 * spent the tokens without finishing (spendOnce.ts).
 */
export async function swapTokenToEthRobust(
  tokenAddress: string,
  amountWei: bigint,
  ctx: ChainCtx = getChain(),
  maxSlipPct?: number,
): Promise<{ txHashes: string[]; outEthWei: bigint; route: string }> {
  // Route 0 (PRIMARY): LI.FI, the deepest and fastest DEX aggregator here. Relay and
  // Uniswap are the fallbacks when LI.FI does not cover the chain, quotes worse than both,
  // or takes too long. The rate is compared first rather than trusted blindly: "primary"
  // means it goes first while its price holds, not that it is used whatever the price.
  const { lifiQuoteOut } = await import('./lifi.js'); // dynamic → hindari circular import
  const [{ attempt, errors }, lifiOutEth, relayOutEth] = await Promise.all([
    spendOnce(tokenAddress, NATIVE, amountWei, ctx),
    lifiQuoteOut(tokenAddress, NATIVE, amountWei, ctx).catch(() => null),
    relayQuoteOut(tokenAddress, NATIVE, amountWei, ctx).catch(() => null),
  ]);
  const tryLifi = () => attempt('lifi', () => lifiVerified(tokenAddress, NATIVE, amountWei, ctx, maxSlipPct));
  const tryRelay = (route: string) => attempt(route, () => relayVerified(tokenAddress, amountWei, ctx));
  const result = (r: SwapResult) => ({ txHashes: r.txHashes, outEthWei: r.outWei, route: r.route });
  // A failed quote on both sides leaves nothing to compare, and LI.FI still goes first.
  const lifiFirst = lifiOutEth === null && relayOutEth === null ? true : lifiPreferred(lifiOutEth ?? 0n, relayOutEth ?? 0n);
  let r = lifiFirst ? await tryLifi() : null;

  // Path 1: Relay, an aggregator paying out native ETH directly, and verified.
  r ??= await tryRelay('relay');

  // Route 2: the Uniswap router directly (exactInputSingle over the full amountIn), with
  // slippage stepping up.
  for (const slip of slipLadder(maxSlipPct)) {
    r ??= await attempt(`uniswap(slip ${slip}%)`, () => swapViaUniswap(tokenAddress, amountWei, slip, ctx));
  }

  // Every fallback failed and LI.FI was never attempted, because its quote lost. Try it
  // now: a worse rate still beats a token stuck in the wallet.
  if (!lifiFirst) r ??= await tryLifi();
  if (r) return result(r);

  // Route 3: a two-hop token -> stablecoin -> native. Required for tokens whose liquidity
  // lives ONLY in a stablecoin pool (币安城/USDT on BSC): they have no WBNB pool, so routes 1
  // and 2 always fail and the token stays stuck for good.
  const stableAddr = ctx.usdtAddress;
  if (tokenAddress.toLowerCase() !== stableAddr.toLowerCase()) {
    r = await attempt('stable-hop', async () => {
      const u = await swapTokenToStableRobust(tokenAddress, amountWei, stableAddr, ctx, maxSlipPct);
      const eth = await swapTokenToEthRobust(stableAddr, u.outWei, ctx, maxSlipPct); // stable→native
      return {
        txHashes: [...u.txHashes, ...eth.txHashes],
        outWei: eth.outEthWei,
        route: `stable-hop(${u.route}→${eth.route})`,
      };
    });
    if (r) return result(r);
  }

  // Path 4: Relay one more time, in case that outage was transient.
  await sleep(2000);
  r = await tryRelay('relay(retry)');
  if (r) return result(r);
  throw new Error('All swap routes failed:\n' + errors.join('\n'));
}

/**
 * Swap a token to the chain's stablecoin, for closing a stablecoin-paired position. It
 * takes the deepest stable/token pool and calls exactInputSingle through the Uniswap
 * router with minOut from the quoter -- the same floor as the WETH route, so a failed or
 * zero quote ABORTS rather than inviting a sandwich. Slippage steps up slipLadder() and no
 * further. The stablecoin is never unwrapped; it stays a stablecoin.
 */
export async function swapTokenToStableRobust(
  tokenAddress: string,
  amountWei: bigint,
  stableAddress: string,
  ctx: ChainCtx = getChain(),
  maxSlipPct?: number,
): Promise<{ txHashes: string[]; outWei: bigint; route: string }> {
  const { wallet } = ctx;
  const stable = new ethers.Contract(
    stableAddress,
    ['function balanceOf(address) view returns (uint256)'],
    ctx.provider,
  );
  const token = new ethers.Contract(
    tokenAddress,
    [
      'function approve(address,uint256) returns (bool)',
      'function allowance(address,address) view returns (uint256)',
    ],
    wallet,
  );

  // The deepest stable/token pool (largest stablecoin reserve).
  let bestFee = 0;
  let bestReserve = -1n;
  for (const fee of ctx.feeTiers) {
    const pool: string = await ctx.factory.getPool(stableAddress, tokenAddress, fee);
    if (!pool || pool === ethers.ZeroAddress) continue;
    const r: bigint = await stable.balanceOf(pool);
    if (r > bestReserve) {
      bestReserve = r;
      bestFee = fee;
    }
  }
  // No direct pool is not a reason to give up: Relay below can route through WETH and
  // others. This used to `throw` here, so the Relay fallback was NEVER reached and selling
  // into a stablecoin base always failed for tokens paired only with WETH. Skip the
  // direct-pool section instead of stopping.
  const hasDirectPool = bestReserve >= 0n;

  // LI.FI is the primary router here too. This path used to go straight to the single
  // most liquid stable/token pool, so every sell into a stablecoin was locked to one pool
  // and never saw an aggregated route.
  // Quote all three first: a backup only wins when LI.FI's rate is actually worse.
  const { lifiQuoteOut } = await import('./lifi.js');
  const [{ attempt, errors }, lifiOut, uniOut, relayOut] = await Promise.all([
    spendOnce(tokenAddress, stableAddress, amountWei, ctx),
    lifiQuoteOut(tokenAddress, stableAddress, amountWei, ctx).catch(() => null),
    hasDirectPool
      ? new ethers.Contract(ctx.quoterAddress, QUOTER_ABI, wallet)
          .quoteExactInputSingle.staticCall({
            tokenIn: tokenAddress, tokenOut: stableAddress, amountIn: amountWei,
            fee: bestFee, sqrtPriceLimitX96: 0n,
          })
          .then((q: any) => BigInt(q[0]))
          .catch(() => null)
      : Promise.resolve(null),
    relayQuoteOut(tokenAddress, stableAddress, amountWei, ctx).catch(() => null),
  ]);
  const bestOther = (uniOut ?? 0n) > (relayOut ?? 0n) ? (uniOut ?? 0n) : (relayOut ?? 0n);
  const lifiFirst = lifiPreferred(lifiOut ?? 0n, bestOther);
  const tryLifi = () => attempt('lifi-stable', () => lifiVerified(tokenAddress, stableAddress, amountWei, ctx, maxSlipPct));
  let r = lifiFirst ? await tryLifi() : null;
  if (r) return r;

  const routerAddr = ctx.routerAddress;
  const txHashes: string[] = [];
  if (hasDirectPool) {
    txHashes.push(...(await approveExact(tokenAddress, routerAddr, amountWei, wallet)));
  }

  const quoter = new ethers.Contract(ctx.quoterAddress, QUOTER_ABI, wallet);
  if (!hasDirectPool) errors.push('no direct token→stablecoin pool');
  for (const slip of hasDirectPool ? slipLadder(maxSlipPct) : []) {
    r = await attempt(`uniswap-stable(slip ${slip}%)`, async () => {
      const q = await quoter.quoteExactInputSingle.staticCall({
        tokenIn: tokenAddress,
        tokenOut: stableAddress,
        amountIn: amountWei,
        fee: bestFee,
        sqrtPriceLimitX96: 0n,
      });
      const minOut = (BigInt(q[0]) * BigInt(Math.floor((100 - slip) * 100))) / 10000n;
      if (minOut <= 0n) throw new Error('quoter returned 0 (sandwich protection)');
      const before: bigint = await stable.balanceOf(wallet.address);
      const call = routerCall(ctx, wallet as unknown as ethers.Signer, {
        tokenIn: tokenAddress,
        tokenOut: stableAddress,
        fee: bestFee,
        recipient: wallet.address,
        amountIn: amountWei,
        amountOutMinimum: minOut,
      });
      const tx = await call.router.exactInputSingle(call.params);
      await tx.wait();
      txHashes.push(tx.hash);
      return { txHashes, outWei: (await stable.balanceOf(wallet.address)) - before };
    });
    if (r) return r;
  }

  // Fallback: Relay token -> stablecoin, which can route through WETH when the direct
  // stable pool is thin or the impact is high. The token balance is verified to have
  // fallen by at least 90% (Relay sometimes "succeeds" without swapping) and the stablecoin
  // received is measured from the balance delta. This gives the stablecoin path the same
  // resilience as the ETH one, so those positions no longer get stuck without an auto-swap.
  r = await attempt('relay-stable', async () => {
    const beforeTok = await tokenBalance(tokenAddress, ctx);
    const beforeStable: bigint = await stable.balanceOf(wallet.address);
    const relayed = await swapTokenViaRelay(tokenAddress, amountWei, stableAddress, ctx);
    const afterTok = await tokenBalance(tokenAddress, ctx);
    if (beforeTok - afterTok < (amountWei * 9n) / 10n) {
      throw new Error('relay did not reduce the token balance');
    }
    return { txHashes: relayed.txHashes, outWei: (await stable.balanceOf(wallet.address)) - beforeStable };
  });

  // LI.FI quoted worse than a backup, but every backup has now failed. Try it anyway
  // before the 2-hop: a worse rate beats a stuck token.
  if (!lifiFirst) r ??= await tryLifi();
  if (r) return r;

  // Route 3: a two-hop token -> WETH -> stablecoin. The mirror of the stable hop in
  // swapTokenToEthRobust, and not a theory: measured on 2 Aug 2026 for SESTRI and IF, where
  // the token/WETH pool existed (1% fee), the token/stable pool did not, and Relay had no
  // route either (a null quote). Without this hop, selling and closing into a stablecoin
  // failed outright for most tokens, which are only ever paired with WETH.
  //
  // If the first leg lands and the second fails, the wallet holds WETH rather than the
  // token -- still progress, since the monitor's sweep can unwrap it.
  const wethLower = ctx.wethAddress.toLowerCase();
  const tokLower = tokenAddress.toLowerCase();
  if (tokLower !== wethLower && tokLower !== stableAddress.toLowerCase()) {
    r = await attempt('weth-hop', async () => {
      // Imported dynamically: swapRoute.ts imports THIS module, so a static import would
      // close a module cycle. Called at runtime, it is safe.
      const { swapExactInBest } = await import('./swapRoute.js');
      const leg1 = await swapExactInBest(tokenAddress, ctx.wethAddress, amountWei, ctx, Math.min(maxSlipPct ?? SLIP_MAX_PCT, SLIP_MAX_PCT), maxSlipPct);
      const leg2 = await swapExactInBest(ctx.wethAddress, stableAddress, leg1.outWei, ctx, Math.min(maxSlipPct ?? SLIP_MAX_PCT, SLIP_MAX_PCT), maxSlipPct);
      return {
        txHashes: [...txHashes, ...leg1.txHashes, ...leg2.txHashes],
        outWei: leg2.outWei,
        route: `weth-hop(${leg1.route}→${leg2.route})`,
      };
    });
    if (r) return r;
  }

  throw new Error(`token→stablecoin swap failed: ${errors.join(' | ')}`);
}
