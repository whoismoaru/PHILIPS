import { ethers } from 'ethers';
import type { ChainCtx } from './chains.js';
import { NATIVE } from './relay.js';
import type { Offer } from './swapRoute.js';
import { SLIP_MAX_PCT } from './tradeLimit.js';

/**
 * LI.FI (the engine behind Jumper) — a swap aggregator across hundreds of DEXes, used as an
 * extra QUOTE SOURCE in the best-of (swapRoute.ts). The highest output wins, which means the
 * deepest effective liquidity.
 *
 * SECURITY -- LI.FI returns a DYNAMIC target and spender. This hot wallet has no
 * stop-loss, so calldata from an API is never executed against an arbitrary address:
 *  - the transaction's `to` and `approvalAddress` MUST be this chain's official
 *    LiFiDiamond (allowlist below, taken from li.quest/v1/chains). Anything else is refused.
 *  - approve the EXACT amount to the diamond, never MaxUint256.
 *  - the API's `out` is an ESTIMATE; the caller still verifies the balance delta.
 */

const LIFI_API = 'https://li.quest/v1';
const TIMEOUT_MS = 8000;
/** How long a sent transaction is waited for. Past this it is up to the caller to find out what became of it. */
const WAIT_MS = 60_000;

/** LiFiDiamond per chainId — allowlist target/spender. Sumber: li.quest/v1/chains. */
const DIAMOND: Record<number, string> = {
  56: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE', // BSC
};

const isAllowed = (chainId: number, addr: string | undefined): boolean =>
  !!addr && !!DIAMOND[chainId] && addr.toLowerCase() === DIAMOND[chainId].toLowerCase();

/** LI.FI uses 0x000..0 for native, the same sentinel as ours. */
const tok = (a: string) => (a === NATIVE ? NATIVE : ethers.getAddress(a));

async function fetchQuote(params: Record<string, string>): Promise<any | null> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${LIFI_API}/quote?${new URLSearchParams(params)}`, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * What LI.FI offers for a swap on this chain, and the swap itself: the transaction that came with
 * the offer, so what was judged is what is sent. Throws when there is no offer.
 */
export async function lifiOffer(fromAddr: string, toAddr: string, amountWei: bigint, ctx: ChainCtx): Promise<Offer> {
  if (!DIAMOND[ctx.chainId]) throw new Error('LI.FI does not support this chain');
  const q = await fetchQuote({
    fromChain: String(ctx.chainId),
    toChain: String(ctx.chainId),
    fromToken: tok(fromAddr),
    toToken: tok(toAddr),
    fromAmount: amountWei.toString(),
    fromAddress: ctx.wallet.address,
    slippage: String(SLIP_MAX_PCT / 100),
  });
  if (!q?.estimate?.toAmount) throw new Error('LI.FI gave no quote');
  return { out: BigInt(q.estimate.toAmount), swap: () => send(q, fromAddr, amountWei, ctx) };
}

async function send(q: any, fromAddr: string, amountWei: bigint, ctx: ChainCtx): Promise<string[]> {
  const wallet = ctx.wallet;
  const tr = q.transactionRequest;
  const spender: string | undefined = q.estimate?.approvalAddress;
  // PINNED: the transaction target and the spender MUST be this chain's official diamond.
  // Anything else means the API is compromised or wrong -- abort before signing.
  if (!tr?.to || !isAllowed(ctx.chainId, tr.to)) {
    throw new Error(`unknown LI.FI target (${tr?.to}), refused for safety`);
  }
  if (fromAddr !== NATIVE && !isAllowed(ctx.chainId, spender)) {
    throw new Error(`unknown LI.FI spender (${spender}), refused for safety`);
  }
  const txHashes: string[] = [];
  // Approve the EXACT amount to the diamond, never MaxUint256. Native needs no approval.
  if (fromAddr !== NATIVE) {
    const erc = new ethers.Contract(
      fromAddr,
      ['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'],
      wallet,
    );
    const allowance: bigint = await erc.allowance(wallet.address, spender!);
    if (allowance < amountWei) {
      const atx = await erc.approve(spender!, amountWei);
      await atx.wait(1, WAIT_MS);
      txHashes.push(atx.hash);
    }
  }
  const tx = await wallet.sendTransaction({
    to: tr.to,
    data: tr.data,
    value: tr.value ? BigInt(tr.value) : 0n,
    ...(tr.gasLimit ? { gasLimit: BigInt(tr.gasLimit) } : {}),
  });
  const rc = await tx.wait(1, WAIT_MS);
  if (rc) txHashes.push(rc.hash);
  return txHashes;
}
