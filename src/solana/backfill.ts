/**
 * The entry for a position the bot did not open.
 *
 * A DLMM position account carries no cost basis and no opening time, so a position created
 * on Meteora's own site showed "PnL: — (entry unknown)" and an empty age forever. Both are
 * recoverable from the position's own transaction history: DLMM emits an event for every
 * change in liquidity (self-CPI), carrying both amounts and the active bin.
 *
 * The TOKEN side counts too, valued in base at that bin. Counting base alone left a
 * token-side position with no entry at all: HUNG 6EH5 (12 Nov 2026) was opened with
 * 159,100 HUNG and 0 SOL, so it never got an entry, and PHILIPS closed it with no PnL card
 * and nothing in /pnl.
 *
 * What was taken out again comes off, at what it was worth by then, so the PnL is that of the
 * position's whole life. Fees are not in it: a claim says nothing about the deposit.
 *
 * All of the history has to be read for that, back to the transaction that created the position.
 * An entry is stored once and never read again, so with a part missing there is none.
 */
import { decodeBase58, toBeArray } from 'ethers';
import { encodeBase58 } from './addr.js';
import { solRpc } from './rpc.js';
import { lbPair, binPrice } from './lbpair.js';
import { lamportsOn, txRecord, type TxRecord } from './txRecord.js';

/** The longest history that is read. Each transaction is a request of its own. */
const MAX_TXS = 60;
const AT_ONCE = 4;

export type SolEntryFacts = { entryBaseRaw: bigint; openedAt: number };

const DLMM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
// Anchor's event-CPI tag, then the discriminator of the event. Layout after them, for both of
// these: lb_pair, from, position (32 bytes each), amounts [u64; 2] (X, Y), active_bin_id i32.
const EVENT_TAG = 'e445a52e51cb9a1d';
const ADD_LIQUIDITY = '1f5e7d5ae3343dba';
const REMOVE_LIQUIDITY = '74f461e8671f983a';
// Meteora's own site opens with RebalanceLiquidity, which emits Rebalancing instead: lb_pair,
// position, owner, active_bin_id i32 (112), then x_withdrawn, x_added, y_withdrawn, y_added,
// x_fee, y_fee as u64. HOGE 4cmC4 (16 Nov 2026) was opened that way and closed with no PnL card.
const REBALANCING = '006d75b33d5bc7c8';

/** What a rebalance takes from the wallet on one side. What came out and the position's own fees pay for what goes in first. */
const net = (out: bigint, into: bigint, fee: bigint): bigint => (into > out + fee ? into - out - fee : into < out ? into - out : 0n);

/** Every change in the liquidity of `position` in one transaction: [amountX, amountY, activeBin], below zero for what was taken out. */
export function liquidityEvents(tx: any, position: string): Array<[bigint, bigint, number]> {
  const out: Array<[bigint, bigint, number]> = [];
  for (const g of tx?.meta?.innerInstructions ?? []) {
    for (const ix of g.instructions ?? []) {
      if (ix.programId !== DLMM || typeof ix.data !== 'string') continue;
      let d: Buffer;
      try {
        d = Buffer.from(toBeArray(decodeBase58(ix.data))); // the event tag leads with 0xe4, so no zero bytes are lost
      } catch {
        continue;
      }
      if (d.length < 132 || d.subarray(0, 8).toString('hex') !== EVENT_TAG) continue;
      const kind = d.subarray(8, 16).toString('hex');
      const u64 = (at: number) => d.readBigUInt64LE(at);
      if ((kind === ADD_LIQUIDITY || kind === REMOVE_LIQUIDITY) && encodeBase58(d.subarray(80, 112)) === position) {
        const sign = kind === ADD_LIQUIDITY ? 1n : -1n;
        out.push([sign * u64(112), sign * u64(120), d.readInt32LE(128)]);
      } else if (kind === REBALANCING && d.length >= 164 && encodeBase58(d.subarray(48, 80)) === position)
        out.push([net(u64(116), u64(124), u64(148)), net(u64(132), u64(140), u64(156)), d.readInt32LE(112)]);
    }
  }
  return out;
}

/** Null when it cannot be told for certain. */
export async function backfillEntry(position: string, pool: string, baseMint: string): Promise<SolEntryFacts | null> {
  const [lp, history] = await Promise.all([
    lbPair(pool),
    // The newest first.
    solRpc<Array<{ signature: string; blockTime: number | null; err: unknown }>>('getSignaturesForAddress', [position, { limit: MAX_TXS, commitment: 'confirmed' }]),
  ]);
  if (!lp) return null;
  const baseIsX = lp.tokenX === baseMint;
  const sigs = history.filter((s) => !s.err);
  let entry = 0n;
  for (let i = 0; i < sigs.length; i += AT_ONCE) {
    const some = sigs.slice(i, i + AT_ONCE);
    const txs: Array<TxRecord | null> = await Promise.all(some.map((s) => txRecord(s.signature, 3_000)));
    for (const [n, tx] of txs.entries()) {
      if (!tx) return null;
      // Raw bin price is Y raw per X raw, so no decimals apply.
      for (const [x, y, active] of liquidityEvents(tx, position)) {
        const px = binPrice(lp.binStep, active);
        entry += baseIsX ? x + BigInt(Math.round(Number(y) / px)) : y + BigInt(Math.round(Number(x) * px));
      }
      // The one that created it. What is older belongs to a position that had this address before.
      const { blockTime } = some[n];
      if (lamportsOn(tx, position)?.before === 0) return entry > 0n && blockTime ? { entryBaseRaw: entry, openedAt: blockTime * 1000 } : null;
    }
  }
  return null;
}
