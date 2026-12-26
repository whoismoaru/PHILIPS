import assert from 'node:assert/strict';
import { getChain } from '../src/chains.js';
import * as explore from '../src/explore.js';

/**
 * A base asset is decided by its ADDRESS, never by the name it prints.
 *
 * Any token can report the SYMBOL "USDT". Matching on the symbol made such an impersonator
 * read as a base, so its pool looked like base/base and was valued as if it held dollars.
 */
const bsc = getChain('bsc');
const FAKE = '0x8e98a62a995a50eca9979bfa016f91bf36a8f9d9';
assert.equal(explore.baseKindOf('USDT', FAKE, bsc), null, 'a token that merely calls itself USDT is being treated as the base');
assert.equal(explore.baseKindOf('USDT', bsc.usdtAddress!, bsc), 'usdt', "the chain's own USDT is no longer recognised");

// Native BNB arrives as currency 0x0 in v4 and has no address to match; it must still resolve.
assert.equal(explore.baseKindOf('BNB', '0x0000000000000000000000000000000000000000', bsc), 'weth', 'native BNB stopped resolving');

// With NO address at all the symbol is all there is, and that fallback stays.
assert.equal(explore.baseKindOf('USDT', null, bsc), 'usdt', 'the symbol fallback is gone');

console.log('ok: bases are matched by address; a token that borrows the name is just a token');
