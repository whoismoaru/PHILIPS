import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A withdrawal with no price floor (amount0Min/1Min = 0) can be sandwiched: the price is pushed
 * to the edge of the range, the position exits ~100% into the suppressed asset, and
 * the price is put back, with the transaction still reporting "success". That path
 * survives as a last resort (the user's money outweighs the MEV risk), but it may
 * never be silent again.
 */
const src = readFileSync(join(process.cwd(), 'src', 'uniswap.ts'), 'utf8');

assert.ok(
  /return \{ amount0Min: 0n, amount1Min: 0n, unprotected: true \}/.test(src),
  'a zero-floor path must flag itself unprotected',
);
assert.ok(
  !/return \{ amount0Min: 0n, amount1Min: 0n \}(?!,)/.test(src),
  'a zero-floor path does not flag itself, so it would go silent again',
);

// All three withdrawal paths pass the flag into the notes, and the notes reach the Telegram card.
const uses = src.split('WITHDRAW_UNPROTECTED_NOTE(').length - 1;
assert.ok(uses >= 3, `the warning note is used only ${uses}x, so one withdrawal path never passes it on`);

console.log('ok: a v3 withdrawal without a price floor says so. On v4 there is none: see smoke-v4close.');
