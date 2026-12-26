/**
 * Data files from before the bot was cut down to BSC and Solana.
 *
 * They name chains that no longer exist. The bot must start on them, act on nothing that
 * belongs to a removed chain, and never write those records out of existence. The sharpest
 * edge is the token id: ids are per chain, so a removed chain's #500 and BSC's #500 can both
 * be on disk, and closing one must not touch the other.
 *
 * Runs the real modules in a scratch folder with a throwaway key; Telegram is stubbed and
 * nothing is signed.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Telegram } from 'telegraf';

const dir = mkdtempSync(join(tmpdir(), 'philips-retired-'));
mkdirSync(join(dir, 'data'));
process.chdir(dir);
const KEY = '0x' + '11'.repeat(32);
const ME = new ethers.Wallet(KEY).address.toLowerCase();
Object.assign(process.env, {
  PHILIPS_HARNESS: '1', TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_ALLOWED_USER_ID: '42', PRIVATE_KEY: KEY,
  WALLET_SECRET: 'smoke-test-secret-smoke-test-secret', DRY_RUN: 'true', SOLANA_ENABLED: 'false',
  BSC_RPC_URL: 'http://127.0.0.1:9', // refuses at once: this test reads no chain
});

const file = (n: string) => join(dir, 'data', n);
const read = (n: string) => JSON.parse(readFileSync(file(n), 'utf8'));
const pos = (tokenId: string, chain: string | undefined, baseKind = 'weth') => ({
  tokenId, chain, ca: '0x78b96280C3347E0f58a7147B73eb0EC5fFFf025d', fee: 3000, symbol: 'OLD', baseKind,
  initialWethWei: '1000000', openedAt: 1, status: 'ACTIVE', wallet: ME,
});
const poolKey = { currency0: ethers.ZeroAddress, currency1: '0x78b96280C3347E0f58a7147B73eb0EC5fFFf025d', fee: 3000, tickSpacing: 60, hooks: ethers.ZeroAddress };
const v4 = (tokenId: string, chain: string) => ({ tokenId, chain, symbol: 'OLD4', base: 'USDG', poolKey, initialBaseWei: '5', openedAt: 1, wallet: ME });
const closed = (tokenId: string, chain: string | undefined, baseKind: string | undefined, wei: string) => ({
  tokenId, symbol: 'OLD', chain, baseKind, openedAt: 1, closedAt: Date.now() - 1000, initialWethWei: wei,
  resultEthWei: wei, pnlEth: 2, pnlPct: 10, reason: 'cashed', wallet: ME,
});

// No `chain` at all is the oldest format, and always meant Robinhood.
const oldV3 = [pos('100', undefined, 'usdg'), pos('500', 'base'), pos('501', 'hyperevm')];
const oldV4 = [v4('700', 'robinhood'), v4('500', 'ink')];
const oldLimits = [{ id: 'abc123', kind: 'entry', chain: 'base', ca: '0x1', symbol: 'OLD', wallet: ME, createdAt: 1 }];
const oldJournal = [closed('1', undefined, 'usdg', '1000000'), closed('2', 'hyperevm', 'weth', '1'), closed('3', 'bsc', 'usdt', '1')];
writeFileSync(file('positions.json'), JSON.stringify([...oldV3, pos('500', 'bsc')]));
writeFileSync(file('v4positions.json'), JSON.stringify([...oldV4, v4('800', 'bsc')]));
writeFileSync(file('limits.json'), JSON.stringify(oldLimits));
writeFileSync(file('chains-off.json'), JSON.stringify(['base', 'bsc', 'arc']));
writeFileSync(file('journal.jsonl'), oldJournal.map((e) => JSON.stringify(e)).join('\n') + '\n');

const { bot } = await import('../src/core.js');
await import('../src/index.js'); // the whole bot loads on these files
const { getChain, CHAINS } = await import('../src/chains.js');
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const limits = await import('../src/limits.js');
const journal = await import('../src/journal.js');

assert.deepEqual(Object.keys(CHAINS), ['bsc']);
for (const k of ['robinhood', 'base', 'hyperevm', 'arc', 'ink']) assert.throws(() => getChain(k), /not supported/);

// ── Only BSC's own records are visible.
assert.deepEqual(store.all().map((r) => `${r.chain}:${r.tokenId}`), ['bsc:500']);
assert.deepEqual(v4store.allV4().map((r) => `${r.chain}:${r.tokenId}`), ['bsc:800']);
assert.deepEqual(limits.all(), []);

// ── Every kind of write leaves the retired records byte for byte as they were.
const kept = (name: string) => read(name).filter((r: any) => r.chain !== 'bsc');
store.update('500', { status: 'STOPPED' });
store.update('100', { status: 'STOPPED' }); // exists only on a removed chain: must be a no-op
v4store.updateV4('700', { lastInRange: true });
store.add(pos('900', 'bsc') as any);
limits.add({ kind: 'entry', chain: 'bsc', ca: '0x2', symbol: 'NEW' } as any);
assert.equal(read('positions.json').find((r: any) => r.chain === 'bsc' && r.tokenId === '500').status, 'STOPPED');
store.remove('500');
v4store.removeV4('800');
v4store.removeV4('500');
assert.deepEqual(kept('positions.json'), JSON.parse(JSON.stringify(oldV3)), 'a retired v3 record was changed or lost');
assert.deepEqual(kept('v4positions.json'), oldV4, 'a retired v4 record was changed or lost');
assert.deepEqual(kept('limits.json'), oldLimits, 'a retired limit was changed or lost');
assert.deepEqual(read('positions.json').filter((r: any) => r.chain === 'bsc').map((r: any) => r.tokenId), ['900']);

// ── The history still counts them, each in its own unit.
assert.deepEqual(new Set(journal.statsFor(0).books.map((b) => b.unit)), new Set(['USDG', 'HYPE', 'USDT']));
assert.deepEqual(new Set(journal.chainsWithHistory().map((c) => c.key)), new Set(['robinhood', 'hyperevm', 'bsc']));

// ── A button from an old message says why nothing happens, and names the chain.
const calls: Array<{ method: string; payload: any }> = [];
// On the class: Telegraf builds a fresh client for every update.
(Telegram.prototype as any).callApi = async (method: string, payload: any) => {
  calls.push({ method, payload });
  return method === 'getMe' ? { id: 1, is_bot: true, username: 'test' } : { message_id: 1, chat: { id: 42 }, date: 1 };
};
(bot as any).botInfo = { id: 1, is_bot: true, first_name: 't', username: 'test' };
let uid = 1;
const tap = async (data: string) => {
  calls.length = 0;
  await bot.handleUpdate({
    update_id: uid++,
    callback_query: {
      id: String(uid), from: { id: 42, is_bot: false, first_name: 'o' }, chat_instance: '1', data,
      message: { message_id: 5, date: 1, chat: { id: 42, type: 'private', first_name: 'o' }, text: 'x' },
    },
  } as any);
  return calls.find((c) => c.method === 'answerCallbackQuery')?.payload?.text ?? '';
};
assert.match(await tap('close:100'), /^Robinhood is no longer supported/);
assert.match(await tap('closev4go:700'), /^Robinhood is no longer supported/);
assert.match(await tap('closev4:500'), /no longer supported/);
assert.match(await tap('sl:v3:100'), /^Robinhood is no longer supported/);
assert.match(await tap('sl:v4:700'), /^Robinhood is no longer supported/);
assert.match(await tap('buychain:base'), /^Base is no longer supported/);
// A position BSC does hold is not caught by the guard.
assert.doesNotMatch(await tap('back:card:900'), /no longer supported/);
assert.ok(!calls.some((c) => /robinhood/i.test(JSON.stringify(c.payload ?? {}))));

// ── /start compares the records with the default venue's list (PancakeSwap). A position on
// another venue is not in that list, and that must not read as closed: it is still open.
store.add({ ...pos('901', 'bsc'), venue: 'uniswapv3' } as any);
Object.defineProperty(getChain('bsc'), 'positionManager', { value: { balanceOf: async () => 0n } });
await bot.handleUpdate({
  update_id: uid++,
  message: { message_id: 6, date: 1, chat: { id: 42, type: 'private', first_name: 'o' }, from: { id: 42, is_bot: false, first_name: 'o' }, text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] },
} as any);
for (let i = 0; i < 40 && store.get('900'); i++) await new Promise((r) => setTimeout(r, 50));
assert.equal(store.get('900'), undefined, 'the sync did not run: a PancakeSwap position that left the wallet is still listed');
assert.ok(store.get('901'), 'an open Uniswap v3 position on BSC was dropped by the PancakeSwap sync');

process.chdir('/');
rmSync(dir, { recursive: true, force: true });
console.log('ok: old data files load, stay intact, and stay out of reach');
process.exit(0);
