import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseOf, isStableBase, type BaseKind, type ChainCtx } from './chains.js';
import { sleep } from './core.js';
import { isMine, ownerOf } from './owner.js';
import { swapTokenToEthRobust, swapTokenToStableRobust } from './relay.js';
import { held } from './spendOnce.js';
import { writeJson } from './store.js';

/**
 * Selling the tokens a closed BSC position brought back, and only those.
 *
 * They land among tokens of the same kind that were in the wallet already or are bought later.
 * So the amount is measured as the position closes, and written down before anything is sold.
 * What cannot be sold then, because every route fails or the bot stops halfway, is sold by the
 * monitor later: that amount, never the whole balance.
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

/** Sell a token into the asset its position was opened with. */
export function swapToBase(token: string, amount: bigint, kind: BaseKind, cc: ChainCtx): Promise<{ outWei: bigint; txHashes: string[]; route: string }> {
  if (isStableBase(kind)) return swapTokenToStableRobust(token, amount, baseOf(cc, kind).address, cc);
  return swapTokenToEthRobust(token, amount, cc).then((r) => ({ outWei: r.outEthWei, txHashes: r.txHashes, route: r.route }));
}

/** The wallet's balance of a token before a close. Null when no node will say, and then nothing may be sold. */
export async function heldBefore(token: string, cc: ChainCtx): Promise<bigint | null> {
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

/**
 * Sell what a close brought back, repeating while a swap leaves some of it, and add each step to
 * the card's `notes`. The position is already gone from its pool here, so this never throws.
 */
export async function sellProceeds(
  c: {
    token: string;
    symbol: string;
    tokenId: string;
    baseKind: BaseKind;
    before: bigint | null; // heldBefore(), from before the close was sent
    closeTx: string | undefined; // the close's last transaction
  },
  cc: ChainCtx,
  notes: string[],
): Promise<{ baseOut: bigint; txHashes: string[]; leftover: boolean }> {
  const { before } = c;
  const txHashes: string[] = [];
  let baseOut = 0n;
  const after = before === null ? null : await heldAfter(c.token, c.closeTx, cc).catch(() => null);
  if (before === null || after === null) {
    notes.push('The token balance could not be read, so nothing was sold. It is in your wallet, use /swap to sell it.');
    return { baseOut, txHashes, leftover: false };
  }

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
    try {
      const r = await swapToBase(c.token, left, c.baseKind, cc);
      baseOut += r.outWei;
      txHashes.push(...r.txHashes);
      const into = isStableBase(c.baseKind) ? baseOf(cc, c.baseKind).symbol : cc.nativeSymbol;
      notes.push(`Swap ${n}: token → ${into} via ${r.route.replace(/-stable\b/, '')}`);
      now = await heldAfter(c.token, r.txHashes.at(-1), cc).then(above, () => 0n);
    } catch (e) {
      notes.push(`Swap attempt ${n} failed: ${(e as Error).message.slice(0, 140)}`);
      // ORPHAN GUARD: a swap error is sometimes FALSE — the tx (on a nonce clash, say) was
      // quietly sent and lands a few blocks later (the LIGER #774283 case: the token sold but
      // the bot believed it had failed, so PnL came out wrong). So check whether the token
      // actually LEFT the wallet before giving up: if it did, the rest is sold as usual.
      for (let probe = 0; probe < 4 && now >= left; probe++) {
        await sleep(4000);
        now = await held(c.token, cc).then(above, () => left);
      }
      if (now < left) notes.push('↳ but the token left the wallet: the swap actually landed (orphaned tx). Recounting.');
    }
    if (now >= left) break; // nothing was sold, so another try right away is no use
    left = now;
    record();
  }
  return { baseOut, txHashes, leftover: left > 0n };
}
