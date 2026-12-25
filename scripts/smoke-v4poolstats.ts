import assert from 'node:assert/strict';
import { CHAINS } from '../src/chains.js';
import { poolIdV4 } from '../src/uniswapV4.js';
import { poolStatsV4Dex, poolsForToken } from '../src/explore.js';

/**
 * The v4 detail card read "TVL: —" and "Volume: —" on pools holding real money, because
 * the Uniswap gateway indexes v4 only partially. The fallback keys on the
 * pool id, so what this has to prove is exactly that: the id computed from a PoolKey is
 * the same string DexScreener uses as its pairAddress, and real figures come back.
 */
const cc = CHAINS['bsc'];
// A live pool rather than a fixed one: whichever v4 pool of CAKE's the bot itself lists.
const CAKE = '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82';
const pool = (await poolsForToken(cc, CAKE)).find((p) => p.protocol === 'v4');
assert.ok(pool?.poolKey, 'no v4 pool found for CAKE on BSC, so there is nothing to look up');
const id = poolIdV4(pool.poolKey as any);

const st = await poolStatsV4Dex(cc, CAKE, id);
console.log('pool', id, st);
assert.ok(st, 'no stats for a pool that is live: the fallback is dead');
assert.ok(st!.tvlUsd > 0, 'TVL came back as zero, which is the very hole this closes');

// A pool that does not exist must answer null rather than the first row it finds.
assert.equal(await poolStatsV4Dex(cc, CAKE, '0x' + 'ff'.repeat(32)), null, 'an unknown pool id matched something');

console.log('ok: v4 pool TVL/volume resolve through DexScreener by pool id');
