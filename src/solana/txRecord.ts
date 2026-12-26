/**
 * What a transaction did, from the chain's own record of it.
 *
 * Two balances say it too, as long as nothing else moves them in between and the node is up to
 * date. The record is about this one transaction, and never changes.
 */
import { SOL } from './bases.js';
import { solRpc, type SolRpcError } from './rpc.js';

type TokenBalance = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
export type TxRecord = {
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
    innerInstructions?: Array<{ instructions?: Array<{ programId?: string; data?: unknown }> }> | null;
  };
  transaction: { message: { accountKeys: Array<{ pubkey: string }> } };
};

/** What a node answers when it will never have it: no such method, no history, a version it cannot give. */
const NEVER = [-32601, -32602, -32011, -32015];

/**
 * The record of a transaction. Null when the node does not have it, not even after a while: right
 * after one landed, or under a rate limit, the first look can be empty.
 */
export async function txRecord(signature: string, patienceMs = 10_000): Promise<TxRecord | null> {
  for (const until = Date.now() + patienceMs; ; ) {
    try {
      // Version 1 has been on mainnet since 15 Sep 2026. Asked for up to 0, a node refuses those.
      const tx = await solRpc<TxRecord | null>('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }], 5_000, 1);
      if (tx?.meta) return tx;
    } catch (e) {
      if (NEVER.includes((e as SolRpcError).code!)) return null;
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 400));
  }
}

/** How much more of a token an owner has after it, over all the accounts they keep it in. */
export function tokenGain({ meta }: TxRecord, owner: string, mint: string): bigint {
  const held = (list: TokenBalance[] | null | undefined) =>
    (list ?? []).reduce((sum, b) => (b.owner === owner && b.mint === mint ? sum + BigInt(b.uiTokenAmount.amount) : sum), 0n);
  return held(meta.postTokenBalances) - held(meta.preTokenBalances);
}

/** The lamports on an account before and after it. Null when it has no part in it. */
export function lamportsOn({ meta, transaction }: TxRecord, account: string): { before: number; after: number } | null {
  const i = transaction.message.accountKeys.findIndex((k) => k.pubkey === account);
  return i < 0 ? null : { before: meta.preBalances[i], after: meta.postBalances[i] };
}

/** How many lamports more the wallet that paid for it has, wrapped or not, its fee not counted. */
export function solGain(tx: TxRecord, owner: string): bigint {
  const { before, after } = lamportsOn(tx, owner) ?? { before: 0, after: 0 };
  return BigInt(after - before + tx.meta.fee) + tokenGain(tx, owner, SOL.mint);
}
