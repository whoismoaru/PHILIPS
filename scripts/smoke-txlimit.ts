/**
 * The per-transaction limit holds back what a buy or an LP spends, whichever button or typed amount
 * asked for it, on both chains. The limits here are the ones an install by philips.sh starts with.
 * Selling has no limit, which smoke-typedsell checks with the same ones.
 */
import assert from 'node:assert/strict';
import { bsc, done, say, start, tap, type Reply } from './fixtures/bot.js';
import { BNB, USDT, WBNB, addToken, chain, holding, receive, solOpens, solSwaps, solTokens } from './fixtures/market.js';

await start({ MAX_ETH_PER_TX: '0.05', MAX_STABLE_PER_TX: '250', MAX_SOL_PER_TX: '1' });
chain.mining = true;
const pctPresets = await import('../src/pctPresets.js');
const { parseCap } = await import('../src/core.js');
const COIN = 10n ** 18n;
const LAMPORTS = 1e9;
const S = '91ryaCo5yGpYZM3bs6GUPs97VWJQj7RozBmqPULgpump';
solTokens[S] = { sym: 'SSS' };
receive(USDT, 10_000n * COIN);
// Buttons on either side of each limit.
pctPresets.set('buyamt', [0.05, 0.06]);
pctPresets.set('addamt', [0.05, 0.06]);
pctPresets.set('buyamt.evms', [250, 251]);
pctPresets.set('addamt.evms', [250, 251]);
pctPresets.set('buyamt.sol', [1, 1.1]);
pctPresets.set('addamt.sol', [1, 1.1]);

/** Go through the buttons of a wizard, and give its last card. */
async function walk(first: string, ...buttons: string[]): Promise<Reply> {
  let r = await say(first);
  for (const b of buttons) r = await tap(b);
  return r;
}
/** What the wallet has paid so far: in BNB, wrapped or not, in USDT, and how often on Solana. */
const paid = (): number[] => {
  const coins = (n: bigint): number => Math.round(Number(n / 10n ** 14n) / 10) / 1000; // gas is less than that
  return [-coins(holding(BNB) + holding(WBNB)), -coins(holding(USDT)), solSwaps.length + solOpens.length];
};

type Way = [name: string, open: () => Promise<unknown>, over: () => Promise<Reply>, within: () => Promise<Reply>];
/** Above the limit nothing is paid, and the answer names the setting. At the limit, that much is. */
async function holds(what: string, unit: 0 | 1 | 2, limit: number, setting: RegExp, ways: Way[]): Promise<void> {
  for (const [name, open, over, within] of ways) {
    await open();
    const before = paid();
    const no = await over();
    assert.match(no.last, setting, `${what}, ${name}: ${no.last}`);
    assert.deepEqual(paid(), before, `${what}, ${name}: paid above the limit`);
    await open();
    await within();
    const spent = paid().map((n, i) => Math.round((n - before[i]) * 1000) / 1000);
    assert.deepEqual(spent, [0, 1, 2].map((i) => (i === unit ? limit : 0)), `${what}, ${name}: at the limit`);
  }
}

for (const [base, unit, limit, setting] of [
  ['BNB', 0, 0.05, /Above the 0\.05 BNB\/tx limit.*MAX_ETH_PER_TX/],
  ['USDT', 1, 250, /Above the 250 USDT\/tx limit.*MAX_STABLE_PER_TX/],
] as const) {
  const ca = addToken({ stable: base === 'USDT' });
  const over = base === 'USDT' ? 251 : 0.06;
  const buy = () => walk(`/buy ${ca}`, 'buy:go', `buybase:${base === 'USDT' ? 'usdt' : 'weth'}`);
  const lp = () => walk(ca, 'hp:0', 'rng:30');
  await holds(`a buy with ${base}`, unit, limit, setting, [
    ['typed', buy, () => say(`${over}`), () => say(`${limit}`)],
    ['by button', buy, () => tap(`buyamt:${over}`), () => tap(`buyamt:${limit}`)],
    ['a share of the balance', buy, () => tap('buypct:75'), () => tap(`buyamt:${limit}`)],
  ]);
  if (base === 'BNB')
    await holds('a quick buy', unit, limit, setting, [
      ['by button', () => say(ca), () => tap(`qba:${over}`), () => tap(`qba:${limit}`)],
      ['a share of the balance', () => say(ca), () => tap('qbp:25'), () => tap(`qba:${limit}`)],
    ]);
  await holds(`an LP with ${base}`, unit, limit, setting, [
    ['typed', lp, () => say(`${over}`), () => say(`${limit}`)],
    ['by button', lp, () => tap(`addamt:${over}`), () => tap(`addamt:${limit}`)],
    ['a limit entry', () => lp().then(() => tap('lim:new')), () => say(`500K ${over}`), () => say(`500K ${limit}`)],
  ]);

  // A share of the balance becomes the limit, and a refused amount leaves the step open for a lower one.
  for (const amount of [() => tap('amt:90'), () => say(`${over}`).then(() => say(`${limit}`))]) {
    await lp();
    const before = paid()[unit];
    await amount();
    assert.equal(Math.round((paid()[unit] - before) * 1000) / 1000, limit, `an LP with ${base}`);
  }
}
{
  // An LP is held to what the wallet has as well. When that cannot be read, the limit still stands.
  const ca = addToken({ stable: true });
  receive(USDT, 100n * COIN - holding(USDT));
  const typed = async (amount: string, why: RegExp): Promise<void> => {
    await walk(ca, 'hp:0', 'rng:30');
    const before = paid();
    assert.match((await say(amount)).last, why);
    assert.deepEqual(paid(), before, `${amount} USDT was paid out of 100`);
  };
  await typed('101', /above the 100 USDT limit/);
  bsc.push((method, p) => {
    if (method === 'eth_call' && p[0].to.toLowerCase() === USDT.toLowerCase()) throw new Error('rate limited');
  });
  await typed('251', /Above the 250 USDT\/tx limit/);
  bsc.pop();
}

const solSetting = /Above the 1 SOL\/tx limit.*MAX_SOL_PER_TX/;
const solBuy = () => walk(S, `solbuy:${S}`);
await holds('a Solana buy', 2, 1, solSetting, [
  ['typed', solBuy, () => say('1.1'), () => say('1')],
  ['by button', solBuy, () => tap(`solbuya:${1.1 * LAMPORTS}`), () => tap(`solbuya:${LAMPORTS}`)],
  ['a share of the balance', solBuy, () => tap('solamt:50'), () => say('1')],
  ['a quick button', () => say(S), () => tap(`qsa:${1.1 * LAMPORTS}:${S}`), () => tap(`qsa:${LAMPORTS}:${S}`)],
  ['a quick share', () => say(S), () => tap(`qsp:50:${S}`), () => tap(`qsa:${LAMPORTS}:${S}`)],
]);
for (const shape of ['spot', 'bidask'] as const) {
  pctPresets.setShape(shape);
  const lp = () => walk(S, 'sollp:0', 'sollpr:10', ...(shape === 'bidask' ? ['sollpl:8'] : []));
  await holds(`a Solana LP, ${shape}`, 2, 1, solSetting, [
    ['typed', lp, () => say('1.1'), () => say('1')],
    ['by button', lp, () => tap(`sollpa:${1.1 * LAMPORTS}`), () => tap(`sollpa:${LAMPORTS}`)],
    ['a share of the balance', lp, () => tap('sollpp:50'), () => say('1')],
    ['a limit entry', () => lp().then(() => tap('lim:new')), () => say('500K 1.1'), () => say('500K 1')],
  ]);
}

// /settings shows them, and .env decides: "off" takes a limit away, anything that is no number does not.
await say('/settings');
assert.match((await tap('presets:evm')).last, /0\.05 BNB or 250 USDT/);
await say('/settings');
assert.match((await tap('presets:sol')).last, /Tx limit.*: 1 SOL/);
for (const [line, max] of [['0.5', 0.5], ['off', Infinity], ['0', Infinity], ['', 1], ['1,5', 1], ['-2', 1]] as const) assert.equal(parseCap(line, 1), max, `"${line}"`);
assert.equal(parseCap(undefined, 1), Infinity, 'a bot set up before there was a SOL limit got one');
done('ok: a buy or an LP never spends more than the limit');
