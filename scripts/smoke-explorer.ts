import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPLORER_HEADERS } from '../src/chain.js';

/**
 * Some data services REFUSE requests without a User-Agent, with a 403, which then reads as
 * "the service is down" while it is perfectly healthy.
 */
assert.ok(EXPLORER_HEADERS['user-agent'], 'the explorer headers carry no User-Agent');
assert.ok(/Mozilla/.test(EXPLORER_HEADERS['user-agent']), 'the User-Agent does not read as a browser');

// Every explorer caller MUST send those headers: one that forgets is enough to
// returns a 403 on that one path alone, which is the hardest kind to trace.
for (const file of ['src/screening.ts']) {
  const s = readFileSync(join(process.cwd(), file), 'utf8');
  assert.ok(/EXPLORER_HEADERS/.test(s), `${file} does not import the explorer headers`);
  assert.ok(/headers: EXPLORER_HEADERS/.test(s), `${file} calls the explorer without the headers`);
}

console.log('ok: every caller sends a User-Agent, so the 403 does not come back.');
