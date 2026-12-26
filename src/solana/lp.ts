/**
 * Opening a single-sided Meteora DLMM position.
 *
 * This is the one place the Meteora SDK is used. Everything else on the Solana side reads
 * accounts directly, because reading is a decode; opening a position is not. It creates a
 * position account, initialises whichever bin arrays do not exist yet, wraps SOL, and
 * encodes a per-bin liquidity distribution -- several instructions whose layouts change
 * with the program. Hand-rolling that would be a bug farm holding real money.
 *
 * The SDK ships a broken ESM build (its anchor dependency uses a directory import that
 * Node refuses), so it is loaded through createRequire as CJS. Its CommonJS export IS the
 * DLMM class, with the named exports hung off it.
 *
 * Single-sided only, and always the BASE side, which is the same invariant the EVM paths
 * carry: deposit SOL or USDC into bins BELOW the active one and wait for price to fall
 * into the token. The token side is never deposited from the wallet; auto-flip (end of this
 * file) only re-shapes token a position already holds.
 */
import { highPriorityMicro } from './fees.js';
import { land, mayLand } from './land.js';
import { createRequire } from 'node:module';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { rpcUrl } from './rpc.js';
import { baseOfMint, SOL } from './bases.js';
import { binPrice } from './lbpair.js';
import { lamportsOn, tokenGain, txRecord, type TxRecord } from './txRecord.js';
import type { SolKeypair } from './keys.js';
import { encodeBase58 } from './addr.js';

const req = createRequire(import.meta.url);
/* eslint-disable @typescript-eslint/no-explicit-any */
const DLMM: any = req('@meteora-ag/dlmm');
const BN: any = req('bn.js');

/** A position account holds 70 bins, so a range spans at most 69 steps from the edge. */
export const MAX_BINS = 69;
/** An extended position grows past 70 bins, up to this; one account, one row. */
export const MAX_WIDE_BINS = 1400;

export type OpenPlan = {
  /** Bins the deposit is spread across. */
  bins: number;
  minBinId: number;
  maxBinId: number;
  activeBinId: number;
  /** The base being deposited. */
  baseSymbol: string;
  baseDecimals: number;
  /** True when the base is token X, which puts the range ABOVE the active bin instead. */
  baseIsX: boolean;
};

function connection(): Connection {
  const url = rpcUrl();
  if (!url) throw new Error('SOLANA_RPC_URL is not set');
  return new Connection(url, 'confirmed');
}

/**
 * How many bins a percentage range covers at this bin step.
 *
 * Each bin is (1 + binStep/10000) wide, so a range of p percent needs
 * log(1 - p/100) / log(1 + binStep/10000) of them. Rounded UP: a range that comes out
 * short would stop earning before the price the owner asked for.
 */
export function binsForRange(binStep: number, rangePct: number): number {
  if (!(binStep > 0) || !(rangePct > 0) || rangePct >= 100) return 1;
  const n = Math.ceil(Math.log(1 - rangePct / 100) / Math.log(1 / (1 + binStep / 10_000)));
  return Math.max(1, Math.min(MAX_BINS, n));
}

/** Bins a range needs, with no per-position cap: a ladder splits them across legs. */
export function binsForRangeUncapped(binStep: number, rangePct: number): number {
  if (!(binStep > 0) || !(rangePct > 0) || rangePct >= 100) return 1;
  return Math.max(1, Math.ceil(Math.log(1 - rangePct / 100) / Math.log(1 / (1 + binStep / 10_000))));
}

/**
 * The bins a single-sided range covers. The base as token Y sits below the active bin, as
 * token X above it, `bins` wide, never touching the active bin itself.
 *
 * `target` is a limit entry: the bin its target price falls in (see binAtRatio). The range
 * starts at the first bin priced at or below the target, so it starts buying only at the
 * target, and both ends are fixed by it. A DLMM bin trades at one price and binAtRatio
 * floors: with the base as Y the target's own bin is already at or below the target, so the
 * range starts there; with the base as X it sits at or above it, so the range starts one bin
 * past it. Starting one past it on the Y side too left the near edge a whole bin further off
 * (Apocrycoin, 19 Nov 2026: $358K for a $370K target at bin step 200, instead of $365K).
 * If the price has already passed the target the near end falls back against the active
 * bin; the far end does not move, so a limit is never dragged.
 */
export function binEdges(active: number, baseIsX: boolean, bins: number, target?: number): { minBinId: number; maxBinId: number } {
  const v = target ?? active;
  // The base as Y: its first bin is the target's own, or the one under the active bin.
  const top = target ?? active - 1;
  const r = baseIsX
    ? { minBinId: Math.max(active + 1, v + 1), maxBinId: v + bins }
    : { minBinId: top - bins + 1, maxBinId: Math.min(active - 1, top) };
  if (r.minBinId > r.maxBinId) throw new Error('The price has already fallen through the whole range of this limit entry.');
  return r;
}

/**
 * The bin the token's price is `ratio` times its price in the active bin. A bin's price is
 * (1 + binStep/10000)^id in Y per X, so the token is X (the base Y) when its price rises
 * with the id. Floored: the bin holding that price, whose edge never sits above it.
 */
export function binAtRatio(active: number, binStep: number, baseIsX: boolean, ratio: number): number {
  return Math.floor(active + ((baseIsX ? -1 : 1) * Math.log(ratio)) / Math.log(1 + binStep / 10_000));
}

/** One leg of a Solana ladder: its own bin span and its share of the deposit. */
export type LadderLeg = { minBinId: number; maxBinId: number; amount: bigint };

/**
 * Split `rangePct` below the price into `legs` positions, each its own contiguous span,
 * nearest the price first. Bid-ask weighting, the EVM ladder's rule: leg k gets weight
 * k+1, so the deepest leg holds the most -- buy the dip. Each leg is SPOT inside its span;
 * the legs together make the bid-ask shape. A span over the 69-bin position limit raises
 * the leg count until every leg fits. Legs never outnumber bins.
 */
export async function planLadder(
  pool: string,
  rangePct: number,
  legs: number,
  amount: bigint,
  /** 'even' splits a SPOT range wider than one position into equal parts. */
  weights: 'bidask' | 'even' = 'bidask',
  /** A limit entry's target bin, as in binEdges. */
  target?: number,
): Promise<{ plan: OpenPlan; legs: LadderLeg[] }> {
  const dlmm = await DLMM.create(connection(), new PublicKey(pool));
  const plan = await planOpen(pool, rangePct, target);
  const edge = binEdges(plan.activeBinId, plan.baseIsX, binsForRangeUncapped(Number(dlmm.lbPair.binStep), rangePct), target);
  const total = edge.maxBinId - edge.minBinId + 1;
  const n = Math.min(total, Math.max(legs, Math.ceil(total / MAX_BINS)));
  const per = Math.floor(total / n);
  const extra = total % n;
  const wsum = weights === 'even' ? BigInt(n) : BigInt((n * (n + 1)) / 2);
  const out: LadderLeg[] = [];
  let offset = 0;
  let given = 0n;
  for (let k = 0; k < n; k++) {
    const width = per + (k < extra ? 1 : 0);
    const near = offset, far = offset + width - 1; // distance from the range's near end, in bins
    offset += width;
    const amt = k === n - 1 ? amount - given : (amount * BigInt(weights === 'even' ? 1 : k + 1)) / wsum;
    given += amt;
    out.push(
      plan.baseIsX
        ? { minBinId: edge.minBinId + near, maxBinId: edge.minBinId + far, amount: amt }
        : { minBinId: edge.maxBinId - far, maxBinId: edge.maxBinId - near, amount: amt },
    );
  }
  return { plan: { ...plan, bins: total }, legs: out };
}

/** What the deposit would look like, without sending anything. */
export async function planOpen(
  pool: string,
  rangePct: number,
  /** A limit entry's target bin, as in binEdges. */
  target?: number,
): Promise<OpenPlan> {
  const dlmm = await DLMM.create(connection(), new PublicKey(pool));
  const active = await dlmm.getActiveBin();
  const binStep = Number(dlmm.lbPair.binStep);
  const xMint = dlmm.lbPair.tokenXMint.toBase58();
  const yMint = dlmm.lbPair.tokenYMint.toBase58();
  const baseX = baseOfMint(xMint);
  const baseY = baseOfMint(yMint);
  const base = baseX ?? baseY;
  if (!base) throw new Error('this pool is not quoted in SOL or USDC');
  const bins = Math.min(MAX_WIDE_BINS, binsForRangeUncapped(binStep, rangePct));
  const activeBinId = Number(active.binId);
  // The base side decides WHICH WAY the range points. With the base as token Y the deposit
  // sits below the active bin and converts as price falls; with the base as token X it is
  // the mirror image. Getting this backwards would open a position that is already fully
  // converted -- an instant market order, not a limit order.
  const baseIsX = !!baseX;
  const edge = binEdges(activeBinId, baseIsX, bins, target);
  return {
    bins: edge.maxBinId - edge.minBinId + 1,
    activeBinId,
    ...edge,
    baseSymbol: base.symbol,
    baseDecimals: base.decimals,
    baseIsX,
  };
}

/**
 * What opening this position costs in rent, as Meteora's own quote puts it. The position
 * account comes back on close; a bin array or bitmap extension this range is the first to
 * need is created by us and stays with the pool: that part is NOT refunded.
 */
export type OpenCost = { refundable: number; nonRefundable: number; total: number };

export async function quoteOpenCost(
  pool: string,
  rangePct: number,
  shape: 'bidask' | 'spot',
  span?: { minBinId: number; maxBinId: number },
  /** A limit entry's target bin, as in binEdges. */
  target?: number,
): Promise<OpenCost> {
  const dlmm = await DLMM.create(connection(), new PublicKey(pool));
  const plan = span ?? (await planOpen(pool, rangePct, target));
  const q = await dlmm.quoteCreatePosition({
    strategy: {
      minBinId: plan.minBinId,
      maxBinId: plan.maxBinId,
      strategyType: shape === 'bidask' ? DLMM.StrategyType.BidAsk : DLMM.StrategyType.Spot,
    },
  });
  const refundable = Number(q.positionCost) + Number(q.positionReallocCost ?? 0);
  const nonRefundable = Number(q.binArrayCost) + Number(q.bitmapExtensionCost);
  return { refundable, nonRefundable, total: refundable + nonRefundable };
}

export type OpenResult = { signature: string; position: string; plan: OpenPlan };

/**
 * Open the position. `amount` is in the BASE's own base units (lamports for SOL).
 *
 * `shape` matches the EVM setting: 'bidask' concentrates at the range edges, 'spot' spreads
 * evenly.
 */
export async function openPosition(
  pool: string,
  amount: bigint,
  rangePct: number,
  shape: 'bidask' | 'spot',
  kp: SolKeypair,
  /** A ladder leg's own span; without it the whole range is one position. */
  span?: { minBinId: number; maxBinId: number },
  /** A limit entry's target bin, as in binEdges; re-planned here against the live active bin. */
  target?: number,
): Promise<OpenResult> {
  const conn = connection();
  const dlmm = await DLMM.create(conn, new PublicKey(pool));
  const whole = await planOpen(pool, rangePct, target);
  const plan = span ? { ...whole, ...span, bins: span.maxBinId - span.minBinId + 1 } : whole;
  const user = Keypair.fromSeed(Buffer.from(kp.seed));
  const positionKp = Keypair.generate();
  const zero = new BN(0);
  const amt = new BN(amount.toString());
  if (plan.bins > MAX_BINS) {
    // Wider than one standard account: create an extended position (init + resize), then
    // deposit in chunks. Still ONE position, so it shows and closes as one row.
    const strategyType = shape === 'bidask' ? DLMM.StrategyType.BidAsk : DLMM.StrategyType.Spot;
    const create: Transaction = await dlmm.createExtendedEmptyPosition(plan.minBinId, plan.maxBinId, positionKp.publicKey, user.publicKey);
    const signature = await landTx(conn, create, [user, positionKp], pool, 'open');
    // The deposit is built and simulated against the NEW account: an RPC a slot behind
    // still sees it as missing (AccountOwnedByWrongProgram, JEANPHIL 25 Sep 2026).
    for (let i = 0; i < 15; i++) {
      const acc = await conn.getAccountInfo(positionKp.publicKey, 'confirmed').catch(() => null);
      if (acc && acc.owner.equals(dlmm.program.programId)) break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    // Built fresh on each try: a retry after a lagging RPC must not resend stale bytes.
    // The pool is re-read first: a moved active bin fails the deposit with
    // ExceededBinSlippageTolerance, and retrying against the cached bin fails every time.
    const build = async (): Promise<Transaction[]> => {
      await dlmm.refetchStates();
      return dlmm.addLiquidityByStrategyChunkable({
        positionPubKey: positionKp.publicKey,
        user: user.publicKey,
        totalXAmount: plan.baseIsX ? amt : zero,
        totalYAmount: plan.baseIsX ? zero : amt,
        strategy: { minBinId: plan.minBinId, maxBinId: plan.maxBinId, strategyType, singleSidedX: plan.baseIsX },
        slippage: 5,
      });
    };
    let done = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const deposits = await build();
        // Only the chunks not yet landed; each covers its own bins.
        for (const tx of deposits.slice(done)) {
          await landTx(conn, tx, [user], pool, 'deposit');
          done++;
        }
        break;
      } catch (e) {
        const { message } = e as Error;
        if (attempt < 2 && !mayLand(e)) {
          await new Promise((r) => setTimeout(r, 3_000));
          continue;
        }
        console.error(`[sol-lp] wide deposit failed after create ${positionKp.publicKey.toBase58()}:`, message);
        if (mayLand(e)) throw Object.assign(new Error(`the position was created; ${message}`), e);
        throw new Error(`the position was created but the deposit failed (${message.slice(0, 80)}); close it from /positions to get the rent back`);
      }
    }
    return { signature, position: positionKp.publicKey.toBase58(), plan };
  }
  for (let attempt = 0; ; attempt++) {
    await dlmm.refetchStates();
    const tx: Transaction = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: positionKp.publicKey,
      user: user.publicKey,
      // Only the base side is funded; the other side is zero. This is the single-side
      // invariant, in the one place it can actually be broken.
      totalXAmount: plan.baseIsX ? amt : zero,
      totalYAmount: plan.baseIsX ? zero : amt,
      strategy: {
        minBinId: plan.minBinId,
        maxBinId: plan.maxBinId,
        strategyType: shape === 'bidask' ? DLMM.StrategyType.BidAsk : DLMM.StrategyType.Spot,
      },
      // Same tolerance as the wide deposit. Unset, the SDK allows 3 bins of drift, and a
      // moving memecoin outran that on 27 Sep 2026 (ExceededBinSlippageTolerance, QSVwVvtJ…).
      slippage: 5,
    });
    try {
      // Its position key is used once, so a transaction can open at most one position.
      const signature = await landTx(conn, tx, [user, positionKp], pool, 'deposit');
      return { signature, position: positionKp.publicKey.toBase58(), plan };
    } catch (e) {
      // The active bin outran the tolerance while the tx was in flight. A failed tx is
      // atomic -- the position account was never created -- so the same key can go again
      // against the pool re-read.
      if (attempt > 0 || !JSON.stringify((e as Error).cause ?? '').includes('"Custom":6004')) throw e;
      console.log(`[sol-lp] ${pool} bin moved past tolerance, retrying once`);
    }
  }
}

/** Fee, sign, send, and stay with it to the end. A transaction that landed and failed has the chain's error as its `cause`. */
async function landTx(conn: Connection, tx: Transaction, signers: Keypair[], pool: string, what: string): Promise<string> {
  await addPriorityFee(tx, pool);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.signatures = [];
  tx.sign(...signers);
  const signature = encodeBase58(Uint8Array.from(tx.signature!));
  const err = await land({ base64: tx.serialize().toString('base64'), signature, lastValidBlockHeight }, what);
  if (err) throw new Error(`the ${what} failed on-chain (${signature})`, { cause: err });
  return signature;
}

/** A floor, so a quiet market still does not bid zero. */
const MIN_MICRO_LAMPORTS = 50_000;

/**
 * Add SetComputeUnitPrice at the official RPC's "high" rate for THIS pool: the 75th
 * percentile of what its own writers paid (fees.ts). No ceiling -- a bid below the going
 * rate does not land, it expires (23 Sep 2026, GIGACAT/SOL).
 */
async function addPriorityFee(tx: Transaction, pool: string): Promise<void> {
  const micro = Math.max(MIN_MICRO_LAMPORTS, (await highPriorityMicro(pool))?.micro ?? 0);
  tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }));
}

export type CloseResult = {
  signatures: string[];
  /** What came back on each side, principal plus claimed fees, in raw units. */
  baseOut: bigint;
  tokenOut: bigint;
  /** The fee share of baseOut + tokenOut, for the PnL card's fees box. */
  baseFee: bigint;
  tokenFee: bigint;
  baseMint: string;
  tokenMint: string;
  /** How much of its value that is: 1 for a position that is closed. */
  share: number;
  /** Why the rest is still in the pool, when some is. */
  open?: Error;
};

/**
 * Close a DLMM position: withdraw 100% from every bin, claim its fees, and close the account so its
 * rent comes back. Null when there is no such position any more.
 *
 * A wide position takes several transactions, and each of them pays out its own bins. When one
 * fails, the ones before it have paid: this throws only when nothing came out. Called again, it
 * takes what is left.
 *
 * What came out is read from the chain's record of the transactions. What the position says before
 * it closes can be off by a trade in between: 0 tokens, while 13,761 came out (Bagwork, 26 Sep 2026).
 */
export async function closePosition(pool: string, position: string, kp: SolKeypair): Promise<CloseResult | null> {
  const conn = connection();
  const dlmm = await DLMM.create(conn, new PublicKey(pool));
  const user = Keypair.fromSeed(Buffer.from(kp.seed));
  const key = new PublicKey(position);
  const [xMint, yMint]: string[] = [dlmm.lbPair.tokenXMint, dlmm.lbPair.tokenYMint].map((m) => m.toBase58());
  const baseIsX = !!baseOfMint(xMint);
  const [baseMint, tokenMint] = baseIsX ? [xMint, yMint] : [yMint, xMint];

  const pos = await dlmm.getPosition(key).catch(async (e: Error) => {
    if (await conn.getAccountInfo(key, 'confirmed')) throw e;
    return null;
  });
  if (!pos) return null;
  const pd: any = pos.positionData;
  const [x, y, fx, fy] = [pd.totalXAmount, pd.totalYAmount, pd.feeX, pd.feeY].map((v) => BigInt(String(v ?? '0').split('.')[0] || '0'));
  const held = baseIsX ? { base: x, token: y, baseFee: fx, tokenFee: fy } : { base: y, token: x, baseFee: fy, tokenFee: fx };
  const signatures: string[] = [];
  let open: Error | undefined;
  try {
    const txs: Transaction[] = Object.values(held).some((n) => n > 0n)
      ? await dlmm.removeLiquidity({
          user: user.publicKey,
          position: key,
          fromBinId: pd.lowerBinId,
          toBinId: pd.upperBinId,
          bps: new BN(10_000),
          shouldClaimAndClose: true,
        })
      : // Created, and its deposit never landed. It has no bins to withdraw from, which the SDK's
        // removeLiquidity crashes on ("reading 'binId'"). Closing it returns its rent.
        [await dlmm.closePositionIfEmpty({ owner: user.publicKey, position: pos })];
    for (const tx of txs) signatures.push(await landTx(conn, tx, [user], pool, 'close'));
  } catch (e) {
    if (!signatures.length) throw e;
    open = e as Error;
  }

  const records = await Promise.all(signatures.map((s) => txRecord(s, open ? 60_000 : undefined)));
  // Some of it came out and the node cannot say how much. Then nobody can, so it is not called closed or untouched.
  if (open && records.includes(null)) throw Object.assign(open, { landed: true });
  const last = records.at(-1);
  if (last && (lamportsOn(last, position)?.after ?? 0) > 0) open ??= new Error('the withdrawal went through, but the position is still open');
  // SOL is counted as it leaves the pool, since the wallet gets the rent with it. A token is counted
  // as it arrives, since some keep a part of every transfer.
  const gain = (r: TxRecord, mint: string) => (mint === SOL.mint ? -tokenGain(r, pool, mint) : tokenGain(r, kp.publicKey, mint));
  // Without the records it is what the position said it held.
  const known = records.length > 0 && !records.includes(null);
  const cameOut = (mint: string, said: bigint) => (known ? records.reduce((sum, r) => sum + gain(r!, mint), 0n) : said);
  const baseOut = cameOut(baseMint, held.base + held.baseFee);
  const tokenOut = cameOut(tokenMint, held.token + held.tokenFee);
  // In raw units of the base. A bin's price is Y per X.
  const perToken = binPrice(Number(dlmm.lbPair.binStep), Number(dlmm.lbPair.activeId)) ** (baseIsX ? -1 : 1);
  const worth = (base: bigint, token: bigint) => Number(base) + Number(token) * perToken;
  const share = open ? Math.min(1, worth(baseOut, tokenOut) / worth(held.base + held.baseFee, held.token + held.tokenFee) || 0) : 1;
  const part = (fee: bigint) => BigInt(Math.round(Number(fee) * share));
  return { signatures, baseOut, tokenOut, baseFee: part(held.baseFee), tokenFee: part(held.tokenFee), baseMint, tokenMint, share, open };
}

// ─── auto-flip ───────────────────────────────────────────────────────────────

/**
 * The bins a flipped position holds: the token side of its own range that is still beyond the
 * price, above the active bin for token X and below it for token Y (bin ids rise with X's
 * price). null when none is left, the price having gone back through the whole range.
 */
export function flipSpan(lower: number, upper: number, active: number, tokenIsX: boolean): [number, number] | null {
  const [lo, hi] = tokenIsX ? [Math.max(lower, active + 1), upper] : [lower, Math.min(upper, active - 1)];
  return lo <= hi ? [lo, hi] : null;
}

/**
 * Where the price at `active` sits in the range lower..upper, in percent of the way from Min
 * price to Max price, in PRICE rather than bins (the owner's "90% of the range", 20 Nov 2026):
 * 0 at Min, 100 at Max, beyond either end past it. Token prices, so a token-Y range reads the
 * same way round as a token-X one.
 */
export function rangePct(lower: number, upper: number, active: number, binStep: number, tokenIsX: boolean): number {
  const px = (bin: number) => Math.pow(1 + binStep / 10_000, tokenIsX ? bin : -bin);
  const a = px(lower), b = px(upper);
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return hi > lo ? ((px(active) - lo) / (hi - lo)) * 100 : 0;
}

export type FlipPlan = { instructions: TransactionInstruction[]; initBinArrays: TransactionInstruction[]; bins: [number, number]; tokenIn: bigint };

/**
 * The flip as one rebalance against the pool's state right now. Exported so a dry run can
 * simulate it for any position; flipToTokenSide is what sends it.
 */
export async function planFlip(dlmm: any, position: PublicKey, owner: PublicKey): Promise<FlipPlan | null> {
  await dlmm.refetchStates();
  const { positionData: pd } = await dlmm.getPosition(position);
  const active = Number(dlmm.lbPair.activeId);
  const tokenIsX = !baseOfMint(dlmm.lbPair.tokenXMint.toBase58());
  const bins = flipSpan(pd.lowerBinId, pd.upperBinId, active, tokenIsX);
  if (!bins) return null;
  const [lo, hi] = bins;
  const raw = (v: unknown) => BigInt(String(v ?? '0').split('.')[0] || '0');
  const tokenIn = (pd.positionBinData as any[])
    .filter((b) => b.binId >= lo && b.binId <= hi)
    .reduce((a, b) => a + raw(tokenIsX ? b.positionXAmount : b.positionYAmount), 0n);
  if (tokenIn <= 0n) return null;
  const minDelta = new BN(lo - active), maxDelta = new BN(hi - active);
  const withdraws = [{ minBinId: new BN(lo), maxBinId: new BN(hi), bps: new BN(10_000) }];
  const simulate = async (amount: bigint) => {
    const amt = new BN(amount.toString()), zero = new BN(0);
    // BID-ASK on the token side: the value per bin grows with its distance from the price.
    const p = DLMM.buildLiquidityStrategyParameters(
      tokenIsX ? amt : zero, tokenIsX ? zero : amt, minDelta, maxDelta,
      new BN(dlmm.lbPair.binStep), false, new BN(active),
      DLMM.getLiquidityStrategyParameterBuilder(DLMM.StrategyType.BidAsk),
    );
    const deposits = [{ minDeltaId: minDelta, maxDeltaId: maxDelta, x0: p.x0, deltaX: p.deltaX, y0: p.y0, deltaY: p.deltaY, favorXInActiveBin: false }];
    return dlmm.simulateRebalancePosition(position, pd, false, false, deposits, withdraws);
  };
  const side = (s: any, k: 'Deposited' | 'Withdrawn') => raw(s.simulationResult[`actualAmount${tokenIsX ? 'X' : 'Y'}${k}`]);
  let sim = await simulate(tokenIn);
  // Never deposit more than comes out: the wallet is not assumed to hold any of the token, and
  // a deposit a few units over the withdrawal would fail the whole flip. The shortfall, a
  // rounding crumb, stays in the wallet.
  const out = side(sim, 'Withdrawn'), put = side(sim, 'Deposited');
  if (put > out) sim = await simulate((tokenIn * out) / put - 1n);
  // Active-bin slippage 0: the ladder is laid out relative to the active bin, so a moved price
  // must fail the send (and be re-planned) rather than shift every bin of it.
  const { initBinArrayInstructions, rebalancePositionInstruction } = await dlmm.rebalancePosition(sim, new BN(0), owner, 1);
  return { instructions: rebalancePositionInstruction, initBinArrays: initBinArrayInstructions, bins, tokenIn };
}

export type FlipResult = { signature: string; bins: [number, number]; tokenIn: bigint };

/**
 * Auto-flip: a position the price fell through, now all token, re-shaped IN PLACE into a
 * BID-ASK sell ladder over the same bins -- more of the token the further up, so most of it
 * sells near the top on the way back.
 *
 * One rebalance_liquidity instruction takes the token out of those bins and puts it back, so
 * it lands whole or not at all: no step leaves the token sitting in the wallet, and the
 * position, its id and its entry stay. Same bins, so no new bin array and no rent beyond the
 * position's own. Fees stay in the position and are claimed at close. If the price came back
 * into the range first, only the bins still beyond it are re-shaped; the base side below the
 * price is left as it is.
 *
 * Each try re-reads the pool and re-plans. Running it again on a position it already flipped
 * lays the same ladder again, so a retry after a send whose fate was unknown cannot do harm.
 * null when no bin is left beyond the price; 'gone' when the position no longer exists.
 */
export async function flipToTokenSide(pool: string, position: string, kp: SolKeypair): Promise<FlipResult | 'gone' | null> {
  const conn = connection();
  const user = Keypair.fromSeed(Buffer.from(kp.seed));
  const dlmm = await DLMM.create(conn, new PublicKey(pool));
  for (let attempt = 0; ; attempt++) {
    try {
      // Closed meanwhile (by hand, on Meteora's site, by a take profit): nothing to flip, and
      // every retry would fail the same way.
      if (!(await conn.getAccountInfo(new PublicKey(position), 'confirmed'))) return 'gone';
      const plan = await planFlip(dlmm, new PublicKey(position), user.publicKey);
      if (!plan) return null;
      for (const ix of plan.initBinArrays) await landTx(conn, new Transaction().add(ix), [user], pool, 'bin array');
      const signature = await landTx(conn, new Transaction().add(...plan.instructions), [user], pool, 'flip');
      return { signature, bins: plan.bins, tokenIn: plan.tokenIn };
    } catch (e) {
      if (attempt >= 4) throw e;
      console.error(`[flip] ${position.slice(0, 8)} try ${attempt + 1} failed, re-planning:`, (e as Error).message.slice(0, 160));
      await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
    }
  }
}
