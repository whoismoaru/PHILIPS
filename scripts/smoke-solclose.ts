/**
 * What comes out of a position on Solana is sold and booked, also when the rest of it does not come out.
 *
 * A ladder closes leg by leg and a wide position in several transactions, and any of those can fail.
 * The money of the ones before it is sold and in the books by then, and the button goes on with the
 * rest. A sale that would move the price by more than 10% is held, one that fails is tried again, and
 * one that nobody can tell about is not repeated. The whole bot runs here against a Solana that makes
 * blocks: what counts is what really happened to the money, next to what the bot says about it.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { done, say, sent, solana, start, tap, telegram, web, type Reply } from './fixtures/bot.js';
import { imagesOf, usd } from './fixtures/images.js';
import { solNode, solPositions, solTokens, USDC, type SolToken } from './fixtures/market.js';
import { add, ledger, mine, TOKEN_OUT } from './fixtures/ledger.js';
import { Keypair } from '@solana/web3.js';

// A second takes 20 ms here, hours are skipped, and so is the wait for a transaction that never comes.
const FAST = 50;
const [timeout, interval, now, t0] = [globalThis.setTimeout, globalThis.setInterval, Date.now, Date.now()];
let [skipped, hurry] = [0, false];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
globalThis.setInterval = ((f: () => void, ms = 0, ...a: []) => interval(f, ms / FAST, ...a)) as typeof setInterval;
Date.now = () => t0 + skipped + (now() - t0) * FAST;
const [SECOND, MINUTE, HOUR] = [1_000, 60_000, 3_600_000];

await start();
const { bot } = await import('../src/core.js');
const { startMonitor } = await import('../src/monitor.js');
const journal = await import('../src/journal.js');
const limits = await import('../src/limits.js');
const chainToggle = await import('../src/chainToggle.js');
const solStore = await import('../src/solana/store.js');
const me = (await import('../src/solana/walletStore.js')).address()!;
const checkLimits: () => Promise<void> = (globalThis as any).__checkLimits;

const textsSince = (n: number): string => sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
/** The monitor looks when the test says so, after this much time has passed. */
let look: () => Promise<void> = async () => {};
{
  const every = globalThis.setInterval;
  globalThis.setInterval = ((f: typeof look) => void (look = f)) as unknown as typeof setInterval;
  startMonitor(bot);
  globalThis.setInterval = every;
}
async function later(ms: number, run = look): Promise<string> {
  skipped += ms;
  const n = sent.length;
  await run();
  return textsSince(n);
}

// ── The market. A unit of a token is worth 1,000 lamports, and 1 SOL is worth 150 USDC.
const NORMAL = { impact: 0, each: 1_000, routes: true, quotes: Infinity };
/** What Jupiter says now, and for how many quotes that goes on. */
const market = { ...NORMAL };
/** The slippage each of them was asked with, in hundredths of a percent. */
const slippage: number[] = [];
web.push((url) => {
  if (!url.includes('jup.ag/swap/v1/quote')) return undefined;
  if (market.quotes-- <= 0) Object.assign(market, NORMAL);
  const { inputMint, outputMint, amount, slippageBps } = Object.fromEntries(new URL(url).searchParams);
  slippage.push(Number(slippageBps));
  if (!market.routes) return new Response(JSON.stringify({ error: 'Could not find any route' }), { status: 400 });
  const out = Number(amount) * (inputMint === USDC ? 1e9 / 150 / 1e6 : market.each) * (1 - market.impact);
  return { inputMint, outputMint, inAmount: amount, outAmount: `${Math.floor(out)}`, otherAmountThreshold: '1', priceImpactPct: `${market.impact}`, routePlan: [] };
});

// ── The chain.
const HELD = 1_000n;
const address = (): string => Keypair.generate().publicKey.toBase58();
const row = (position: string): string => position.slice(0, 8);
/** A token with a pool. Some of it was in the wallet before any of this, and stays there. */
function token(more: Partial<SolToken> = {}): string {
  const mint = address();
  solTokens[mint] = { sym: `T${Object.keys(solTokens).length}`, ...more };
  add(mint, HELD);
  return mint;
}
type Opened = { id: string; legs: string[]; fees?: [number, number]; close: () => Promise<Reply> };
/** A tenth of what a position pays out is fees, on both sides. */
const FEES: [number, number] = [Number(TOKEN_OUT) / 10, 1e8];
/** Open a position an hour ago, or a ladder of so many legs, on the chain and in the records. */
async function open(mint: string, legs = 1, fees?: [number, number]): Promise<Opened> {
  const ladder = legs > 1 ? { groupId: `g${address()}`, legCount: legs } : {};
  const positions = Array.from({ length: legs }, (_, legIndex) => {
    const position = address();
    solPositions.set(position, { owner: me, mint, fees });
    const { sym, base } = solTokens[mint];
    solStore.record({ position, pool: mint, mint, symbol: sym, baseSymbol: base ? 'USDC' : 'SOL', entryBase: '1000000000', openedAt: Date.now() - HOUR + legIndex * SECOND, rangePct: 50, bins: 10, entryUsd: base ? 1 : 150, ...ladder, legIndex });
    return position;
  });
  await say('/positions');
  return { id: ladder.groupId ?? positions[0], legs: positions, fees, close: () => tap(`solcl:${row(positions[0])}`) };
}
/** Of the withdrawals from now on, let these fail on the chain: the first is 1. */
function failing(...which: number[]): void {
  let n = 0;
  ledger.fate = (what) => ({ after: 500, ...(what === 'a close' && which.includes(++n) ? { err: { InstructionError: [2, { Custom: 6001 }] } } : {}) });
}
/** Of the transactions from now on, let the node say nothing about this one: the first is 1. */
let silent: (signature: string) => boolean = () => false;
function hush(nth: number): void {
  const at = ledger.taken.size + nth - 1;
  [hurry, silent] = [true, (signature) => [...ledger.taken.keys()][at] === signature];
}
solana.push((method, p) => {
  if (method !== 'getSignatureStatuses') return undefined;
  if (hurry) skipped += 4 * SECOND;
  if (silent(p[0][0])) throw new Error('Too many requests');
  return undefined;
});
const heal = (): void => {
  mine();
  ledger.heal();
  [hurry, silent] = [false, () => false];
  Object.assign(market, NORMAL);
};
const has = (mint: string): bigint => ledger.tokens.get(mint) ?? 0n;
/** What landed since this was called. */
const watch = (): (() => string[]) => {
  const n = ledger.landed.length;
  return () => ledger.landed.slice(n);
};

// ── The books.
const amount = (raw?: string): number => Number((Number(raw ?? 0) / 1e9).toFixed(3));
/** The newest entries of the journal, newest first: why, whose, what went in and what came out, in SOL. Each has the dollars of its own moment. */
const entries = (n: number) =>
  journal.readMine(n).map((e) => {
    assert.equal(e.usdRate, 150);
    return [e.reason, e.tokenId, amount(e.initialWethWei), amount(e.resultEthWei)];
  });
/** What is still to be sold: whose it is, how much, how much is not for sale, and how many sales nobody can tell about. */
const book = (mint: string) =>
  (existsSync('data/leftovers.json') ? JSON.parse(readFileSync('data/leftovers.json', 'utf8')) : [])
    .filter((l: any) => l.ca === mint)
    .map((l: any) => [l.tokenId, BigInt(l.amountWei), BigInt(l.keepWei), l.sent?.length ?? 0]);
const sellButton = (mint: string, upTo: number): string => `heldsell:solana:${mint}:${upTo}`;
const deposited = (position: string): string | undefined => solStore.getEntry(position)?.entryBase;
/** An image is drawn while the tap is over already. Gives what they say, once there are this many or none came for a while: what went in, what came out, and the fees in that. */
async function images(p: Opened, want: number): Promise<string[][]> {
  for (let i = 0; i < 40 && (want === 0 ? i < 10 : imagesOf(row(p.id)).length < want); i++) await new Promise((over) => timeout(over, 25));
  return imagesOf(row(p.id)).map((image) => [image.deposit, image.received, ...(p.fees ? [image.fees] : [])]);
}
/** What one position pays out: 1 SOL, and 0.7 SOL worth of its token. */
const PAYS = 1.7;
const FAILED = /⚠️ The rest is still open\.\nReason : the close failed on-chain \(\w+\)\nclose it with the button below\. What it brings in is added to the same PnL/;

// ── One leg of a ladder does not close, however often it gets its turn. The others are sold and booked.
{
  const mint = token();
  const p = await open(mint, 3);
  const landed = watch();
  failing(2, 4, 5);
  const since = Date.now();
  const r = await p.close();
  heal();
  const text = r.texts.join('\n');
  assert.match(text, /🟡 PARTLY CLOSED[^]*ladder, 3 legs[^]*1\. Close 2 of 3 DLMM legs[^]*Received 3\.4 SOL/, text);
  assert.match(text, FAILED);
  assert.doesNotMatch(text, /POSITION CLOSED|TRANSACTION ERROR/);
  assert.deepEqual(landed(), ['a close', `${solTokens[mint].sym} to SOL`, 'a close', `${solTokens[mint].sym} to SOL`]);
  assert.deepEqual([[...solPositions.keys()], has(mint), book(mint)], [[p.legs[1]], HELD, []]);
  assert.deepEqual(entries(1), [['cashed', p.id, 2, 3.4]]);
  assert.deepEqual(await images(p, 1), [[usd(300), usd(510)]]);

  // The rest goes the same way, from the button on that card, and into the same trade, also much later.
  assert.equal(r.buttons[0], `solcl:${row(p.legs[1])}`);
  skipped += HOUR;
  assert.match((await tap(r.buttons[0])).last, /✅ POSITION CLOSED[^]*Received 1\.7 SOL/);
  assert.deepEqual([solPositions.size, has(mint)], [0, HELD]);
  assert.deepEqual(entries(2), [['cashed', p.id, 1, PAYS], ['cashed', p.id, 2, 3.4]]);
  const { positions, books } = journal.statsFor(since, 'solana');
  assert.deepEqual([positions, books.map((b) => [b.wins, b.losses, Number(b.net.toFixed(3))])], [1, [[1, 0, 2.1]]]);
  assert.match((await tap(r.buttons[0])).last, /ALREADY CLOSED/);
}
{
  // The button of a leg that is closed goes on with the rest too: it is the one the owner has in front of them.
  const p = await open(token(), 2);
  failing(2, 3, 4);
  assert.match((await p.close()).last, /PARTLY CLOSED/);
  heal();
  assert.match((await p.close()).last, /POSITION CLOSED/);
  assert.deepEqual([solPositions.size, entries(2)], [0, [['cashed', p.id, 1, PAYS], ['cashed', p.id, 1, PAYS]]]);
}
{
  // It failed once. After the others it closes like them, and nothing is left of it on the card.
  const p = await open(token(), 3);
  const { openedAt } = solStore.getEntry(p.legs[0])!;
  failing(1);
  const r = await p.close();
  heal();
  assert.match(r.last, /POSITION CLOSED[^]*ladder, 3 legs[^]*1\. Close 3 DLMM legs[^]*Received 5\.1 SOL/);
  assert.doesNotMatch(r.last, /still open|failed/);
  assert.deepEqual([solPositions.size, entries(1)], [0, [['cashed', p.id, 3, 5.1]]]);
  assert.equal(journal.readMine(1)[0].openedAt, openedAt, 'it was opened when its first leg was');
}
{
  // Nothing came out at all: that is an error, and nothing is booked.
  const p = await open(token(), 2);
  const n = journal.readMine(500).length;
  failing(1, 2, 3);
  assert.match((await p.close()).last, /TRANSACTION ERROR[^]*the close failed on-chain[^]*try again/);
  heal();
  assert.deepEqual([solPositions.size, journal.readMine(500).length], [2, n]);
  await p.close();
}

// ── A wide position takes several transactions. When one fails, the ones before it have paid.
{
  const mint = token();
  const p = await open(mint, 1, FEES);
  ledger.parts = 4;
  failing(2, 4, 5); // the first try takes a quarter of it, and the next one another
  const r = await p.close();
  assert.match(r.last, /PARTLY CLOSED[^]*1\. Withdraw 50% of the DLMM position, with its fees[^]*Received 0\.85 SOL/);
  assert.match(r.last, FAILED);
  assert.deepEqual([has(mint), entries(1)], [HELD, [['cashed', p.id, 0.5, 0.85]]]);
  assert.equal(amount(deposited(p.id)), 0.5, 'what is left of the deposit belongs to what is left in the pool');
  assert.match((await images(p, 1))[0][2], /^\$12,7/, 'half of it, and half of its fees');
  failing();
  assert.match((await tap(r.buttons[0])).last, /POSITION CLOSED[^]*Received 0\.85 SOL/);
  heal();
  assert.deepEqual([solPositions.size, has(mint), entries(2)], [0, HELD, [['cashed', p.id, 0.5, 0.85], ['cashed', p.id, 0.5, 0.85]]]);
}
{
  // The same, and the next try takes the rest.
  const p = await open(token());
  ledger.parts = 4;
  failing(3);
  assert.match((await p.close()).last, /POSITION CLOSED[^]*Received 1\.7 SOL/);
  heal();
  assert.deepEqual(entries(1), [['cashed', p.id, 1, PAYS]]);
}
{
  // Some of it came out, and the node has no record of it. Then it is not called closed, nor untouched.
  const p = await open(token());
  ledger.parts = 2;
  failing(2);
  ledger.refuses = (method) => {
    if (method === 'getTransaction') throw new Error('Too many requests');
  };
  assert.match((await p.close()).last, /TRANSACTION ERROR[^]*the transaction DID land on-chain/);
  heal();
  assert.equal(solPositions.size, 1);
  await p.close();
}
{
  // All of it went through, and the position is still there. It is asked again, and closes.
  const p = await open(token());
  Object.assign(ledger, { parts: 2, handsOut: 1 });
  assert.match((await p.close()).last, /POSITION CLOSED[^]*Received 1\.7 SOL/);
  heal();
  assert.deepEqual([solPositions.size, entries(1)], [0, [['cashed', p.id, 1, PAYS]]]);
}

// ── Nobody can say whether a withdrawal went through: it stops there, and says so.
{
  const p = await open(token(), 3);
  const landed = watch();
  hush(2);
  const r = await p.close();
  heal();
  assert.match(r.last, /PARTLY CLOSED[^]*1\. Close 1 of 3[^]*Received 1\.7 SOL[^]*the node cannot say whether it landed[^]*it may still land\. Check \/positions and \/portfolio before retrying/);
  assert.deepEqual(landed().filter((what) => what === 'a close').length, 2, 'it went on without knowing');
  assert.deepEqual(entries(1), [['cashed', p.id, 1, PAYS]]);
  // It did. What is left of the ladder closes, and the one that is gone counts for nothing.
  assert.match((await tap(r.buttons[0])).last, /POSITION CLOSED[^]*Received 1\.7 SOL/);
  assert.deepEqual([solPositions.size, entries(2)], [0, [['cashed', p.id, 1, PAYS], ['cashed', p.id, 1, PAYS]]]);
}

// ── Closed somewhere else.
{
  const p = await open(token());
  solPositions.clear();
  const n = journal.readMine(500).length;
  assert.match((await p.close()).last, /ALREADY CLOSED/);
  assert.deepEqual([solStore.getEntry(p.id), journal.readMine(500).length], [undefined, n]);
}
{
  // It cannot be read, or it was opened a moment ago and the node has not heard of it. Neither means that it is gone.
  const p = await open(token());
  solNode.reading = () => {
    throw new Error('Too many requests');
  };
  assert.match((await p.close()).last, /TRANSACTION ERROR[^]*Too many requests/);
  solNode.reading = () => {};
  const [entry, onChain] = [solStore.getEntry(p.id)!, solPositions.get(p.id)!];
  solStore.record({ ...entry, openedAt: Date.now() });
  solPositions.clear();
  assert.match((await p.close()).last, /TRANSACTION ERROR[^]*the node does not know this position yet/);
  assert.ok(solStore.getEntry(p.id));
  solPositions.set(p.id, onChain);
  assert.match((await p.close()).last, /POSITION CLOSED/);
}

// ── Telegram is away as it starts, or when it is done. The position closes anyway, and is booked.
for (const when of [/closing/, /POSITION CLOSED/]) {
  const p = await open(token(), 2);
  telegram.fail = (_, { text }) => {
    if (when.test(text ?? '')) throw new Error('502: Bad Gateway');
  };
  const r = await p.close();
  telegram.fail = undefined;
  assert.doesNotMatch(r.last, /ERROR/);
  assert.deepEqual([solPositions.size, entries(1)], [0, [['cashed', p.id, 2, 3.4]]]);
  assert.deepEqual(await images(p, 1), [[usd(300), usd(510)]]);
}

// ── What a sale brought in is what arrived, not what was quoted.
{
  const p = await open(token());
  ledger.pays = 0.98;
  assert.match((await p.close()).last, /Received 1\.686 SOL/);
  heal();
  assert.deepEqual(entries(1), [['cashed', p.id, 1, 1.686]]);
}

// ── Selling would move the price by more than 10%. The tokens stay, and the card says what to do.
const HELD_BACK = /POSITION CLOSED[^]*Token not sold: that would move its price by 25\.7%, more than the 10% limit[^]*Received 1 SOL[^]*TOKEN NOT SOLD: selling it now would push its price down 25\.7%/;
{
  const mint = token();
  const p = await open(mint, 2);
  market.impact = 0.257;
  const r = await p.close();
  assert.match(r.last, new RegExp(HELD_BACK.source.replace('1 SOL', '2 SOL')));
  assert.doesNotMatch(r.last, /was swapped|could not be sold/);
  assert.deepEqual([has(mint), book(mint)], [HELD + 2n * TOKEN_OUT, [[p.id, 2n * TOKEN_OUT, HELD, 0]]]);
  assert.equal(r.buttons[0], sellButton(mint, 30));
  assert.deepEqual(entries(1), [['cashed', p.id, 2, 2]]);
  assert.deepEqual(await images(p, 0), [], 'an image now would show the unsold tokens as a loss');

  // The button sells up to what it says, and asks again when that has changed.
  market.impact = 0.6;
  const again = await tap(sellButton(mint, 30));
  assert.match(again.last, /TRANSACTION ERROR[^]*Price impact is 60\.0%, above the 30% sell limit\. Nothing was sold/);
  assert.deepEqual([again.buttons, has(mint)], [[sellButton(mint, 65)], HELD + 2n * TOKEN_OUT]);
  const [one, two] = await Promise.all([tap(sellButton(mint, 65)), tap(sellButton(mint, 65))]);
  assert.match([...one.texts, ...two.texts].join('\n'), /being sold already/);
  assert.match([...one.texts, ...two.texts].join('\n'), new RegExp(`LEFTOVER SWEPT[^]*#${row(p.id)}`));
  assert.deepEqual([has(mint), book(mint), entries(1)], [HELD, [], [['recovery', p.id, 0, 0.56]]]);
  assert.deepEqual(await images(p, 1), [[usd(300), usd(384)]]);
  assert.match((await tap(sellButton(mint, 65))).last, /nothing left to sell/);
  heal();
}
{
  // The monitor looks again every half hour, and sells within the limit. Also after a restart: it is all on disk.
  const mint = token();
  const p = await open(mint);
  market.impact = 0.257;
  assert.match((await p.close()).last, HELD_BACK);
  assert.equal(await later(MINUTE), '');
  assert.equal(has(mint), HELD + TOKEN_OUT, 'the monitor sold it at any price');
  market.impact = 0.05;
  for (let i = 0; i < 3; i++) assert.equal(await later(9 * MINUTE), '', 'it did not wait half an hour');
  // Meanwhile the wallet cannot be read, and later Solana is switched off: neither says that they are gone.
  ledger.refuses = (method) => {
    if (method === 'getTokenAccountsByOwner') throw new Error('Too many requests');
  };
  await later(MINUTE);
  ledger.heal();
  chainToggle.toggle('solana');
  assert.equal(await later(5 * MINUTE), '');
  chainToggle.toggle('solana');
  assert.deepEqual(book(mint), [[p.id, TOKEN_OUT, HELD, 0]]);
  assert.match(await later(MINUTE), new RegExp(`LEFTOVER SWEPT[^]*#${row(p.id)}`));
  assert.deepEqual([has(mint), book(mint), entries(1)], [HELD, [], [['recovery', p.id, 0, 0.665]]]);
  assert.deepEqual(await images(p, 1), [[usd(150), usd(249.75)]]);

  const next = await open(mint);
  market.impact = 0.257;
  await next.close();
  const restarted: string = '../src/cashOut.js?restarted';
  const { sellLeftover } = await import(restarted);
  await assert.rejects(sellLeftover('solana', mint, 10), /Price impact is 25\.7%/);
  assert.equal((await sellLeftover('solana', mint, 30)).amountLabel, '0.52010 SOL');
  assert.equal(has(mint), HELD);
  heal();
}
{
  // Ten cents of it are not worth a second look, and sold at any price.
  const mint = token();
  const p = await open(mint);
  Object.assign(market, { impact: 0.9, each: 1 });
  assert.match((await p.close()).last, /POSITION CLOSED[^]*Swap: token → SOL via Jupiter/);
  heal();
  assert.deepEqual([has(mint), book(mint)], [HELD, []]);
  // What brings in as little because the pool is empty is not dust.
  const q = await open(mint);
  market.impact = 0.9999;
  assert.match((await q.close()).last, /Token not sold: that would move its price by 100\.0%/);
  assert.equal(has(mint), HELD + TOKEN_OUT);
  await tap(sellButton(mint, 100));
  assert.equal(has(mint), HELD);
  heal();
}
{
  // Held back by one odd quote. The next one is fine, so it is sold there and then.
  const mint = token();
  const p = await open(mint);
  Object.assign(market, { impact: 0.3, quotes: 1 });
  assert.match((await p.close()).last, /Swap: token → SOL via Jupiter/);
  assert.equal(has(mint), HELD);
}
{
  // Held back between two legs, and sold with the last one. The card tells how it ended.
  const mint = token();
  const p = await open(mint, 2);
  failing(2);
  Object.assign(market, { impact: 0.3, quotes: 2 });
  const { last } = await p.close();
  heal();
  assert.match(last, /POSITION CLOSED[^]*Received 3\.4 SOL/);
  assert.doesNotMatch(last, /not sold/i);
  assert.equal(has(mint), HELD);
}

// ── No route. It is tried again there and then, every minute after that, and four times a day in the end.
{
  const mint = token();
  const p = await open(mint);
  market.routes = false;
  slippage.length = 0;
  const r = await p.close();
  assert.deepEqual(slippage, [300, 500, 800, 1_000, 1_000], 'each try has a little more room');
  assert.match(r.last, /POSITION CLOSED[^]*Swap token → SOL failed: [^\n]*Could not find any route[^]*Some of the token could not be sold and stays in your wallet\. The monitor will retry/);
  assert.doesNotMatch(r.last, /TOKEN NOT SOLD|was swapped/);
  assert.equal(r.buttons[0], sellButton(mint, 10));
  assert.match((await tap(sellButton(mint, 10))).last, /TRANSACTION ERROR[^]*Could not find any route/);
  const said: string[] = [];
  for (let i = 0; i < 20; i++) said.push(await later(61 * SECOND));
  assert.deepEqual(said.filter(Boolean).length, 1, said.join('|'));
  const { payload } = sent.filter((s) => s.payload.text).at(-1)!;
  assert.match(payload.text, /could not be sold for SOL in 15 minutes\. It stays in your wallet, and the bot tries again every 6 hours/);
  assert.equal(payload.reply_markup.inline_keyboard[0][0].callback_data, sellButton(mint, 10));
  market.routes = true;
  assert.equal(await later(5 * HOUR), '');
  assert.match(await later(HOUR), /LEFTOVER SWEPT/);
  assert.deepEqual([has(mint), entries(1)], [HELD, [['recovery', p.id, 0, 0.7]]]);
}

// ── Nobody can say whether the sale went through. It is not sold twice, and what it brought in is booked once that is clear.
for (const lands of [true, false]) {
  const mint = token();
  const p = await open(mint);
  const landed = watch();
  let sales = 0;
  ledger.fate = (what) => (what === 'a close' || ++sales > 1 || lands ? { after: 500 } : null);
  hush(2);
  const r = await p.close();
  assert.match(r.last, /POSITION CLOSED[^]*token → SOL: the swap was sent, but the node cannot say whether it landed[^]*The bot keeps looking, and adds it to this PnL\. Check \/portfolio before you sell it again/);
  assert.doesNotMatch(r.last, /could not be sold|now in your wallet/);
  assert.deepEqual([r.buttons[0], book(mint)], ['positions', [[p.id, 0n, HELD, 1]]]);
  assert.deepEqual(entries(1), [['cashed', p.id, 1, 1]]);
  assert.equal(await later(MINUTE), '');
  assert.match((await tap(sellButton(mint, 10), sent.at(-1)!.id)).last, /last sale may still go through, so nothing was sold twice/);
  // Another position of that token closes meanwhile. It sells its own, and that one stays on the list.
  const second = await open(mint);
  assert.match((await second.close()).last, /POSITION CLOSED[^]*Received 1\.7 SOL/);
  assert.deepEqual([entries(1), book(mint)], [[['cashed', second.id, 1, PAYS]], [[p.id, 0n, HELD, 1]]]);
  sales = 0;
  heal(); // the node is back
  assert.match(await later(MINUTE), new RegExp(`LEFTOVER SWEPT[^]*#${row(p.id)}`));
  const sale = `${solTokens[mint].sym} to SOL`;
  assert.deepEqual([landed(), has(mint), book(mint)], [['a close', ...(lands ? [sale] : []), 'a close', sale, ...(lands ? [] : [sale])], HELD, []]);
  assert.deepEqual(entries(1), [['recovery', p.id, 0, 0.7]]);
  assert.deepEqual(await images(p, 1), [[usd(150), usd(255)]]);
  assert.equal(await later(MINUTE), '');
}
for (const lands of [true, false]) {
  // The same for a sale from the button.
  const mint = token();
  const p = await open(mint);
  market.impact = 0.257;
  await p.close();
  const landed = watch();
  if (!lands) ledger.fate = () => null;
  hush(1);
  assert.match((await tap(sellButton(mint, 30))).last, /TRANSACTION ERROR[^]*the node cannot say whether it landed[^]*it may still land/);
  assert.equal(await later(10 * SECOND), '');
  assert.deepEqual(book(mint), [[p.id, 0n, HELD, 1]]);
  heal();
  assert.match(await later(MINUTE), new RegExp(`LEFTOVER SWEPT[^]*#${row(p.id)}`));
  assert.deepEqual([landed(), has(mint), entries(1)], [[`${solTokens[mint].sym} to SOL`], HELD, [['recovery', p.id, 0, lands ? 0.52 : 0.7]]]);
}

// ── A second close of the same token, while the first one's tokens are still to be sold.
{
  const mint = token();
  const first = await open(mint);
  market.impact = 0.257;
  await first.close();
  market.impact = 0;
  const second = await open(mint);
  const sentBefore = ledger.taken.size;
  ledger.refuses = (method) => {
    // What was there before it.
    if (method === 'getTokenAccountsByOwner' && ledger.taken.size === sentBefore) throw new Error('Too many requests');
  };
  assert.match((await second.close()).last, /POSITION CLOSED[^]*Received 1\.7 SOL/);
  assert.deepEqual([has(mint), book(mint)], [HELD + TOKEN_OUT, [[first.id, TOKEN_OUT, HELD, 0]]], 'it sold what was not its own');
  await tap(sellButton(mint, 30));
  assert.deepEqual([has(mint), entries(2)], [HELD, [['recovery', first.id, 0, 0.7], ['cashed', second.id, 1, PAYS]]]);
  // And two at the same moment: each sells its own, and counts its own.
  const two = [await open(mint), await open(mint)];
  await Promise.all(two.map((p) => p.close()));
  assert.equal(has(mint), HELD);
  assert.deepEqual(entries(2).map(([, id, , out]) => [id, out]).sort(), two.map((p) => [p.id, PAYS]).sort());
}

// ── A pool against USDC: both sides are sold for SOL, and what is not sold of either is added later.
{
  const mint = token({ base: USDC });
  const p = await open(mint);
  ledger.refuses = (method, [account]) => {
    if (method === 'getAccountInfo' && account === mint) throw new Error('Too many requests'); // what is in the pool
  };
  assert.match((await p.close()).last, /POSITION CLOSED[^]*Swap: token → SOL[^]*Swap: USDC → SOL[^]*Received 7\.36667 SOL/);
  heal();
  assert.deepEqual([has(mint), has(USDC), entries(1)], [HELD, 0n, [['cashed', p.id, 6.667, 7.367]]]);
  assert.deepEqual(await images(p, 1), [[usd(1_000), usd(1_105)]]);

  const next = await open(mint);
  market.impact = 0.257;
  const since = Date.now();
  const r = await next.close();
  assert.match(r.last, /Token not sold[^]*USDC not sold[^]*Received 0 SOL/);
  assert.deepEqual([r.buttons.slice(0, 2), entries(1)], [[sellButton(mint, 30), sellButton(USDC, 30)], [['cashed', next.id, 6.667, 0]]]);
  heal();
  assert.equal(journal.statsFor(since, 'solana').excluded, 0, 'a close with nothing sold yet is not a result that is unknown');
  await tap(sellButton(mint, 30));
  assert.deepEqual(await images(next, 0), [], 'half of it is still to be sold');
  await tap(sellButton(USDC, 30));
  assert.deepEqual([has(USDC), entries(2)], [0n, [['recovery', next.id, 0, 6.667], ['recovery', next.id, 0, 0.7]]]);
  assert.deepEqual(await images(next, 1), [[usd(1_000), usd(1_105)]]);
  assert.deepEqual(journal.statsFor(since, 'solana').books.map((b) => [b.wins, b.losses, Number(b.net.toFixed(2))]), [[1, 0, 0.7]]);

  // Two of those pools at the same moment: neither forgets what the other has still to sell.
  const two = [mint, token({ base: USDC })];
  const closing = [await open(two[0]), await open(two[1])];
  market.impact = 0.257;
  await Promise.all(closing.map((c) => c.close()));
  for (const m of [...two, USDC]) await tap(sellButton(m, 30));
  heal();
  assert.deepEqual([...two, USDC].map(has), [HELD, HELD, 0n]);
}

// ── Opened elsewhere, in a pool with neither SOL nor USDC in it. Both sides are sold for SOL all the same.
{
  const other = token();
  const mint = token({ base: other });
  const position = address();
  solPositions.set(position, { owner: me, mint });
  await say('/positions');
  const r = await tap(`solcl:${row(position)}`);
  assert.match(r.last, /POSITION CLOSED[^]*Swap: token → SOL[^]*Swap: \w{4}… → SOL[^]*Received 1000\.7 SOL/);
  assert.deepEqual([has(mint), has(other)], [HELD, HELD]);
}

// ── The fees on the image: those in SOL, and what the token's part of them sold for, also when that is later.
for (const impact of [0, 0.5]) {
  const mint = token();
  const p = await open(mint, 1, FEES);
  market.impact = impact;
  await p.close();
  if (impact) await tap(sellButton(mint, 55));
  heal();
  const sold = 0.7 * (1 - impact);
  assert.deepEqual(await images(p, 1), [[usd(150), usd((1 + sold) * 150), usd((0.1 + sold / 10) * 150)]]);
}

// ── Take profits, on the market cap of a token and on the PnL of a position.
const [BY_MCAP, BY_PNL] = [{ targetMcap: 2e6 }, { metric: 'pct' as const, target: 10 }];
const target = (mint: string, p: Opened, at: typeof BY_MCAP | typeof BY_PNL) =>
  limits.add({ kind: 'tp', chain: 'solana', ca: mint, symbol: solTokens[mint].sym, posRef: `sol:${p.legs[0]}`, targetMcap: 0, ...at });
web.push((url) => (url.includes('datapi.meteora.ag') ? { positions: [...solPositions.keys()].map((positionAddress) => ({ positionAddress, pnlPctChange: 12, pnlUsd: 1 })) } : undefined));
{
  // The turn of one leg leaves another open, and that one's turn closes it: nothing failed in the end.
  const mint = token({ mcap: 3e6 });
  const p = await open(mint, 2);
  target(mint, p, BY_MCAP);
  failing(2, 3, 4); // the second leg, on the turn of the first
  const out = await later(6 * SECOND, checkLimits);
  heal();
  assert.match(out, /LIMIT TRIGGERED[^]*PARTLY CLOSED[^]*POSITION CLOSED[^]*LIMIT ORDER FILLED/, out);
  assert.deepEqual([solPositions.size, limits.all()], [0, []]);
}
for (const at of [BY_MCAP, BY_PNL]) {
  // One leg is still open when it is done: the order says so, and why.
  const mint = token({ mcap: 3e6 });
  const p = await open(mint, 2);
  target(mint, p, at);
  ledger.fate = (what) => ({ after: 500, ...(what === 'a close' && solPositions.size === 1 ? { err: { InstructionError: [2, { Custom: 6001 }] } } : {}) });
  assert.match(await later(6 * SECOND, checkLimits), /PARTLY CLOSED[^]*LIMIT ORDER FAILED[^]*the close failed on-chain/);
  heal();
  assert.deepEqual([solPositions.size, limits.all()], [1, []]);
  await p.close();
}
{
  // Closed by hand: a target on its PnL has nothing left to watch.
  const mint = token();
  const p = await open(mint);
  target(mint, p, BY_PNL);
  await p.close();
  assert.deepEqual(limits.all(), []);
}

done('ok: what comes out of a position on Solana is sold and booked, whatever happens to the rest');
