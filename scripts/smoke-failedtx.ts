/**
 * A BSC transaction that fails on the chain is reported as failed, never as done.
 *
 * It went through every simulation and it is in a block, so only its receipt tells. The bot sends
 * through a private relay unless told not to, and there a failed transaction read like any other:
 * a withdrawal was "sent" and a position was "opened". Withdrawals, bridges, LPs, claims, closes
 * and swaps run here against a node that keeps books, so what a card says can be held against what
 * the wallet has.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { ME, bsc, done, noAnswer, say, sent, start, tap, web, type Reply } from './fixtures/bot.js';
import { BNB, USDT, WBNB, addToken, broadcast, chain, count, holding, receive, relayQuotes } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

const RELAY = 'http://relay.test';
await start({ BSC_PRIVATE_RPC: RELAY });
chain.mining = true;
const { bot } = await import('../src/core.js');
const pctPresets = await import('../src/pctPresets.js');
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const limits = await import('../src/limits.js');
const { KINDS, open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;
const A = addToken({ sym: 'AAA' });
const V = addToken({ sym: 'VVV', v4: true });
receive(USDT, 1_000n * COIN);

/** Make the first `n` transactions that call one of these fail once they are mined. */
const fail = (calls: string[], n = Infinity): void => void (chain.fails = (call) => calls.includes(call) && n-- > 0);
const failures = () => chain.mined.filter((m) => !m.ok);

/** The relay each transaction is to go through, and whether it takes any. */
const relay = { up: true, took: 0 };
bsc.push((method, _, url) => {
  if (method !== 'eth_sendRawTransaction' || !url.startsWith(RELAY)) return undefined;
  if (!relay.up) throw new Error('not now');
  relay.took++;
});

// Blocks keep coming, and through the relay the bot waits for the next one.
let head = 1_000;
bsc.push((method) => (method === 'eth_blockNumber' ? ethers.toQuantity(head++) : undefined));

/** The bridge is paid in one transaction, and for USDT there is an approval before it. Then Relay is asked how it went. */
const bridge = { asked: 0 };
web.push((url, init) => {
  if (url.includes('api.relay.link/intents/status/v3')) return bridge.asked++, { status: 'success' };
  if (!url.includes('api.relay.link') || !String(init?.body).includes('11111111111111111111111111111111')) return undefined;
  return relayQuotes(url, init, (q) => {
    const usdt = q.originCurrency.toLowerCase() === USDT.toLowerCase();
    const to = `0x${'77'.repeat(20)}`;
    const approve = { to: USDT, data: new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [to, q.amount]) };
    const pay = { to, data: '0x', value: usdt ? '0' : q.amount };
    const side = (symbol: string) => ({ amountFormatted: '1', amountUsd: '600', currency: { symbol } });
    return { details: { currencyIn: side(usdt ? 'USDT' : 'BNB'), currencyOut: side('SOL'), totalImpact: { usd: '0', percent: '0' } }, send: usdt ? [approve, pay] : [pay] };
  });
});
const bridged = () => [count(''), bridge.asked];
/** The tap is over once the deposit is sent, and the card turns to filled a moment later. */
const bridgeOver = async (kind: string): Promise<Reply> => {
  const r = await walk('/bridge', 'brs:bsc:in', `brsa:bsc:in:${kind}`, 'brsp:25');
  await new Promise((over) => setTimeout(over, 1_000));
  return { ...r, texts: [...r.texts, String(sent.filter((s) => s.id === r.id).at(-1)!.payload.text)] };
};

/** Go through the buttons of a wizard, and give its last card. */
const walk = async (first: string, ...buttons: string[]): Promise<Reply> => {
  let r = await say(first);
  for (const b of buttons) r = await tap(b);
  return r;
};
const withdraw = async (asset: string): Promise<Reply> => {
  await say('/withdraw');
  await say('0x00000000000000000000000000000000000000AA');
  await tap(`snd:bsc:${asset}`);
  return tap('sndpct:25');
};
const lp = (ca: string, shape: 'spot' | 'bidask', legs?: number): Promise<Reply> => {
  pctPresets.setShape(shape);
  return walk(ca, 'hp:0', 'rng:30', ...(legs ? [`leg:${legs}`] : []), 'addamt:0.05');
};
/** Tap a button that no card of this test shows. */
const press = async (data: string): Promise<Reply> => {
  const { message_id } = await bot.telegram.sendMessage(ME, 'x', { reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: data }]] } });
  return tap(data, message_id);
};

/** What came back says that the last failed transaction failed, in words, and nothing on it reads like success. */
function isError(what: string, r: Reply): void {
  const { hash } = failures().at(-1)!;
  assert.match(r.last, /TRANSACTION ERROR/, `${what}: ${r.last}`);
  assert.ok(r.last.includes(`The transaction failed on-chain: it changed nothing and only cost gas (tx ${hash}).`), `${what}: ${r.last}`);
  assert.doesNotMatch(r.texts.join('\n'), /✅/, what);
}
const v3Ids = () => store.active().map((r) => r.tokenId);
const v4Ids = () => v4store.allV4().map((r) => r.tokenId);

// ── Every way to send: failed is failed, and nothing is kept of it. Then the same goes through.
const claims = { v3: open('v3', A, WBNB, COIN), v4: open('v4', V, WBNB, COIN) };
for (const [what, call, run, went] of [
  ['a withdrawal of BNB', '', () => withdraw('native'), () => count('')],
  ['a withdrawal of USDT', 'transfer', () => withdraw(USDT), () => count('transfer')],
  ['a bridge of BNB', '', () => bridgeOver('weth'), bridged],
  ['a bridge of USDT', 'approve', () => bridgeOver('usdt'), bridged],
  ['a v3 LP', 'mint', () => lp(A, 'spot'), v3Ids],
  ['a v4 LP', 'modifyLiquidities', () => lp(V, 'spot'), v4Ids],
  ['a v3 ladder', 'multicall', () => lp(A, 'bidask', 8), v3Ids],
  ['a v4 ladder', 'modifyLiquidities', () => lp(V, 'bidask', 8), v4Ids],
  ['a claim on v3', 'collect', () => press(`claim:v3:bsc:${claims.v3.id}`), () => count('collect')],
  ['a claim on v4', 'modifyLiquidities', () => press(`claim:v4:bsc:${claims.v4.id}`), () => count('modifyLiquidities')],
] as const) {
  const [before, bnb] = [went(), holding(BNB)];
  fail([call]);
  isError(what, await run());
  assert.deepEqual(went(), before, `${what} failed, and something was kept of it`);
  assert.ok(bnb - holding(BNB) < COIN / 1000n && holding(WBNB) === 0n, `${what} failed, and took ${ethers.formatEther(bnb - holding(BNB))} BNB`);
  fail([]);
  const r = await run();
  assert.match(r.texts.join('\n'), /✅/, `${what}: ${r.last}`);
  assert.notDeepEqual(went(), before, what);
}
assert.ok(relay.took === broadcast.length, 'some went around the relay');
{
  // The relay turns transactions down: they go out through the public nodes, and are held to the same.
  relay.up = false;
  fail(['']);
  isError('a withdrawal without the relay', await withdraw('native'));
  fail([]);
  assert.match((await withdraw('native')).last, /WITHDRAW SENT/);
  relay.up = true;
}

// ── A single LP is tried twice. It counts once it is open.
for (const [what, ca, call, ids] of [['v3', A, 'mint', v3Ids], ['v4', V, 'modifyLiquidities', v4Ids]] as const) {
  const [before, failed] = [ids(), failures().length];
  fail([call], 1);
  const r = await lp(ca, 'spot');
  const [id, ...more] = ids().filter((x) => !before.includes(x));
  assert.deepEqual([more, failures().length - failed], [[], 1], what);
  assert.match(r.texts.join('\n'), new RegExp(`POSITION OPENED[^]*#${id} `), what);
}

// ── A long ladder goes in batches of 25. When a later one fails, the ones before it stand.
pctPresets.set('legs', [8, 30]);
{
  const [before, bnb] = [v3Ids(), holding(BNB)];
  let n = 0;
  chain.fails = (call) => call === 'multicall' && ++n === 2;
  const r = await lp(A, 'bidask', 30);
  isError('a ladder that stopped halfway', r);
  assert.match(r.last, /25 leg\(s\) are open and saved, the others are not/);
  const legs = store.active().filter((l) => !before.includes(l.tokenId));
  assert.deepEqual([legs.length, new Set(legs.map((l) => l.groupId)).size, count('multicall')], [25, 1, 2]);
  const inLp = legs.reduce((sum, l) => sum + BigInt(l.initialWethWei), 0n);
  assert.ok(holding(WBNB) === 0n && bnb - holding(BNB) - inLp < COIN / 1000n, 'the BNB of the legs that failed did not come back');
}

// ── Closing: a position that did not close stays on the books, and nothing of it is sold.
const CLOSES = ['multicall', 'decreaseLiquidity', 'collect', 'burn', 'modifyLiquidities'];
const tracked = () => [...v3Ids(), ...v4Ids()];
for (const kind of KINDS) {
  const ca = addToken({ held: 100n * COIN });
  const p = open(kind, ca, WBNB, 40n * COIN);
  const [before, sold] = [tracked(), count('swapAt')];
  fail(CLOSES);
  isError(`closing a ${kind}`, await p.close());
  assert.deepEqual([tracked(), count('swapAt') - sold, holding(ca)], [before, 0, 100n * COIN], kind);
  // It is tried a second time by itself. Not a v3 ladder: that can take several transactions, so its
  // button has to be tapped again.
  fail(CLOSES, 1);
  if (kind === 'v3 ladder') isError(kind, await p.close());
  assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/, kind);
  assert.deepEqual([tracked().length, holding(ca)], [before.length - (kind.endsWith('ladder') ? 2 : 1), 100n * COIN], kind);
}
{
  // The second batch of a long ladder does not make it: it fails on the chain, or the node goes
  // quiet before it is sent. What the first batch paid out is sold all the same, and the ladder
  // stays on the books until all of it is closed.
  const positions = ethers.id('positions(uint256)').slice(0, 10);
  let quiet = false;
  bsc.push((method, q) => {
    if (quiet && method === 'eth_call' && q[0].data.startsWith(positions)) throw noAnswer();
  });
  for (const mined of [true, false]) {
    const ca = addToken({ held: 100n * COIN });
    const [before, p] = [tracked(), open('v3 ladder', ca, WBNB, 60n * COIN, 30)];
    let batch = 0;
    chain.fails = (call) => {
      if (call !== 'multicall') return false;
      quiet = ++batch === (mined ? 2 : 1);
      return batch === 2;
    };
    const r = await p.close();
    if (mined) isError('a ladder that closed halfway', r);
    assert.match(r.last, /TRANSACTION ERROR[^]*25 of 30 legs are closed, the rest are still yours and still tracked/);
    assert.doesNotMatch(r.last, /Nothing was closed/);
    assert.deepEqual([tracked().length - before.length, holding(ca), holding(WBNB)], [30, 100n * COIN, 0n]);
    fail([]);
    quiet = false;
    assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/);
    assert.deepEqual([tracked(), holding(ca)], [before, 100n * COIN]);
  }
}

// ── Whoever taps the button gets the same answer: a limit order, and Close All.
const checkLimits = (globalThis as any).__checkLimits as () => Promise<void>;
const fire = async (order: Parameters<typeof limits.add>[0]): Promise<string> => {
  limits.add(order);
  const n = sent.length;
  await checkLimits();
  assert.deepEqual(limits.all(), []);
  return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
};
{
  const entry = { kind: 'entry', chain: 'bsc', ca: V, symbol: 'VVV', poolRef: `v4:2500:BNB:50:${ethers.ZeroAddress}:`, poolLabel: 'VVV/BNB', rangePct: 30, amount: '0.05', unit: 'BNB', targetMcap: 2e6, dir: 'below' } as const;
  pctPresets.setShape('spot');
  const before = v4Ids();
  fail(['modifyLiquidities']);
  assert.match(await fire(entry), /LIMIT ORDER FAILED[^]*The transaction failed on-chain/);
  assert.deepEqual(v4Ids(), before);
  fail([]);
  assert.match(await fire(entry), /LIMIT ORDER FILLED/);
  assert.equal(v4Ids().length, before.length + 1);
}
{
  // Close All counts what closed. A ladder is one position there.
  v3Ids().forEach(store.remove);
  v4Ids().forEach(v4store.removeV4);
  const ca = addToken();
  const all = KINDS.map((kind) => open(kind, ca, WBNB, 40n * COIN));
  const open4 = (r: Reply) => [...r.last.matchAll(/Still open #(\d+): see its card above/g)].map((m) => m[1]);
  let failed = failures().length;
  fail(CLOSES);
  const none = await tap('closeall_confirm');
  assert.match(none.last, /CLOSE ALL PARTLY DONE[^]*Closed 0 of 4/);
  assert.deepEqual([open4(none), failures().length - failed], [all.map((p) => p.id), 7]); // each is tried twice, but the v3 ladder
  fail(['modifyLiquidities']);
  const half = await tap('closeall_confirm');
  assert.match(half.last, /CLOSE ALL PARTLY DONE[^]*Closed 2 of 4/);
  assert.deepEqual([open4(half), v3Ids(), v4Ids().length], [all.slice(2).map((p) => p.id), [], 3]);
  assert.equal(half.texts.filter((t) => t.includes('POSITION CLOSED')).length, 2);
  fail([]);
  assert.match((await tap('closeall_confirm')).last, /ALL POSITIONS CLOSED[^]*Closed 2 of 2/);
  assert.deepEqual([tracked(), holding(ca)], [[], 0n]);

  // One that is closing already is left alone, and is not counted until it is closed.
  for (const kind of ['v3', 'v4'] as const) {
    const p = open(kind, ca, WBNB, COIN);
    let during: Reply | undefined;
    bsc.push(async (method) => {
      if (method === 'eth_sendRawTransaction' && !during) during = await tap('closeall_confirm');
    });
    assert.match((await p.close()).texts.join('\n'), /POSITION CLOSED/);
    assert.match(during!.last, new RegExp(`Closed 0 of 1[^]*Still open #${p.id}`));
  }
  // One that was closed elsewhere counts.
  store.add({ tokenId: '77', chain: 'bsc', ca, fee: 2500, symbol: 'X', initialWethWei: '1', openedAt: 1, status: 'ACTIVE' });
  assert.match((await tap('closeall_confirm')).last, /ALL POSITIONS CLOSED[^]*Closed 1 of 1/);
}
{
  // A swap that fails goes on to the next route, and the money moves once.
  const card = await say(A);
  const [bnb, got] = [holding(BNB), holding(A)];
  fail(['swapAt'], 1);
  assert.match((await tap('qba:0.005', card.id)).texts.join('\n'), /ORDER FILLED/);
  const [paid, bought] = [bnb - holding(BNB), holding(A) - got];
  assert.ok(paid > COIN / 200n && paid < COIN / 190n && bought > COIN / 210n && bought <= COIN / 200n, `paid ${ethers.formatEther(paid)} for ${ethers.formatEther(bought)}`);
}
done('ok: a transaction that fails on the chain is reported as failed, and nothing is kept of it');
