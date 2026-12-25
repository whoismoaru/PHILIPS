/**
 * Closing a BSC position sells the tokens it returned, and nothing else.
 *
 * Tokens of the same kind are often in the wallet already, or are bought again soon after. Every
 * way to close is run here for real, against a BSC node that keeps books, with the monitor looking
 * once a minute behind it. What counts is what the wallet holds in the end.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { bsc, done, noAnswer, sent, start, tap, web, type Reply } from './fixtures/bot.js';
import { BNB, DIAMOND, USDT, WBNB, addPosition, addToken, chain, count, holding, mine, quotes, receive, swapAt, token } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms, and hours are skipped.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
let skipped = 0;
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + skipped + (now() - t0) * FAST;
const HOUR = 3_600_000;

await start();
chain.mining = true;
const { bot } = await import('../src/core.js');
const { startMonitor } = await import('../src/monitor.js');
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const journal = await import('../src/journal.js');
const COIN = 10n ** 18n;

/** The monitor looks when the test says so, after this much time has passed. */
let look: () => Promise<void> = async () => {};
{
  const interval = globalThis.setInterval;
  globalThis.setInterval = ((f: typeof look) => void (look = f)) as unknown as typeof setInterval;
  startMonitor(bot);
  globalThis.setInterval = interval;
}
async function later(ms = 61_000): Promise<string> {
  skipped += ms;
  const n = sent.length;
  await look();
  return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
}

// ── Faults a test can switch on.
/** No swap route works. */
let closed: string | false = false;
web.push((url) => (closed && /li\.quest|relay\.link/.test(url) ? new Response(closed, { status: 400 }) : undefined));
/** How much LI.FI sells of what it is asked to, in percent. */
let sells = 100n;
web.push((url) => {
  if (sells === 100n || !url.includes('li.quest')) return undefined;
  const q = new URL(url).searchParams;
  const amount = BigInt(q.get('fromAmount')!);
  return { estimate: { toAmount: String(amount), approvalAddress: DIAMOND }, transactionRequest: swapAt(DIAMOND, q.get('fromToken')!, q.get('toToken')!, (amount * sells) / 100n) };
});
const V2_QUOTE = ethers.id('getAmountsOut(uint256,address[])').slice(0, 10);
let node: ((method: string, p: any[]) => any) | undefined;
bsc.push((method, p) => {
  if (closed && method === 'eth_call' && p[0].data.startsWith(V2_QUOTE)) throw new Error('execution reverted');
  return node?.(method, p);
});
const callOf = (raw: string): string => ethers.Transaction.from(raw).data.slice(0, 10);
const SWAP = ethers.id('swapAt(address,address,uint256)').slice(0, 10);

// ── The four ways to close.
const KINDS = ['v3', 'v3 ladder', 'v4', 'v4 ladder'] as const;
let groups = 0;
/** Open a position that has turned into `amount` of the token and 0.1 of the base, and give the tap that closes it. */
function open(kind: (typeof KINDS)[number], ca: string, base: string, amount: bigint): { id: string; close: () => Promise<Reply> } {
  const v4 = kind.startsWith('v4');
  const legs = kind.endsWith('ladder') ? 2 : 1;
  const ladder = legs > 1 ? { groupId: `g${++groups}`, legCount: legs, shape: 'spot' as const } : {};
  const ids = Array.from({ length: legs }, (_, legIndex) => {
    const other = v4 && base === WBNB ? BNB : base; // a v4 pool holds BNB itself
    const tokenId = addPosition([ca, amount / BigInt(legs)], [other, COIN / 10n]);
    const [currency0, currency1] = [ca, other].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
    if (v4) v4store.trackV4({ tokenId, chain: 'bsc', currency0, currency1, fee: 2500, tickSpacing: 50, hooks: ethers.ZeroAddress, base: base === USDT ? 'USDG' : 'ETH', baseIsCurrency0: currency0 === other, entryBaseWei: `${COIN}`, ...ladder, legIndex });
    else store.add({ tokenId, chain: 'bsc', ca, fee: 2500, symbol: token(ca)!.sym, baseKind: base === USDT ? 'usdt' : 'weth', initialWethWei: `${COIN}`, openedAt: Date.now(), status: 'ACTIVE', ...ladder, legIndex });
    return tokenId;
  });
  return { id: ids[0], close: () => tap(`${v4 ? 'closev4go' : 'close'}:${ids[0]}`) };
}
const card = (r: Reply): string => r.texts.find((t) => t.includes('POSITION CLOSED')) ?? assert.fail(`not closed: ${r.texts.join(' | ').slice(0, 400)}`);
const FILE = 'data/leftovers.json';
/** What is written down as still to sell: whose it is, how much, and how much is not for sale. */
const book = (): Array<[ca: string, id: string, amount: bigint, keep: bigint]> =>
  existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')).map((l: any) => [l.ca, l.tokenId, BigInt(l.amountWei) / COIN, BigInt(l.keepWei) / COIN]) : [];
const coins = (ca: string): number => Number(ethers.formatEther(holding(ca)));

// ── Tokens held before the close stay, whichever way it is closed and whatever it was paired with.
for (const kind of KINDS)
  for (const base of [WBNB, USDT]) {
    const what = `${kind} against ${base === USDT ? 'USDT' : 'BNB'}`;
    const ca = addToken({ held: 100n * COIN, stable: base === USDT });
    const text = card(await open(kind, ca, base, 40n * COIN).close());
    assert.equal(coins(ca), 100, `${what}: the wallet held 100 and got 40`);
    assert.match(text, base === USDT ? /Swap 1: token → USDT via / : /Swap 1: token → BNB via /, what);
    assert.match(text, /The paired token was swapped/, what);
    assert.doesNotMatch(text, /could not be sold/, what);
    assert.deepEqual(book(), [], what);

    // Bought again the same day: the monitor has no business with it.
    receive(ca, 30n * COIN);
    for (let i = 0; i < 3; i++) await later(7 * HOUR);
    assert.equal(coins(ca), 130, `${what}: the monitor sold tokens bought after the close`);
  }
{
  // In a BNB/USDT pool the token side is USDT, and the wallet's own USDT is not part of it.
  receive(USDT, 500n * COIN);
  const had = holding(USDT);
  assert.match(card(await open('v4', USDT, WBNB, 40n * COIN).close()), /token → BNB/);
  assert.equal(holding(USDT), had, 'the USDT in the wallet was sold along');
}
{
  // A token that keeps a cut of every transfer: what arrived counts, not what the pool sent.
  const ca = addToken({ held: 100n * COIN, tax: 5 });
  card(await open('v4', ca, WBNB, 40n * COIN).close());
  assert.equal(coins(ca), 100);
}

// ── What could not be sold is written down and sold later, up to that amount.
for (const kind of KINDS) {
  const ca = addToken({ held: 100n * COIN });
  const p = open(kind, ca, WBNB, 40n * COIN);
  closed = 'no route';
  const text = card(await p.close());
  assert.equal(coins(ca), 140, kind);
  assert.match(text, /Swap attempt 1 failed.*Some of the token could not be sold and stays in your wallet/s, kind);
  assert.doesNotMatch(text, /was swapped/, `${kind}: the card says it was swapped`);
  assert.deepEqual(book(), [[ca, p.id, 40n, 100n]], kind);

  // More of it comes in before a route opens. That is not for sale either.
  receive(ca, 30n * COIN);
  closed = false;
  assert.match(await later(), new RegExp(`LEFTOVER SWEPT.*#${p.id}`, 's'), kind);
  assert.equal(coins(ca), 130, `${kind}: the monitor sold something else than the 40 written down`);
  assert.deepEqual(book(), [], kind);
  const [entry] = journal.readMine(1);
  assert.deepEqual([entry.reason, entry.tokenId], ['recovery', p.id], kind);
  assert.equal(await later(7 * HOUR), '', kind);
  assert.equal(coins(ca), 130, kind);
}
{
  // A swap that leaves some of it is repeated, but not without end.
  const ca = addToken({ held: 100n * COIN });
  const n = count('swapAt');
  sells = 95n;
  assert.match(card(await open('v3', ca, WBNB, 40n * COIN).close()), /Swap 4: .*could not be sold/s);
  assert.equal(count('swapAt') - n, 4);
  sells = 100n;
  await later();
  assert.equal(coins(ca), 100);
}
{
  // Sold by hand in the meantime, then bought again. The new ones are not the leftover.
  const ca = addToken({ held: 100n * COIN });
  closed = 'no route';
  card(await open('v3', ca, WBNB, 40n * COIN).close());
  await later(); // tried once: the next try is hours away, and the counting goes on
  receive(ca, -15n * COIN);
  await later();
  assert.deepEqual(book().map((l) => l.slice(2)), [[25n, 100n]]);
  receive(ca, -25n * COIN);
  await later();
  assert.deepEqual(book(), []);
  receive(ca, 25n * COIN);
  closed = false;
  await later(7 * HOUR);
  assert.equal(coins(ca), 125, 'the monitor sold tokens that were bought later');
}
{
  // The same the other way round: more is bought first, and then as much as the leftover is sold.
  const ca = addToken({ held: 100n * COIN });
  closed = 'no route';
  card(await open('v4', ca, WBNB, 40n * COIN).close());
  receive(ca, 30n * COIN);
  await later();
  receive(ca, -40n * COIN);
  await later();
  assert.deepEqual(book(), []);
  closed = false;
  await later(7 * HOUR);
  assert.equal(coins(ca), 130, 'the monitor sold tokens that were bought later');
}
{
  // An earlier leftover of the same token belongs to the position it came from.
  const ca = addToken({ held: 100n * COIN });
  closed = 'no route';
  const first = open('v3', ca, WBNB, 40n * COIN);
  card(await first.close());
  closed = false;
  card(await open('v4', ca, WBNB, 10n * COIN).close());
  assert.equal(coins(ca), 140, 'the second close sold more than its own 10');
  assert.deepEqual(book(), [[ca, first.id, 40n, 100n]]);
  closed = 'no route';
  const third = open('v3', ca, WBNB, 5n * COIN);
  card(await third.close());
  assert.deepEqual(book(), [[ca, third.id, 45n, 100n]]);
  closed = false;
  await later();
  assert.equal(coins(ca), 100);
}
{
  // A try that finds no route is not repeated every minute, and dust is left alone for a week.
  const ca = addToken({ held: 100n * COIN });
  closed = 'amount too small';
  card(await open('v3', ca, WBNB, 40n * COIN).close());
  const tries = async (ms: number) => {
    const n = quotes.length;
    closed = 'amount too small';
    await later(ms);
    closed = false;
    return coins(ca) === 140 && quotes.length === n;
  };
  assert.ok(await tries(61_000));
  await later(7 * HOUR);
  assert.equal(coins(ca), 140, 'dust was tried again the same day');
  await later(7 * 24 * HOUR);
  assert.equal(coins(ca), 100);
}

// ── The node says something odd at the wrong moment.
for (const kind of KINDS) {
  // Nobody can say what the wallet held before the close. It closes, and nothing is sold on a guess.
  const ca = addToken({ held: 100n * COIN });
  const p = open(kind, ca, WBNB, 40n * COIN);
  const txs = chain.mined.length;
  node = (method, q) => {
    if (method === 'eth_call' && q[0].to.toLowerCase() === ca.toLowerCase() && q[0].data.startsWith('0x70a08231') && chain.mined.length === txs) throw noAnswer();
  };
  const text = card(await p.close());
  assert.match(text, /could not be read, so nothing was sold/, kind);
  assert.doesNotMatch(text, /was swapped|monitor will retry/, kind);
  assert.deepEqual(book(), [], kind);
  node = undefined;
  await later(7 * HOUR);
  assert.equal(coins(ca), 140, `${kind}: sold without knowing what was there before`);
}
{
  // One read that fails is not that. It is asked again.
  const ca = addToken({ held: 100n * COIN });
  let failed = 0;
  node = (method, q) => {
    if (method === 'eth_call' && q[0].to.toLowerCase() === ca.toLowerCase() && q[0].data.startsWith('0x70a08231') && !failed++) throw noAnswer();
  };
  card(await open('v4', ca, WBNB, 40n * COIN).close());
  node = undefined;
  assert.deepEqual([failed > 0, coins(ca)], [true, 100]);
}
for (const kind of KINDS) {
  // For a few seconds after the close the node still shows the balance from before it.
  const ca = addToken({ held: 100n * COIN });
  const p = open(kind, ca, WBNB, 40n * COIN);
  let hit = false;
  node = (method, q) => {
    if (method !== 'eth_sendRawTransaction' || hit) return undefined;
    hit = true;
    chain.behind = 1;
    setTimeout(() => void (chain.behind = 0), 3_000);
    return mine(q[0]);
  };
  card(await p.close());
  node = undefined;
  assert.equal(coins(ca), 100, `${kind}: a node a block behind was believed`);
}
// The swap goes through after the bot gave up on it, a little later or much later. Either way the
// amount is sold once, and what the wallet held stays.
for (const during of [true, false]) {
  const ca = addToken({ held: 100n * COIN });
  let late: string | undefined;
  node = (method, q) => {
    if (method !== 'eth_sendRawTransaction' || callOf(q[0]) !== SWAP || (late && late !== q[0])) return undefined;
    if (!late && during) setTimeout(() => void mine(late!), 24_000);
    late = q[0];
    throw noAnswer();
  };
  const text = card(await open('v3', ca, USDT, 40n * COIN).close());
  node = undefined;
  if (during) {
    assert.match(text, /the swap actually landed/);
    assert.doesNotMatch(text, /could not be sold/);
  } else {
    assert.match(text, /could not be sold/);
    await later();
    assert.equal(coins(ca), 140, 'the monitor sold while the first sale could still go through');
    mine(late!);
    await later();
  }
  assert.equal(coins(ca), 100);
  assert.deepEqual(book(), []);
}

// ── The bot stops halfway through a close. What is on disk by then is enough to finish it.
{
  const ca = addToken({ held: 100n * COIN });
  const p = open('v4', ca, WBNB, 40n * COIN);
  let seen: ReturnType<typeof book> = [];
  node = (method, q) => {
    if (method === 'eth_sendRawTransaction' && callOf(q[0]) === SWAP) seen = book();
    return undefined;
  };
  card(await p.close());
  node = undefined;
  assert.deepEqual(seen, [[ca, p.id, 40n, 100n]], 'the amount was not on disk when its sale was sent');
}
{
  // Another wallet's leftover stays in the file, and is not this one's to sell.
  const foreign = { chain: 'bsc', ca: addToken(), symbol: 'X', baseKind: 'weth', tokenId: '1', amountWei: '5', keepWei: '0', wallet: '0x00000000000000000000000000000000000000aa' };
  writeFileSync(FILE, JSON.stringify([foreign]));
  const restarted: string = '../src/cashOut.js?restarted';
  const { leftovers, setLeftover } = await import(restarted);
  assert.deepEqual(leftovers(), []);
  setLeftover({ ...foreign, ca: addToken() });
  assert.equal(leftovers().length, 1);
  assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8'))[0], foreign);
}

// ── Leftovers an older version kept on the position itself.
{
  const [A, B] = [addToken({ held: 100n * COIN }), addToken({ held: 100n * COIN })];
  const old = { chain: 'bsc', fee: 2500, symbol: 'OLD', baseKind: 'weth' as const, initialWethWei: '1', openedAt: 1, status: 'STOPPED' as const };
  store.add({ ...old, tokenId: '1', ca: A, leftoverWei: `${10n * COIN}` });
  store.add({ ...old, tokenId: '2', ca: A, leftoverWei: `${5n * COIN}` });
  store.add({ ...old, tokenId: '3', ca: B }); // no amount: it cannot be told from tokens the owner holds
  await later();
  await later(7 * HOUR);
  assert.deepEqual([coins(A), coins(B)], [85, 100]);
  assert.deepEqual(store.all().filter((r) => r.status === 'STOPPED'), []);
}

done('smoke-soldonly OK: a close sells what the position returned, and the monitor only what is written down.');
