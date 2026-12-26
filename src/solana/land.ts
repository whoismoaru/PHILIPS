import { broadcastOfficial } from './fees.js';
import { rpcUrl, solRpc, type SolRpcError } from './rpc.js';

/** A signed transaction, and the height of the last block that can still take it. */
export type Signed = { base64: string; signature: string; lastValidBlockHeight: number };

/** What can still be asked about, later, when the node cannot say yet what became of a transaction. */
export type Pending = Omit<Signed, 'base64'>;
/** True when a transaction may still land, or has: nothing may be sent in its place. */
export const mayLand = (e: unknown): e is Error & Pending => !!(e as { unsettled?: boolean }).unsettled;

/**
 * What a node answers when it looked at a transaction and passed nothing on: the simulation
 * failed, a signature is wrong, the node is behind, or it could not read it. Any other failure
 * leaves open whether it got out.
 */
const TURNED_DOWN = [-32002, -32003, -32005, -32602];
/** How long the node gets to say what became of it. After about a minute no block can take it any more. */
const PATIENCE_MS = 180_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What the node says, null when it says nothing. */
const ask = <T>(method: string, params: unknown[]): Promise<T | null> => solRpc<T>(method, params, 5_000, 1).catch(() => null);

/** Send a signed transaction and stay with it until it is known what became of it. Ends like outcome(). */
export async function land({ base64, signature, lastValidBlockHeight }: Signed, what: string): Promise<unknown> {
  if (!rpcUrl()) throw new Error('No Solana RPC configured.');
  for (let i = 0; ; i++) {
    try {
      // Preflight defaults to 'finalized', ~13s behind: tokens a close just withdrew are not there
      // yet and the swap fails 0x1788 (insufficient funds) until they finalize.
      await solRpc('sendTransaction', [base64, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }], 10_000, 1);
      break;
    } catch (e) {
      const { code, message } = e as SolRpcError;
      // The node that simulates is behind the one that gave the blockhash (25 and 27 Sep 2026).
      if (i < 3 && /blockhash not found/i.test(message)) {
        await sleep(1_500);
        continue;
      }
      if (TURNED_DOWN.includes(code!) && !/already been processed/i.test(message)) throw e;
      console.error(`[sol] no clear answer to sending the ${what} (${signature}): ${message}`);
      break;
    }
  }
  // The SAME signed bytes again every 2s: a node drops a transaction it could not forward in time
  // (23 and 24 Sep 2026). Same signature, so it can land at most once.
  broadcastOfficial(base64);
  const again = setInterval(() => {
    void ask('sendTransaction', [base64, { encoding: 'base64', skipPreflight: true, maxRetries: 0 }]);
    broadcastOfficial(base64);
  }, 2_000);
  try {
    return await outcome({ signature, lastValidBlockHeight }, what);
  } finally {
    clearInterval(again);
  }
}

/**
 * What became of a transaction that was sent, asked until the node knows.
 *
 * Returns null when it went through, and what the chain says about it when it landed and failed.
 * Throws when it never landed, and with `unsettled` when the node cannot tell: then it may have,
 * and nothing may be sent in its place.
 */
export async function outcome({ signature, lastValidBlockHeight }: Pending, what: string, patienceMs = PATIENCE_MS): Promise<unknown> {
  const until = Date.now() + patienceMs;
  /** A slot after the last block that could take it. */
  let over: number | undefined;
  let absent = 0;
  for (let i = 1; Date.now() < until; i++) {
    // Polled rather than subscribed: one websocket for one confirmation is not worth the reconnect
    // handling. Every 0.5s: a 2s sleep held each swap up to 2s after it had already landed.
    await sleep(500);
    const seen = await ask<{ context: { slot: number }; value: Array<{ confirmationStatus?: string; err?: unknown } | null> }>(
      'getSignatureStatuses',
      [[signature], { searchTransactionHistory: true }],
    );
    const status = seen?.value?.[0];
    // An error is an outcome too: a transaction that lands and FAILS is not a completed one.
    if (status && status.confirmationStatus !== 'processed') return status.err ?? null;
    if (!seen || status) continue;
    // "Not there" only means something once it cannot come any more, and from a node that has seen
    // the last block it could be in. Said too early, the owner pays a second time.
    if (over !== undefined) {
      if (seen.context.slot >= over && ++absent >= 3) throw new Error(`the ${what} never landed (${signature}), so it is safe to try again`);
    } else if (i % 4 === 0) {
      const now = await ask<{ absoluteSlot: number; blockHeight: number }>('getEpochInfo', [{ commitment: 'confirmed' }]);
      if (now && now.blockHeight > lastValidBlockHeight) over = now.absoluteSlot;
    }
  }
  throw Object.assign(new Error(`the ${what} was sent, but the node cannot say whether it landed (${signature})`), { unsettled: true, signature, lastValidBlockHeight });
}
