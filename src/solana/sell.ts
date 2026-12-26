/** Selling tokens for SOL: what a close brought back, right away or later. */
import { SOL_SLIP_LADDER } from '../tradeLimit.js';
import * as jupiter from './jupiter.js';
import type { SolKeypair } from './keys.js';
import { mayLand, outcome, type Pending } from './land.js';
import { solGain, txRecord } from './txRecord.js';

/** What is worth less is sold at any price impact: it is not worth a second look. */
const DUST_LAMPORTS = jupiter.LAMPORTS / 1_000;

/**
 * Sell a token for SOL, unless that would move its price by more than this. Then it throws, with the
 * `impact` it would have. `tries` that failed before this one widen the slippage step by step.
 */
export async function sellForSol(mint: string, amount: bigint, maxImpactPct: number, tries: number, kp: SolKeypair): Promise<{ lamports: bigint; signature: string }> {
  const q = await jupiter.quote(mint, jupiter.WSOL, amount, SOL_SLIP_LADDER[Math.min(tries, SOL_SLIP_LADDER.length - 1)]);
  const impact = Number(q.priceImpactPct) * 100;
  if (impact > maxImpactPct && Number(q.outAmount) / Math.max(1 - impact / 100, 1e-9) > DUST_LAMPORTS)
    throw Object.assign(new Error(`Price impact is ${impact.toFixed(1)}%, above the ${maxImpactPct}% sell limit. Nothing was sold.`), { impact });
  const signature = await jupiter.executeSwap(q, kp);
  // What arrived, not what was quoted: the card has to match the wallet.
  const tx = await txRecord(signature);
  return { lamports: tx ? solGain(tx, kp.publicKey) : BigInt(q.outAmount), signature };
}

/** What a sale brought in after all, when the node could not say so at the time: 0 when it never went through, null while that is still not known. */
export async function lateSale(sale: Pending, owner: string): Promise<bigint | null> {
  try {
    if (await outcome(sale, 'swap', 10_000)) return 0n;
  } catch (e) {
    return mayLand(e) ? null : 0n;
  }
  const tx = await txRecord(sale.signature);
  return tx && solGain(tx, owner);
}
