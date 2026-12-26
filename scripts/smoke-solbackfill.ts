/**
 * Every close through PHILIPS gets a PnL card, including positions it did not open.
 *
 * HUNG 6EH5 (12 Nov 2026) was opened on Meteora with 159,100 HUNG and no SOL. Backfill counted
 * only base arriving in the pool, found 0, and stored no entry; PHILIPS then closed it with no
 * PnL card and nothing in /pnl. The deposit is now read from DLMM's own events, both amounts
 * plus the active bin, and the close backfills an entry before it runs.
 *
 * An entry is stored once and never read again. So it takes the whole history: one with a part
 * missing would show a wrong profit for as long as the position lives.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeBase58, toBeArray, encodeBase58 as ethersEncode } from 'ethers';
import { done, say, solana, start, tap } from './fixtures/bot.js';
import { solPositions, solTokens } from './fixtures/market.js';
import { Keypair } from '@solana/web3.js';

const src = readFileSync('src/index.ts', 'utf8');
await start();
const { backfillEntry, liquidityEvents } = await import('../src/solana/backfill.js');

const DLMM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const POS = '6EH5UZwnTr2BtMpkJALMh7MvA56XiAVuCckqtdTTiGZX';
const key = (s: string) => Buffer.from(toBeArray(decodeBase58(s), 32));
const encoded = (d: Buffer) => ethersEncode(d).replace(/^0x/, '');
const event = (pos: string, x: bigint, y: bigint, active: number, kind = '1f5e7d5ae3343dba') => {
  const d = Buffer.alloc(132);
  Buffer.from(`e445a52e51cb9a1d${kind}`, 'hex').copy(d, 0);
  key(pos).copy(d, 80);
  d.writeBigUInt64LE(x, 112);
  d.writeBigUInt64LE(y, 120);
  d.writeInt32LE(active, 128);
  return encoded(d);
};
const tx = (data: string, programId = DLMM) => ({ meta: { innerInstructions: [{ index: 3, instructions: [{ programId, data }] }] } });

// The real 6EH5 open: 159,100.160881 HUNG (X), 0 SOL (Y), active bin -274.
assert.deepEqual(liquidityEvents(tx(event(POS, 159100160881n, 0n, -274)), POS), [[159100160881n, 0n, -274]]);
// Another position's event, another program, or another event kind is ignored.
assert.deepEqual(liquidityEvents(tx(event('51KVKo2oMU1DqxUbgNhjrrcrCV1Ve4hh6B3kdxK3mHm2', 1n, 1n, 0)), POS), []);
assert.deepEqual(liquidityEvents(tx(event(POS, 1n, 1n, 0), '11111111111111111111111111111111'), POS), []);
assert.deepEqual(liquidityEvents(tx(event(POS, 1n, 1n, 0).slice(0, 20)), POS), []);
// Meteora's site opens with RebalanceLiquidity: the real HOGE 4cmC4 Rebalancing event (16 Nov 2026),
// 47,882.680909 HOGE (X) added, 0 SOL, active bin -658.
const rebal =
  'e445a52e51cb9a1d006d75b33d5bc7c84dfd047758b52563d2d561cb60f60854db5c1957083951e4144669ed9370d8d235bc5b0a61fffc2cdb261010a1539752abfda1fdc21ae0d02ebeae044cbd691954b12eaa0362a96e31084b699a2aabff9ba23dc0bd39fd72d8b8b6c8a9aef1b16efdffff00000000000000004dba07260b00000000000000000000000000000000000000000000000000000000000000000000006efdffffb3fdffff6efdffffc4fdffff00000000000000000000000000000000';
const rebalTx = tx(encoded(Buffer.from(rebal, 'hex')));
assert.deepEqual(liquidityEvents(rebalTx, '4cmC4MfSK335S9JYAbsZngi3CyyzuS4bX9gHJyN6wVWx'), [[47882680909n, 0n, -658]]);
assert.deepEqual(liquidityEvents(rebalTx, POS), [], 'a Rebalancing event of another position');
// Valued at that bin (binStep 200: 1.02^-274 SOL-lamports per HUNG raw unit): ~0.70 SOL.
const sol = (159100160881 * Math.pow(1.02, -274)) / 1e9;
assert.ok(sol > 0.69 && sol < 0.71, `6EH5's deposit priced at ${sol} SOL`);

// ── A history, newest first. The pool's bins are 1% apart, and bin 0 is a price of 1.
const added = (x: bigint, y: bigint, active = 0) => event(POS, x, y, active);
const removed = (x: bigint, y: bigint, active = 0) => event(POS, x, y, active, '74f461e8671f983a');
/** The same bins laid out again: what came out of each side, what went in, and the fees that were paid out with it. */
const rebalanced = (x: [out: bigint, into: bigint, fee: bigint], y: [out: bigint, into: bigint, fee: bigint], active = 0) => {
  const d = Buffer.alloc(196);
  Buffer.from('e445a52e51cb9a1d006d75b33d5bc7c8', 'hex').copy(d, 0);
  key(POS).copy(d, 48);
  d.writeInt32LE(active, 112);
  [x[0], x[1], y[0], y[1], x[2], y[2]].forEach((n, i) => d.writeBigUInt64LE(n, 116 + 8 * i));
  return encoded(d);
};
type Tx = { events?: string[]; created?: boolean; failed?: boolean; lost?: boolean };
let history: Tx[] = [];
let asked = 0;
const [ME, FIRST] = [Keypair.generate().publicKey.toBase58(), 1_795_000_000];
let position = POS;
solana.push((method, p) => {
  if (method === 'getSignaturesForAddress') {
    asked++;
    return history.slice(0, p[1].limit).map((t, i) => ({ signature: `tx${i}`, blockTime: FIRST + 60 * (history.length - 1 - i), err: t.failed ? {} : null }));
  }
  if (method !== 'getTransaction') return undefined;
  // One of version 1, which is what the answer is to anybody who asks for less.
  if (p[1].maxSupportedTransactionVersion !== 1) throw Object.assign(new Error('Transaction version (1) is not supported by the requesting client'), { code: -32015 });
  const { events = [], created, failed, lost } = history[Number(p[0].slice(2))];
  assert.ok(!failed, 'it asked for one that did nothing');
  if (lost) throw Object.assign(new Error('Transaction history is not available from this node'), { code: -32011 });
  const instructions = events.map((data) => ({ programId: DLMM, data }));
  const meta = { err: null, fee: 5_000, preBalances: [1e9, created ? 0 : 57e6], postBalances: [1e9, 57e6], innerInstructions: [{ index: 3, instructions }] };
  return { meta, transaction: { message: { accountKeys: [ME, position].map((pubkey) => ({ pubkey })) } } };
});
const POOL = Keypair.generate().publicKey.toBase58();
solTokens[POOL] = { sym: 'AAA' };
const WSOL = 'So11111111111111111111111111111111111111112';
/** The deposit a history comes to, null when there is no telling. */
const deposit = async (...txs: Tx[]): Promise<number | null> => {
  history = txs;
  const facts = await backfillEntry(POS, POOL, WSOL);
  const at = txs.findIndex((t) => t.created);
  if (facts) assert.equal(facts.openedAt, (FIRST + 60 * (txs.length - 1 - at)) * 1_000, 'opened when it was created');
  return facts && Number(facts.entryBaseRaw);
};
const opened: Tx = { created: true, events: [added(400n, 600n)] };
assert.equal(await deposit(opened), 1_000);
assert.equal(await deposit({ events: [added(0n, 500n)] }, opened), 1_500);
// Created in one transaction, and the deposit in the next: a wide range is opened that way.
assert.equal(await deposit({ events: [added(0n, 500n), added(0n, 300n)] }, { created: true }), 800);
// Each at the price of its own moment. 70 bins up a token is worth twice as much.
assert.equal(await deposit({ events: [added(1_000n, 0n, 70)] }, opened), 1_000 + Math.round(1_000 * 1.01 ** 70));
// What was taken out again is not in it any more. A claim, and one that failed, change nothing.
assert.equal(await deposit({ events: [removed(100n, 200n)] }, opened), 700);
assert.equal(await deposit({}, { failed: true }, opened), 1_000);
// Laid out again: what came out and the fees pay for what goes in, and only the rest is new money.
assert.equal(await deposit({ events: [rebalanced([400n, 400n, 0n], [600n, 600n, 0n])] }, opened), 1_000);
assert.equal(await deposit({ events: [rebalanced([400n, 410n, 10n], [600n, 900n, 50n])] }, opened), 1_250);
assert.equal(await deposit({ events: [rebalanced([400n, 100n, 10n], [600n, 640n, 90n])] }, opened), 700, 'fees that are paid out are not a withdrawal');

// ── With a part of it missing there is no deposit, rather than a wrong one.
assert.equal(await deposit({ lost: true }, opened), null);
assert.equal(await deposit(opened, { lost: true }), 1_000, 'what is older is from before this position');
assert.equal(await deposit({ events: [added(0n, 500n)] }), null, 'it was never created');
assert.equal(await deposit(...Array<Tx>(59).fill({}), opened), 1_000);
assert.equal(await deposit(...Array<Tx>(60).fill({}), opened), null, 'longer than it reads');
assert.equal(await deposit({ events: [removed(1_000n, 600n)] }, opened), null, 'more came out than went in');

// ── The bot itself. What cannot be read is not asked for over and over, and is not made up.
const solStore = await import('../src/solana/store.js');
const journal = await import('../src/journal.js');
const owner = (await import('../src/solana/walletStore.js')).address()!;
const foreign = (): void => {
  position = Keypair.generate().publicKey.toBase58();
  solPositions.set(position, { owner, mint: POOL });
};
const close = async () => (await tap(`solcl:${position.slice(0, 8)}`)).texts.join('\n');
const LOST: Tx[] = [{ lost: true }, { created: true }];
const booked = () => journal.readMine(5).map((e) => [e.tokenId, e.initialWethWei, e.resultEthWei]);

foreign();
[history, asked] = [LOST, 0];
assert.match((await say('/positions')).last, /entry unknown/);
await say('/positions');
assert.deepEqual([asked, solStore.getEntry(position)], [1, undefined]);
const clock = Date.now;
Date.now = () => clock() + 5 * 60_000;
await say('/positions');
assert.equal(asked, 2, 'minutes later it may be there');
// A close asks right away: after it there is nothing left to ask about.
history = [{ created: true, events: [event(position, 0n, 900_000_000n, 0)] }];
assert.match(await close(), /\$AAA\/SOL[^]*POSITION CLOSED[^]*Received 1 SOL/);
assert.deepEqual([asked, booked()], [3, [[position, '900000000', '1000000000']]]);

foreign();
history = LOST;
await say('/positions');
assert.match(await close(), /POSITION CLOSED[^]*Received 1 SOL/, 'it has to close all the same');
assert.deepEqual([solPositions.size, booked().length], [0, 1]);
Date.now = clock;

// An EVM position with an unknown deposit says so instead of drawing a fake +100% card.
const at = src.indexOf('async function sendProfitCard');
const card = src.slice(at, at + 700);
assert.match(card, /BigInt\(rec\.initialWethWei \|\| '0'\) === 0n/);

done('smoke-solbackfill OK');
