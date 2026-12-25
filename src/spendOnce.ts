import { ethers } from 'ethers';
import type { ChainCtx } from './chains.js';

/**
 * One swap, several routes, the money spent once.
 *
 * A route can fail after its swap went through: the node that answers is a block behind and still
 * shows the old balance, or the wait for the receipt breaks off. The next route would then sell, or
 * pay, the same amount a second time. So before another route is tried, the chain is asked whether
 * the last one spent anything.
 */
export type SwapResult = { outWei: bigint; txHashes: string[]; route: string };

/** How long a sent transaction gets to show up. BSC makes a block in under a second. */
const SETTLE_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the wallet holds of a token, at a block. Native counts with its wrapped form: some routes pay out in that. */
export async function held(token: string, ctx: ChainCtx, blockTag?: number): Promise<bigint> {
  const at = blockTag === undefined ? {} : { blockTag };
  const erc20 = (a: string) =>
    new ethers.Contract(a, ['function balanceOf(address) view returns (uint256)'], ctx.provider).balanceOf(ctx.wallet.address, at) as Promise<bigint>;
  if (token !== ethers.ZeroAddress) return erc20(token);
  const [native, wrapped] = await Promise.all([ctx.provider.getBalance(ctx.wallet.address, blockTag), erc20(ctx.wethAddress)]);
  return native + wrapped;
}

/**
 * Wait until none of these transactions can still land: each has its receipt, or its nonce went to
 * another one. Returns the block to read balances at, undefined for the latest; null when time ran out.
 */
export async function settle(txs: ChainCtx['sent'], ctx: ChainCtx): Promise<{ block?: number } | null> {
  const until = Date.now() + SETTLE_MS;
  for (let overtaken = 0; ; ) {
    const receipts = await Promise.all(txs.map((t) => ctx.provider.getTransactionReceipt(t.hash).catch(() => null)));
    const block = Math.max(0, ...receipts.map((r) => r?.blockNumber ?? 0)) || undefined;
    const open = txs.filter((_, i) => !receipts[i]);
    if (!open.length) return { block };
    const used = await ctx.provider.getTransactionCount(ctx.wallet.address).catch(() => 0);
    // Three looks in a row: a node a block behind the one that counted has no receipt yet either.
    overtaken = open.every((t) => t.nonce < used) ? overtaken + 1 : 0;
    if (overtaken >= 3) return { block };
    if (Date.now() > until) return null;
    await sleep(1_000);
  }
}

/**
 * Start a swap of `amountWei` that several routes may try, one after the other.
 *
 * `attempt` runs one and gives its result, or null when it failed with nothing spent, so the next
 * one may go. A route that failed but had swapped after all gives what really came back. It throws,
 * and no other route may be tried, when that cannot be told (`unsettled`) or when the money left
 * and nothing came back (`landed`).
 */
export async function spendOnce(from: string, to: string, amountWei: bigint, ctx: ChainCtx) {
  const errors: string[] = [];
  const both = (block?: number) => Promise.all([held(from, ctx, block), held(to, ctx, block)]);
  const before = await both().catch(() => null);
  const checked = new Set(ctx.sent);

  async function spent(route: string, why: string): Promise<SwapResult | null> {
    const txs = ctx.sent.filter((t) => !checked.has(t));
    if (!txs.length) return null; // it never got as far as sending
    const done = await settle(txs, ctx);
    let after: bigint[] | null = null;
    // A node that has not reached the block errors, so it is asked again rather than trusted.
    for (let i = 0; done && !after && i < 5; i++) after = await both(done.block).catch(() => sleep(1_500).then(() => null));
    const last = txs[txs.length - 1].hash;
    if (!before || !after) {
      throw Object.assign(new Error(`Sent, but it could not be confirmed yet, so no other route was tried (${last}). It may still go through.`), { unsettled: true });
    }
    const paid = before[0] - after[0];
    if (paid < amountWei / 10n) {
      for (const t of txs) checked.add(t); // approvals, or a swap that reverted
      return null;
    }
    const got = after[1] - before[1];
    if (paid >= (amountWei * 9n) / 10n && got > 0n) {
      console.log(`[swap] ${route} had gone through after all: ${last}`);
      return { outWei: got, txHashes: txs.map((t) => t.hash), route };
    }
    throw Object.assign(new Error(`The amount left the wallet but the swap did not finish, so no other route was tried (${last}). ${why}`), { landed: true });
  }

  async function attempt(route: string, run: () => Promise<{ outWei: bigint; txHashes: string[]; route?: string }>): Promise<SwapResult | null> {
    try {
      const r = await run();
      if (r.outWei <= 0n) throw new Error('nothing came back');
      return { route, ...r };
    } catch (e) {
      if ((e as { unsettled?: boolean }).unsettled) throw e; // a swap inside this route has already waited for the answer
      const why = (e as Error).message.slice(0, 80);
      // Every failed route is logged, also when the next one covers for it: otherwise it only shows
      // up on the day they all fail.
      console.log(`[swap] ${route} failed: ${why}`);
      errors.push(`${route}: ${why}`);
      return spent(route, why);
    }
  }
  return { attempt, errors };
}
