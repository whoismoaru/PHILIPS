/**
 * On Solana, a transaction that landed is not called a failure, and one that may have landed is not
 * sent again.
 *
 * "It did not go through, so try again" makes the owner pay twice when it did go through. The whole
 * bot runs here against a Solana that makes blocks and a node whose answers get lost, come late or
 * run behind. What counts is what really landed, next to what the card says about it.
 */
import assert from 'node:assert/strict';
import { done, noAnswer, say, sent, solana, start, tap, telegram, web, type Reply } from './fixtures/bot.js';
import { relayQuotes, solPositions, solTokens } from './fixtures/market.js';
import { TOKEN_OUT, add, deed, ledger, mine } from './fixtures/ledger.js';
import { Keypair } from '@solana/web3.js';

// A second takes 20 ms here, and less while the bot only waits: each look at a status is four seconds more.
const FAST = 50;
const [timeout, interval, now, t0] = [globalThis.setTimeout, globalThis.setInterval, Date.now, Date.now()];
let [skipped, hurry] = [0, true];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
globalThis.setInterval = ((f: () => void, ms = 0, ...a: []) => interval(f, ms / FAST, ...a)) as typeof setInterval;
Date.now = () => t0 + skipped + (now() - t0) * FAST;
const pause = (s: number) => new Promise((over) => setTimeout(over, s * 1_000));
const STATUS = /^getSignatureStatuses$/;
solana.push((method) => void (hurry && STATUS.test(method) && (skipped += 4_000)));

await start();
const solStore = await import('../src/solana/store.js');
const { setShape } = await import('../src/pctPresets.js');
const me = (await import('../src/solana/walletStore.js')).address()!;
const address = (): string => Keypair.generate().publicKey.toBase58();
const MINT = address();
solTokens[MINT] = { sym: 'AAA' };
add(MINT, 1_000_000_000n);
setShape('spot');
web.push((url) => {
  if (!url.includes('/tokens/v1/solana/') || !url.includes(MINT)) return undefined;
  return [['SOL', 'So11111111111111111111111111111111111111112', '150'], ['AAA', MINT, '0.1']].map(([symbol, address, priceUsd]) => ({ chainId: 'solana', baseToken: { address, symbol }, quoteToken: { symbol: 'USDC' }, priceUsd, liquidity: { usd: 1e7 } }));
});

/** What each message says now, newest last. One that was taken down again says nothing. */
function cards(from: number): string[] {
  const now = new Map<number, string>();
  for (const { method, payload, id } of sent.slice(from)) {
    if (method === 'deleteMessage') now.delete(payload.message_id);
    else if (id !== undefined && payload.text) now.set(id, String(payload.text).replace(/<[^>]+>/g, ''));
  }
  return [...now.values()];
}
/** The card a step ends on, what landed, and how many transactions the node was handed, long after the step too. */
async function during(on: () => void, step: () => Promise<unknown>): Promise<{ card: string; landed: string[]; handed: number }> {
  const [from, landed, taken] = [sent.length, ledger.landed.length, ledger.taken.size];
  on();
  await step();
  await pause(5);
  skipped += 90_000;
  mine();
  ledger.heal();
  status = 200;
  return { card: cards(from).at(-1) ?? '', landed: ledger.landed.slice(landed), handed: ledger.taken.size - taken };
}

// ── What the node does with a transaction, and what the card has to make of it.
const LANDED = { says: /ORDER FILLED/, lands: 1 };
const NEVER = { says: /never landed \(\w+\), so it is safe to try again/, lands: 0 };
/** Landed or not, the card cannot tell, and says so. */
const UNKNOWN = { says: /cannot say whether it landed[^]*it may still land\. Check \/positions and \/portfolio before retrying/, lands: 1 };
type Fault = (method: string) => void;
const refuse = (when: RegExp, message: string, code?: number, times = Infinity): Fault => (method) => {
  if (when.test(method) && times-- > 0) throw Object.assign(new Error(message), { code });
};
const lose = (when: RegExp): Fault => (method) => {
  if (when.test(method)) throw noAnswer();
};
/** A fault that lets go after so many seconds. */
const passing = (s: number, fault: Fault): Fault => {
  const over = Date.now() + s * 1_000;
  return (method) => void (Date.now() < over && fault(method));
};
/** The HTTP status an error of the node comes with. */
let status = 200;
const { fetch } = globalThis;
globalThis.fetch = async (url, init) => {
  const answer = await fetch(url, init);
  const text = status === 200 ? '' : await answer.clone().text();
  return text.includes('"error"') ? new Response(text, { status }) : answer;
};
const SEND = /^sendTransaction$/;
const POOR = refuse(SEND, 'Transaction simulation failed: insufficient funds', -32002);
/** A fault that starts once the node has taken the transaction. */
const once = (fault: Fault): Fault => {
  const { size } = ledger.taken;
  return (method) => void (ledger.taken.size > size && fault(method));
};
const NO_HASH = 'Transaction simulation failed: Blockhash not found';
const TWICE = 'Transaction simulation failed: This transaction has already been processed';

const FAULTS: Array<[what: string, on: () => void, expect: { says: RegExp; lands: number }]> = [
  ['an honest node', () => {}, LANDED],
  ['it lands at the last moment', () => (ledger.fate = () => ({ after: 57_000 })), LANDED],
  ['the blocks are slow, so it lands after 70 seconds', () => ((ledger.blockMs = 500), (ledger.fate = () => ({ after: 70_000 }))), LANDED],
  ['no status for 100 seconds', () => (ledger.refuses = passing(100, refuse(STATUS, 'Too many requests'))), LANDED],
  ['the node takes it, and the answer is lost', () => (ledger.loses = passing(12, lose(SEND))), LANDED],
  ['its answer is lost, and the next simulation finds the money gone', () => ((ledger.loses = lose(SEND)), (ledger.refuses = once(POOR))), LANDED],
  ['the node that simulates has not seen the blockhash', () => (ledger.refuses = refuse(SEND, NO_HASH, -32002, 2)), LANDED],
  ['one node hands it to the next, which has it already', () => (ledger.loses = refuse(SEND, TWICE, -32002, 1)), LANDED],
  ['the node with the statuses is 100 blocks behind', () => ((ledger.behind = 100), (ledger.fate = () => ({ after: 40_000 }))), LANDED],
  ['it never lands', () => (ledger.fate = () => null), NEVER],
  ['it never lands, and the node with the statuses is behind', () => ((ledger.behind = 100), (ledger.fate = () => null)), NEVER],
  ['it lands and fails', () => (ledger.fate = () => ({ after: 1_000, err: { InstructionError: [2, { Custom: 6001 }] } })), { says: /the swap failed on-chain/, lands: 0 }],
  ['the simulation fails', () => (ledger.refuses = POOR), { says: /insufficient funds[^]*try again/, lands: 0 }],
  ['the simulation fails, and the provider makes it an HTTP error', () => ((status = 400), (ledger.refuses = POOR)), { says: /insufficient funds[^]*try again/, lands: 0 }],
  ['no status, ever', () => (ledger.refuses = refuse(STATUS, 'Too many requests')), UNKNOWN],
  ['no status and no block height either', () => (ledger.loses = lose(/^get(SignatureStatuses|EpochInfo)$/)), UNKNOWN],
  ['the statuses stop short of the last block it could be in', () => (ledger.behind = 100_000), UNKNOWN],
];
const buy = () => tap(`qsa:5000000:${MINT}`);
for (const [what, on, { says, lands }] of FAULTS) {
  await say(MINT);
  const { card, landed, handed } = await during(on, buy);
  assert.match(card, says, `${what}: ${card}`);
  assert.deepEqual(landed, Array(lands).fill('SOL to AAA'), what);
  assert.ok(handed <= 1, `${what}: ${handed} transactions for one tap`);
}

// ── A tap over 90 seconds is not a failure. The ones after it get their turn, and its card ends as it should.
{
  hurry = false;
  telegram.answer = () => pause(0.3); // its answers take a moment, and other timers go on
  await say(MINT);
  const from = sent.length;
  const { landed } = await during(() => (ledger.refuses = passing(110, refuse(STATUS, 'Too many requests'))), async () => {
    const t = Date.now();
    await buy();
    assert.ok(Date.now() - t < 100_000, 'the taps after it still wait');
    assert.match(cards(from).at(-1)!, /STILL WORKING[^]*Do not send it again/);
    assert.match((await say('/help')).last, /PHILIPS/i);
    while (Date.now() - t < 130_000) await pause(1);
  });
  hurry = true;
  telegram.answer = undefined;
  assert.deepEqual([landed, cards(from).filter((t) => /STILL WORKING|ERROR/.test(t))], [['SOL to AAA'], []]);
  assert.match(cards(from).join('\n'), LANDED.says);
}

// ── The same, whatever the money was on its way to. One transaction for each step, and no word of trying again.
const DEPOSIT = 'a deposit for the bridge';
web.push((url, init) => {
  if (!url.includes('api.relay.link/quote')) return undefined;
  const side = { amountFormatted: '1', amountUsd: '600', currency: { symbol: 'X' } };
  const ix = deed(DEPOSIT);
  const send = [{ instructions: [{ programId: ix.programId.toBase58(), keys: [], data: ix.data.toString('hex') }], addressLookupTableAddresses: [] }];
  return relayQuotes(url, init, () => ({ details: { currencyIn: side, currencyOut: side, totalImpact: { percent: '-0.2' } }, send }));
});
const walk = async (first: string, ...buttons: string[]): Promise<Reply> => {
  let r = await say(first);
  for (const b of buttons) r = await tap(b);
  return r;
};
const never = (what: string) => () => (ledger.fate = (w) => (w === what ? null : { after: 1_000 }));
/** Once so many have landed, the node does not say what became of anything. */
const silentAfter = (n: number) => () => {
  const from = ledger.landed.length;
  ledger.refuses = (method) => void (ledger.landed.length - from >= n && refuse(STATUS, 'Too many requests')(method));
};
const lp = (range: number) => () => walk(MINT, 'sollp:0', `sollpr:${range}`);
const PATHS: Array<[what: string, open: () => Promise<unknown>, step: string, lands: string[]]> = [
  ['a sale', () => walk('/swap', 'solsell:1'), 'solsellp:25', ['AAA to SOL']],
  ['a withdrawal', async () => (await say('/withdraw'), await say(address()), await tap('snds:0')), 'sndpct:25', ['a transfer']],
  ['a bridge', () => walk('/bridge', 'brs:bsc:out', 'brsa:bsc:out:weth'), 'brsp:25', [DEPOSIT]],
  ['an LP', lp(10), 'sollpp:30', ['an open']],
  ['a wide LP', lp(50), 'sollpp:30', ['a create', 'a deposit']],
];
for (const [what, open, step, lands] of PATHS) {
  await open();
  const quiet = await during(silentAfter(lands.length), () => tap(step));
  assert.match(quiet.card, UNKNOWN.says, `${what}: ${quiet.card}`);
  assert.deepEqual([quiet.landed, quiet.handed], [lands, lands.length], what);

  await open();
  const gone = await during(never(lands[0]), () => tap(step));
  assert.match(gone.card, NEVER.says, `${what}: ${gone.card}`);
  assert.deepEqual(gone.landed, [], what);

  await open();
  const fine = await during(() => {}, () => tap(step));
  assert.doesNotMatch(fine.card, /ERROR|…$/, what);
  assert.deepEqual([fine.landed, fine.handed], [lands, lands.length], what);
}

// ── A close, and the sale of what came out of it.
/** Open a position on the chain and in the records, and give the button that closes it. */
async function position(): Promise<string> {
  const position = address();
  solPositions.set(position, { owner: me, mint: MINT });
  solStore.record({ position, pool: MINT, mint: MINT, symbol: 'AAA', baseSymbol: 'SOL', entryBase: '1000000000', openedAt: Date.now() - 3_600_000, rangePct: 50, bins: 10, entryUsd: 150 });
  await say('/positions');
  return `solcl:${position.slice(0, 8)}`;
}
const left = (): bigint => ledger.tokens.get(MINT)!;
{
  const close = await position();
  const { card, landed } = await during(silentAfter(1), () => tap(close));
  assert.match(card, UNKNOWN.says, card);
  assert.deepEqual(landed, ['a close']);
}
{
  // The close is known, the sale is not: it is not sold a second time, not now and not later.
  const [close, held] = [await position(), left()];
  const { card, landed } = await during(silentAfter(2), () => tap(close));
  assert.match(card, /POSITION CLOSED[^]*token → SOL: the swap was sent, but the node cannot say whether it landed[^]*Check \/portfolio before you sell it again/, card);
  assert.doesNotMatch(card, /failed|retried|now in your wallet/);
  await pause(60);
  assert.deepEqual([landed, left()], [['a close', 'AAA to SOL'], held], 'more was sold than the position paid out');
}
{
  // A sale that never lands is tried again, there and then and in the background. The one that then
  // lands without a word is the last.
  const [close, held] = [await position(), left()];
  const { card, landed } = await during(never('AAA to SOL'), () => tap(close));
  assert.match(card, /The token swap failed\. It is retried in the background/);
  assert.deepEqual([landed, left()], [['a close'], held + TOKEN_OUT]);
  const from = sent.length;
  silentAfter(1)();
  await pause(90);
  assert.match(cards(from).at(-1)!, /sweep[^]*\$AAA: the swap was sent, but the node cannot say whether it landed[^]*it may still land/);
  assert.equal(left(), held, 'the leftover was sold more than once');
}

done('smoke-sollanded OK');
