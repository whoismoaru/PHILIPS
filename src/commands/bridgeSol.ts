import { Markup } from 'telegraf';
import { ethers } from 'ethers';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from '@solana/web3.js';
import { config } from '../config.js';
import { bot, html, editProgress, parseAmt, isStaleFlow, sendTxNonceSafe } from '../core.js';
import { FlowMap } from '../flows.js';
import { CHAINS, isStableBase, txButtons, type ChainCtx, type BaseKind } from '../chains.js';
import { TRADE_LIMIT_PCT } from '../tradeLimit.js';
import { RELAY_API, relayQuote, relayTxs, type RelayQuote } from '../relay.js';
import { ERC20_ABI } from '../chain.js';
import * as store from '../store.js';
import * as pctPresets from '../pctPresets.js';
import * as msg from '../messages.js';
import * as solWallet from '../solana/walletStore.js';
import { solBalance } from '../solana/jupiter.js';
import { rpcUrl } from '../solana/rpc.js';
import { highPriorityMicro, broadcastOfficial } from '../solana/fees.js';
import { solUsd } from '../solana/holdings.js';
import { getEthUsd } from '../screening.js';

/** Gas actually burned by these EVM transactions, in dollars. null when unreadable. */
async function evmGasUsd(cc: ChainCtx, hashes: string[]): Promise<number | null> {
  try {
    let wei = 0n;
    for (const rc of await Promise.all(hashes.map((h) => cc.provider.getTransactionReceipt(h)))) if (rc) wei += rc.gasUsed * (rc.gasPrice ?? 0n);
    if (wei === 0n) return null;
    const px = await getEthUsd(cc.wethAddress, cc).catch(() => null);
    return px ? Number(ethers.formatEther(wei)) * px : null;
  } catch {
    return null;
  }
}

/** The network fee of these Solana transactions, in dollars. */
async function solGasUsd(sigs: string[]): Promise<number | null> {
  try {
    const conn = new Connection(rpcUrl()!, 'confirmed');
    let lam = 0;
    for (const s of sigs) lam += (await conn.getTransaction(s, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }))?.meta?.fee ?? 0;
    const px = await solUsd().catch(() => null);
    return lam && px ? (lam / 1e9) * px : null;
  } catch {
    return null;
  }
}

/**
 * /bridge between BSC and Solana, through Relay. One of the least reversible money paths
 * here: once sent, only another bridge brings the funds back. It goes the moment the amount is set, refused above the
 * 3% impact limit, one in flight per user.
 */

const SOL_CHAIN_ID = 792703809;
const SOL_NATIVE = '11111111111111111111111111111111';
const EVM_NATIVE = '0x0000000000000000000000000000000000000000';
/** SOL kept back: the deposit fee, plus rent for any account the fill touches. */
const SOL_RESERVE = 10_000_000n;
const GAS_RESERVE_WEI = ethers.parseEther('0.0005');

type Dir = 'in' | 'out'; // in = EVM -> Solana, out = Solana -> EVM
type Flow = { key: string; dir: Dir; kind: BaseKind; awaitingAmount: boolean; startedAt: number };
const flows = new FlowMap<Flow>(/^brsp:/, 'Expired. Start again with /bridge.');
const inFlight = new Set<number>();
/** Opening the /bridge menu drops a half-finished Solana bridge, so a typed number cannot reach it. */
export const clearSolBridge = (uid: number): void => void flows.delete(uid);

/** EVM chains Relay carries to and from Solana. */
export function solBridgeChains(): ChainCtx[] {
  if (!config.solana.enabled || !solWallet.address()) return [];
  return Object.values(CHAINS);
}

const baseOf = (cc: ChainCtx, kind: BaseKind) => cc.bases.find((b) => b.kind === kind)!;
const symOf = (cc: ChainCtx, kind: BaseKind) => (kind === 'weth' ? cc.nativeSymbol : baseOf(cc, kind).symbol);
const evmCurrency = (cc: ChainCtx, kind: BaseKind) => (kind === 'weth' ? EVM_NATIVE : baseOf(cc, kind).address);
const decOf = (cc: ChainCtx, kind: BaseKind) => (kind === 'weth' ? 18 : baseOf(cc, kind).decimals);

async function evmBalance(cc: ChainCtx, kind: BaseKind): Promise<bigint> {
  if (kind === 'weth') return cc.provider.getBalance(cc.wallet.address).catch(() => 0n);
  return new ethers.Contract(baseOf(cc, kind).address, ERC20_ABI, cc.provider).balanceOf(cc.wallet.address).catch(() => 0n);
}

function bridgeQuote(cc: ChainCtx, dir: Dir, kind: BaseKind, amount: bigint): Promise<RelayQuote> {
  const sol = solWallet.address()!;
  const evm = cc.wallet.address;
  return relayQuote(
    dir === 'in'
      ? { user: evm, recipient: sol, originChainId: cc.chainId, destinationChainId: SOL_CHAIN_ID, originCurrency: evmCurrency(cc, kind), destinationCurrency: SOL_NATIVE, amount }
      : { user: sol, recipient: evm, originChainId: SOL_CHAIN_ID, destinationChainId: cc.chainId, originCurrency: SOL_NATIVE, destinationCurrency: evmCurrency(cc, kind), amount },
  );
}

/**
 * Wait for Relay to report the fill on the destination chain: up to 90s, since most land
 * in seconds. false means not confirmed yet, not failed. A 'failure' is not the end either:
 * Relay tries again after one, or refunds.
 */
async function relayFilled(requestId: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    const j: any = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`, { signal: AbortSignal.timeout(8_000) })
      .then((r) => r.json())
      .catch(() => null);
    if (j?.status === 'success') return true;
    if (j?.status === 'refund') return false;
    await new Promise((r) => setTimeout(r, 3_000));
  }
  return false;
}

/** Sign and land Relay's Solana deposit: its instructions, its lookup tables, our fee bid. */
async function sendSolDeposit(data: any): Promise<string> {
  const kp = solWallet.keypair();
  if (!kp) throw new Error('No Solana key connected.');
  const url = rpcUrl();
  if (!url) throw new Error('No Solana RPC configured.');
  const conn = new Connection(url, 'confirmed');
  const user = Keypair.fromSeed(Buffer.from(kp.seed));
  const ixs: TransactionInstruction[] = (data.instructions as any[]).map(
    (i) =>
      new TransactionInstruction({
        programId: new PublicKey(i.programId),
        keys: i.keys.map((k: any) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
        data: Buffer.from(String(i.data).replace(/^0x/, ''), 'hex'),
      }),
  );
  const alts = (
    await Promise.all(((data.addressLookupTableAddresses ?? []) as string[]).map((a) => conn.getAddressLookupTable(new PublicKey(a))))
  )
    .map((r) => r.value)
    .filter((v): v is AddressLookupTableAccount => !!v);
  const micro = Math.max(50_000, (await highPriorityMicro())?.micro ?? 0);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: user.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }), ...ixs],
  }).compileToV0Message(alts);
  const tx = new VersionedTransaction(message);
  tx.sign([user]);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, { maxRetries: 3 });
  const b64 = Buffer.from(raw).toString('base64');
  broadcastOfficial(b64);
  const resend = setInterval(() => {
    conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    broadcastOfficial(b64);
  }, 2_000);
  try {
    const r = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed').catch(async (e) => {
      // An expired wait is not an answer: ask the chain whether it landed before saying no.
      for (let i = 0; i < 5; i++) {
        const st = (await conn.getSignatureStatus(sig, { searchTransactionHistory: true }).catch(() => null))?.value;
        if (st) return { value: { err: st.err } };
        await new Promise((res) => setTimeout(res, 3_000));
      }
      throw new Error(`the deposit never landed (${sig}); nothing left the wallet, so it is safe to try again. ${(e as Error).message.slice(0, 60)}`);
    });
    if (r.value.err) throw new Error(`the deposit failed on-chain (${sig})`);
  } finally {
    clearInterval(resend);
  }
  return sig;
}

// Route picked: which asset leaves (EVM -> SOL) or lands (SOL -> EVM).
bot.action(/^brs:(\w+):(in|out)$/, async (ctx) => {
  const cc = CHAINS[ctx.match[1]];
  if (!cc) return ctx.answerCbQuery('Chain unavailable.');
  await ctx.answerCbQuery();
  const dir = ctx.match[2] as Dir;
  const kinds = cc.bases.filter((b) => b.kind === 'weth' || isStableBase(b.kind)).map((b) => b.kind);
  const rows = kinds.map((k) => [
    Markup.button.callback(dir === 'in' ? `${symOf(cc, k)} → SOL` : `SOL → ${symOf(cc, k)}`, `brsa:${cc.key}:${dir}:${k}`),
  ]);
  rows.push([Markup.button.callback('⬅️ Back', 'br:back'), Markup.button.callback('❌ Cancel', 'cancel')]);
  const [a, b] = dir === 'in' ? [cc.label, 'Solana'] : ['Solana', cc.label];
  await ctx.editMessageText(msg.msgBridgeAsset(a, b), { ...html, ...Markup.inlineKeyboard(rows) });
});

bot.action(/^brsa:(\w+):(in|out):(\w+)$/, async (ctx) => {
  const cc = CHAINS[ctx.match[1]];
  if (!cc) return ctx.answerCbQuery('Chain unavailable.');
  await ctx.answerCbQuery();
  const dir = ctx.match[2] as Dir;
  const kind = ctx.match[3] as BaseKind;
  flows.set(ctx.from!.id, { key: cc.key, dir, kind, awaitingAmount: true, startedAt: Date.now() });
  const [a, b] = dir === 'in' ? [cc.label, 'Solana'] : ['Solana', cc.label];
  const bal =
    dir === 'in'
      ? `${Number(ethers.formatUnits(await evmBalance(cc, kind), decOf(cc, kind))).toFixed(6)} ${symOf(cc, kind)}`
      : `${(Number(await solBalance(solWallet.address()!).catch(() => 0n)) / 1e9).toFixed(4)} SOL`;
  await ctx.editMessageText(msg.msgBridgeAmount(a, b, bal, dir === 'in' ? symOf(cc, kind) : 'SOL'), {
    ...html,
    ...Markup.inlineKeyboard([
      ...pctPresets.chunkButtons(pctPresets.get('bridge').map((p) => Markup.button.callback(`${p}%`, `brsp:${p}`))),
      [Markup.button.callback('⬅️ Back', `brs:${cc.key}:${dir}`), Markup.button.callback('❌ Cancel', 'cancel')],
    ]),
  });
});

/** What can leave: the balance less what must stay behind to pay for sending it. */
async function usable(f: Flow): Promise<bigint> {
  const cc = CHAINS[f.key]!;
  if (f.dir === 'out') {
    const b = await solBalance(solWallet.address()!).catch(() => 0n);
    return b > SOL_RESERVE ? b - SOL_RESERVE : 0n;
  }
  const b = await evmBalance(cc, f.kind);
  if (f.kind !== 'weth') return b;
  return b > GAS_RESERVE_WEI ? b - GAS_RESERVE_WEI : 0n;
}

bot.action(/^brsp:(\d+)$/, async (ctx) => {
  const f = flows.get(ctx.from!.id);
  if (!f?.awaitingAmount) return ctx.answerCbQuery('Expired. Start again with /bridge.');
  await ctx.answerCbQuery();
  const u = await usable(f);
  const pct = Number(ctx.match[1]);
  const amt = pct >= 100 ? u : (u * BigInt(pct)) / 100n;
  if (amt <= 0n) return ctx.reply(msg.msgError('bridge', 'Nothing left to bridge after the fee reserve.'), html);
  return run(ctx, f, amt);
});

/** A typed amount. Called from the text handler in index.ts. */
export async function handleSolBridgeAmount(ctx: any, raw: string): Promise<boolean> {
  const f = flows.get(ctx.from.id);
  if (!f?.awaitingAmount) return false;
  if (isStaleFlow(f.startedAt)) {
    flows.delete(ctx.from.id);
    await ctx.reply(msg.msgSessionExpired(), html);
    return true;
  }
  const cc = CHAINS[f.key]!;
  const amt = parseAmt(raw, f.dir === 'out' ? 9 : decOf(cc, f.kind));
  if (amt === null) {
    await ctx.reply(msg.msgInvalidAmount(), html);
    return true;
  }
  await run(ctx, f, amt);
  return true;
}

async function run(ctx: any, f: Flow, amount: bigint): Promise<void> {
  const uid = ctx.from.id;
  const cc = CHAINS[f.key]!;
  const refuse = async (why: string) => void (await ctx.reply(msg.msgError('bridge', why), html));
  if (inFlight.has(uid)) return refuse('Another bridge is still running, so this one was not sent. Start it again when that one is done.');
  if (amount > (await usable(f))) return refuse('That is more than you can send after the fee reserve.');
  if (f.dir === 'in' && f.kind !== 'weth' && (await evmBalance(cc, 'weth')) < GAS_RESERVE_WEI) return refuse(`Not enough ${cc.nativeSymbol} for gas on ${cc.label}.`);
  // Used up before anything is sent: a double tap must not bridge twice, and a Cancel tapped
  // while the balance was read still counts.
  if (!flows.spend(uid, f)) return;
  inFlight.add(uid);
  store.beginMoneyOp();
  let prog: { message_id: number } | undefined;
  try {
    prog = (await ctx.reply(msg.msgProgress('requesting bridge quote…'), html)) as { message_id: number };
    const q = await bridgeQuote(cc, f.dir, f.kind, amount);
    const d = q.details ?? {};
    // Relay leaves it out when it has no dollar price for one side: unknown, which is not zero.
    if (d.totalImpact?.percent == null) {
      await editProgress(ctx, prog, msg.msgError('bridge', `Relay has no dollar price for this right now, so the ${TRADE_LIMIT_PCT}% impact limit cannot be checked. Nothing was sent. Try again in a few minutes.`));
      return;
    }
    const impact = Math.abs(Number(d.totalImpact.percent));
    if (impact > TRADE_LIMIT_PCT) {
      await editProgress(ctx, prog, msg.msgError('bridge', `Price impact is ${impact.toFixed(1)}%, above the ${TRADE_LIMIT_PCT}% limit. Nothing was sent. Try a larger amount.`));
      return;
    }
    const fmt = (c: any) => `${Number(c?.amountFormatted ?? 0).toFixed(6)} ${c?.currency?.symbol ?? ''}`;
    const inLabel = fmt(d.currencyIn);
    const outLabel = fmt(d.currencyOut);
    const [a, b] = f.dir === 'in' ? [cc.label, 'Solana'] : ['Solana', cc.label];
    if (config.safety.dryRun) {
      await editProgress(ctx, prog, msg.msgBridgeDone({ fromLabel: a, toLabel: b, inLabel, outLabel, txHashes: [], dryRun: true }));
      return;
    }
    await editProgress(ctx, prog, msg.msgProgress(`bridging ${inLabel} → ${outLabel}…`));
    const hashes: string[] = [];
    for (const t of relayTxs(q, f.dir === 'out' ? 'instructions' : 'to')) {
      if (f.dir === 'out') {
        hashes.push(await sendSolDeposit(t));
      } else {
        const tx = await sendTxNonceSafe(cc.wallet as ethers.Wallet, { to: t.to, data: t.data, value: BigInt(t.value ?? '0') });
        const rc = await tx.wait();
        hashes.push(rc?.hash ?? tx.hash);
      }
    }
    console.log(`[bridge-sol] ${a}→${b} ${inLabel} → ${outLabel} tx ${hashes.join(',')}`);
    const inUsd = Number(d.currencyIn?.amountUsd ?? NaN), outUsd = Number(d.currencyOut?.amountUsd ?? NaN);
    const bridgeFeeUsd = isFinite(inUsd) && isFinite(outUsd) ? Math.max(0, inUsd - outUsd) : null;
    const gasUsd = await (f.dir === 'out' ? solGasUsd(hashes) : evmGasUsd(cc, hashes));
    const card = (pending: boolean) =>
      editProgress(ctx, prog, msg.msgBridgeDone({ fromLabel: a, toLabel: b, inLabel, outLabel, txHashes: hashes, dryRun: false, bridgeFeeUsd, gasUsd, pending }), {
        ...html,
        ...Markup.inlineKeyboard([
          ...txButtons(f.dir === 'out' ? 'solana' : cc.key, hashes).map((r) => r.map((x) => Markup.button.url(x.text, x.url))),
          // Relay's page follows the fill to the destination chain as well.
          ...(hashes[0] ? [[Markup.button.url('🌉 Track on Relay', `https://relay.link/transaction/${hashes[hashes.length - 1]}`)]] : []),
        ]),
      });
    await card(true);
    // The tap does not wait for the arrival. Telegraf gives up on a tap after 90 seconds, and the bot
    // then says "TRANSACTION ERROR, try again" about money that is already on its way.
    void relayFilled(q.requestId)
      .then((filled) => (filled ? card(false) : undefined))
      .catch((e) => console.error('[bridge-sol] the card could not be updated:', (e as Error).message));
  } catch (e) {
    await editProgress(ctx, prog, msg.msgError('bridge', (e as Error).message));
  } finally {
    inFlight.delete(uid);
    store.endMoneyOp();
  }
}
