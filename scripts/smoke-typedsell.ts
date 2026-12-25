/**
 * An amount typed or tapped on a BSC sell card sells that much, whichever way the card was opened.
 *
 * There are two ways: from the list of holdings, and from the card of the token itself. On the
 * second one every typed amount ended in an error, while its buttons worked. And with the limits an
 * install by philips.sh starts with, neither sold more than 0.05 of a token: its amount was held
 * against a limit in BNB.
 */
import assert from 'node:assert/strict';
import { done, say, sent, start, tap, type Reply } from './fixtures/bot.js';
import { WBNB, addToken, chain, count, holding, token } from './fixtures/market.js';

await start({ MAX_ETH_PER_TX: '0.05', MAX_STABLE_PER_TX: '250' });
chain.mining = true;
const { open: openLp } = await import('./fixtures/positions.js');
const COIN = 10n ** 18n;

const fromCard = async (ca: string): Promise<Reply> => {
  await say(ca);
  return tap(`ca:sell:${ca}`);
};
const fromList = async (ca: string): Promise<Reply> => {
  await say('/swap');
  const rows: Array<Array<{ text: string; callback_data: string }>> = sent.at(-1)!.payload.reply_markup.inline_keyboard;
  return tap(rows.flat().find((b) => b.text.includes(token(ca)!.sym))!.callback_data);
};
for (const [from, open] of [['the token card', fromCard], ['the list', fromList]] as const) {
  const ca = addToken({ held: 100n * COIN });
  openLp('v3', ca, WBNB, COIN); // the list has the tokens the bot knows
  // What cannot be sold is refused, and the card goes on waiting for a number.
  await open(ca);
  for (const [typed, answer] of [['101', /exceeds your balance \(100 /], ['0', /enter a valid amount/], ['many', /enter a valid amount/]] as const) {
    assert.match((await say(typed)).last, answer, `${typed} on ${from}`);
    assert.equal(holding(ca), 100n * COIN);
  }
  for (const [what, left] of [['25', 75], ['12.5', 62.5], ['sellamt:0.1', 62.4], ['sellpct:50', 31.2], ['all', 0]] as const) {
    if (what !== '25') await open(ca);
    const swaps = count('swapAt');
    assert.match((await (what.startsWith('sell') ? tap(what) : say(what))).texts.join('\n'), /ORDER FILLED/, `${what} on ${from}`);
    assert.deepEqual([Number(holding(ca) / 10n ** 15n) / 1000, count('swapAt') - swaps], [left, 1], `${what} on ${from}`);
  }
}
done('ok: every sell card sells the amount that was typed or tapped, whatever the limit for buying');
