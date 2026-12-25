/**
 * /bridge: what it asks of Relay, what it sends for the answer, and what it says about the money.
 *
 * Relay quotes at /quote/v3, for whoever brings an API key, and says at /intents/status/v3 how a
 * request ended. The whole bot runs here against a Relay held to its documentation, a BSC node that
 * keeps books, and a Solana node that takes the deposit and shows what was signed.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { done, noAnswer, say, sent, solana, start, tap, web, type Reply } from './fixtures/bot.js';
import { BNB, RELAY, USDT, addToken, chain, count, holding, receive, relayQuotes, swapAt } from './fixtures/market.js';
// After the fixtures: it keeps the fetch it finds as it loads.
import { VersionedTransaction } from '@solana/web3.js';

// Relay is asked every three seconds, for a minute and a half. Here a second takes 20 ms.
const FAST = 50;
const [timeout, now, t0] = [globalThis.setTimeout, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
Date.now = () => t0 + (now() - t0) * FAST;

await start();
chain.mining = true;
const { config } = await import('../src/config.js');
const { CHAINS } = await import('../src/chains.js');
const { encodeBase58 } = await import('../src/solana/addr.js');
const ME_SOL = (await import('../src/solana/walletStore.js')).address()!;
const ME_BSC = CHAINS.bsc!.wallet.address;
const COIN = 10n ** 18n;
receive(USDT, 1_000n * COIN);

const SOL = '11111111111111111111111111111111';
const [BSC_ID, SOL_ID] = [56, 792703809];
const VAULT = `0x${'77'.repeat(20)}`;
const [PROGRAM, TABLE] = ['91ryaCo5yGpYZM3bs6GUPs97VWJQj7RozBmqPULgpump', '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'];

/** Relay's side of a bridge. What a test puts in `quote` goes over the plain one; `status` is what it says each time it is asked, the last one from then on. */
const relay = { quote: {} as Record<string, unknown>, status: ['success'] as Array<string | null>, orders: [] as any[], asked: [] as string[] };
web.push((url, init) => {
  if (!url.includes('relay.link')) return undefined;
  if (url.includes('/intents/')) {
    relay.asked.push(url);
    const status = relay.status.length > 1 ? relay.status.shift() : relay.status[0];
    if (!status) throw noAnswer();
    return { status };
  }
  if (!String(init.body).includes(String(SOL_ID))) return undefined; // a swap inside BSC: the market answers
  return relayQuotes(url, init, (order) => {
    relay.orders.push(order);
    const side = (symbol: string) => ({ amountFormatted: '1', amountUsd: '600', currency: { symbol } });
    const erc20 = order.originCurrency.toLowerCase() === USDT.toLowerCase();
    const approve = { to: USDT, data: new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [VAULT, order.amount]), value: '0' };
    const deposit =
      order.originChainId === SOL_ID
        ? { instructions: [{ programId: PROGRAM, keys: [{ pubkey: ME_SOL, isSigner: true, isWritable: true }], data: 'd00dfeed' }], addressLookupTableAddresses: [TABLE] }
        : { to: VAULT, data: '0x', value: erc20 ? '0' : order.amount };
    return { details: { currencyIn: side('IN'), currencyOut: side('OUT'), totalImpact: { usd: '-1.2', percent: '-0.2' } }, send: erc20 ? [approve, deposit] : [deposit], ...relay.quote };
  });
});

/** The deposits the Solana node took, by signature, and the lookup tables it was asked for. */
const deposits = new Map<string, VersionedTransaction>();
const tables: string[] = [];
let block = 0;
solana.push((method, p) => {
  if (method === 'getLatestBlockhash') return { context: { slot: 1 }, value: { blockhash: encodeBase58(new Uint8Array(32).fill(++block)), lastValidBlockHeight: 1 } };
  if (method === 'getBlockHeight') return 2; // the wait is over at once, so the bot looks the signature up
  if (method === 'getRecentPrioritizationFees') return [];
  if (method === 'getAccountInfo' && p[0] === TABLE) return tables.push(p[0]), { context: { slot: 1 }, value: null };
  if (method === 'getSignatureStatuses') return { context: { slot: 1 }, value: p[0].map((s: string) => (deposits.has(s) ? { slot: 1, confirmations: null, err: null, confirmationStatus: 'finalized' } : null)) };
  if (method !== 'sendTransaction') return undefined;
  const tx = VersionedTransaction.deserialize(Buffer.from(p[0], 'base64'));
  const signature = encodeBase58(tx.signatures[0]);
  deposits.set(signature, tx);
  return signature;
});

/** Everything that left the wallets. */
const left = () => [chain.mined.length, deposits.size];
/** Go through /bridge up to the amount, a quarter of the balance. */
const bridge = async (dir: 'in' | 'out', kind: 'weth' | 'usdt'): Promise<Reply> => {
  relay.orders.length = relay.asked.length = 0;
  await say('/bridge');
  await tap(`brs:bsc:${dir}`);
  await tap(`brsa:bsc:${dir}:${kind}`);
  return tap('brsp:25');
};
/** What the bridge's card says once Relay has been asked `n` times, and that it is not asked again. */
const after = async (n: number, r: Reply): Promise<string> => {
  const pause = (ms: number) => new Promise((over) => setTimeout(over, ms));
  for (let s = 0; relay.asked.length < n && s < 120; s++) await pause(1_000);
  await pause(7_000);
  assert.equal(relay.asked.length, n);
  assert.doesNotMatch(sent.map((s) => String(s.payload.text)).join(), /timed out/);
  return String(sent.filter((s) => s.id === r.id).at(-1)!.payload.text).replace(/<[^>]+>/g, '');
};
/** The money has left, and nobody knows yet whether it arrived. */
const SENT = /BRIDGE SENT[^]*Receiving \+1[^]*Arrival not confirmed yet/;
const FILLED = /BRIDGE FILLED[^]*Received \+1/;

// ── Each way across: the order names both wallets, the deposit goes out once, and the card waits for Relay.
for (const [dir, kind, from, to] of [
  ['in', 'weth', BNB, SOL],
  ['in', 'usdt', USDT, SOL],
  ['out', 'weth', SOL, BNB],
  ['out', 'usdt', SOL, USDT],
] as const) {
  const what = `${from} to ${to}`;
  const [bnb, [mined, sols], tabled] = [holding(BNB), left(), tables.length];
  relay.status = ['waiting', 'pending', 'submitted', 'success'];
  const r = await bridge(dir, kind);
  assert.match(r.last, SENT, `${what}: ${r.last}`);
  assert.match(await after(4, r), FILLED, what);
  const [order, ...more] = relay.orders;
  assert.equal(more.length, 0, what);
  assert.deepEqual(
    { ...order, originCurrency: order.originCurrency.toLowerCase(), destinationCurrency: order.destinationCurrency.toLowerCase() },
    {
      ...(dir === 'in' ? { user: ME_BSC, recipient: ME_SOL, originChainId: BSC_ID, destinationChainId: SOL_ID } : { user: ME_SOL, recipient: ME_BSC, originChainId: SOL_ID, destinationChainId: BSC_ID }),
      originCurrency: from.toLowerCase(), destinationCurrency: to.toLowerCase(), amount: order.amount, tradeType: 'EXACT_INPUT',
    },
  );
  assert.ok(BigInt(order.amount) > 0n, what);
  // Asked by the quote's own id, until it says the money is there.
  assert.deepEqual(relay.asked, Array(4).fill('https://api.relay.link/intents/status/v3?requestId=0x1d'), what);

  const [mined2, sols2] = left();
  if (dir === 'in') {
    const calls = chain.mined.slice(mined).map((m) => ethers.getAddress(m.tx.to!));
    assert.deepEqual([calls, sols2 - sols], [(kind === 'usdt' ? [USDT, VAULT] : [VAULT]).map(ethers.getAddress), 0], what);
    if (kind === 'weth') assert.ok(bnb - holding(BNB) - BigInt(order.amount) < COIN / 1000n, `${what}: paid ${bnb - holding(BNB)}, not ${order.amount}`);
  } else {
    assert.deepEqual([mined2 - mined, sols2 - sols, tables.length - tabled], [0, 1, 1], what);
    const [signature, { message }] = [...deposits].at(-1)!;
    const keys = message.staticAccountKeys.map(String);
    const own = message.compiledInstructions.filter((i) => keys[i.programIdIndex] === PROGRAM);
    assert.deepEqual([keys[0], own.map((i) => Buffer.from(i.data).toString('hex'))], [ME_SOL, ['d00dfeed']], what);
    assert.ok(r.buttons.some((b) => b.includes(signature)), `${what}: ${r.buttons}`);
  }
}

// ── How it ended is Relay's word. Only money that arrived is called that, and the tap is over long before.
for (const [status, asked, says] of [
  [['pending', 'failure', 'pending', 'success'], 4, FILLED], // it tries again after a failure
  [['pending', 'failure', 'refund'], 3, SENT],
  [['pending'], 30, SENT],
  [[null], 30, SENT], // no answer at all
  [[null, null, 'success'], 3, FILLED],
] as const) {
  relay.status = [...status];
  const r = await bridge('in', 'weth');
  assert.match(r.last, SENT, `${status}`);
  assert.ok(relay.asked.length < 3, `${status}: the tap waited`);
  assert.match(await after(asked, r), says, `${status}`);
}
relay.status = ['success'];

// ── A step Relay has done already is left alone.
{
  const [approvals, before] = [count('approve'), chain.mined.length];
  const step = (status: string, data: unknown) => ({ id: 'x', kind: 'transaction', status, data });
  relay.quote = { steps: [step('complete', { to: USDT, data: '0x' }), step('incomplete', { to: VAULT, data: '0x', value: '0' })] };
  assert.match(await after(1, await bridge('in', 'usdt')), FILLED);
  assert.deepEqual([count('approve') - approvals, chain.mined.length - before], [0, 1]);
}

// ── What it cannot do, or cannot check, it does not start.
const pay = { id: 'deposit', kind: 'transaction', status: 'incomplete', data: { to: VAULT, data: '0x', value: '1000' } };
const sign = { id: 'authorize', kind: 'signature', status: 'incomplete', data: { sign: {}, post: {} } };
const side = (amountUsd: string | null) => ({ amountFormatted: '1', amountUsd, currency: { symbol: 'X' } });
for (const [what, quote, says] of [
  ['a signature after the deposit', { steps: [pay, sign] }, /asked for something this bot does not send/],
  ['nothing to do', { steps: [] }, /asked for something this bot does not send/],
  ['a Solana deposit for a BSC wallet', { steps: [{ ...pay, data: { instructions: [] } }] }, /asked for something this bot does not send/],
  ['an impact above the limit', { details: { totalImpact: { percent: '-3.5' } } }, /Price impact is 3\.5%, above the 3% limit\. Nothing was sent/],
  ['an impact Relay cannot tell', { details: { currencyIn: side('600'), currencyOut: side(null), totalImpact: null } }, /no dollar price[^]*Nothing was sent/],
] as const) {
  const before = left();
  relay.quote = quote;
  const r = await bridge('in', 'weth');
  assert.match(r.last, says, `${what}: ${r.last}`);
  assert.deepEqual([left(), relay.orders.length, relay.asked.length], [before, 1, 0], what);
}
{
  // A missing price is not a price of zero: the fee is left out, and not shown as all of it.
  relay.quote = { details: { currencyIn: side('600'), currencyOut: side(null), totalImpact: { percent: '0' } } };
  const card = await after(1, await bridge('in', 'weth'));
  assert.match(card, FILLED);
  assert.doesNotMatch(card, /Bridge fee/);
  relay.quote = {};
}
{
  // Turned down: Relay's reason is on the card.
  const before = left();
  config.relay.apiKey = 'not the key';
  const r = await bridge('in', 'weth');
  assert.match(r.last, /Relay gave no quote\. UNAUTHORIZED_QUOTE: Relay says UNAUTHORIZED_QUOTE/);
  web.push((url) => (url.includes('relay.link') ? new Response('<html>', { status: 502 }) : undefined));
  assert.match((await bridge('in', 'weth')).last, /Relay gave no quote\. HTTP 502/);
  web.pop();
  assert.deepEqual(left(), before);
  config.relay.apiKey = process.env.RELAY_API_KEY!;
}

// ── A swap on BSC takes Relay when its quote is the best one, and does without it when there is no key.
{
  const A = addToken({ sym: 'AAA' });
  let asked = 0;
  web.push((url) => (url.includes('li.quest') ? new Response('', { status: 500 }) : undefined));
  web.push((url, init) => {
    if (!url.includes('relay.link')) return undefined;
    asked++;
    return relayQuotes(url, init, (q) => {
      const amount = BigInt(q.amount);
      return { details: { currencyOut: { amount: `${(amount * 101n) / 100n}` } }, send: [swapAt(RELAY, q.originCurrency, q.destinationCurrency, amount)] };
    });
  });
  const buy = async (): Promise<boolean> => {
    const [n, had] = [chain.mined.length, holding(A)];
    await say(A);
    assert.match((await tap('qba:0.005')).last, /ORDER FILLED/);
    assert.ok(holding(A) > had);
    return chain.mined.slice(n).some((m) => m.tx.to!.toLowerCase() === RELAY);
  };
  assert.ok(await buy(), 'Relay had the best quote, and was passed over');

  config.relay.apiKey = '';
  asked = 0;
  assert.ok(!(await buy()));
  assert.equal(asked, 0, 'Relay was asked without a key');
  // The bridge has no other route, so it says what is missing.
  const r = await say('/bridge');
  assert.match(r.last, /Bridge Unavailable[^]*dashboard\.relay\.link[^]*RELAY_API_KEY/);
  assert.deepEqual(r.buttons, []);
}

done('ok: a bridge follows its quote to the letter, or is not sent, and "filled" is what Relay says it is');
