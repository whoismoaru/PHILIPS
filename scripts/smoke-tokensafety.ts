/**
 * A token that cannot be sold must not be bought, whichever button is tapped.
 *
 * Three layers. What each source says is read correctly; what they say together adds up to a
 * verdict; and every way to buy the token or open an LP with it answers that verdict. Selling is
 * checked too: a refusal that also blocked the way out would be worse than none.
 */
import assert from 'node:assert/strict';
import { done, limitTap, say, start, tap, type Reply } from './fixtures/bot.js';
import { addToken, bscTokens, broadcast, jupiter, quotes, solQuotes, solSwaps, solTokens, type BscToken } from './fixtures/market.js';

await start();
const { securityOf } = await import('../src/gmgn.js');
const { getChain } = await import('../src/chains.js');
const { testSell } = await import('../src/sellTest.js');
const { screenToken, dangersOf } = await import('../src/screening.js');
const { judgeMint, mintRisk } = await import('../src/solana/mintSafety.js');

// ── GMGN writes its yes and no as words, and has sent booleans. An empty field is not a zero.
for (const yes of ['yes', 'Yes', true, 'true', 1, '1']) assert.equal(securityOf({ is_honeypot: yes }).honeypot, true, `${yes}`);
for (const no of ['no', false, 'false', 0, '0']) assert.equal(securityOf({ is_honeypot: no }).honeypot, false, `${no}`);
for (const unread of ['unknown', '', null, undefined]) assert.equal(securityOf({ is_honeypot: unread }).honeypot, null, `${unread}`);
assert.deepEqual(securityOf({ buy_tax: '0.05', sell_tax: '' }), { buyTaxPct: 5, sellTaxPct: null, honeypot: null, renounced: null, openSource: null, top10Pct: null });

// ── The test sell, on tokens that really move (or refuse to).
const cc = getChain('bsc');
const healthy = addToken();
const trap = addToken({ trap: true });
for (const ca of [healthy, addToken({ stable: true })]) {
  const { lossPct, ...r } = await testSell(ca, cc);
  assert.deepEqual(r, { status: 'ok', buyTaxPct: 0, sellTaxPct: 0 });
  assert.ok(lossPct !== null && lossPct < 1);
}
for (const ca of [trap, addToken({ trap: true, stable: true })]) assert.equal((await testSell(ca, cc)).status, 'blocked');
assert.equal((await testSell(addToken({ usd: 100 }), cc)).status, 'unknown', 'a sale into a $100 pool proves nothing');
{
  // Its v3 pool refuses a payment that arrives short, so the v2 pool answers for it.
  const r = await testSell(addToken({ tax: 4 }), cc);
  assert.deepEqual([r.status, r.buyTaxPct, r.sellTaxPct], ['ok', 4, 4]);
}
assert.equal((await testSell('0x00000000000000000000000000000000000000ff', cc)).status, 'unknown', 'no pool, so no answer');

// ── What the sources say together. One "no" is enough, and no source can cancel another's.
const dangers = async (t: Partial<BscToken>): Promise<string> => dangersOf(await screenToken(addToken(t), cc)).join(' | ');
assert.equal(await dangers({}), '');
assert.match(await dangers({ trap: true }), /can be bought but not sold back/);
assert.match(await dangers({ goplus: { is_honeypot: '1' } }), /honeypot by GoPlus/, 'a sale that works today does not clear a reported honeypot');
assert.match(await dangers({ goplus: { sell_tax: '0.99' } }), /Sell tax is 99%/);
assert.match(await dangers({ tax: 12 }), /Buy tax is 12%.*Sell tax is 12%/);
assert.equal(await dangers({ goplus: { buy_tax: '0.08', sell_tax: '0.1' } }), '', '10% is the line, and it is a warning');

// ── BSC: no button buys it or opens an LP with it.
const REFUSED = /Blocked: High-Risk Token/;
const refused = async (name: string, step: Promise<Reply>): Promise<void> => {
  const before = quotes.length + solQuotes.length;
  const r = await step;
  assert.match(r.last, REFUSED, `${name} did not refuse: ${r.last.slice(0, 120)} ${r.toasts}`);
  assert.equal(quotes.length + solQuotes.length, before, `${name} went as far as asking for a quote`);
};
const buys = (r: Reply): string[] => r.buttons.filter((b) => /^(qb|qs)[ap]:|^hp:|^sollp:|^ca:(buy|add):|^solbuy/.test(b));
bscTokens[trap].held = 10n ** 20n;
const card = await say(trap);
assert.match(card.last, /BLOCKED: HIGH RISK[\s\S]*not sold back/);
assert.deepEqual(buys(card), [], 'the card of a blocked token still offers a way in');
assert.ok(card.buttons.includes(`ca:sell:${trap}`), 'the way out is gone');
// The same buttons on a card drawn earlier, tapped now. Those without an address in them work on
// their own card only (smoke-onetap.ts), so the block behind them is what a limit order would meet.
for (const b of ['qba:0.05', 'qbp:50', 'hp:0']) await refused(b, limitTap(b));
for (const b of [`ca:buy:${trap}`, `ca:add:${trap}`, `x:bsc:${trap}`]) await refused(b, tap(b));
await refused('/buy', say(`/buy ${trap}`));
await refused('buy:go', limitTap('buy:go'));
await say(trap);
assert.doesNotMatch((await tap(`ca:sell:${trap}`)).last, REFUSED);
{
  const before = quotes.length;
  const r = await tap('sellpct:50');
  assert.ok(quotes.length > before && !r.texts.some((t) => REFUSED.test(t)), 'selling it is refused too');
}

const good = await say(healthy);
assert.doesNotMatch(good.last, /BLOCKED|CAUTION/);
assert.ok(buys(good).some((b) => b.startsWith('qba:')) && buys(good).some((b) => b.startsWith('hp:')));
assert.doesNotMatch((await tap(buys(good).find((b) => b.startsWith('hp:'))!)).last, REFUSED);

// ── Solana: what the mint account lets its creator do.
const WHO = 'Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS';
const judged = (extension: string, state: any = {}) => judgeMint({ decimals: 6, extensions: [{ extension, state }] });
const fee = (bps: number, who?: string) => ({ transferFeeConfigAuthority: who, olderTransferFee: { transferFeeBasisPoints: 0 }, newerTransferFee: { transferFeeBasisPoints: bps } });
const NOTHING = { danger: [], powers: [], caution: [] };
for (const [name, got, where] of [
  ['freeze authority', judgeMint({ decimals: 6, freezeAuthority: WHO }), 'powers'],
  ['mint authority', judgeMint({ decimals: 6, mintAuthority: WHO }), 'caution'],
  ['not transferable', judged('nonTransferable'), 'danger'],
  ['frozen from the start', judged('defaultAccountState', { accountState: 'frozen' }), 'danger'],
  ['permanent delegate', judged('permanentDelegate', { delegate: WHO }), 'powers'],
  ['transfer hook', judged('transferHook', { programId: WHO }), 'powers'],
  ['a hook that can still be added', judged('transferHook', { authority: WHO }), 'powers'],
  ['paused', judged('pausableConfig', { paused: true, authority: WHO }), 'danger'],
  ['can be paused', judged('pausableConfig', { paused: false, authority: WHO }), 'powers'],
  ['a fee above 10% that is still to come', judged('transferFeeConfig', fee(1100)), 'danger'],
  ['a fee the creator can raise', judged('transferFeeConfig', fee(0, WHO)), 'caution'],
  ['an extension nobody knows', judged('somethingNew'), 'caution'],
] as const) {
  assert.equal(got[where].length, 1, `${name} is not a ${where}`);
  assert.deepEqual({ ...got, [where]: [] }, NOTHING, `${name} counted twice`);
}
for (const [name, got] of [
  ['plain', judgeMint({ decimals: 6, mintAuthority: null, freezeAuthority: null })],
  ['metadata', judged('metadataPointer')],
  ['delegate given up', judged('permanentDelegate', { delegate: null })],
  ['hook given up', judged('transferHook', { authority: null, programId: null })],
  ['a small fixed fee', judged('transferFeeConfig', fee(500))],
] as const) assert.deepEqual(got, NOTHING, name);

const M = {
  creator: '91ryaCo5yGpYZM3bs6GUPs97VWJQj7RozBmqPULgpump',
  plain: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
  issuer: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB',
  unlisted: '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv',
  unread: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
};
const frozen = { freezeAuthority: WHO };
Object.assign(solTokens, {
  [M.creator]: { sym: 'CREATOR', mint: frozen },
  [M.plain]: { sym: 'PLAIN' },
  [M.issuer]: { sym: 'ISSUER', mint: frozen, verified: true },
  [M.unlisted]: { sym: 'UNLISTED', mint: frozen, verified: true },
  [M.unread]: { sym: 'UNREAD', unreadable: true },
});

const solCard = await say(M.creator);
assert.match(solCard.last, /BLOCKED: HIGH RISK[\s\S]*can freeze your tokens/);
assert.deepEqual(buys(solCard), []);
for (const b of [`qsa:100000000:${M.creator}`, `qsp:50:${M.creator}`]) await refused(b, tap(b));
await refused('sollp:0', limitTap('sollp:0'));
await tap(`solbuy:${M.creator}`);
await refused('solbuya', tap('solbuya:100000000'));
await tap(`solbuy:${M.creator}`);
await refused('a typed amount', say('0.2'));

// An issuer's token carries the same powers, and Jupiter's list is what tells the two apart.
const issuer = await say(M.issuer);
assert.match(issuer.last, /CAUTION[\s\S]*can freeze your tokens[\s\S]*Jupiter lists this token as verified/);
assert.ok(buys(issuer).length > 0);
// No list, no exception.
jupiter.listDown = true;
assert.match((await mintRisk(M.unlisted))!.danger.join(), /list of verified tokens could not be read/);
jupiter.listDown = false;
assert.deepEqual((await mintRisk(M.unlisted))!.danger, [], 'a failed read of the list was remembered as a "no"');

// A mint that cannot be read is not a safe one: the card says so and a buy waits.
assert.match((await say(M.unread)).last, /CAUTION[\s\S]*could not be read/);
for (const b of [`qsa:100000000:${M.unread}`, 'sollp:0']) assert.match((await tap(b)).last, /could not be read[\s\S]*Nothing was sent/, b);
assert.equal(solQuotes.length, 0);
solTokens[M.unread].unreadable = false;
assert.doesNotMatch((await tap('sollp:0')).last, /could not be read/);

const plain = await say(M.plain);
assert.doesNotMatch(plain.last, /BLOCKED|CAUTION/);
await tap(buys(plain).find((b) => b.startsWith('qsa:'))!);
assert.equal(solQuotes.length, 1, 'a clean token cannot be bought any more');

assert.deepEqual([broadcast.length, solSwaps.length], [0, 1], 'something was sent, or a refused buy got as far as a transaction');
done('ok: a token that cannot be sold is refused on every buy and LP button, and can still be sold');
