import { ethers } from 'ethers';
import { isStableBase, type ChainCtx } from './chains.js';
import { tokenUsdPrices, type TokenPool } from './explore.js';
import { hookGrip } from './hookflags.js';
import { getEthUsd } from './screening.js';
import { poolHealthV4 } from './uniswapV4.js';

/**
 * Whether money may go into a v4 pool. Anyone can create one, with any price and any hook, so being
 * listed says nothing about it. Every button that opens a v4 position asks here, and so does the last
 * step before the money: the check of a list is only as fresh as the list.
 */

/**
 * Depth threshold: a pool below this is not worth putting capital into, whatever its volume, and its
 * price is no market price. Volume is NOT a substitute for depth: it is easy to fake.
 */
export const MIN_POOL_TVL_USD = 1_000;

/** 24h volume that proves a pool HAS traded, so a zero fee-growth reading means the fee went somewhere
 *  other than the LPs rather than that nothing happened yet. */
const NO_FEE_VOL_USD = 5_000;

/** How far a pool's own price may be from the market, as a multiple of it. */
const PRICE_LOW = 0.8;
const PRICE_HIGH = 1.25;

const market = new Map<string, { at: number; usd: Promise<number | null> }>();

/** What the token trades at in USD, asked once for a whole list of its pools. null when unknown. */
function marketUsd(cc: ChainCtx, token: string): Promise<number | null> {
  const key = `${cc.key}:${token.toLowerCase()}`;
  const hit = market.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.usd;
  const usd = tokenUsdPrices(cc, [token], { minLiqUsd: MIN_POOL_TVL_USD, timeoutMs: 5_000 }).then((m) => m.get(token.toLowerCase()) ?? null);
  market.set(key, { at: Date.now(), usd });
  return usd;
}

/** Why the bot does not open a position in this v4 pool, short enough for an alert. null when it may. */
export async function v4PoolProblem(cc: ChainCtx, pool: TokenPool): Promise<string | null> {
  const pk = pool.poolKey;
  if (!pk) return 'This pool could not be verified, so it cannot be opened.';
  const [baseCur, token] = pool.baseIsCurrency0 ? [pk.currency0, pk.currency1] : [pk.currency1, pk.currency0];
  // The wallet holds native BNB, so it could not fund a v4 pool that pairs the wrapped one.
  if (pool.base === 'weth' && baseCur !== ethers.ZeroAddress)
    return `This v4 pool pairs wrapped ${cc.nativeSymbol}, which is not supported. Pick another pool.`;
  const grip = hookGrip(pk.hooks);
  if (grip) return `The hook of this pool ${grip}, so the bot does not open positions in it. Pick another pool.`;

  const [health, usd, baseUsd] = await Promise.all([
    poolHealthV4(cc, pk).catch(() => null),
    marketUsd(cc, token),
    isStableBase(pool.base) ? 1 : getEthUsd(cc.wethAddress, cc).catch(() => null),
  ]);
  if (!health) return 'This pool could not be read right now. Try again in a moment.';
  // A dead pool keeps the price it died at, so a deposit there is taken at a fake price.
  if (health.liquidity === 0n) return 'This pool has no active liquidity right now. Pick another pool.';
  // The hook takes the swap fee and routes it away: the full impermanent-loss risk for no income.
  if (!health.paysLps && (pool.vol24hUsd ?? 0) >= NO_FEE_VOL_USD)
    return 'This pool pays its liquidity providers no trading fees. Pick another pool.';
  if (usd && baseUsd && health.tokenPrice) {
    const ratio = (health.tokenPrice * baseUsd) / usd;
    if (ratio < PRICE_LOW || ratio > PRICE_HIGH)
      return `The price in this pool is ${Math.round(Math.abs(ratio - 1) * 100)}% ${ratio > 1 ? 'above' : 'below'} the market, so a deposit would be taken at a wrong price. Pick another pool.`;
  }
  return null;
}
