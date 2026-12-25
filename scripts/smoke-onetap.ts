/**
 * A button works on the card that shows it, for what that card is about, and one tap is one
 * transaction.
 *
 * Telegram keeps every card tappable, hands a double tap over as two taps, and lets a Cancel arrive
 * while a quote is still being read. The whole bot runs here, against a BSC node that keeps books,
 * so what is counted is money that moved.
 */
import assert from 'node:assert/strict';
import { TelegramError } from 'telegraf';
import { ME, bsc, done, limitTap, noAnswer, say, sent, solana, start, tap, telegram, web, type Reply } from './fixtures/bot.js';
import { BNB, addToken, chain, count, holding, mine, solOpens, solSwaps, solTokens } from './fixtures/market.js';

await start();
chain.mining = true;
const { bot } = await import('../src/core.js');
const { setShape } = await import('../src/pctPresets.js');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const COIN = 10n ** 18n;
const A = addToken({ sym: 'AAA', held: 100n * COIN });
const B = addToken({ sym: 'BBB', held: 100n * COIN });
const S = '91ryaCo5yGpYZM3bs6GUPs97VWJQj7RozBmqPULgpump';
const T = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
Object.assign(solTokens, { [S]: { sym: 'SSS' }, [T]: { sym: 'TTT' } });

const swaps = () => count('swapAt');
const opens = () => count('mint');
const bridges = { n: 0 };
web.push((url, init) => {
  if (!url.includes('api.relay.link') || !String(init?.body).includes('11111111111111111111111111111111')) return undefined;
  bridges.n++;
  return new Response('no route', { status: 400 }); // counted, and that is as far as it goes
});
/** Everything that has gone out so far, on both chains. */
const out = () => [chain.mined.length, solSwaps.length, solOpens.length, bridges.n];

/** Go through the buttons of a wizard, and give its last card. */
const walk = async (first: string, ...buttons: string[]): Promise<Reply> => {
  let r = await say(first);
  for (const b of buttons) r = await tap(b);
  return r;
};
const buyCard = () => walk(`/buy ${A}`, 'buy:go', 'buybase:weth');
const sellCard = () => walk(A, `ca:sell:${A}`);
const lpCard = () => walk(A, 'hp:0', 'rng:30');
const solBuyCard = () => walk(S, `solbuy:${S}`);
const solLpCard = () => walk(S, 'sollp:0', 'sollpr:10');
const solSellCard = () => walk('/swap', 'solsell:0');
const sendCard = async () => {
  await say('/withdraw');
  await say('0x00000000000000000000000000000000000000AA');
  return tap('snd:bsc:native');
};
const bridgeCard = (dir: string) => () => walk('/bridge', `brs:bsc:${dir}`, `brsa:bsc:${dir}:weth`);
const bridged = () => bridges.n;

// ── A card that is no longer the open one answers so, and does nothing.
const EXPIRED = /^Expired\./;
const MOVED_ON = /^Already done/;
async function dead(name: string, step: Promise<Reply>, why = EXPIRED): Promise<void> {
  const before = out();
  const r = await step;
  assert.match(r.toasts.join(), why, `${name}: ${r.last.slice(0, 200)}`);
  assert.deepEqual([r.texts, out()], [[], before], `${name} still did something`);
}
{
  const older = await say(A);
  const newer = await say(B);
  for (const b of ['qba:0.005', 'qbp:25', 'hp:0']) await dead(`${b} on the card of the token before`, tap(b, older.id));

  // The LP steps say what they are about, all the way to the amount.
  const range = await tap('hp:0', newer.id);
  assert.match(range.last, /\$BBB\/\$WBNB \(v3, fee 0\.25%\)/);
  const amount = await tap('rng:30');
  assert.match(amount.last, /\$BBB\/\$WBNB \(v3, fee 0\.25%\) \| -30%/);
  await dead('a range tapped when its card already asks for the amount', tap('rng:30', amount.id), MOVED_ON);

  // Another token's wizard on top: the first one is over, its card and its typed amount.
  await say(A);
  await tap('hp:0');
  await dead('the amount step of the token before', tap('amt:30', amount.id));
  const other = await tap('rng:50');
  assert.match(other.last, /\$AAA\/\$WBNB/);
  await tap('cancel', other.id);
  await dead('an amount after Cancel', tap('amt:30', other.id), /^(Expired|Already done)/);
  await dead('a card from before a restart', tap('amt:30', 1));

  // A buy and an LP cannot both wait for a number: the one opened last gets it.
  await say(A);
  await tap('hp:0');
  const lp = await tap('rng:30');
  await say(`/buy ${B}`);
  await tap('buy:go');
  await tap('buybase:weth');
  await dead('the LP step under an open buy', tap('amt:30', lp.id));
  const held = holding(B);
  await say('0.01');
  assert.deepEqual([holding(B) - held, opens()], [COIN / 100n, 0], 'the typed amount went to the wrong wizard');
}
{
  const older = await say(S);
  await say(T);
  await dead('a pool of the Solana token before', tap('sollp:0', older.id));
  const first = await tap(`solbuy:${S}`);
  await tap(`solbuy:${T}`);
  await dead('a share of the Solana token before', tap('solamt:50', first.id));
  await say(S);
  const range = await tap('sollp:0');
  await say(T);
  await tap('sollp:0');
  await dead('a Solana range of the token before', tap('sollpr:10', range.id));
}
// What Telegram shows decides. A refused edit leaves the old card, so its buttons go on working;
// after a lost answer nobody knows, and then no button is safe.
for (const [error, works] of [
  [new TelegramError({ error_code: 400, description: "Bad Request: message can't be edited" }), true],
  [new Error('socket hang up'), false],
] as const) {
  await say(A);
  await tap('hp:0');
  telegram.fail = (method) => {
    if (method === 'editMessageText') throw error;
  };
  await tap('rng:30').catch(() => {});
  telegram.fail = undefined;
  if (works) assert.match((await tap('rng:30')).last, /Deposit Amount/, 'a card whose edit was refused went dead');
  else await dead('a card nobody knows the state of', tap('rng:30'));
}
{
  // A refresh that finds nothing new changes no message, but the card belongs to the new reading.
  const card = await say(A);
  telegram.fail = (method, payload) => {
    if (method === 'editMessageText' && /TOKEN STATISTICS/.test(payload.text)) throw new TelegramError({ error_code: 400, description: 'Bad Request: message is not modified' });
  };
  await tap(card.buttons.find((b) => b.startsWith('ca:refresh:'))!, card.id);
  telegram.fail = undefined;
  assert.match((await tap('hp:0', card.id)).last, /Set Price Range/, 'the card went dead after a refresh');
}
{
  // Removing half a position twice would take half of what the first tap left.
  const { message_id } = await bot.telegram.sendMessage(ME, 'x', { reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: 'rmok:7:50' }]] } });
  await bot.telegram.editMessageText(ME, message_id, undefined, 'removing');
  await dead('a second tap on Remove', tap('rmok:7:50', message_id), MOVED_ON);
}
{
  // An older list of what can be sold: its numbers now count in the newer one.
  const older = await say('/swap');
  await say('/swap');
  await dead('an older list of Solana tokens', tap('solsell:0', older.id));
}

// ── The next number typed is for whatever asked for one last.
{
  // A Solana token card keeps its Buy button, so it can open under an EVM card that is still good.
  const older = await say(S);
  await say(A);
  await tap(`solbuy:${S}`, older.id);
  await tap('hp:0');
  await tap('rng:30');
  const before = [solSwaps.length, opens()];
  await say('0.05');
  assert.deepEqual([solSwaps.length - before[0], opens() - before[1]], [0, 1], 'an amount typed for an LP went to the buy opened before it');
}
{
  // A setting asks for a number too.
  await solBuyCard();
  const before = out();
  await tap('pctedit:legs');
  await say('0.1');
  assert.deepEqual(out(), before, 'a number typed for a setting bought a token');
  await walk('/swap', 'sellpick:0');
  const sold = swaps();
  await say('1');
  assert.equal(swaps(), sold + 1, 'an amount typed on a sell card went to a setting');
}
{
  // And so does the take profit of a position: the one opened just now.
  const { id } = await say(A);
  assert.match((await tap(`tp:v3:${1000 + opens()}`)).last, /TAKE PROFIT/);
  await tap('hp:0', id);
  await tap('rng:30');
  const opened = opens();
  await say('0.05');
  assert.equal(opens(), opened + 1, 'an amount typed for an LP went to a take profit');
}
{
  // The limit button is for the LP on its own card.
  const lp = await lpCard();
  assert.match((await tap('lim:new', lp.id)).last, /LIMIT/);
  await walk(B, 'hp:0', 'rng:30');
  await dead('the limit button of the token before', tap('lim:new', lp.id));
}
{
  // Back takes the question away.
  const { id } = await lpCard();
  await tap('back:range', id);
  assert.match((await say('0.05')).last, /UNKNOWN/);
}
// A limit order works through the same steps without a card.
await say(A);
assert.match((await limitTap('hp:0')).last, /Set Price Range/);
assert.match((await limitTap('rng:30')).last, /Deposit Amount/);
await tap('cancel');

// ── One tap, one transaction: a double tap in one batch of updates, and one after the other.
/** The newest message since `from` still says that something is going on. */
const waiting = (from: number): boolean => {
  const texts = new Map(sent.slice(from).filter((s) => s.id && s.payload.text).map((s) => [s.id!, String(s.payload.text)]));
  return /^(<i>)?… /.test(texts.get(Math.max(...texts.keys())) ?? '');
};
/** `open` leads to the card, `step` is the tap or the typed amount that spends. */
async function once(name: string, went: () => number, open: () => Promise<Reply>, step: string | { type: string }): Promise<void> {
  for (const together of [true, false]) {
    const { id } = await open();
    const [before, from] = [went(), sent.length];
    const go = () => (typeof step === 'string' ? tap(step, id) : say(step.type));
    if (together) await Promise.all([go(), go()]);
    else await go().then(go);
    assert.ok(!waiting(from), `${name}: a progress line stays on screen`);
    assert.equal(went() - before, 1, `${name}: sent ${went() - before} times by a double tap ${together ? 'in one batch' : 'one after the other'}`);
  }
}
await once('a buy', swaps, buyCard, 'buyamt:0.005');
await once('a typed buy', swaps, buyCard, { type: '0.005' });
await once('a quick buy', swaps, () => say(A), 'qba:0.005');
await once('a sell', swaps, sellCard, 'sellpct:25');
await once('an LP', opens, lpCard, 'addamt:0.05');
await once('a typed LP', opens, lpCard, { type: '0.05' });
await once('a withdrawal', () => count(''), sendCard, 'sndpct:25');
await once('a Solana buy', () => solSwaps.length, solBuyCard, 'solamt:25');
await once('a typed Solana buy', () => solSwaps.length, solBuyCard, { type: '0.1' });
await once('a Solana quick buy', () => solSwaps.length, () => say(S), `qsa:5000000:${S}`);
await once('a Solana LP', () => solOpens.length, solLpCard, 'sollpp:30');
await once('a Solana sell', () => solSwaps.length, solSellCard, 'solsellp:25');
await once('a bridge from BSC', bridged, bridgeCard('in'), 'brsp:25');
await once('a bridge from Solana', bridged, bridgeCard('out'), 'brsp:25');

// The quick buttons stay up to buy again, so there a tap counts once it is clearly another one.
{
  const card = await say(A);
  const before = swaps();
  await tap('qba:0.005', card.id);
  assert.match((await tap('qba:0.005', card.id)).toasts.join(), /double tap/);
  await tap('qba:0.01', card.id);
  await sleep(3_100);
  await tap('qba:0.005', card.id);
  assert.equal(swaps() - before, 3, 'a second buy that was meant did not go through');
}

// ── What is tapped while the bot is still reading counts.
/** Do `then` when the bot asks for something that matches, before it gets the answer. */
let hold: { when: RegExp; then: () => Promise<unknown> } | undefined;
const held = async (asked: string): Promise<undefined> => {
  if (!hold?.when.test(asked)) return;
  const { then } = hold;
  hold = undefined;
  await then();
};
web.push((url) => held(url));
bsc.push((method, p) => held(`${method} ${p[0]?.data ?? ''}`));
solana.push((method) => held(method));
const SLOT0 = /^eth_call 0x3850c7bd/;
for (const [name, open, spend, when] of [
  ['a buy', buyCard, 'buyamt:0.005', /li\.quest/],
  ['a sell', sellCard, 'sellpct:25', /li\.quest/],
  ['an LP', lpCard, 'addamt:0.05', SLOT0],
  ['a withdrawal', () => sendCard().finally(() => sleep(300)), 'sndpct:25', /^eth_getBalance/], // ethers remembers a balance for a moment
  ['a Solana buy', solBuyCard, 'solamt:25', /swap\/v1\/quote/],
  ['a Solana LP', solLpCard, 'sollpp:30', /^getBalance/],
  ['a bridge', bridgeCard('out'), 'brsp:25', /^getBalance/],
] as const) {
  // Another token pasted and its wizard opened ends this one just as Cancel does.
  for (const [what, end] of [
    ['Cancel', () => tap('cancel')],
    ['another wizard', async () => tap('hp:0', (await say(B)).id)],
  ] as const) {
    const { id } = await open();
    const [before, from] = [out(), sent.length];
    hold = { when, then: end };
    await tap(spend, id);
    assert.equal(hold, undefined, `${name}: the bot never asked for ${when}`);
    assert.deepEqual(out(), before, `${name} went out after ${what}`);
    assert.ok(!waiting(from), `${name}: a progress line stays on screen after ${what}`);
  }
}
{
  // Back from an LP that is being planned: that amount is off, and the wizard goes on.
  const { id } = await lpCard();
  const before = opens();
  hold = { when: SLOT0, then: () => tap('back:range', id) };
  await tap('addamt:0.05', id);
  assert.equal(opens(), before, 'an LP opened after Back');
  assert.match((await tap('rng:50', id)).last, /-50%/);
  await tap('addamt:0.05', id);
  assert.equal(opens(), before + 1);
}
{
  // The same from a ladder, where Back leads to the number of legs and leaves the range as it is.
  setShape('bidask');
  const { id } = await walk(A, 'hp:0', 'rng:30', 'leg:5');
  const before = out();
  hold = { when: SLOT0, then: () => tap('back:legs', id) };
  await tap('addamt:0.05', id);
  assert.deepEqual(out(), before, 'a ladder went out after Back');
  setShape('spot');
}
{
  // Two amounts in one batch: the first one counts, and the second says nothing.
  const { id } = await lpCard();
  const [before, from, bnb] = [opens(), sent.length, holding(BNB)];
  await Promise.all([tap('addamt:0.05', id), tap('addamt:0.1', id)]);
  assert.equal(opens(), before + 1);
  assert.ok(bnb - holding(BNB) < (COIN * 6n) / 100n, `opened with ${bnb - holding(BNB)}`);
  assert.ok(!sent.slice(from).some((s) => /CANCELLED/.test(s.payload.text)), 'the second amount wrote a card of its own');
}
{
  // A plan that failed sent nothing, so the amount can be given again.
  const { id } = await lpCard();
  const down = { on: true };
  bsc.push((method, p) => {
    if (down.on && SLOT0.test(`${method} ${p[0]?.data ?? ''}`)) throw new Error('rate limited');
  });
  assert.match((await tap('addamt:0.05', id)).last, /TRANSACTION ERROR/);
  down.on = false;
  const before = opens();
  await tap('addamt:0.05', id);
  assert.equal(opens(), before + 1, 'one failed read closed the wizard');
}
{
  // The node took the LP and its answer got lost. That is an open position, not a failure.
  const { id } = await lpCard();
  const before = opens();
  const lost = { on: true };
  bsc.push((method, p) => {
    if (!lost.on || method !== 'eth_sendRawTransaction' || count('deposit') === wraps) return;
    mine(p[0]);
    throw noAnswer();
  });
  const wraps = count('deposit');
  assert.match((await tap('addamt:0.05', id)).last, /POSITION OPENED/);
  lost.on = false;
  assert.equal(opens(), before + 1);
}
{
  // Two different buys at once: the second is turned down in words, not dropped.
  const card = await say(A);
  const before = swaps();
  let second: Reply | undefined;
  hold = { when: /^eth_sendRawTransaction/, then: async () => void (second = await tap('qba:0.01', card.id)) };
  await tap('qba:0.005', card.id);
  assert.match(second!.last, /Another swap is still running/);
  assert.equal(swaps(), before + 1);
}
{
  // A quick buy that failed leaves nothing behind that would take the next number typed.
  const card = await say(A);
  const before = out();
  web.push((url) => (/li\.quest|relay\.link/.test(url) ? {} : undefined));
  const gone = { on: true };
  bsc.push((method, p) => {
    if (gone.on && method === 'eth_call' && String(p[0].data).startsWith('0xd06ca61f')) throw new Error('execution reverted'); // no v2 quote either
  });
  assert.match((await tap('qba:0.005', card.id)).last, /No route/);
  gone.on = false;
  web.pop();
  assert.match((await say('0.01')).last, /UNKNOWN/);
  assert.deepEqual(out(), before);
}

assert.ok(holding(BNB) > 0n);
done('ok: old cards are dead, and a double tap or a late Cancel never sends twice');
