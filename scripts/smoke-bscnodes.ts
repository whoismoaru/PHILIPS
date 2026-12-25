/**
 * BSC goes on when a node does not, and every transaction gets a true ending.
 *
 * The backup nodes were there, but an error of the first node was taken for the answer: no balance,
 * no sale, no close. And a node that went quiet right after a transaction left the tap hanging for
 * good, or had a close that worked reported as an error to try again. The whole bot runs here
 * against three nodes and a relay that fail in turn, each with its own view of one chain that keeps
 * books. What counts is what really landed, next to what the card says about it.
 */
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { ME, bsc, done, noAnswer, say, sent, start, tap, web, type Reply } from './fixtures/bot.js';
import { BNB, WBNB, addToken, chain, holding, mine, receive, relayQuotes } from './fixtures/market.js';

/** How many seconds pass for the bot in one of ours. */
let pace = 10;
const [timeout, now] = [globalThis.setTimeout, Date.now];
const clock = { shows: now(), readAt: now() };
Date.now = () => {
  const t = now();
  clock.shows += (t - clock.readAt) * pace;
  clock.readAt = t;
  return clock.shows;
};
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / pace, ...a)) as typeof setTimeout;
/** So many seconds pass at once. */
const skip = (s: number) => void (clock.shows += s * 1_000);
const pause = (s: number) => new Promise((over) => setTimeout(over, s * 1_000));

// ── The nodes.
const MAIN = 'http://bsc.test/secret-key';
const RELAY = 'http://relay.test';
type Who = 'main' | 'backup' | 'relay';
const who = (url: string): Who => (url === MAIN ? 'main' : url === RELAY ? 'relay' : 'backup');
type Trouble = (method: string) => unknown;
const healthy = () => ({
  /** What a node does before it answers. A throw is an error of the node, or no answer. */
  trouble: {} as Partial<Record<Who, Trouble>>,
  /** The page the main node answers with instead: its HTTP status and its text. */
  page: undefined as [status: number, text: string] | undefined,
  /** A node that has stopped, and after how many transactions. It answers as if nothing had happened since. */
  stopped: {} as Partial<Record<Who, number>>,
  /** What becomes of a transaction that somebody takes. Gives its hash. */
  fate: mine,
});
const net = healthy();
const heal = () => void Object.assign(net, healthy());
/** Every request, by who got it. */
const asked: string[] = [];
/** Every transaction somebody took, each counted once. */
const taken = new Set<string>();
/** A wallet the owner connects later. It has sent seven transactions elsewhere. */
const SECOND = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const market = bsc[0];
bsc.push(async (method, p, url) => {
  const node = who(url);
  await net.trouble[node]?.(method);
  if (method === 'eth_sendRawTransaction') {
    const hash = net.fate(p[0]);
    taken.add(hash);
    return hash;
  }
  const seen = Math.min(chain.mined.length, net.stopped[node] ?? Infinity);
  if (/Receipt|ByHash/.test(method)) {
    const at = chain.mined.findIndex((m) => m.hash === p[0]);
    if (at < 0 && node === 'main') skip(5); // the bot looks for minutes, and nothing else happens
    if (at < 0 || at >= seen) return null;
  }
  if (method === 'eth_getTransactionCount') return ethers.toQuantity(p[0].toLowerCase() === SECOND.address.toLowerCase() ? 7 : seen);
  chain.behind = chain.mined.length - seen;
  if (method === 'eth_blockNumber') return ethers.toQuantity(Number(market(method, p, url)) - chain.behind);
  try {
    return market(method, p, url);
  } finally {
    chain.behind = 0;
  }
});
const { getUrlFunc } = new ethers.FetchRequest(MAIN);
ethers.FetchRequest.registerGetUrl(async (req, signal) => {
  asked.push(who(req.url));
  if (!net.page || who(req.url) !== 'main') return getUrlFunc(req, signal);
  return { statusCode: net.page[0], statusMessage: '', headers: {}, body: ethers.toUtf8Bytes(net.page[1]) };
});

const silent: Trouble = () => { throw noAnswer(); };
const refused: Trouble = () => { throw Object.assign(noAnswer(), { code: 'ECONNREFUSED' }); };
const says = (message: string, code?: number): Trouble => () => { throw Object.assign(new Error(message), { code }); };
const LIMIT = says('Your app has exceeded its compute units per second capacity', 429);
const everyone = (t: Trouble | undefined) => void (net.trouble = { main: t, backup: t, relay: t });

/** All the bot wrote, to its log and to the owner. */
let written = '';
for (const to of ['log', 'error'] as const) {
  const write = console[to];
  console[to] = (...a: unknown[]) => void ((written += `${a.join(' ')}\n`), write(...a));
}

await start({ BSC_RPC_URL: MAIN, BSC_PRIVATE_RPC: RELAY });
const { CHAINS, rebuildChains } = await import('../src/chains.js');
const { bot } = await import('../src/core.js');
const store = await import('../src/store.js');
const v4store = await import('../src/v4store.js');
const walletStore = await import('../src/walletStore.js');
const pctPresets = await import('../src/pctPresets.js');
const { open } = await import('./fixtures/positions.js');
const { provider, wallet } = CHAINS.bsc;
const COIN = 10n ** 18n;
const A = addToken({ sym: 'AAA' });
const V = addToken({ sym: 'VVV', v4: true });
chain.mining = true;

// ── Reading. The first request the bot makes finds every node down, and that is not the end of BSC.
const balance = () => provider.getBalance(wallet.address);
everyone(refused);
await assert.rejects(balance(), /no RPC node answered/);
heal();
await pause(0.3); // ethers gives the same answer again for a quarter of a second
assert.equal(await balance(), holding(BNB));

/** Who was asked for one more balance. */
const look = async (): Promise<string> => {
  await pause(0.3);
  asked.length = 0;
  assert.equal(await balance(), holding(BNB));
  return asked.join(' ');
};
skip(31);
for (const [what, on, tired = true] of [
  ['no connection', () => (net.trouble.main = refused)],
  ['no answer', () => (net.trouble.main = silent)],
  ['over its limit', () => (net.page = [429, '{"jsonrpc":"2.0","id":1,"error":{"code":429,"message":"Monthly capacity limit exceeded"}}'])],
  ['over its limit, and it says so in a page', () => (net.page = [429, 'Too Many Requests'])],
  ['over its limit, with the HTTP status of an answer', () => (net.trouble.main = LIMIT)],
  ['a key it does not know', () => (net.page = [401, '{"error":"Must be authenticated!"}'])],
  ['out of order', () => (net.page = [503, '<html>Service Unavailable</html>'])],
  ['a page that is no answer', () => (net.page = [200, '<html>Welcome</html>'])],
  ['an answer with nothing in it', () => (net.page = [200, '{"jsonrpc":"2.0","id":1}'])],
  ['an error of its own', () => (net.trouble.main = says('header not found')), false], // it may still know the next thing
] as Array<[string, () => void, boolean?]>) {
  on();
  assert.equal(await look(), 'main backup', what);
  assert.equal(await look(), tired ? 'backup' : 'main backup', `${what}, asked again`);
  heal();
  skip(31);
  assert.equal(await look(), 'main', `${what}, and half a minute later`);
}
{
  // One that thinks too long gets company once, and is not waited for.
  net.trouble.main = () => pause(8);
  const from = Date.now();
  assert.deepEqual([await look(), await look()], ['main backup', 'backup']);
  assert.ok(Date.now() - from < 5_000, `it took ${Date.now() - from} ms`);
  heal();
  await pause(10);
  skip(31);
}
{
  // What a contract refuses, it refuses at every node. An error of the node's own is asked around,
  // and when all of them have it, it comes back as it was.
  const call = () => provider.call({ to: A, data: '0x12345678' });
  asked.length = 0;
  await assert.rejects(call(), { code: 'CALL_EXCEPTION' });
  assert.equal(asked.join(' '), 'main');
  await pause(0.3);
  everyone(says('missing trie node'));
  asked.length = 0;
  await assert.rejects(call(), (e: any) => e.info.error.message === 'missing trie node');
  assert.equal(asked.join(' '), 'main backup backup');
  // No node is no refusal: a caller must not take it for one. The card names what ails the first.
  await pause(0.3);
  net.trouble = { main: LIMIT, backup: silent };
  await assert.rejects(call(), (e: any) => e.code !== 'CALL_EXCEPTION' && /no RPC node answered \(Your app has exceeded/.test(e.message));
  heal();
  skip(31);
}

// ── Sending. Everything that sends, and which of its transactions reach the chain.
pace = 60;
web.push((url, init) => {
  if (url.includes('api.relay.link/intents/status/v3')) return { status: 'success' };
  if (!url.includes('api.relay.link') || !String(init?.body).includes('11111111111111111111111111111111')) return undefined;
  const side = (symbol: string) => ({ amountFormatted: '1', amountUsd: '600', currency: { symbol } });
  return relayQuotes(url, init, (q) => ({
    details: { currencyIn: side('BNB'), currencyOut: side('SOL'), totalImpact: { usd: '0', percent: '0' } },
    send: [{ to: `0x${'77'.repeat(20)}`, data: '0x', value: q.amount }],
  }));
});
const walk = async (first: string, ...buttons: string[]): Promise<Reply> => {
  let r = await say(first);
  for (const b of buttons) r = await tap(b);
  return r;
};
/** Tap a button that no card of this test shows. */
const press = async (data: string): Promise<Reply> => {
  const { message_id } = await bot.telegram.sendMessage(ME, 'x', { reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: data }]] } });
  return tap(data, message_id);
};
const lp = (ca: string, legs?: number): Promise<Reply> => {
  pctPresets.setShape(legs ? 'bidask' : 'spot');
  return walk(ca, 'hp:0', 'rng:30', ...(legs ? [`leg:${legs}`] : []), 'addamt:0.05');
};
const withdraw = async (): Promise<Reply> => {
  await say('/withdraw');
  await say('0x00000000000000000000000000000000000000AA');
  await tap('snd:bsc:native');
  return tap('sndpct:25');
};
const close = (kind: 'v3' | 'v3 ladder' | 'v4' | 'v4 ladder') => () => open(kind, kind.startsWith('v3') ? A : V, WBNB, COIN / 10n).close();
const ACTIONS: Array<[what: string, run: () => Promise<Reply>, well: RegExp, lands: string[]]> = [
  ['a withdrawal', withdraw, /WITHDRAW SENT/, ['']],
  ['a bridge', () => walk('/bridge', 'brs:bsc:in', 'brsa:bsc:in:weth', 'brsp:25'), /BRIDGE (FILLED|SENT)/, ['']],
  ['a buy', async () => tap('qba:0.005', (await say(A)).id), /ORDER FILLED/, ['deposit', 'swapAt']],
  ['a v3 LP', () => lp(A), /POSITION OPENED/, ['deposit', 'mint']],
  ['a v4 LP', () => lp(V), /POSITION OPENED/, ['modifyLiquidities']],
  ['a v3 ladder', () => lp(A, 8), /POSITION OPENED/, ['deposit', 'multicall']],
  ['a v4 ladder', () => lp(V, 8), /POSITION OPENED/, ['modifyLiquidities']],
  ['a claim on v3', () => press(`claim:v3:bsc:${open('v3', A, WBNB, COIN).id}`), /FEES CLAIMED/, ['collect']],
  ['a claim on v4', () => press(`claim:v4:bsc:${open('v4', V, WBNB, COIN).id}`), /FEES CLAIMED/, ['modifyLiquidities']],
  ['taking half out', () => press(`rmok:${open('v3', A, WBNB, COIN).id}:50`), /LIQUIDITY REMOVED/, ['multicall']],
  ['an unwrap', async () => (receive(WBNB, COIN / 10n), await say('/unwrap'), tap('unwrap:go')), /UNWRAPPED/, ['withdraw']],
  ['closing a v3', close('v3'), /POSITION CLOSED/, ['multicall', 'swapAt', 'withdraw']],
  ['closing a v4', close('v4'), /POSITION CLOSED/, ['modifyLiquidities', 'swapAt']],
  ['closing a v3 ladder', close('v3 ladder'), /POSITION CLOSED/, ['multicall', 'swapAt', 'withdraw']],
  ['closing a v4 ladder', close('v4 ladder'), /POSITION CLOSED/, ['modifyLiquidities', 'swapAt']],
];
const action = (what: string) => ACTIONS.find(([name]) => name === what)!;
/** Do it. What the last card says, all of them, what landed, how many transactions were handed out, and the seconds it took. */
async function run(what: string): Promise<{ last: string; all: string; landed: string[]; handed: number; took: number }> {
  skip(61); // what went before is over
  receive(BNB, 5n * COIN - holding(BNB)); // some of them spend a share of what there is
  const [from, block, handed] = [Date.now(), chain.mined.length, taken.size];
  const r = await action(what)[1]();
  assert.ok(!store.isBusy(), `${what}: the bot still thinks it is busy`);
  return {
    last: r.last, all: r.texts.join('\n'), landed: chain.mined.slice(block).map((m) => m.call), handed: taken.size - handed,
    took: (Date.now() - from) / 1_000,
  };
}
/** Somebody takes it, and it is never seen again. */
const lost = (raw: string): string => ethers.Transaction.from(raw).hash!;
/** A trouble that is over after so many seconds. */
const passing = (s: number, t: Trouble): Trouble => {
  const over = Date.now() + s * 1_000;
  return (method) => (Date.now() < over ? t(method) : undefined);
};

for (const [fault, on] of [
  ['the main node is over its limit, and the relay is down', () => (net.trouble = { main: LIMIT, relay: refused })],
  ['every node is quiet for a while once it is sent', () => {
    net.fate = (raw) => {
      net.fate = mine;
      everyone(passing(6, silent));
      return mine(raw);
    };
  }],
  ['the main node has stopped', () => (net.stopped = { main: chain.mined.length })],
  // The burst of reads that follows a close is what gets a node over its limit. The backups are of
  // no use then: they still show the wallet, and its nonce, from before the close.
  ['the main node is over its limit for a moment once it landed, and the backups are behind', () => {
    const before = chain.mined.length;
    net.stopped = { backup: before };
    let until = 0;
    net.trouble.main = (method) => {
      if (Date.now() < until) LIMIT(method);
      if (!until && method === 'eth_getTransactionReceipt' && chain.mined.length > before) setTimeout(() => (until = Date.now() + 3_000), 0);
    };
  }],
] as Array<[string, () => void]>) {
  for (const [what, , well, lands] of ACTIONS) {
    on();
    const { all, landed } = await run(what);
    heal();
    assert.match(all, well, `${what}, ${fault}: ${all}`);
    assert.deepEqual(landed, lands, `${what}, ${fault}`);
    assert.doesNotMatch(all, /ERROR/, `${what}, ${fault}`);
  }
}

// ── One that never lands. Its card comes all the same, does not call it off, and the bot goes on.
const OPEN = /TRANSACTION ERROR[^]*not in a block yet \(0x\w{64}\)[^]*it may still land\. Check \/positions and \/portfolio before retrying/;
for (const [what, , well, lands] of ACTIONS) {
  net.fate = lost;
  const r = await run(what);
  assert.match(r.last, OPEN, `${what}: ${r.last}`);
  assert.doesNotMatch(r.last, /try again/, what);
  assert.deepEqual([r.landed, r.handed], [[], 1], what);
  assert.ok(r.took < 240, `${what}: it took ${r.took} s`);
  heal();
  const again = await run(what);
  assert.match(again.all, well, `${what}, once more: ${again.all}`);
  assert.deepEqual(again.landed, lands, `${what}, once more`);
}
{
  // It lands just after the bot gave up on it. A ladder looks for that itself.
  const ids = () => v4store.allV4().length;
  const before = ids();
  let late: string | undefined;
  net.fate = (raw) => lost((late = raw));
  const from = Date.now();
  net.trouble.main = (method) => {
    if (!late || method !== 'eth_call' || Date.now() - from < 170_000) return;
    mine(late);
    late = undefined;
  };
  const r = await run('a v4 ladder');
  heal();
  assert.match(r.all, /TRANSACTION ERROR[^]*8 leg\(s\) are open all the same, and now tracked by the bot[^]*DID land on-chain[^]*POSITION OPENED/);
  assert.doesNotMatch(r.all, /try again/);
  assert.equal(ids() - before, 8);
}
{
  // A ladder too long for one transaction. Its first part is closed and gets sold, the second is lost.
  let n = 0;
  net.fate = (raw) => (++n === 2 ? lost(raw) : mine(raw));
  const from = chain.mined.length;
  const r = await open('v3 ladder', A, WBNB, COIN / 10n, 26).close();
  heal();
  assert.match(r.texts.join('\n'), /25 of 26 legs are closed, the rest are still yours and still tracked\. it was sent, but it is not in a block yet[^]*it may still land/);
  assert.deepEqual(chain.mined.slice(from).map((m) => m.call), ['multicall', 'swapAt', 'withdraw']);
}

// ── Two at a time. What only the relay has is in no node's count, and the second one waits for it.
const twoClaims = () => Promise.all([action('a claim on v3')[1](), action('a claim on v4')[1]()]);
{
  const from = chain.mined.length;
  net.fate = (raw) => (setTimeout(() => mine(raw), 3_000), lost(raw));
  for (const r of await twoClaims()) assert.match(r.last, /FEES CLAIMED/);
  assert.deepEqual(chain.mined.slice(from).map((m) => m.call).sort(), ['collect', 'modifyLiquidities']);
  // When the first one never lands, the second one takes its number.
  let first: string | undefined;
  net.fate = (raw) => (first ? mine(raw) : (first = lost(raw)));
  const [one, two] = (await twoClaims()).map((r) => r.last).sort((a) => (OPEN.test(a) ? -1 : 1));
  heal();
  assert.match(one, OPEN);
  assert.match(two, /FEES CLAIMED/);
  assert.equal(chain.mined.length - from, 3);
}

// ── Who has it? A transaction goes out once, and an answer that got lost does not make it two.
{
  // The relay took it, and says nothing or something else. The others have it from there, or call its
  // nonce used, and no node can say yet by whom.
  for (const [relays, theirs] of [[noAnswer(), 'nonce too low'], [new Error('internal error'), 'nonce too low'], [new Error('internal error'), 'already known']] as const) {
    for (const what of ['a bridge', 'a v4 LP', 'a withdrawal']) {
      const has = new Set<string>();
      net.fate = (raw) => {
        if (has.has(raw)) throw new Error(theirs);
        has.add(raw);
        mine(raw);
        const byHash = passing(15, (method) => method === 'eth_getTransactionByHash' && silent(method));
        net.trouble = { main: byHash, backup: byHash };
        throw relays;
      };
      const { all, landed } = await run(what);
      heal();
      assert.match(all, action(what)[2], `${what}, ${relays.message}, ${theirs}: ${all}`);
      assert.deepEqual(landed, action(what)[3], `${what}, ${relays.message}, ${theirs}`);
    }
  }
}
{
  // Nobody was reached: it cannot land, so there is nothing to wait for.
  everyone((method) => method === 'eth_sendRawTransaction' && refused(method));
  const { last, landed, took } = await run('a withdrawal');
  assert.match(last, /no RPC node answered[^]*try again/);
  assert.deepEqual(landed, []);
  assert.ok(took < 20, `it took ${took} s`);
  // The same when each of them is over its limit. One that says nothing may have it.
  everyone((method) => method === 'eth_sendRawTransaction' && LIMIT(method));
  assert.match((await run('a withdrawal')).last, /exceeded its compute units[^]*try again/);
  net.trouble.backup = (method) => method === 'eth_sendRawTransaction' && silent(method);
  assert.match((await run('a withdrawal')).last, OPEN);
  // What it cannot pay for it cannot do, whether the relay has it or not.
  const poor: Trouble = (method) => method === 'eth_sendRawTransaction' && says('insufficient funds for gas * price + value')(method);
  net.trouble = { main: poor, backup: poor, relay: silent };
  assert.match((await run('a withdrawal')).last, /insufficient funds[^]*try again/);
  heal();
}
{
  // Its nonce goes to another transaction, so it never can.
  const other = new ethers.Wallet(`0x${'11'.repeat(32)}`);
  net.fate = (raw) => {
    const { hash, nonce, maxFeePerGas, maxPriorityFeePerGas } = ethers.Transaction.from(raw);
    void other.signTransaction({ chainId: 56, type: 2, to: other.address, nonce, gasLimit: 21_000, maxFeePerGas, maxPriorityFeePerGas }).then(mine);
    return hash!;
  };
  const { last } = await run('a withdrawal');
  heal();
  assert.match(last, /another transaction took its place, so it never landed \(0x\w{64}\) and it is safe to try again/);
  assert.doesNotMatch(last, /may still land/);
}
{
  // The money has moved, and then no node is there to say what came of it for longer than the bot asks.
  const before = chain.mined.length;
  let gone: Trouble | undefined;
  everyone((method) => {
    if (chain.mined.length > before && method === 'eth_getTransactionReceipt' && !gone) setTimeout(() => (gone = passing(90, silent)), 0);
    return gone?.(method);
  });
  const { last, landed } = await run('a claim on v4');
  heal();
  assert.match(last, /no RPC node answered[^]*it may still land\. Check/);
  assert.deepEqual(landed, ['modifyLiquidities']);
}
{
  // A caller that wants to wait less says so, and then the next one need not wait either.
  net.fate = lost;
  const send = () => wallet.sendTransaction({ to: wallet.address, value: 1n });
  const [from, tx] = [Date.now(), await send()];
  await assert.rejects(tx.wait(1, 30_000), { unsettled: true });
  assert.equal((await send()).nonce, tx.nonce);
  assert.ok(Date.now() - from < 60_000, `it took ${Date.now() - from} ms`);
  skip(181); // nobody waits for that one, so it is given up on by itself
  assert.equal((await send()).nonce, tx.nonce);
  heal();
}
{
  // Another wallet counts for itself, whatever the one before it has sent.
  walletStore.connect(SECOND.privateKey);
  rebuildChains();
  net.fate = lost;
  assert.equal((await CHAINS.bsc.wallet.sendTransaction({ to: wallet.address, value: 1n })).nonce, 7);
  heal();
}

// ── The address of a node holds the owner's key to it.
assert.match(written, /\[rpc\] bsc\.test is asked last for now/);
assert.doesNotMatch(written + sent.map((s) => JSON.stringify(s.payload)).join('\n'), /secret-key/);
done('ok: BSC goes on without its main node, and every transaction gets a true ending');
