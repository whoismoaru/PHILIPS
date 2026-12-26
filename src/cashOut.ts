import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Markup } from 'telegraf';
import { baseOf, ctxOf, isStableBase, type BaseKind, type ChainCtx } from './chains.js';
import { sleep } from './core.js';
import * as journal from './journal.js';
import { fmtEth } from './messages.js';
import { isMine, ownerOf } from './owner.js';
import { NATIVE } from './relay.js';
import { held, settle, type SwapResult } from './spendOnce.js';
import { writeJson } from './store.js';
import { swapBest } from './swapRoute.js';
import { SELL_IMPACT_PCT } from './tradeLimit.js';
import { baseOfMint } from './solana/bases.js';
import { solUsd, splBalance } from './solana/holdings.js';
import { mayLand, type Pending } from './solana/land.js';
import { lateSale, sellForSol } from './solana/sell.js';
import * as solWallet from './solana/walletStore.js';

/**
 * Selling the tokens a closed position brought back, and only those. The close itself is here for
 * BSC, and in solana/cashOut.ts for Solana.
 *
 * They land among tokens of the same kind that were in the wallet already or are bought later.
 * So the amount is measured as the position closes, and written down before anything is sold.
 * What is not sold then, because it would move the price too much, every route fails or the bot
 * stops halfway, is sold by the monitor or from a button later: that amount, never the whole balance.
 */
export type Leftover = {
  chain: string;
  venue?: string; // the DEX it came from, when not the chain's default (chains.ts)
  ca: string;
  symbol: string;
  baseKind: BaseKind; // what the position was opened with, and what this is sold into
  tokenId: string; // the position whose PnL it belongs to
  amountWei: string; // still to sell
  keepWei: string; // the rest of the balance, which is not for sale
  nextTry?: number; // when the monitor may try again, once it has tried
  tries?: number; // how often in a row its sale failed
  /** Solana: sales that the node could not say had landed. What they were for may be gone, so it is not in amountWei. */
  sent?: Array<Pending & { amountWei: string }>;
  wallet?: string; // owner, stamped on write (owner.ts)
};

const FILE = join(process.cwd(), 'data', 'leftovers.json');
let book: Leftover[] = load();

function load(): Leftover[] {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8')) as Leftover[];
  } catch (e) {
    // Starting empty sells nothing: the tokens stay in the wallet.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[cashout] leftovers.json could not be read, starting empty:', (e as Error).message);
    return [];
  }
}

/** What closed positions brought back and is still to be sold, one entry per token. */
export const leftovers = (): Leftover[] => book.filter((l) => isMine(l.chain, l.wallet));
export const leftoverOf = (chain: string, ca: string): Leftover | undefined =>
  leftovers().find((l) => l.chain === chain && l.ca.toLowerCase() === ca.toLowerCase());

/** Write down what is still to sell of a token. An amount of zero takes it off the list, once no sale can still land. */
export function setLeftover(l: Omit<Leftover, 'wallet'>): void {
  const old = leftoverOf(l.chain, l.ca);
  book = book.filter((x) => x !== old);
  if (BigInt(l.amountWei) > 0n || l.sent?.length) book.push({ ...l, wallet: ownerOf(l.chain) });
  try {
    writeJson(FILE, book);
  } catch (e) {
    console.error('[cashout] leftovers.json could not be saved:', (e as Error).message); // no reason to stop a close halfway
  }
}

/** How much of an entry a balance still covers. What is missing was sold or sent away by hand. */
function covered(l: Leftover, balance: bigint): bigint {
  const above = balance - BigInt(l.keepWei);
  const amount = BigInt(l.amountWei);
  return above < 0n ? 0n : above < amount ? above : amount;
}

/**
 * Writes down what a close has still to sell of a token, where `before` is the balance it found.
 * What an earlier close left of the same token is not this position's. That stays on the list, for
 * the monitor.
 */
export function bookOf(own: Omit<Leftover, 'amountWei' | 'keepWei' | 'wallet'>, before: bigint): (left: bigint, sent?: Leftover['sent']) => void {
  const old = leftoverOf(own.chain, own.ca);
  const owed = old ? covered(old, before) : 0n;
  // While a sale may still land, the balance does not say how much is not for sale.
  const keep = old?.sent ? BigInt(old.keepWei) : before - owed;
  return (left, sent = []) => {
    const all = [...(old?.sent ?? []), ...sent];
    setLeftover({ ...(left > 0n || sent.length || !old ? own : old), amountWei: `${owed + left}`, keepWei: `${keep}`, sent: all.length ? all : undefined });
  };
}

/** Sell a token into the asset its position was opened with, unless that would move its price by more than this. */
const swapToBase = (token: string, amount: bigint, kind: BaseKind, cc: ChainCtx, maxImpactPct: number): Promise<SwapResult> =>
  swapBest(token, isStableBase(kind) ? baseOf(cc, kind).address : NATIVE, amount, cc, { exit: true, maxImpactPct });

export const keyOf = (chain: string, ca: string): string => `${chain}:${ca.toLowerCase()}`;
const MINUTE = 60_000;

/** Tokens that a close, the monitor or a button is busy with. */
const busy = new Set<string>();
/**
 * One of those at a time per token: side by side they would take each other's tokens for their own.
 * The wait has an end, because closing has to stay possible.
 */
export async function alone<T>(keys: string[], run: () => Promise<T>): Promise<T> {
  for (const until = Date.now() + 5 * MINUTE; keys.some((k) => busy.has(k)) && Date.now() < until; ) await sleep(500);
  for (const k of keys) busy.add(k);
  try {
    return await run();
  } finally {
    for (const k of keys) busy.delete(k);
  }
}

/** How long the monitor leaves a leftover alone after a try. The price of a thin token moves by the minute; dust stays dust. */
const RETRY = { soon: MINUTE, failed: 360 * MINUTE, impact: 30 * MINUTE, dust: 7 * 24 * 60 * MINUTE };
/** On Solana the same swap can pass moments after it failed (COLLECT, 25 Sep 2026), so the first tries come a minute apart. */
export const SOON_TRIES = 15;

/** Cards that wait for the rest of a close to be sold: drawn before that, they would show it as a loss. A restart forgets them. */
const waiting = new Map<string, { amountWei: bigint; draw: (outWei: bigint) => void }>();
/** Call `draw` with what `unsold` brings in, once exactly that is sold. */
export const onceSold = (chain: string, unsold: Unsold, draw: (outWei: bigint) => void): unknown =>
  waiting.set(keyOf(chain, unsold.ca), { amountWei: unsold.amountWei, draw });

/** What it takes to count and sell a leftover on its chain. */
type Side = {
  /** False while its last sale may still go through. */
  settled: () => Promise<boolean>;
  held: () => Promise<bigint>;
  sell: (amount: bigint, maxImpactPct: number) => Promise<{ outWei: bigint; route: string }>;
  label: (outWei: bigint) => string;
};
function sideOf(l: Leftover): Side {
  if (l.chain === 'solana') {
    const kp = solWallet.keypair();
    if (!kp) throw new Error('No Solana key connected.');
    return {
      settled: async () => !l.sent,
      held: () => splBalance(kp.publicKey, l.ca),
      sell: async (amount, maxImpactPct) => ({ outWei: (await sellForSol(l.ca, amount, maxImpactPct, l.tries ?? 0, kp)).lamports, route: 'Jupiter' }),
      label: (outWei) => `${Number(ethers.formatUnits(outWei, 9)).toFixed(5)} SOL`,
    };
  }
  const cc = ctxOf(l);
  const base = baseOf(cc, l.baseKind);
  return {
    settled: async () => !!(await settle(cc.sent.slice(-1), cc)),
    held: () => held(l.ca, cc),
    sell: (amount, maxImpactPct) => swapToBase(l.ca, amount, l.baseKind, cc, maxImpactPct),
    label: (outWei) => `${Number(ethers.formatUnits(outWei, base.decimals)).toFixed(base.decimals >= 18 ? 6 : 2)} ${base.wrappable ? cc.nativeSymbol : base.symbol}`,
  };
}

/**
 * Count a leftover again, and give what is still to sell of it. That never goes up: what comes in is
 * not for sale. Null while that is not clear: its last sale may still go through, and until then
 * nothing is sold again.
 */
export async function countLeftover(l: Leftover): Promise<bigint | null> {
  const side = sideOf(l);
  if (!(await side.settled())) return null;
  const balance = await side.held();
  if (leftoverOf(l.chain, l.ca) !== l) return null; // a close has written it down anew
  const left = covered(l, balance);
  if (left !== BigInt(l.amountWei) || balance - left !== BigInt(l.keepWei))
    setLeftover({ ...l, amountWei: `${left}`, keepWei: `${balance - left}` });
  return left;
}

type Swept = { symbol: string; tokenId: string; amountLabel: string };
/** A leftover is sold: what it brought in goes to its position's PnL, and to the card that waits for it. */
async function swept(l: Leftover, amount: bigint, outWei: bigint, route: string): Promise<Swept> {
  const sol = l.chain === 'solana';
  if (sol) journal.noteUsdRate('SOL', await solUsd().catch(() => null)); // the monitor keeps the rates of BSC
  // The money only arrives NOW, long after the close entry was written. Without this
  // record the journal understates that position's PnL for good. The USDC of a USDC pool is not the
  // token that entry is under.
  journal.recordRecovery({ tokenId: l.tokenId, symbol: l.symbol, ca: sol && baseOfMint(l.ca) ? undefined : l.ca, chain: l.chain, baseKind: l.baseKind, amountWei: outWei });
  const key = keyOf(l.chain, l.ca);
  const card = waiting.get(key);
  waiting.delete(key);
  if (card?.amountWei === amount) card.draw(outWei);
  const amountLabel = sideOf(l).label(outWei);
  console.log(`[sweep] ${l.symbol} (${l.chain}) → +${amountLabel} via ${route}`);
  return { symbol: l.symbol, tokenId: sol ? l.tokenId.slice(0, 8) : l.tokenId, amountLabel };
}

/**
 * Sell a leftover, and add what it brings in to its position's PnL. The monitor and the button on a
 * card both come here.
 *
 * `gone`: there is nothing left to sell. `busy`: something is selling that token already. `unclear`:
 * see countLeftover(). Throws when it could not be sold.
 */
export async function sellLeftover(chain: string, ca: string, maxImpactPct: number): Promise<Swept | 'gone' | 'busy' | 'unclear'> {
  const key = keyOf(chain, ca);
  if (busy.has(key)) return 'busy';
  return alone([key], async () => {
    let listed = leftoverOf(chain, ca);
    if (listed?.sent) {
      // First what became of the oldest of its sales. It went through after all, or it is still to sell.
      const [first, ...rest] = listed.sent;
      const amount = BigInt(first.amountWei);
      const outWei = await lateSale(first, ownerOf(chain)!);
      if (outWei === null) return 'unclear';
      const now = { ...listed, sent: rest.length ? rest : undefined };
      if (outWei > 0n) {
        setLeftover(now);
        return swept(listed, amount, outWei, 'Jupiter');
      }
      setLeftover({ ...now, amountWei: `${BigInt(listed.amountWei) + amount}` });
      listed = leftoverOf(chain, ca);
    }
    if (!listed) return 'gone';
    const amount = await countLeftover(listed);
    if (amount === null) return 'unclear';
    const l = leftoverOf(chain, ca);
    if (!l) return 'gone';
    const tries = (l.tries ?? 0) + 1;
    const failed = chain === 'solana' && tries < SOON_TRIES ? RETRY.soon : RETRY.failed;
    const again = (after: number, more: Partial<Leftover> = { tries }) => setLeftover({ ...l, ...more, nextTry: Date.now() + after });
    again(failed); // already now, so that a stop halfway does not start it over at once
    const { outWei, route } = await sideOf(l).sell(amount, maxImpactPct).catch((e) => {
      // Relay is the route that says a sale is worth too little.
      const dust = /AMOUNT_TOO_LOW|too small|below minimum|\bminimum\b|dust/i.test(e.message);
      if (chain === 'solana' && mayLand(e)) again(RETRY.soon, { amountWei: '0', sent: [{ signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight, amountWei: `${amount}` }] });
      else if (e.impact !== undefined) again(RETRY.impact, {});
      else again(dust ? RETRY.dust : failed);
      throw e;
    });
    setLeftover({ ...l, amountWei: '0' });
    return swept(l, amount, outWei, route);
  });
}

/** The button for that. It goes as far as the price impact it names, and no further. */
export function heldSellButton(chain: string, ca: string, impact?: number) {
  const upTo = impact === undefined ? SELL_IMPACT_PCT : Math.min(100, Math.ceil((impact + 3) / 5) * 5);
  const label = impact === undefined ? '🔁 Try Selling Again' : `💱 Sell Anyway · up to ${upTo}% impact`;
  return Markup.button.callback(label, `heldsell:${chain}:${ca}:${upTo}`);
}

/** A balance from before a close. Null when no node will say. */
async function heldBefore(token: string, cc: ChainCtx): Promise<bigint | null> {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(500);
    const balance = await held(token, cc).catch(() => null);
    if (balance !== null) return balance;
  }
  return null;
}

/**
 * The balance once a transaction is in. The next node to answer can be a block behind and still
 * show the balance from before it, so the read names the block: a node without it is asked again.
 */
async function heldAfter(token: string, hash: string | undefined, cc: ChainCtx): Promise<bigint> {
  for (let i = 0; hash && i < 10; i++) {
    if (i) await sleep(500);
    const rc = await cc.provider.getTransactionReceipt(hash).catch(() => null);
    const balance = rc && (await held(token, cc, rc.blockNumber).catch(() => null));
    if (balance !== null) return balance;
  }
  return held(token, cc);
}

const MAX_SWAPS = 4;

/** What a close brought back and did not sell. `impact` is there when a sale would have moved the price too much, by that many %. */
export type Unsold = { ca: string; amountWei: bigint; impact?: number };

/** What a close came to. `outWei`: all it brought in of the base, null when that could not be measured. */
export type CashOut = { outWei: bigint | null; txHashes: string[]; unsold?: Unsold };

/**
 * Close a position and sell the tokens it returns into its base. Every close on BSC goes through
 * here, v3 and v4, one position or a whole ladder.
 *
 * `close` sends the withdrawal, and gives the hash of its last transaction. When it throws, so does
 * this. After that nothing does: the position is gone from its pool by then, and how each step went
 * is added to the card's `notes`.
 */
export async function cashOut(
  c: {
    base: string; // as the pool pays it out: BNB itself (NATIVE), WBNB or USDT
    baseKind: BaseKind;
    token: string;
    symbol: string;
    tokenId: string;
    close: () => Promise<string | undefined>;
  },
  cc: ChainCtx,
  notes: string[],
): Promise<CashOut> {
  return alone([keyOf(cc.key, c.token)], async () => {
    const [baseBefore, before] = await Promise.all([heldBefore(c.base, cc), heldBefore(c.token, cc)]);
    const closeTx = await c.close();
    const [baseAfter, after, receipt] = await Promise.all([
      heldAfter(c.base, closeTx, cc).catch(() => null),
      heldAfter(c.token, closeTx, cc).catch(() => null),
      closeTx ? cc.provider.getTransactionReceipt(closeTx).catch(() => null) : null,
    ]);
    // What the position paid out in the base itself, BNB without the gas. Looked at before anything
    // is sold, so what a sale brings in cannot be counted twice.
    const paid = baseBefore === null || baseAfter === null ? null : baseAfter - baseBefore + (c.base === NATIVE ? (receipt?.fee ?? 0n) : 0n);
    const sale = before === null || after === null ? null : await sellOwn(c, before, after, cc, notes);
    if (!sale) notes.push('The token balance could not be read, so nothing was sold. It is in your wallet, use /swap to sell it.');
    const txHashes = sale?.txHashes ?? [];
    if (!isStableBase(c.baseKind)) txHashes.push(...(await unwrapAll(same(c.base, cc.wethAddress) ? (baseBefore ?? 0n) : 0n, cc, notes)));
    return {
      outWei: paid === null || paid < 0n || !sale ? null : paid + sale.outWei,
      txHashes,
      ...(sale?.left ? { unsold: { ca: c.token, amountWei: sale.left, impact: sale.impact } } : {}),
    };
  });
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Sell what came in between two balances of a token, repeating while a swap leaves some of it. */
async function sellOwn(
  c: { token: string; symbol: string; tokenId: string; baseKind: BaseKind },
  before: bigint,
  after: bigint,
  cc: ChainCtx,
  notes: string[],
): Promise<{ outWei: bigint; txHashes: string[]; left: bigint; impact?: number }> {
  const base = baseOf(cc, c.baseKind);
  const into = base.wrappable ? NATIVE : base.address;
  const txHashes: string[] = [];
  let outWei = 0n;

  const record = bookOf({ chain: cc.key, venue: cc.venue, ca: c.token, symbol: c.symbol, baseKind: c.baseKind, tokenId: c.tokenId }, before);
  const above = (balance: bigint) => (balance > before ? balance - before : 0n);

  let left = above(after);
  if (left > 0n) record(left);
  for (let n = 1; left > 0n && n <= MAX_SWAPS; n++) {
    let now = left;
    const had = await held(into, cc).catch(() => null);
    try {
      const r = await swapToBase(c.token, left, c.baseKind, cc, SELL_IMPACT_PCT);
      outWei += r.outWei;
      txHashes.push(...r.txHashes);
      notes.push(`Swap ${n}: token → ${base.wrappable ? cc.nativeSymbol : base.symbol} via ${r.route}`);
      now = await heldAfter(c.token, r.txHashes.at(-1), cc).then(above, () => 0n);
    } catch (e) {
      const { impact } = e as { impact?: number };
      if (impact !== undefined) {
        notes.push(`${n > 1 ? 'The rest was' : 'Token'} not sold: that would move its price by ${impact.toFixed(1)}%, more than the ${SELL_IMPACT_PCT}% limit`);
        return { outWei, txHashes, left, impact };
      }
      notes.push(`Swap attempt ${n} failed: ${(e as Error).message.slice(0, 140)}`);
      // ORPHAN GUARD: a swap error is sometimes FALSE — the tx (on a nonce clash, say) was
      // quietly sent and lands a few blocks later (the LIGER #774283 case: the token sold but
      // the bot believed it had failed, so PnL came out wrong). So check whether the token
      // actually LEFT the wallet before giving up: if it did, the rest is sold as usual.
      for (let probe = 0; probe < 4 && now >= left; probe++) {
        await sleep(4000);
        now = await held(c.token, cc).then(above, () => left);
      }
      if (now < left) {
        notes.push('↳ but the token left the wallet: the swap actually landed (orphaned tx). Recounting.');
        const has = await held(into, cc).catch(() => null);
        if (had !== null && has !== null && has > had) outWei += has - had;
      }
    }
    if (now >= left) break; // nothing was sold, so another try right away is no use
    left = now;
    record(left);
  }
  return { outWei, txHashes, left };
}

/**
 * Turn all WBNB in the wallet back into BNB. That changes its form, not what the position came to.
 * `had` of it was there before the close.
 */
async function unwrapAll(had: bigint, cc: ChainCtx, notes: string[]): Promise<string[]> {
  const wrapped = baseOf(cc, 'weth').symbol;
  const amount = (wei: bigint): string => `${fmtEth(wei)} ${wrapped}`;
  const balance: bigint = await cc.weth.balanceOf(cc.wallet.address).catch(() => 0n);
  if (balance === 0n) return [];
  if (had > 0n) {
    notes.push(`Note: ${amount(had)} was already in the wallet before this close — unwrapped too, but not counted as this position's result.`);
  }
  try {
    const rc = await (await cc.weth.withdraw(balance)).wait();
    notes.push(`Unwrap ${amount(balance)} → ${cc.nativeSymbol}`);
    return rc ? [rc.hash] : [];
  } catch (e) {
    // Do not trust an exception about what landed on chain. On 2 Aug 2026 an "Unwrap
    // failed" message appeared for a transaction that SUCCEEDED (block 25593905, status
    // 1) — most likely a failed wait()/RPC rather than the transaction. That reads wrong
    // twice over: the user is told to /unwrap when there is nothing to unwrap.
    const now: bigint = await cc.weth.balanceOf(cc.wallet.address).catch(() => balance);
    if (now < balance) {
      notes.push(`Unwrap ${amount(balance - now)} → ${cc.nativeSymbol} (confirmed by balance)`);
    } else {
      console.error(`[unwrap] failed after a close: ${(e as Error).message.slice(0, 160)}`);
      notes.push(`Unwrap failed: the ${wrapped} stays in your wallet (use /unwrap). Your result is unaffected.`);
    }
    return [];
  }
}
