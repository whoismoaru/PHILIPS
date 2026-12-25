import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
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

/**
 * Selling the tokens a closed BSC position brought back, and only those.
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

/** Write down what is still to sell of a token. An amount of zero takes it off the list. */
export function setLeftover(l: Omit<Leftover, 'wallet'>): void {
  const old = leftoverOf(l.chain, l.ca);
  book = book.filter((x) => x !== old);
  if (BigInt(l.amountWei) > 0n) book.push({ ...l, wallet: ownerOf(l.chain) });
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

/** Count a token again, and give what is still to sell of it. That never goes up: what comes in is not for sale. */
export async function recount(l: Leftover, cc: ChainCtx): Promise<bigint> {
  const balance = await held(l.ca, cc);
  const left = covered(l, balance);
  if (left !== BigInt(l.amountWei) || balance - left !== BigInt(l.keepWei))
    setLeftover({ ...l, amountWei: `${left}`, keepWei: `${balance - left}` });
  return left;
}

/** Sell a token into the asset its position was opened with, unless that would move its price by more than this. */
const swapToBase = (token: string, amount: bigint, kind: BaseKind, cc: ChainCtx, maxImpactPct: number): Promise<SwapResult> =>
  swapBest(token, isStableBase(kind) ? baseOf(cc, kind).address : NATIVE, amount, cc, { exit: true, maxImpactPct });

const keyOf = (chain: string, ca: string): string => `${chain}:${ca.toLowerCase()}`;
const MINUTE = 60_000;

/** Tokens that a close, the monitor or a button is busy with. */
const busy = new Set<string>();
/**
 * One of those at a time per token: side by side they would take each other's tokens for their own.
 * The wait has an end, because closing has to stay possible.
 */
async function alone<T>(key: string, run: () => Promise<T>): Promise<T> {
  for (const until = Date.now() + 5 * MINUTE; busy.has(key) && Date.now() < until; ) await sleep(500);
  busy.add(key);
  try {
    return await run();
  } finally {
    busy.delete(key);
  }
}

/** How long the monitor leaves a leftover alone after a try. The price of a thin token moves by the minute; dust stays dust. */
const RETRY = { failed: 360 * MINUTE, impact: 30 * MINUTE, dust: 7 * 24 * 60 * MINUTE };

/** Cards that wait for the rest of a close to be sold: drawn before that, they would show it as a loss. A restart forgets them. */
const waiting = new Map<string, { amountWei: bigint; draw: (outWei: bigint) => void }>();
/** Call `draw` with what `unsold` brings in, once exactly that is sold. */
export const onceSold = (chain: string, unsold: Unsold, draw: (outWei: bigint) => void): unknown =>
  waiting.set(keyOf(chain, unsold.ca), { amountWei: unsold.amountWei, draw });

/** Count a leftover again. Null while that is not clear: its last sale may still go through, and until then nothing is sold again. */
export const countLeftover = async (l: Leftover, cc: ChainCtx): Promise<bigint | null> => ((await settle(cc.sent.slice(-1), cc)) ? recount(l, cc) : null);

/**
 * Sell a leftover, and add what it brings in to its position's PnL. The monitor and the button on a
 * card both come here.
 *
 * `gone`: there is nothing left to sell. `busy`: something is selling that token already. `unclear`:
 * see countLeftover(). Throws when it could not be sold.
 */
export async function sellLeftover(
  chain: string,
  ca: string,
  maxImpactPct: number,
): Promise<{ symbol: string; tokenId: string; amountLabel: string } | 'gone' | 'busy' | 'unclear'> {
  const key = keyOf(chain, ca);
  if (busy.has(key)) return 'busy';
  return alone(key, async () => {
    const listed = leftoverOf(chain, ca);
    if (!listed) return 'gone';
    const cc = ctxOf(listed);
    const amount = await countLeftover(listed, cc);
    if (amount === null) return 'unclear';
    const l = leftoverOf(chain, ca);
    if (!l) return 'gone';
    const again = (after: number) => setLeftover({ ...l, nextTry: Date.now() + after });
    again(RETRY.failed); // already now, so that a stop halfway does not start it over at once
    const { outWei, route } = await swapToBase(l.ca, amount, l.baseKind, cc, maxImpactPct).catch((e) => {
      // Relay is the route that says a sale is worth too little.
      const dust = /AMOUNT_TOO_LOW|too small|below minimum|\bminimum\b|dust/i.test(e.message);
      again(e.impact !== undefined ? RETRY.impact : dust ? RETRY.dust : RETRY.failed);
      throw e;
    });
    setLeftover({ ...l, amountWei: '0' });
    // The money only arrives NOW, long after the close entry was written. Without this
    // record the journal understates that position's PnL for good.
    journal.recordRecovery({ tokenId: l.tokenId, symbol: l.symbol, ca: l.ca, chain, baseKind: l.baseKind, amountWei: outWei });
    const card = waiting.get(key);
    waiting.delete(key);
    if (card?.amountWei === amount) card.draw(outWei);
    const base = baseOf(cc, l.baseKind);
    const amountLabel = `${Number(ethers.formatUnits(outWei, base.decimals)).toFixed(base.decimals >= 18 ? 6 : 2)} ${base.wrappable ? cc.nativeSymbol : base.symbol}`;
    console.log(`[sweep] ${l.symbol} (${cc.key}) → +${amountLabel} via ${route}`);
    return { symbol: l.symbol, tokenId: l.tokenId, amountLabel };
  });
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
  const key = keyOf(cc.key, c.token);
  return alone(key, async () => {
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

  // What an earlier close left of the same token is not this position's. The monitor sells it.
  const old = leftoverOf(cc.key, c.token);
  const owed = old ? covered(old, before) : 0n;
  const own = { chain: cc.key, venue: cc.venue, ca: c.token, symbol: c.symbol, baseKind: c.baseKind, tokenId: c.tokenId };
  const record = () => setLeftover({ ...(left > 0n || !old ? own : old), amountWei: `${owed + left}`, keepWei: `${before - owed}` });
  const above = (balance: bigint) => (balance > before ? balance - before : 0n);

  let left = above(after);
  if (left > 0n) record();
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
    record();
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
