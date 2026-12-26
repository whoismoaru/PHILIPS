/**
 * A Solana position that cannot be read is not a position that is gone.
 *
 * Most of what the bot knows about one is not on the chain: the deposit, its ladder, the auto-flip,
 * the take profit. One answer from a node that was down, busy or behind used to wipe all of that.
 * The whole bot runs here against a node that fails in each of those ways.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmdirSync } from 'node:fs';
import { done, say, sent, solana, start, tap, web } from './fixtures/bot.js';
import { addPosition, addToken, solNode, solPositions, solTokens, WBNB } from './fixtures/market.js';
import type { Limit } from '../src/limits.js';

// The bot gives a node seconds to catch up. Here a second takes 50 ms, and hours are skipped.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
let skipped = 0;
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + skipped + (now() - t0) * FAST;
const [MINUTE, HOUR] = [60_000, 3_600_000];

await start();
const { Keypair } = await import('@solana/web3.js');
const { encodeBase58 } = await import('../src/solana/addr.js');
const solWallet = await import('../src/solana/walletStore.js');
const solStore = await import('../src/solana/store.js');
const bscStore = await import('../src/store.js');
const chainToggle = await import('../src/chainToggle.js');
const journal = await import('../src/journal.js');
const limits = await import('../src/limits.js');
const { checkLimits, checkFlips }: Record<string, () => Promise<void>> = { checkLimits: (globalThis as any).__checkLimits, checkFlips: (globalThis as any).__checkFlips };

const [mine, other] = [Keypair.generate(), Keypair.generate()].map((k) => encodeBase58(k.secretKey));
const me = solWallet.connect(mine);
const address = (): string => Keypair.generate().publicKey.toBase58();

/** Open a position of a token an hour ago, on the chain and in the bot's records. */
function open(mint: string, more: Partial<Parameters<typeof solStore.record>[0]> = {}): string {
  const position = address();
  solPositions.set(position, { owner: me, mint });
  solStore.record({ position, pool: mint, mint, symbol: solTokens[mint].sym, baseSymbol: 'SOL', entryBase: '1000000000', openedAt: Date.now() - HOUR, rangePct: 50, bins: 10, entryUsd: 150, ...more });
  return position;
}
const ladder = (mint: string, groupId: string): string[] => [0, 1].map((legIndex) => open(mint, { groupId, legIndex, legCount: 2 }));
const token = (sym: string): string => {
  const mint = address();
  solTokens[mint] = { sym };
  return mint;
};
const file = (): Record<string, any> => JSON.parse(readFileSync('data/solpositions.json', 'utf8'));
const row = (position: string): string => position.slice(0, 8);

// ── The ways a node lets the bot down.
let refuses = '';
let asked = 0;
let meanwhile: (() => void) | undefined;
solana.push((method) => {
  if (method === 'getProgramAccounts') {
    asked++;
    meanwhile?.();
  }
  if (refuses && new RegExp(refuses).test(method)) throw new Error('Too many requests');
  return undefined;
});
const honest = { ...solNode };
const FAULTS: Array<[what: string, on: () => void]> = [
  ['the node refuses', () => (refuses = 'getProgramAccounts')],
  ['the node lists nothing', () => (solNode.lists = () => false)],
  ['it lists nothing and then refuses', () => ((solNode.lists = () => false), (refuses = 'getMultipleAccounts'))],
];
const heal = (): void => {
  refuses = '';
  Object.assign(solNode, honest);
};
const WARNING = /Solana could not be read in full/;

const HUNG = token('HUNG');
const single = open(HUNG, { autoFlip: 'armed', flipBins: [0, 9], flipTokenIsX: true });
const legs = ladder(HUNG, 'g1');
{
  const r = await say('/positions');
  assert.match(r.last, new RegExp(`#${row(single)}`));
  assert.match(r.last, new RegExp(`◣×2 \\| #${row(legs[0])}`), 'the ladder is one row');
  assert.doesNotMatch(r.last, WARNING);
}

// ── Nothing is lost, and no card says that there is nothing.
const kept = file();
assert.equal(Object.keys(kept).length, 3);
for (const [what, on] of FAULTS) {
  on();
  const list = await say('/positions');
  assert.match(list.last, WARNING, what);
  assert.doesNotMatch(list.last, /no LP positions recorded/, what);
  assert.deepEqual(list.buttons, ['positions_refresh'], `${what}: there must be a way to look again`);
  const stop = await say('/stop');
  assert.match(stop.last, WARNING, what);
  assert.doesNotMatch(stop.last, /no active positions\./, what);
  assert.match((await tap('closeall_confirm')).last, WARNING, what);
  const one = await tap(`solpos:${row(single)}`);
  assert.match(one.last, /could not be read/, what);
  assert.doesNotMatch(one.texts.join(), /ALREADY CLOSED/, what);
  const money = await say('/portfolio');
  assert.match(money.last, /Solana could not be read in full, so the total is incomplete/, what);
  assert.deepEqual(file(), kept, `${what}: the records changed`);
  heal();
}
assert.doesNotMatch((await say('/portfolio')).last, /could not be read/);
refuses = 'getBalance';
assert.match((await say('/portfolio')).last, /the total is incomplete/, 'the wallet itself could not be read');
heal();

// ── One position left out does not hide the others, and Close All does not claim to have closed it.
{
  const GONE = token('PART');
  const [a, b] = [open(GONE), open(GONE)];
  solNode.lists = (p) => solPositions.has(p) && p !== b;
  asked = 0;
  const r = await say('/positions');
  assert.equal(asked, 2, 'one more look, and then it says so');
  assert.match(r.last, new RegExp(`#${row(a)}`));
  assert.doesNotMatch(r.last, new RegExp(`#${row(b)}`));
  assert.match(r.last, WARNING);
  assert.ok(file()[b]);
  assert.match((await say('/portfolio')).last, /5 positions[^]*so the total is incomplete/);
  assert.match((await tap('disconnectsol')).last, /5 open/);
  assert.match((await say('/stop')).texts[0], WARNING);
  const ca = addToken();
  const tokenId = addPosition([ca, 10n], [WBNB, 10n]);
  bscStore.add({ tokenId, chain: 'bsc', ca, fee: 2500, symbol: 'ONBSC', initialWethWei: '10', openedAt: Date.now(), status: 'ACTIVE' });
  assert.match((await say('/stop')).texts[0], /1 v3[^]*Solana could not be read in full/);
  bscStore.remove(tokenId);
  for (const p of [single, ...legs]) solPositions.delete(p);
  const all = await tap('closeall_confirm');
  assert.match(all.texts.join('\n'), /CLOSE ALL PARTLY DONE[^]*Closed 1 of 1[^]*positions there can still be open/);
  assert.deepEqual([...solPositions.keys()], [b]);
  heal();
  // Those closed on Meteora's own site are gone from the records, and only those.
  assert.deepEqual(Object.keys(file()), [b]);
  solPositions.clear();
  assert.match((await say('/positions')).last, /no LP positions recorded yet/);
  assert.deepEqual(file(), {});
}

// ── A node that is a moment behind is asked again.
{
  const p = open(HUNG);
  asked = 0;
  solNode.lists = (x) => solPositions.has(x) && asked > 1;
  const r = await say('/positions');
  assert.match(r.last, new RegExp(`#${row(p)}`));
  assert.doesNotMatch(r.last, WARNING);
  assert.equal(asked, 2);
  heal();
}

// ── A position opened a moment ago may not have reached the node at all.
{
  const fresh = open(HUNG, { openedAt: Date.now(), groupId: 'g2', legIndex: 0, legCount: 2 });
  solNode.lists = solNode.has = (x) => solPositions.has(x) && x !== fresh;
  assert.match((await say('/positions')).last, WARNING);
  assert.equal(file()[fresh]?.groupId, 'g2');
  skipped += 3 * MINUTE;
  assert.doesNotMatch((await say('/positions')).last, WARNING);
  assert.equal(file()[fresh], undefined, 'minutes later every node would know it');
  heal();
  solPositions.delete(fresh);
}

// ── Someone can send SOL to the address of a closed position. That does not open it again.
{
  const closed = open(HUNG);
  solPositions.delete(closed);
  const dusted = (method: string, p: any[]) =>
    method === 'getMultipleAccounts' ? { context: { slot: 1 }, value: p[0].map(() => ({ owner: '1'.repeat(32), data: ['', 'base64'], executable: false, lamports: 1, rentEpoch: 0 })) } : undefined;
  solana.push(dusted);
  assert.doesNotMatch((await say('/positions')).last, WARNING);
  assert.equal(file()[closed], undefined);
  solana.splice(solana.indexOf(dusted), 1);
}

// ── A wallet switched while the list is on its way: it says nothing about the new wallet's positions.
{
  const before = file();
  const theirs = address();
  const them = solWallet.connect(other);
  solStore.record({ ...Object.values(before)[0], position: theirs, wallet: them });
  solWallet.connect(mine);
  meanwhile = () => solWallet.connect(other);
  await say('/positions');
  meanwhile = undefined;
  assert.deepEqual(Object.keys(file()).sort(), [...Object.keys(before), theirs].sort());
  solWallet.connect(mine);
}

// ── Take profits.
solPositions.clear();
await say('/positions');
const said = async (run: () => Promise<void>): Promise<string> => {
  const n = sent.length;
  await run();
  return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
};
/** The watcher looks when the test says so, after this much time has passed. */
const later = (ms = 6_000): Promise<string> => ((skipped += ms), said(checkLimits));
/** Meteora's own PnL of a position, in percent. */
const pnl: Record<string, number> = {};
web.push((url) => (url.includes('datapi.meteora.ag') ? { positions: Object.entries(pnl).map(([positionAddress, pnlPctChange]) => ({ positionAddress, pnlPctChange, pnlUsd: 1 })) } : undefined));
const takeProfit = (mint: string, position: string, target: { targetMcap: number } | { metric: 'pct'; target: number }): Limit =>
  limits.add({ kind: 'tp', chain: 'solana', ca: mint, symbol: solTokens[mint].sym, posRef: `sol:${position}`, targetMcap: 0, ...target });
const opened = (mint: string): string[] => [...solPositions].filter(([, p]) => p.mint === mint).map(([position]) => position);

for (const [what, on] of [FAULTS[0], FAULTS[2]]) {
  const MOON = token('MOON');
  const p = open(MOON);
  ladder(MOON, `g-${what}`);
  const tp = takeProfit(MOON, p, { targetMcap: 2e6 });
  assert.equal(await later(), '', 'not due yet');
  solTokens[MOON].mcap = 3e6;
  on();
  assert.match(await later(2 * MINUTE), /^⚠️ TAKE PROFIT WAITING[^]*MOON[^]*nothing is closed yet/, what);
  // It tries again at its own pace, and does not repeat itself every time.
  asked = 0;
  assert.equal(await later(1_000), '', what);
  assert.equal(asked, 0, `${what}: tried again too soon`);
  const said: string[] = [];
  for (let i = 0; i < 9; i++) said.push(await later(61_000));
  assert.ok(asked >= 9, `${what}: only ${asked} more tries`);
  assert.equal(said.filter(Boolean).length, 1, `${what}: ${said.join('|')}`);
  assert.deepEqual(limits.all().map((l) => l.id), [tp.id], `${what}: the order is gone`);
  assert.equal(opened(MOON).length, 3);
  // Under the target again, it waits for the next time.
  solTokens[MOON].mcap = 1e6;
  assert.equal(await later(2 * MINUTE), '', what);
  solTokens[MOON].mcap = 3e6;
  assert.match(await later(2 * MINUTE), /TAKE PROFIT WAITING/, what);
  heal();
  const out = await later(2 * MINUTE);
  assert.match(out, /LIMIT TRIGGERED[^]*LIMIT ORDER FILLED/, what);
  assert.equal(out.match(/POSITION CLOSED/g)?.length, 2, `${what}: one card for the position, one for the ladder`);
  assert.deepEqual([opened(MOON), limits.all()], [[], []], what);
}
// A market-cap target closes every position of its token and of no other, also those the list leaves out.
{
  const [ONE, TWO] = [token('ONE'), token('TWO')];
  const p = open(ONE);
  open(ONE);
  const theirs = open(TWO);
  takeProfit(ONE, p, { targetMcap: 5e5 });
  solNode.lists = () => false;
  assert.match(await later(), /LIMIT ORDER FILLED/);
  assert.deepEqual([opened(ONE), opened(TWO)], [[], [theirs]]);
  heal();
}
// A PnL target closes its own position and no other, also one the list leaves out.
for (const lists of [honest.lists, () => false]) {
  const PNL = token('PNL');
  const [a, b] = [open(PNL), open(PNL)];
  takeProfit(PNL, a, { metric: 'pct', target: 10 });
  pnl[a] = 12;
  solNode.lists = lists;
  refuses = 'getProgramAccounts';
  assert.match(await later(), /TAKE PROFIT WAITING/);
  assert.deepEqual([opened(PNL), limits.all().length], [[a, b], 1]);
  refuses = '';
  assert.match(await later(MINUTE), /POSITION CLOSED[^]*LIMIT ORDER FILLED/);
  assert.deepEqual([opened(PNL), limits.all()], [[b], []]);
  heal();
}
// Closed somewhere else, and read as such: now the order goes.
{
  const OLD = token('OLD');
  const [a, b] = [open(OLD), open(OLD)];
  takeProfit(OLD, a, { metric: 'pct', target: 10 });
  pnl[a] = 12;
  solPositions.delete(a);
  assert.match(await later(), /LIMIT ORDER FAILED[^]*the position is no longer open/);
  assert.deepEqual([opened(OLD), limits.all()], [[b], []]);
  takeProfit(OLD, b, { targetMcap: 2e6 });
  solPositions.delete(b);
  solTokens[OLD].mcap = 3e6;
  assert.match(await later(2 * MINUTE), /LIMIT ORDER FAILED[^]*no \$OLD position is open in this wallet/);
  assert.deepEqual(limits.all(), []);
}
// Solana switched off in /settings reads as nothing there. Its orders wait for it.
{
  const OFF = token('OFF');
  const p = open(OFF);
  takeProfit(OFF, p, { metric: 'pct', target: 10 });
  pnl[p] = 12;
  chainToggle.toggle('solana');
  assert.equal(await later(), '');
  assert.match((await say('/positions')).last, /no LP positions recorded yet/);
  refuses = '.';
  assert.doesNotMatch((await say('/portfolio')).last, /could not be read/);
  heal();
  // BSC's orders do not.
  limits.add({ kind: 'tp', chain: 'bsc', ca: addToken({ sym: 'BNBT' }), symbol: 'BNBT', posRef: 'v3:1', targetMcap: 5e5 });
  assert.match(await later(), /LIMIT TRIGGERED[^]*no \$BNBT position is open in this wallet/);
  chainToggle.toggle('solana');
  assert.ok(file()[p]);
  assert.match(await later(), /POSITION CLOSED[^]*LIMIT ORDER FILLED/);
}

// ── Closing works while the list cannot be read, and what the bot closed itself stays closed.
{
  const EXIT = token('EXIT');
  const [a, b] = [open(EXIT), open(EXIT)];
  const elsewhere = address(); // opened on Meteora's own site, so there is no record of it
  solPositions.set(elsewhere, { owner: me, mint: EXIT });
  await say('/positions');
  const before = file()[a];
  refuses = 'getProgramAccounts';
  const r = await tap(`solpos:${row(a)}`);
  assert.match(r.last, /could not be read/);
  assert.match((await tap(`solcl:${row(a)}`)).texts.join('\n'), /POSITION CLOSED/);
  assert.equal(journal.readMine(1)[0].tokenId, a);
  await tap(`solcl:${row(elsewhere)}`);
  assert.deepEqual(opened(EXIT), [b]);
  heal();
  solStore.record(before); // by a card that was still being drawn when it closed
  assert.equal(file()[a], undefined);
  solNode.lists = solNode.has = () => true; // still open, to a node that is behind
  const list = await say('/positions');
  assert.match(list.last, new RegExp(`#${row(b)}`));
  assert.doesNotMatch(list.last, new RegExp(`#${row(a)}`));
  assert.doesNotMatch(list.last, WARNING);
  assert.equal(file()[a], undefined);
  heal();
}
// Half a ladder closed: the card says so, and the next Close takes the other half.
{
  const HALF = token('HALF');
  const [a, b] = ladder(HALF, 'g3');
  await say('/positions');
  solNode.closing = (p) => {
    if (p === b) throw new Error('no answer');
  };
  assert.match((await tap(`solcl:${row(a)}`)).last, /PARTLY CLOSED[^]*Reason : no answer/);
  heal();
  assert.deepEqual(opened(HALF), [b]);
  await say('/positions');
  assert.match((await tap(`solcl:${row(b)}`)).texts.join('\n'), /POSITION CLOSED/);
  assert.deepEqual(opened(HALF), []);
}

// A full disk does not stop a ladder halfway.
{
  const FULL = token('FULL');
  const [a] = ladder(FULL, 'g4');
  await say('/positions');
  mkdirSync('data/solpositions.json.tmp'); // the file it writes first
  assert.match((await tap(`solcl:${row(a)}`)).texts.join('\n'), /POSITION CLOSED/);
  rmdirSync('data/solpositions.json.tmp');
  assert.deepEqual(opened(FULL), []);
}

// ── Auto-flip watches the records. One is dropped when its position is gone, not when it is only new.
{
  solPositions.clear();
  await say('/positions');
  const FLIP = token('FLIP');
  // The price is under the whole range.
  const arm = (openedAt: number): string => open(FLIP, { autoFlip: 'armed', flipBins: [10, 20], flipTokenIsX: true, openedAt });
  const [old, fresh] = [arm(Date.now() - HOUR), arm(Date.now())];
  solPositions.clear();
  await checkFlips();
  assert.equal(file()[old], undefined);
  assert.equal(file()[fresh]?.autoFlip, 'flipping');
}

done('ok: a Solana position that cannot be read keeps its record, its auto-flip and its take profit, and every card says so');
