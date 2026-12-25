/**
 * What a Solana token lets its creator do to the people who hold it.
 *
 * A Solana token has no code of its own, so there is no sale to simulate the way sellTest.ts
 * does on BSC. What can trap a buyer is written in the mint account instead: an authority that
 * freezes balances, and the Token-2022 extensions (a delegate that moves anyone's tokens, a
 * hook that can refuse a transfer, a pause switch, a fee on every transfer). One account read
 * shows all of it.
 */
import { TAX_MAX_PCT, TAX_WARN_PCT } from '../tradeLimit.js';
import { baseOfMint } from './bases.js';
import { isVerified } from './jupiter.js';
import { solRpc } from './rpc.js';

/** The parts of a mint account used here, as the RPC parses it. */
export type Mint = {
  decimals: number;
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  extensions?: Array<{ extension: string; state?: any }>;
};

const TTL = 60_000;
const mints = new Map<string, { t: number; v: Mint }>();

/** Read a mint account. Throws when it cannot be read or is not a mint: neither is an answer about the token. */
export async function readMint(mint: string): Promise<Mint> {
  const hit = mints.get(mint);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const r = await solRpc<{ value?: { data?: { parsed?: { type?: string; info?: Mint } } } | null }>('getAccountInfo', [
    mint,
    // 'confirmed': the default waits for finality, and a token a few seconds old would read as absent.
    { encoding: 'jsonParsed', commitment: 'confirmed' },
  ]);
  const p = r?.value?.data?.parsed;
  if (p?.type !== 'mint' || typeof p.info?.decimals !== 'number') throw new Error('not a token mint');
  mints.set(mint, { t: Date.now(), v: p.info });
  return p.info;
}

/** Extensions that change how a balance is shown or described, never whether it can be moved.
 *  mintCloseAuthority is here too: only a mint with no tokens left can be closed. */
const HARMLESS = new Set([
  'metadataPointer',
  'tokenMetadata',
  'groupPointer',
  'groupMemberPointer',
  'tokenGroup',
  'tokenGroupMember',
  'interestBearingConfig',
  'scaledUiAmountConfig',
  'confidentialTransferMint',
  'confidentialTransferFeeConfig',
  'confidentialMintBurn',
  'mintCloseAuthority',
]);

/**
 * Judge a mint account.
 *  danger: the token cannot be sold, or not at a sane price. Refused, whoever issued it.
 *  powers: nothing is wrong today, but the creator can freeze, take or block a balance.
 *  caution: worth knowing before buying.
 */
export function judgeMint(m: Mint): { danger: string[]; powers: string[]; caution: string[] } {
  const danger: string[] = [];
  const powers: string[] = [];
  const caution: string[] = [];
  if (m.freezeAuthority) powers.push('The creator can freeze your tokens, and frozen tokens cannot be sold');
  if (m.mintAuthority) caution.push('The creator can still mint more tokens, which would sink the price');
  for (const { extension, state } of m.extensions ?? []) {
    switch (extension) {
      case 'nonTransferable':
        danger.push('This token cannot be transferred, so it could never be sold');
        break;
      case 'defaultAccountState':
        if (state?.accountState === 'frozen') danger.push('New holders start out frozen and cannot sell');
        break;
      case 'permanentDelegate':
        if (state?.delegate) powers.push('The creator can take tokens out of any wallet');
        break;
      case 'transferHook':
        // With no program yet, the authority can still add one later.
        if (state?.programId || state?.authority) powers.push("The creator's own program can refuse a transfer, a sale included");
        break;
      case 'pausableConfig':
        if (state?.paused) danger.push('All transfers are paused right now');
        else if (state?.authority) powers.push('The creator can pause every transfer, sales included');
        break;
      case 'transferFeeConfig': {
        // A new fee is announced two epochs ahead, so the higher of the two is what a holder will meet.
        const bps = Math.max(...[state?.olderTransferFee, state?.newerTransferFee].map((f) => Number(f?.transferFeeBasisPoints ?? 0)));
        const pct = bps / 100;
        const canRaise = !!state?.transferFeeConfigAuthority;
        if (pct > TAX_MAX_PCT) danger.push(`Every transfer costs ${pct}%`);
        else if (pct > TAX_WARN_PCT || canRaise) caution.push(`Every transfer costs ${pct}%${canRaise ? ', and the creator can raise it' : ''}`);
        break;
      }
      default:
        // Includes 'unparseableExtension', the node's own word for one it does not know either.
        if (!HARMLESS.has(extension)) caution.push(`It uses a token feature this bot does not know (${extension})`);
    }
  }
  return { danger, powers, caution };
}

export type MintRisk = { danger: string[]; caution: string[] };

/** Jupiter's word on a token, kept for a while: the list changes slowly and the free key allows 1 request a second. */
const VERIFIED_TTL = 10 * 60_000;
const verified = new Map<string, { t: number; v: boolean }>();
async function onVerifiedList(mint: string): Promise<boolean | null> {
  const hit = verified.get(mint);
  if (hit && Date.now() - hit.t < VERIFIED_TTL) return hit.v;
  const v = await isVerified(mint);
  if (v !== null) verified.set(mint, { t: Date.now(), v });
  return v;
}

/**
 * Why a token must not be bought (`danger`) and what to know before buying it (`caution`).
 * Null when its mint account could not be read: unknown, which is neither safe nor dangerous.
 *
 * USDC, USDT and tokenized stocks all carry a freeze authority or a delegate, because their
 * issuer answers to a court. So on a token Jupiter lists as verified those powers are a
 * caution. On any other token they are how a buyer gets trapped, and it is refused.
 */
export async function mintRisk(mint: string): Promise<MintRisk | null> {
  if (baseOfMint(mint)) return { danger: [], caution: [] };
  let m: Mint;
  try {
    m = await readMint(mint).catch(async () => {
      // A busy RPC is usually back within the second, and a limit entry gets only one chance.
      await new Promise((r) => setTimeout(r, 600));
      return readMint(mint);
    });
  } catch (e) {
    console.log(`[mint] ${mint} not read: ${(e as Error).message.slice(0, 120)}`);
    return null;
  }
  const { danger, powers, caution } = judgeMint(m);
  if (danger.length || !powers.length) return { danger: [...danger, ...powers], caution };
  const known = await onVerifiedList(mint);
  if (known) return { danger: [], caution: [...powers, ...caution, 'Not blocked, because Jupiter lists this token as verified'] };
  return {
    danger: known === null ? [...powers, "Jupiter's list of verified tokens could not be read, so it cannot be cleared. Try again in a moment"] : powers,
    caution,
  };
}
