/**
 * What the bot knows about the Solana positions IT opened.
 *
 * The chain holds the position but not the trade: an account says how much liquidity sits
 * in which bins, never what was deposited or when. Without that there is no entry to
 * measure against, and /positions can only ever say "entry unknown" -- which is exactly
 * what it said for the first Solana row.
 *
 * Positions opened elsewhere (Meteora's own site, another bot) are still shown; they simply
 * have no entry, and the card says so rather than inventing one.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from '../store.js';
import { ownerOf, isMine } from '../owner.js';

const FILE = join(process.cwd(), 'data', 'solpositions.json');

export type SolEntry = {
  position: string;
  pool: string;
  /** The token that was LP'd against the base. */
  mint: string;
  symbol: string;
  baseSymbol: string;
  /** Deposit in the BASE's own base units, as a decimal string: lamports for SOL. */
  entryBase: string;
  openedAt: number;
  /** The range as opened, for the card. */
  rangePct: number;
  bins: number;
  /** Dollars per base unit when it opened (SOL price, or 1 for USDC), for a dollar PnL. */
  entryUsd?: number;
  /** Market cap and pool price (base per token) captured together once, so the card's
   *  range bounds are fixed ratios of one snapshot instead of drifting with every read. */
  anchorMcap?: number;
  anchorPrice?: number;
  /** A ladder's legs share one id; each leg is still its own position. */
  groupId?: string;
  legIndex?: number;
  legCount?: number;
  /** 'spot' when a wide SPOT range was split into equal positions; empty means bid-ask. */
  shape?: 'spot' | 'bidask';
  /** The Solana address that opened it (owner.ts). */
  wallet?: string;
  /** Auto-flip, armed from the position card (🔁): 'armed' waits for the price to fall through
   *  the whole range, 'flipping' is that moment until the re-shape lands, 'flipped' is the
   *  BID-ASK sell ladder it became. flipBins is the range, flipTokenIsX which way the token's
   *  price runs with the bin id, flipMcap the range's Min and Max as market cap, for cards. */
  autoFlip?: 'armed' | 'flipping' | 'flipped';
  flipBins?: [number, number];
  flipTokenIsX?: boolean;
  flipMcap?: [number, number];
};

let cache: Record<string, SolEntry> | null = null;

function load(): Record<string, SolEntry> {
  if (cache) return cache;
  cache = {};
  if (existsSync(FILE)) {
    try {
      cache = JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, SolEntry>;
    } catch {
      // A corrupt file loses the entries, not the positions: they are still on-chain and
      // still listed, just without a PnL.
      cache = {};
    }
  }
  return cache;
}

const mine = (e: SolEntry | undefined) => !!e && isMine('solana', e.wallet);
export const getEntry = (position: string): SolEntry | undefined => {
  const e = load()[position];
  return mine(e) ? e : undefined;
};
/** Every entry of this wallet. */
export const all = (): SolEntry[] => Object.values(load()).filter(mine);
/** Every leg of one ladder, nearest the price first. */
export const group = (groupId: string): SolEntry[] =>
  Object.values(load())
    .filter((e) => mine(e) && e.groupId === groupId)
    .sort((a, b) => (a.legIndex ?? 0) - (b.legIndex ?? 0));

export function record(e: SolEntry): void {
  if (isClosed(e.position)) return; // read before it closed
  const next = { ...load(), [e.position]: { ...e, wallet: e.wallet ?? ownerOf('solana') } };
  cache = next;
  writeJson(FILE, next);
}

/** Drop entries whose positions are gone from the chain, so the file does not grow forever. */
export function forget(positions: string[]): void {
  const cur = load();
  const next = Object.fromEntries(Object.entries(cur).filter(([k]) => !positions.includes(k)));
  if (Object.keys(next).length === Object.keys(cur).length) return;
  cache = next;
  writeJson(FILE, next);
}

/** Positions that were closed since the bot started, with the ladder they were part of. An address is used once, so a node that still lists one is behind. */
const closed = new Map<string, string | undefined>();
export const isClosed = (position: string): boolean => closed.has(position);
/** What is still open of the ladder a closed position was part of. */
export const restOf = (position: string): SolEntry[] => group(closed.get(position) ?? '');
export function markClosed(position: string): void {
  closed.set(position, load()[position]?.groupId);
  try {
    forget([position]);
  } catch (e) {
    console.error('[sol] a closed position is still on file:', (e as Error).message); // no reason to stop a close halfway
  }
}

/** Whether every node in service knows this position by now. One that is minutes behind is taken out of service. */
export const settled = (e: SolEntry): boolean => Date.now() - e.openedAt > 2 * 60_000;
