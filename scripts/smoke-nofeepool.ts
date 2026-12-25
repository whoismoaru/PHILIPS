/**
 * One runnable check that pools paying LPs nothing are dropped, not offered.
 *
 * $RSTR's deepest pool turned over $3.4M in a day with
 * feeGrowthGlobal still at zero on both sides: the hook takes the swap fee and
 * routes it to protocol, creator and buyback. Two positions were opened there
 * before this was caught, and both earned exactly $0.00 while carrying full
 * impermanent-loss risk.
 */
import assert from 'node:assert';
import { ethers } from 'ethers';
import { readFeeGrowth, poolHealthV4, poolIdV4 } from '../src/uniswapV4.js';
import { getChain, type ChainCtx } from '../src/chains.js';
import type { TokenPool } from '../src/explore.js';
import { v4PoolProblem } from '../src/poolCheck.js';

// The PoolManager, answered from here: liquidity sits at slot +3 and is always there, while
// the two fee-growth slots (+1, +2) read whatever the pool under test has accrued.
const poolWith = (growth: bigint): ChainCtx => {
  const base = getChain('bsc');
  const slot0 = BigInt(ethers.keccak256(ethers.concat([poolIdV4(PK), ethers.zeroPadValue(ethers.toBeHex(6n), 32)])));
  const call = async (tx: { data: string }) => {
    const off = BigInt('0x' + tx.data.slice(10, 74)) - slot0;
    return ethers.zeroPadValue(ethers.toBeHex(off === 3n ? 10n ** 18n : off === 1n || off === 2n ? growth : 0n), 32);
  };
  return { ...base, provider: { call } as unknown as ChainCtx['provider'] };
};
const PK = {
  currency0: getChain('bsc').usdtAddress!,
  currency1: '0x78b96280C3347E0f58a7147B73eb0EC5fFFf025d',
  fee: 50000, tickSpacing: 1000, hooks: ethers.ZeroAddress,
};

const a = await readFeeGrowth(poolWith(0n), PK);
assert.deepEqual([a.g0, a.g1], [0n, 0n]);
const h = await poolHealthV4(poolWith(0n), PK);
assert.equal(h.paysLps, false, 'a pool with no fee growth must be flagged as paying LPs nothing');
assert.ok(h.liquidity > 0n, 'the pool is alive, so that is not why it was dropped');

// The control: a pool that accrues must still pass, or the filter would be condemning every
// pool rather than the ones that take the fee.
assert.equal((await poolHealthV4(poolWith(7n), PK)).paysLps, true, 'a pool with fee growth must pass');

// It is refused for that only once it has traded: a brand-new honest pool reads zero as well.
const verdict = (growth: bigint, vol24hUsd: number) =>
  v4PoolProblem(poolWith(growth), { poolKey: PK, base: 'usdt', baseIsCurrency0: true, vol24hUsd } as TokenPool);
assert.match((await verdict(0n, 3_400_000))!, /pays its liquidity providers no trading fees/);
assert.equal(await verdict(0n, 100), null, 'a pool must not be refused for never having traded yet');
assert.equal(await verdict(7n, 3_400_000), null);

console.log('smoke-nofeepool OK');
