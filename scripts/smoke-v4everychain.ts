/**
 * One runnable check that v4 pools are DISCOVERABLE on every chain that has v4.
 *
 * Having the v4 contracts is not the same as being able to find a v4 pool: the DexScreener
 * path filters for `labels: v3`, and enumerating through factory.getPool has no v4
 * equivalent. So the discovery route of a chain with v4 contracts must reach a v4 source.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHAINS } from '../src/chains.js';
import { v4Supported } from '../src/uniswapV4.js';

const src = readFileSync('src/explore.ts', 'utf8');

// The two v4 sources that exist, and the branch each one serves.
assert.ok(/async function dexV4Pools\(/.test(src), 'dexV4Pools is gone: nothing recovers a v4 pool from its id');
assert.ok(/async function gatewayV4Pools\(/.test(src), 'gatewayV4Pools is gone');
// When the gateway names no v4 pool, the DexScreener rows are the backstop.
assert.ok(
  /v4\.length \|\| !v4Supported\(ctx\)[\s\S]{0,80}dexV4Pools/.test(src),
  'the DexScreener branch no longer backstops v4 discovery',
);

for (const [key, cc] of Object.entries(CHAINS)) {
  if (!v4Supported(cc as any)) continue; // no contracts, nothing to discover
  // The id-matching fallback selects pairs by dexKey, so a v4 chain without one is left
  // with whatever the gateway happens to know.
  assert.ok(
    (cc as any).dexKey,
    `${key} has v4 contracts but no dexKey, so the pool-id fallback cannot run for it`,
  );
}

const withV4 = Object.entries(CHAINS).filter(([, cc]) => v4Supported(cc as any)).map(([k]) => k);
assert.deepEqual(withV4, ['bsc'], `chains carrying v4 contracts: ${withV4.join(', ')}`);

console.log(`ok: v4 is discoverable on every chain that has it (${withV4.join(', ')})`);
