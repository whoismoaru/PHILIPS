import { ethers } from 'ethers';
import type { ChainCtx } from './chains.js';
import { config } from './config.js';
import { sendTxNonceSafe } from './core.js';
import type { Offer } from './swapRoute.js';
import { SLIP_MAX_PCT } from './tradeLimit.js';

export const NATIVE = '0x0000000000000000000000000000000000000000';
export const RELAY_API = 'https://api.relay.link';

/** What a wallet has to do for a quote, in order. `data` is the transaction itself. */
export type RelayStep = { kind: string; status: string; data?: any };
export type RelayQuote = { requestId: string; steps: RelayStep[]; details?: any };

/** One quote from Relay (relay.link), good to execute. When there is none it throws, with Relay's reason. */
export async function relayQuote(order: {
  user: string;
  recipient: string;
  originChainId: number;
  destinationChainId: number;
  originCurrency: string;
  destinationCurrency: string;
  amount: bigint;
}): Promise<RelayQuote> {
  if (!config.relay.apiKey) throw new Error('Relay needs RELAY_API_KEY in .env.');
  const res = await fetch(`${RELAY_API}/quote/v3`, {
    method: 'POST',
    // A hung quote must not hold up the command, and every tap after it.
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', 'x-api-key': config.relay.apiKey },
    body: JSON.stringify({ ...order, amount: order.amount.toString(), tradeType: 'EXACT_INPUT' }),
  });
  const q: any = await res.json().catch(() => ({}));
  // The code goes first: a failed route keeps only the start of its reason, and the monitor looks for it.
  if (!res.ok || !q.steps) throw new Error(`Relay gave no quote. ${q.errorCode ?? `HTTP ${res.status}`}: ${String(q.message ?? 'no reason given').slice(0, 120)}`);
  return q;
}

/**
 * The transactions a quote still needs, in order: with `to` for BSC, with `instructions` for Solana.
 * Relay can also ask for a signed message, which this bot does not give. Then nothing is sent,
 * rather than the part before it.
 */
export function relayTxs(q: RelayQuote, field: 'to' | 'instructions'): any[] {
  const todo = q.steps.filter((s) => s.status !== 'complete');
  if (!todo.length || todo.some((s) => s.kind !== 'transaction' || !s.data?.[field])) throw new Error('Relay asked for something this bot does not send.');
  return todo.map((s) => s.data);
}

/** What Relay offers for a swap on this chain, and the swap itself. Throws when there is no offer, with Relay's reason. */
export async function relayOffer(from: string, to: string, amountWei: bigint, ctx: ChainCtx): Promise<Offer> {
  const quote = await relayQuote({
    user: ctx.wallet.address,
    recipient: ctx.wallet.address,
    originChainId: ctx.chainId,
    destinationChainId: ctx.chainId,
    originCurrency: ethers.getAddress(from),
    destinationCurrency: ethers.getAddress(to),
    amount: amountWei,
  });
  return { out: BigInt(quote.details?.currencyOut?.amount ?? 0), swap: () => send(quote, ctx) };
}

async function send(quote: RelayQuote, ctx: ChainCtx): Promise<string[]> {
  const txHashes: string[] = [];
  for (const d of relayTxs(quote, 'to')) {
    // Swapping a token on one chain means ERC20 in and NO native. A step carrying
    // value > 0 is an anomaly -- unexpected relay calldata could drain the native
    // balance -- so refuse it. The other routes are still there, which makes refusing
    // here safe rather than fatal.
    const value = d.value ? BigInt(d.value) : 0n;
    if (value > 0n) {
      throw new Error(`relay step unexpectedly requires ${value} native on a token sell: aborted for safety`);
    }
    const tx = await sendTxNonceSafe(ctx.wallet as ethers.Wallet, { to: d.to, data: d.data, value });
    const rc = await tx.wait();
    if (rc) txHashes.push(rc.hash);
  }
  return txHashes;
}

/**
 * The slippage band for every swap the bot sends to a router itself: start at 1%, step to 3%,
 * 5%, then 10%, and never past it. 10 is a hard ceiling -- a caller asking for more is clamped
 * down, not honoured. It replaced a 5%-then-15% ladder that close and sweep used uncapped.
 * LI.FI takes the ceiling as its one tolerance.
 *
 * Relay is left out of this: its own default is already 1% (verified 2 Aug 2026 -- sending
 * slippageTolerance=300 actually loosened it to 3%), so it is left alone.
 */
export function slipLadder(max: number = SLIP_MAX_PCT): number[] {
  const cap = Math.min(max, SLIP_MAX_PCT);
  return [...new Set([1, 3, 5, 10].map((s) => Math.min(s, cap)))].filter((s) => s > 0);
}

/**
 * LI.FI is the primary router everywhere (swap in, swap out, bridge). A backup is
 * only used when LI.FI's rate is genuinely worse -- more than this tolerance below
 * the best alternative -- or when LI.FI cannot quote at all. Kept here so the swap
 * and bridge selectors cannot drift apart.
 */
export const LIFI_TOL = 0.015; // 1.5%
export const lifiPreferred = (lifi: bigint, bestOther: bigint): boolean =>
  lifi > 0n && lifi * 1000n >= bestOther * BigInt(Math.floor((1 - LIFI_TOL) * 1000));
