/**
 * A token that REFUSES to be transferred out of the pool must not trap the base side.
 *
 * Measured on Robinhood, 15 Sep 2026: STANDARD (0x88ad8Ddf…) lets a 0-wei transfer through
 * and reverts on any real amount. Closing takes BOTH sides at once, so it reverted with
 * WrappedError(token, transfer, …) and $350 of USDG sat behind a few cents of untransferable
 * dust. The way out gives the token side up and takes the base. When that side is worth crumbs
 * the bot does it by itself. Anything more is the owner's money, and only the owner gives it up.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { bsc, done, sent, start, tap } from './fixtures/bot.js';
import { BNB, USDT, WBNB, addToken, broadcast, chain, holding } from './fixtures/market.js';

// The bot gives a chain seconds to catch up. Here a second takes 50 ms.
const FAST = 20;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const v4store = await import('../src/v4store.js');
const limits = await import('../src/limits.js');
const { leftovers } = await import('../src/cashOut.js');
const { open } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;

/** A token that will not leave the pool. The fees it earned are what its side is worth in there: this many thousandths. */
const stuck = (thousandths: number, stable = false): string => addToken({ sym: 'R&D', stable, stuck: true, v4: { earned: BigInt(thousandths) << 128n } });
const isOpen = (id: string): boolean => !!v4store.getV4(id);

// ── Worth more than crumbs: nothing is sent, and the owner is asked.
for (const kind of ['v4', 'v4 ladder'] as const)
  for (const base of [WBNB, USDT]) {
    const [what, legs, coin] = [`${kind} against ${base === USDT ? 'USDT' : 'BNB'}`, kind === 'v4' ? 1 : 2, base === USDT ? USDT : BNB];
    const ca = stuck(base === USDT ? 2_000 : 2, base === USDT);
    const p = open(kind, ca, base, 40n * COIN);
    const [bnb, txs] = [holding(coin), broadcast.length];

    const asked = await p.close();
    assert.match(asked.last, /TOKEN CANNOT BE MOVED[^]*\$R&amp;D refuses to be transferred[^]*Nothing was sent and the position is still open/, what);
    // Every leg has the fees, and 0.0002 of the token besides.
    const worth = Number(/it is worth ([\d,]+) (?:BNB|USDT)/.exec(asked.last)?.[1].replace(',', '.'));
    assert.ok(Math.abs(worth - legs * (base === USDT ? 2.0002 : 0.0022)) < 0.0001, `${what}: ${asked.last}`);
    assert.doesNotMatch(asked.texts.join('\n'), /POSITION CLOSED/, what);
    assert.deepEqual(asked.buttons, [`closev4go:${p.id}:drop`, 'dismiss'], what);
    assert.deepEqual([isOpen(p.id), broadcast.length], [true, txs], `${what}: something was sent without asking`);

    const given = await tap(`closev4go:${p.id}:drop`);
    assert.match(given.texts.join('\n'), /POSITION CLOSED[^]*Gave up the R&amp;D side: the token refuses to be transferred/, what);
    assert.doesNotMatch(given.texts.join('\n'), /could not be sold|not sold/, what);
    const got = Number(ethers.formatEther(holding(coin) - bnb));
    assert.ok(Math.abs(got - legs / 10) < 0.001, `${what}: ${got} came back instead of the whole base side`);
    assert.deepEqual([isOpen(p.id), holding(ca), leftovers()], [false, 0n, []], what);
  }

// ── Crumbs are given up without a question, and the card says so.
for (const [thousandths, base] of [[1, WBNB], [900, USDT]] as const) {
  const p = open('v4', stuck(thousandths, base === USDT), base, COIN);
  const text = (await p.close()).texts.join('\n');
  assert.match(text, /POSITION CLOSED[^]*Gave up the R&amp;D side/, `${thousandths} against ${base}`);
  assert.ok(!isOpen(p.id));
}

// ── The base is never given up, and a failure that is about something else gives up nothing.
const WRITE = ethers.id('modifyLiquidities(bytes,uint256)').slice(0, 10);
const coder = ethers.AbiCoder.defaultAbiCoder();
/** The steps of each close the bot tried on the node. */
let tried: string[] = [];
let answer: ((steps: string) => void) | undefined;
bsc.push((method, p) => {
  if (method !== 'eth_call' || !p[0].data?.startsWith(WRITE)) return undefined;
  const [steps] = coder.decode(['bytes', 'bytes[]'], coder.decode(['bytes', 'uint256'], `0x${p[0].data.slice(10)}`)[0]);
  tried.push(steps);
  return answer?.(steps);
});
const reverts = (data: string) => () => {
  throw Object.assign(new Error('execution reverted'), { code: 3, data });
};
const blocked = (token: string): string => ethers.concat(['0x90bfb865', coder.encode(['address', 'bytes4', 'bytes', 'bytes'], [token, '0xa9059cbb', '0x', '0x'])]);
for (const [what, data, ways] of [
  ['the other way does not work either', blocked(USDT), ['0x0311', '0x03130e']],
  ['a price that moved', ethers.concat(['0x12816f22', coder.encode(['uint256', 'uint256'], [2n, 1n])]), ['0x0311']],
  ['no reason at all', '0x', ['0x0311']],
] as const) {
  const p = open('v4', stuck(1), WBNB, COIN);
  const txs = broadcast.length;
  tried = [];
  answer = reverts(data);
  const r = await p.close();
  answer = undefined;
  assert.match(r.last, /TRANSACTION ERROR/, what);
  assert.deepEqual([[...new Set(tried)], isOpen(p.id), broadcast.length], [ways, true, txs], what);
}
{
  // What the token side is worth cannot be read: that is no reason to call it crumbs.
  const read = ethers.id('extsload(bytes32[])').slice(0, 10);
  let blind = false;
  answer = (steps) => void (blind = steps === '0x03130e');
  bsc.push((method, p) => {
    if (blind && method === 'eth_call' && p[0].data.startsWith(read)) throw new Error('not now');
  });
  const p = open('v4', stuck(1), WBNB, COIN);
  const r = await p.close();
  [answer, blind] = [undefined, false];
  assert.match(r.last, /TOKEN CANNOT BE MOVED[^]*What it is worth could not be read/);
  assert.ok(isOpen(p.id));
}

// ── Nobody else gives it up for the owner: not a take profit, and not Close All.
{
  const ca = stuck(2);
  const p = open('v4', ca, WBNB, COIN);
  const texts = async (run: () => Promise<unknown>): Promise<string> => {
    const n = sent.length;
    await run();
    return sent.slice(n).map((s) => String(s.payload.text ?? '').replace(/<[^>]+>/g, '')).join('\n');
  };
  for (const { tokenId } of v4store.allV4()) if (tokenId !== p.id) v4store.removeV4(tokenId);
  limits.add({ kind: 'tp', chain: 'bsc', ca, symbol: 'T', posRef: `v4:${p.id}`, targetMcap: 1 });
  const fired = await texts((globalThis as any).__checkLimits);
  assert.match(fired, /TOKEN CANNOT BE MOVED[^]*LIMIT ORDER FAILED[^]*TOKEN CANNOT BE MOVED/);
  assert.match(await texts(() => tap('closeall_confirm')), /Closed 0 of 1/);
  assert.ok(isOpen(p.id));
  assert.match((await tap(`closev4go:${p.id}:drop`)).texts.join('\n'), /POSITION CLOSED/);
}

done('ok: a token that will not leave its pool never traps the base, and only crumbs of it are given up without asking');
