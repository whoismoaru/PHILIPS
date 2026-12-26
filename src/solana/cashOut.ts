import { alone, bookOf, keyOf, leftoverOf, type Leftover, type Unsold } from '../cashOut.js';
import { sleep } from '../core.js';
import { SELL_IMPACT_PCT } from '../tradeLimit.js';
import { baseOfMint, SOL, USDC } from './bases.js';
import { splBalance, splSeen } from './holdings.js';
import type { SolKeypair } from './keys.js';
import { mayLand } from './land.js';
import { lbPair } from './lbpair.js';
import { closePosition } from './lp.js';
import { sellForSol } from './sell.js';
import * as solStore from './store.js';

/** Withdrawals that may fail in one close. After that the rest waits for another tap. */
const MAX_FAILURES = 3;
const MAX_SALES = 5;

/** What came out of one mint, in its own units, kept in step with the leftovers on file. */
type Purse = {
  name: string;
  got: bigint;
  fee: bigint; // how much of that is fees
  left: bigint; // still to sell
  sent: NonNullable<Leftover['sent']>;
  why?: { note: string; impact?: number }; // it could not be sold: the last reason
  lamports: bigint; // what its sales brought in
  book: ReturnType<typeof bookOf>;
};

/** What closing on Solana came to, all of it in lamports. */
export type SolCashOut = {
  /** How much of each position came out, 1 when it is closed. One that was gone already is left out. */
  out: Map<string, number>;
  /** Why some of it is still open, when some is. */
  open?: Error;
  lamports: bigint;
  /** The part of that which is fees. */
  fees: number;
  txHashes: string[];
  /** `feeShare`: the part of it which is fees. `sent`: it may be sold, but the node could not say so. */
  unsold: Array<Unsold & { feeShare: number; sent: boolean }>;
};

/**
 * Close a position, or every leg of a ladder, and sell what comes out for SOL: the token, and the
 * USDC of a USDC pool too (the owner's rule, 24 Sep 2026). How the sales went is added to `notes`.
 *
 * Never throws. A withdrawal that fails does not hold up the money of the ones before it: that is
 * sold first, and then the failed one gets another try, behind the others.
 */
export async function cashOut(
  c: { legs: Array<{ pool: string; position: string }>; mint: string; symbol: string; tokenId: string },
  kp: SolKeypair,
  notes: string[],
  progress: (leg: number) => Promise<unknown>,
): Promise<SolCashOut> {
  // Both sides of the pool, other than SOL. One opened elsewhere can have neither SOL nor USDC in it.
  const pool = await lbPair(c.legs[0].pool).catch(() => null);
  const mints = [...new Set([c.mint, ...(pool ? [pool.tokenX, pool.tokenY] : [USDC.mint])])].filter((m) => m !== SOL.mint);
  return alone(mints.map((m) => keyOf('solana', m)), async () => {
    const purse = async (mint: string): Promise<[string, Purse]> => {
      const name = mint === c.mint ? 'token' : (baseOfMint(mint)?.symbol ?? `${mint.slice(0, 4)}…`);
      const old = leftoverOf('solana', mint);
      // A balance that cannot be read is what it was when it was last counted.
      const before = await splBalance(kp.publicKey, mint).catch(() => (old ? BigInt(old.amountWei) + BigInt(old.keepWei) : 0n));
      const book = bookOf({ chain: 'solana', ca: mint, symbol: mint === c.mint ? c.symbol : name, baseKind: 'weth', tokenId: c.tokenId }, before);
      return [mint, { name, got: 0n, fee: 0n, left: 0n, sent: [], lamports: 0n, book }];
    };
    const purses = new Map(await Promise.all(mints.map(purse)));
    const out = new Map<string, number>();
    const txHashes: string[] = [];
    let [lamports, fees] = [0n, 0];
    let open: Error | undefined;

    const take = (mint: string, amount: bigint, fee: bigint): void => {
      const p = purses.get(mint);
      if (mint === SOL.mint) [lamports, fees] = [lamports + amount, fees + Number(fee)];
      else if (p && amount > 0n) {
        [p.got, p.fee, p.left] = [p.got + amount, p.fee + fee, p.left + amount];
        p.book(p.left, p.sent); // before it is sold, so that a stop halfway does not lose it
      }
    };
    const sellAll = async (): Promise<void> => {
      for (const [mint, p] of purses) if (p.left > 0n) txHashes.push(...(await sell(mint, p, kp, notes)));
    };

    const todo = c.legs.filter((l) => !solStore.isClosed(l.position));
    for (let failures = 0; todo.length && failures < MAX_FAILURES; ) {
      const { pool, position } = todo[0];
      await progress(c.legs.length - todo.length + 1).catch(() => {});
      try {
        const r = await closePosition(pool, position, kp);
        const entry = solStore.getEntry(position);
        if (!r && entry && !solStore.settled(entry)) throw new Error('the node does not know this position yet');
        if (r) {
          const had = out.get(position) ?? 0;
          out.set(position, r.open ? had + (1 - had) * r.share : 1);
          txHashes.push(...r.signatures);
          take(r.baseMint, r.baseOut, r.baseFee);
          take(r.tokenMint, r.tokenOut, r.tokenFee);
          if (r.open) throw r.open;
        }
        solStore.markClosed(position);
        todo.shift();
      } catch (e) {
        open = e as Error;
        console.error(`[sol-close] ${position} failed:`, open.message);
        // Some of it may have come out unseen. Another try would count that as lost.
        if (mayLand(e) || (e as { landed?: boolean }).landed) break;
        todo.push(todo.shift()!);
        await sellAll();
        if (++failures < MAX_FAILURES) await sleep(1_500);
      }
    }
    await sellAll();

    const unsold: SolCashOut['unsold'] = [];
    for (const [ca, p] of purses) {
      const feeShare = p.got > 0n ? Math.min(1, Number(p.fee) / Number(p.got)) : 0;
      const amountWei = p.sent.reduce((sum, s) => sum + BigInt(s.amountWei), p.left);
      if (amountWei > 0n) unsold.push({ ca, amountWei, impact: p.why?.impact, feeShare, sent: p.left === 0n });
      if (p.why) notes.push(p.why.note);
      lamports += p.lamports;
      fees += Number(p.lamports) * feeShare;
    }
    return { out, open: todo.length ? open : undefined, lamports, fees, txHashes, unsold };
  });
}

/** Sell what a purse holds, as far as that goes now. The rest is on the list of leftovers, for the monitor. Gives the signature of the sale. */
async function sell(mint: string, p: Purse, kp: SolKeypair, notes: string[]): Promise<string[]> {
  p.why = undefined;
  for (let i = 1, refused = 0; ; i++) {
    // The node that simulates the swap can be a slot behind the withdrawal and not see the tokens
    // yet: 0x1788, insufficient funds (COLLECT, 25 Sep 2026: 4 tries failed, the same swap passed 7s
    // later). So the wallet is watched until they show, and never asked for more than it has.
    const amount = await splSeen(kp.publicKey, mint, p.left);
    try {
      const { lamports, signature } = await sellForSol(mint, amount, SELL_IMPACT_PCT, i - 1, kp);
      p.lamports += lamports;
      p.left = 0n;
      p.book(0n, p.sent);
      notes.push(`Swap: ${p.name} → SOL via Jupiter`);
      return [signature];
    } catch (e) {
      const { message, impact } = e as Error & { impact?: number };
      console.error(`[sol-close] ${p.name} -> SOL try ${i} failed:`, message.slice(0, 160));
      if (mayLand(e)) {
        p.sent.push({ signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight, amountWei: `${amount}` });
        p.left = 0n;
        p.book(0n, p.sent);
        notes.push(`${p.name} → SOL: ${message}. The bot keeps looking, and adds it to this PnL. Check /portfolio before you sell it again`);
        return [];
      }
      // One quote can be off, when the best pool is left out of it for a moment.
      if (i < MAX_SALES && (impact === undefined || ++refused < 2)) {
        await sleep(1_500);
        continue;
      }
      const note =
        impact === undefined
          ? `Swap ${p.name} → SOL failed: ${message.slice(0, 140)}`
          : `${p.name === 'token' ? 'Token' : p.name} not sold: that would move its price by ${impact.toFixed(1)}%, more than the ${SELL_IMPACT_PCT}% limit`;
      p.why = { note, impact };
      return [];
    }
  }
}
