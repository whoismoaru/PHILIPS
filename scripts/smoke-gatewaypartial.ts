/**
 * One runnable check for the GraphQL gateway's PARTIAL responses.
 *
 * A v4 pool can answer "external API error" for cumulativeVolume while the pool itself
 * arrives intact. Treating a non-empty errors[] as total failure throws good pools away, so
 * partial data must survive. An empty error response offers nothing and must not break the
 * card either: the other sources still answer.
 */
import assert from 'node:assert';
import * as explore from '../src/explore.js';
import { getChain } from '../src/chains.js';

const cc = getChain('bsc');
const CA = '0x78b96280C3347E0f58a7147B73eb0EC5fFFf025d';
const realFetch = globalThis.fetch;
// Only the gateway is answered; DexScreener returns no pairs, so nothing else adds a pool.
const reply = (body: unknown) =>
  (async (url: unknown) => ({
    ok: true, status: 200, json: async () => (String(url).includes('dexscreener') ? { pairs: [] } : body),
  })) as unknown as typeof globalThis.fetch;

const pool = {
  protocolVersion: 'V4',
  feeTier: 50000,
  totalLiquidity: { value: 196206 },
  cumulativeVolume: null, // the field the gateway failed on
  // The real USDT address: a base is recognised by ADDRESS.
  token0: { symbol: 'USDT', address: cc.usdtAddress },
  token1: { symbol: 'RSTR', address: CA },
  tickSpacing: 60,
  hook: null,
};

globalThis.fetch = reply({
  data: { topV4Pools: [pool] },
  errors: [{ message: 'external API error', path: ['topV4Pools', 0, 'cumulativeVolume'] }],
});
const partial = (await explore.poolsForToken(cc, CA)).filter((p) => p.protocol === 'v4');
assert.equal(partial.length, 1, 'the partial response was dropped');
assert.equal(partial[0].vol24hUsd ?? 0, 0, 'a missing volume reads 0, never NaN');

globalThis.fetch = reply({ data: { topV4Pools: [] }, errors: [{ message: 'external API error' }] });
assert.deepEqual((await explore.poolsForToken(cc, CA)).filter((p) => p.protocol === 'v4'), []);

globalThis.fetch = realFetch;
console.log('ok: a partial response passes and an empty one offers nothing');
process.exit(0);
