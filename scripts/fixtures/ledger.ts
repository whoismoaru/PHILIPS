/**
 * A Solana that makes blocks, takes signed transactions and says what became of them, unless a test
 * keeps it from doing so. Jupiter and Meteora hand out transactions here that it knows how to carry
 * out, so a test can count what really happened to the money.
 */
import { createRequire } from 'node:module';
import { solana, web } from './bot.js';
import { solPositions, solTokens, WSOL } from './market.js';
// After the fixtures: it keeps the fetch it finds as it loads.
import { PublicKey, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { encodeBase58 } from '../../src/solana/addr.js';

/** What one transaction does once it is in a block. */
type Deed = { what: string; does?: () => void };
type Fate = { after: number; err?: unknown };
type Taken = Deed & { owner: string; at: number; last: number; fate: Fate | null; done?: { slot: number; before: Map<string, bigint>; after: Map<string, bigint> } };

const honest = {
  /** The time between two blocks. A transaction can get into the 150 that follow its blockhash. */
  blockMs: 400,
  /** What becomes of a transaction the node takes: in a block after so many ms, or never. Asked once for each. */
  fate: (_what: string): Fate | null => ({ after: 1_000 }),
  /** Called before the node does anything. A throw turns the request down. */
  refuses: (_method: string): void => {},
  /** Called when it has done its work. A throw is an answer that never arrives. */
  loses: (_method: string): void => {},
  /** How many blocks behind the node is that is asked for the status of a transaction. */
  behind: 0,
};
export const ledger = {
  ...honest,
  /** What landed and did not fail, in order. */
  landed: [] as string[],
  /** Every transaction the node ever took, by signature. */
  taken: new Map<string, Taken>(),
  /** Tokens in the wallet, by mint. */
  tokens: new Map<string, bigint>(),
  sol: 5_000_000_000n,
  /** Start again with an honest node. */
  heal: (): void => void Object.assign(ledger, honest),
};

const deeds: Deed[] = [];
const PROGRAM = new PublicKey('Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo');
/** The instruction that stands for a deed: its number is all the data it has. */
export function deed(what: string, does?: () => void, ...signers: PublicKey[]): TransactionInstruction {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(deeds.push({ what, does }) - 1);
  return new TransactionInstruction({ programId: PROGRAM, keys: signers.map((pubkey) => ({ pubkey, isSigner: true, isWritable: true })), data });
}
export const add = (mint: string, n: bigint): void => (mint === WSOL ? void (ledger.sol += n) : void ledger.tokens.set(mint, (ledger.tokens.get(mint) ?? 0n) + n));

let [grown, since] = [1_000, Date.now()];
let pace = ledger.blockMs;
/** The height of the chain. A new pace counts from now on. */
function height(): number {
  if (pace !== ledger.blockMs) [grown, since, pace] = [grown + (Date.now() - since) / pace, Date.now(), ledger.blockMs];
  return Math.floor(grown + (Date.now() - since) / pace);
}
const hashes = new Map<string, number>();
function freshHash(): { blockhash: string; lastValidBlockHeight: number } {
  const blockhash = encodeBase58(Uint8Array.from({ length: 32 }, () => Math.floor(Math.random() * 256)));
  const lastValidBlockHeight = height() + 150;
  hashes.set(blockhash, lastValidBlockHeight);
  return { blockhash, lastValidBlockHeight };
}

/** Put into blocks what is due by now. */
export function mine(): void {
  for (const t of ledger.taken.values()) {
    if (t.done || !t.fate || Date.now() < t.at + t.fate.after) continue;
    const slot = height() - Math.floor((Date.now() - t.at - t.fate.after) / ledger.blockMs);
    if (slot > t.last) {
      t.fate = null; // too late for any block it was good for
      continue;
    }
    const before = new Map(ledger.tokens);
    if (!t.fate.err) (ledger.landed.push(t.what), t.does?.());
    t.done = { slot, before, after: new Map(ledger.tokens) };
  }
}

solana.push((method, p) => {
  mine();
  ledger.refuses(method);
  const answer = reply(method, p);
  ledger.loses(method);
  return answer;
});
function reply(method: string, p: any[]): any {
  const context = { slot: height() };
  if (method === 'getLatestBlockhash') return { context, value: freshHash() };
  if (method === 'getBlockHeight') return height();
  if (method === 'getEpochInfo') return { absoluteSlot: height(), blockHeight: height(), epoch: 1, slotIndex: 1, slotsInEpoch: 432_000 };
  if (method === 'getRecentPrioritizationFees') return [];
  if (method === 'getBalance') return { context, value: Number(ledger.sol) };
  if (method === 'getTokenAccountsByOwner') {
    const held = [...ledger.tokens].filter(([mint, n]) => n > 0n && (!p[1].mint || p[1].mint === mint));
    const account = (mint: string, n: bigint) => ({ lamports: 1, owner: PROGRAM.toBase58(), executable: false, rentEpoch: 0, data: { program: 'spl-token', space: 165, parsed: { info: { mint, tokenAmount: { amount: `${n}`, decimals: 6, uiAmount: Number(n) / 1e6 } } } } });
    // Asked by program, a wallet's tokens come back once for each of the two.
    return { context, value: p[1].programId?.startsWith('Tokenz') ? [] : held.map(([mint, n]) => ({ pubkey: mint, account: account(mint, n) })) };
  }
  if (method === 'getSignatureStatuses') {
    const slot = context.slot - ledger.behind;
    const status = (t?: Taken) => (t?.done && t.done.slot <= slot ? { slot: t.done.slot, confirmations: 5, err: t.fate!.err ?? null, confirmationStatus: 'confirmed' } : null);
    return { context: { slot }, value: p[0].map((s: string) => status(ledger.taken.get(s))) };
  }
  if (method === 'getTransaction') {
    const t = ledger.taken.get(p[0]);
    if (!t?.done) return null;
    const tokens = (have: Map<string, bigint>) => [...have].map(([mint, n], accountIndex) => ({ accountIndex, mint, owner: t.owner, uiTokenAmount: { amount: `${n}`, decimals: 6, uiAmount: null } }));
    const meta = { fee: 5_000, err: t.fate!.err ?? null, preBalances: [], postBalances: [], preTokenBalances: tokens(t.done.before), postTokenBalances: tokens(t.done.after) };
    return { slot: t.done.slot, meta, transaction: { message: { accountKeys: [], instructions: [], recentBlockhash: '' }, signatures: [p[0]] } };
  }
  if (method !== 'sendTransaction') return undefined;
  const tx = VersionedTransaction.deserialize(Buffer.from(p[0], 'base64'));
  const signature = encodeBase58(tx.signatures[0]);
  if (!ledger.taken.has(signature)) {
    const { staticAccountKeys: keys, compiledInstructions: ixs, recentBlockhash } = tx.message;
    const last = hashes.get(recentBlockhash);
    if (last === undefined || height() > last) throw Object.assign(new Error('Transaction simulation failed: Blockhash not found'), { code: -32002 });
    const ix = ixs.find((i) => keys[i.programIdIndex].equals(PROGRAM));
    const d = ix ? deeds[Buffer.from(ix.data).readUInt32LE()] : { what: 'a transfer' };
    ledger.taken.set(signature, { ...d, owner: keys[0].toBase58(), at: Date.now(), last, fate: ledger.fate(d.what) });
  }
  return signature;
}

// Jupiter hands out a transaction that swaps what was quoted, one to one.
const symbol = (mint: string): string => (mint === WSOL ? 'SOL' : (solTokens[mint]?.sym ?? 'USDC'));
web.push((url, init) => {
  if (!url.includes('jup.ag/swap/v1/swap')) return undefined;
  const { quoteResponse: q, userPublicKey } = JSON.parse(init.body);
  const { blockhash, lastValidBlockHeight } = freshHash();
  const ix = deed(`${symbol(q.inputMint)} to ${symbol(q.outputMint)}`, () => (add(q.inputMint, -BigInt(q.inAmount)), add(q.outputMint, BigInt(q.inAmount))));
  const message = new TransactionMessage({ payerKey: new PublicKey(userPublicKey), recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message();
  return { swapTransaction: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'), lastValidBlockHeight };
});

// Meteora's SDK, as far as the bot needs it to open and close: one transaction for each step.
const dlmm = createRequire(import.meta.url)('@meteora-ag/dlmm');
const { create } = dlmm;
/** What a position pays out when it closes, on top of 1 SOL: this much of its token. */
export const TOKEN_OUT = 700_000n;
dlmm.create = async (conn: unknown, pool: PublicKey) => ({
  ...(await create(conn, pool)),
  program: { programId: PROGRAM },
  initializePositionAndAddLiquidityByStrategy: async ({ positionPubKey }: any) => new Transaction().add(deed('an open', undefined, positionPubKey)),
  createExtendedEmptyPosition: async (_from: number, _to: number, position: PublicKey) => new Transaction().add(deed('a create', undefined, position)),
  addLiquidityByStrategyChunkable: async () => [new Transaction().add(deed('a deposit'))],
  removeLiquidity: async ({ position }: { position: PublicKey }) => [
    new Transaction().add(deed('a close', () => (solPositions.delete(position.toBase58()), add(pool.toBase58(), TOKEN_OUT), add(WSOL, 1_000_000_000n)))),
  ],
});
