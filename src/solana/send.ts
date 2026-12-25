import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from '@solana/web3.js';
import { rpcUrl } from './rpc.js';
import { highPriorityMicro } from './fees.js';
import { land } from './land.js';
import { encodeBase58 } from './addr.js';
import type { SolKeypair } from './keys.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

export function solConn(): Connection {
  const url = rpcUrl();
  if (!url) throw new Error('No Solana RPC configured.');
  return new Connection(url, 'confirmed');
}

/**
 * Sign and land a set of instructions at the official "high" fee bid. `what` is what they are
 * called in an error.
 */
export async function landInstructions(
  kp: SolKeypair,
  ixs: TransactionInstruction[],
  alts: AddressLookupTableAccount[] = [],
  cuLimit = 200_000,
  what = 'transaction',
): Promise<string> {
  const conn = solConn();
  const user = Keypair.fromSeed(Buffer.from(kp.seed));
  const micro = Math.max(50_000, (await highPriorityMicro())?.micro ?? 0);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: user.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }), ...ixs],
  }).compileToV0Message(alts);
  const tx = new VersionedTransaction(message);
  tx.sign([user]);
  const signature = encodeBase58(tx.signatures[0]);
  const err = await land({ base64: Buffer.from(tx.serialize()).toString('base64'), signature, lastValidBlockHeight }, what);
  if (err) throw new Error(`the ${what} failed on-chain (${signature})`);
  return signature;
}

const ata = (owner: PublicKey, mint: PublicKey, program: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), program.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

/**
 * Send `amount` base units of `mint` (WSOL = native SOL) to `to`. An SPL token goes from
 * the owner's associated account to the recipient's, which is created first if missing
 * (the sender pays its rent, ~0.002 SOL). Works for both the classic and 2022 programs.
 */
export async function sendSol(kp: SolKeypair, to: string, mint: string, amount: bigint): Promise<string> {
  const from = Keypair.fromSeed(Buffer.from(kp.seed)).publicKey;
  const dest = new PublicKey(to);
  if (mint === WSOL) {
    return landInstructions(kp, [SystemProgram.transfer({ fromPubkey: from, toPubkey: dest, lamports: amount })], [], 20_000);
  }
  const conn = solConn();
  const m = new PublicKey(mint);
  const info = await conn.getAccountInfo(m);
  if (!info) throw new Error('That token mint could not be read.');
  const program = info.owner;
  const decimals = info.data[44];
  const src = ata(from, m, program);
  const dst = ata(dest, m, program);
  const createDst = new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: dst, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: false },
      { pubkey: m, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: program, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent: a no-op when the account already exists
  });
  const data = Buffer.alloc(10);
  data[0] = 12; // TransferChecked
  data.writeBigUInt64LE(amount, 1);
  data[9] = decimals;
  const transfer = new TransactionInstruction({
    programId: program,
    keys: [
      { pubkey: src, isSigner: false, isWritable: true },
      { pubkey: m, isSigner: false, isWritable: false },
      { pubkey: dst, isSigner: false, isWritable: true },
      { pubkey: from, isSigner: true, isWritable: false },
    ],
    data,
  });
  return landInstructions(kp, [createDst, transfer], [], 80_000);
}
