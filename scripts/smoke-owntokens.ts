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
const relaySrc = src('relay.ts');
const indexSrc = src('index.ts');

// The store writes to data/ under the working directory, so this test works in its own: no
// real .env, wallet or position is read, and nothing goes out to the network.
process.chdir(mkdtempSync(join(tmpdir(), 'owntokens-')));
Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '1:dummy', TELEGRAM_ALLOWED_USER_ID: '1', RPC_URL: 'http://127.0.0.1:1', CHAIN_ID: '4663', WALLET_SECRET: 'smoke-owntokens' });
const { tokenMoved, mined } = await import('../src/chain.js');
const { unsoldGuard, soldAmount } = await import('../src/relay.js');
const walletStore = await import('../src/walletStore.js');
const store = await import('../src/store.js');
const { sweepable } = store;

// 1. What a withdrawal returned is read from its own receipt.
const [ME, POOL, TOKEN, OTHER] = [1, 2, 3, 4].map((n) => ethers.zeroPadValue(ethers.toBeHex(n), 20));
const T = ethers.id('Transfer(address,address,uint256)');
const word = (v: ethers.BigNumberish) => ethers.zeroPadValue(ethers.toBeHex(v), 32);
const move = (token: string, from: string, to: string, v: number) => ({ address: token, topics: [T, word(from), word(to)], data: word(v) });
const rc = (...logs: unknown[]) => ({ logs }) as unknown as ethers.TransactionReceipt;
assert.equal(tokenMoved([rc(move(TOKEN, POOL, ME, 100), move(OTHER, POOL, ME, 7))], TOKEN, ME), 100n, 'only this token counts');
assert.equal(tokenMoved([rc(move(TOKEN, POOL, ME, 60)), null, rc(move(TOKEN, POOL, ME, 40), move(TOKEN, ME, POOL, 30))], TOKEN, ME), 70n, 'several receipts add up, net of what left');
assert.equal(tokenMoved([rc(move(TOKEN, ME, POOL, 5))], TOKEN, ME), -5n, 'below zero is what left');
assert.equal(tokenMoved([rc({ address: TOKEN, topics: [T, word(POOL), word(ME), word(9)], data: '0x' })], TOKEN, ME), 0n, 'an NFT transfer is not an amount');
assert.equal(tokenMoved([rc({ address: TOKEN, topics: [T], data: word(9) })], TOKEN, ME), 0n, 'a malformed log must not throw: the position is already burned by then');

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

// ...and one already sold by hand is not waiting any more.
assert.equal(sweepable({ leftoverWei: '10', heldWei: '40' }, 40n), 0n);
store.update('v4:1', { heldWei: '40' });
assert.equal(store.ownTokens('bsc', TOKEN, 40n), '40', 'the leftover is gone, all 40 are the owner\'s');

// ...and a withdrawal whose answer was lost has its amount fixed at once: what is bought after that is the owner's.
const fixed = (bal: bigint | null) => (store.settleLost('7', bal), store.get('7')?.leftoverWei);
store.add({ ...parked, tokenId: '7', chain: 'ink', leftoverWei: undefined, heldWei: '40' });
assert.deepEqual([fixed(null), fixed(40n), fixed(50n), fixed(500n)], [undefined, undefined, '10', '10']);
assert.deepEqual([fixed(44n), fixed(null), fixed(40n), fixed(500n)], ['4', '4', undefined, undefined], 'sold after all: nothing is left, and what comes next is the owner\'s');

// 4. Two closes of one coin never overlap: each measures the wallet before and after.
const order: string[] = [];
const close = async (name: string, ms: number) => {
  const end = await store.takeTurn();
  order.push(`${name} starts`);
  await new Promise((r) => setTimeout(r, ms));
  order.push(`${name} ends`);
  end();
};
await Promise.all([close('A', 30), close('B', 1)]);
assert.deepEqual(order, ['A starts', 'A ends', 'B starts', 'B ends']);

// 5. A sale is made once. A route that ended in an error can have sold, so the next one looks first...
let bal = 100n;
const took: Record<string, unknown> = { '0xa': rc(move(TOKEN, ME, POOL, 60)) };
const ctx = { wallet: { address: ME }, provider: { call: async () => word(bal), getTransactionReceipt: async (h: string) => took[h] ?? null } } as unknown as Parameters<typeof unsoldGuard>[2];
const unsold = await unsoldGuard(TOKEN, 50n, ctx);
bal = 99n;
await unsold(); // gas can come out of the same balance (Arc)
bal = 90n;
await assert.rejects(unsold(), /already took some/);
// ...a pool that ran dry sold only part, and the rest is not forgotten...
assert.equal(await soldAmount(TOKEN, 100n, ['0xa'], ctx), 60n);
assert.equal(await soldAmount(TOKEN, 60n, ['0xa'], ctx), 60n);
assert.equal(await soldAmount(TOKEN, 100n, ['0xb'], ctx), 100n, 'unreadable receipts: the swap did succeed');
// ...an RPC error while waiting is not a failed transaction, a revert is...
let asked = 0;
const tx = (e?: Error) => ({ wait: async () => { if (asked++ === 0) throw e ?? new Error('HTTP 429'); return { hash: '0x1' }; } }) as unknown as ethers.TransactionResponse;
assert.equal((await mined(tx()))?.hash, '0x1');
asked = 0;
await assert.rejects(mined(tx(ethers.makeError('reverted', 'CALL_EXCEPTION', {} as never))), /reverted/);
// ...and LI.FI's deadline calls the swap off instead of leaving it running behind the next route.
assert.ok(!/withTimeout\(swapViaLifi/.test(relaySrc) && /if \(late\) throw/.test(relaySrc), 'a late LI.FI swap can still go out after another route sold');

// 6. No seller works from a whole balance again.
assert.ok(!/journal\s*\.\s*(readMine|recentTokens)/.test(monitorSrc), 'the sweep takes candidates from the journal again: it holds no amounts');
assert.equal(v4Src.match(/await swapTokenTo(Eth|Usdg)Robust\(/g)?.length, 2, 'a v4 path sells outside withdrawAndSell');
// 7. The amount goes on record as soon as it is known, before the sale, and what is left right after it. Without it the sweep takes the owner's next purchase.
assert.equal(indexSrc.match(/markLeft\((tokenIds\[0\]|tokenId), returned\);/g)?.length, 2, 'a v3 close sells before its amount is on record');
assert.match(v4Src, /leftoverWei: returned\.toString\(\) \}\)\);\s+try \{/, 'a v4 close sells before its amount is on record');
assert.equal(indexSrc.match(/await sweepTokenToBase\([\s\S]{0,500}?\n {2,4}markLeft\(/g)?.length, 2, 'a v3 close no longer records what is left right after its sale');

console.log("ok: a close and its sweep never touch the owner's own tokens.");
