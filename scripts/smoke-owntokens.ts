/**
 * Closing an EVM position sells what the position returned, never the owner's own tokens.
 *
 * Until 23 Dec 2026 a v4 close sold the wallet's whole balance of the token, and for a day
 * after ANY close the monitor's sweep did the same a minute later: tokens held before, tokens
 * bought back by hand, and on an ETH/stablecoin position the owner's entire stablecoin balance.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';

const src = (f: string) => readFileSync(join(process.cwd(), 'src', f), 'utf8');
const monitorSrc = src('monitor.ts');
const v4Src = src('uniswapV4.ts');

// The store writes to data/ under the working directory, so this test works in its own: no
// real .env, wallet or position is read, and nothing goes out to the network.
process.chdir(mkdtempSync(join(tmpdir(), 'owntokens-')));
Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '1:dummy', TELEGRAM_ALLOWED_USER_ID: '1', RPC_URL: 'http://127.0.0.1:1', CHAIN_ID: '4663', WALLET_SECRET: 'smoke-owntokens' });
const { tokenGain } = await import('../src/core.js');
const { sweepable } = await import('../src/monitor.js');
const walletStore = await import('../src/walletStore.js');
const store = await import('../src/store.js');

// 1. What a withdrawal returned is read from its own receipt.
const [ME, POOL, TOKEN, OTHER] = [1, 2, 3, 4].map((n) => ethers.zeroPadValue(ethers.toBeHex(n), 20));
const T = ethers.id('Transfer(address,address,uint256)');
const word = (v: ethers.BigNumberish) => ethers.zeroPadValue(ethers.toBeHex(v), 32);
const move = (token: string, from: string, to: string, v: number) => ({ address: token, topics: [T, word(from), word(to)], data: word(v) });
const rc = (...logs: unknown[]) => ({ logs }) as unknown as ethers.TransactionReceipt;
assert.equal(tokenGain([rc(move(TOKEN, POOL, ME, 100), move(OTHER, POOL, ME, 7))], TOKEN, ME), 100n, 'only this token counts');
assert.equal(tokenGain([rc(move(TOKEN, POOL, ME, 60)), null, rc(move(TOKEN, POOL, ME, 40), move(TOKEN, ME, POOL, 30))], TOKEN, ME), 70n, 'several receipts add up, net of what left');
assert.equal(tokenGain([rc(move(TOKEN, ME, POOL, 5))], TOKEN, ME), 0n, 'never negative');
assert.equal(tokenGain([rc({ address: TOKEN, topics: [T, word(POOL), word(ME), word(9)], data: '0x' })], TOKEN, ME), 0n, 'an NFT transfer is not an amount');
assert.equal(tokenGain([rc({ address: TOKEN, topics: [T], data: word(9) })], TOKEN, ME), 0n, 'a malformed log must not throw: the position is already burned by then');

// 2. The sweep sells what a close left behind, down to the owner's own balance (40 here).
assert.equal(sweepable({ leftoverWei: '10', heldWei: '40' }, 50n), 10n);
assert.equal(sweepable({ leftoverWei: '10', heldWei: '40' }, 500n), 10n, 'tokens bought since are not part of it');
assert.equal(sweepable({ leftoverWei: '10', heldWei: '40' }, 44n), 4n, 'part of it was already sold by hand');
assert.ok(sweepable({ leftoverWei: '10', heldWei: '40' }, 40n) <= 0n, 'all of it was already sold by hand');
assert.equal(sweepable({ heldWei: '40' }, 50n), 10n, 'the close lost track: whatever came in since it began');
assert.equal(sweepable({ leftoverWei: '10' }, 50n), 10n, 'the balance before the close could not be read');
assert.equal(sweepable({}, 50n), 0n, 'nothing known, nothing sold');

// 3. What earlier closes still have waiting is not the owner's own.
walletStore.connect(ethers.id('smoke-owntokens'));
const parked = { ca: TOKEN, fee: 0, symbol: 'T', initialWethWei: '0', openedAt: 1, status: 'STOPPED' as const, leftoverWei: '10' };
store.add({ ...parked, tokenId: 'v4:1', chain: 'bsc' });
assert.equal(store.ownTokens('bsc', TOKEN.toUpperCase().replace('0X', '0x'), 50n), '40');
assert.equal(store.ownTokens('base', TOKEN, 50n), '50', 'another chain has its own balance');
assert.equal(store.ownTokens('bsc', TOKEN, 5n), '0', 'never negative');
assert.equal(store.ownTokens('bsc', TOKEN, null), undefined, 'unreadable stays unknown, never 0');

// 4. No seller works from a whole balance again.
assert.ok(!/journal\s*\.\s*(readMine|recentTokens)/.test(monitorSrc), 'the sweep takes candidates from the journal again: it holds no amounts');
assert.equal(v4Src.match(/await swapTokenTo(Eth|Usdg)Robust\(/g)?.length, 2, 'a v4 path sells outside cashOutV4');

console.log("ok: a close and its sweep never touch the owner's own tokens.");
