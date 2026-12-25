import { ethers } from 'ethers';
import { TickMath } from '@uniswap/v3-sdk';
import { isStableBase, type ChainCtx } from './chains.js';
import { cashOut, type CashOut } from './cashOut.js';
import { sendTxNonceSafe, mapLimit, sleep } from './core.js';
import { amountsForLiquidity, withdrawFloors, rangeEdges } from './lpmath.js';
import { allV4 } from './v4store.js';

const Q96 = 2n ** 96n;
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
// The v4 PoolManager singleton, per chain.
export const V4_POOL_MANAGER: Record<string, string> = {
  bsc: '0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF',
};
// Extra v4 actions (add).
const MINT_POSITION = 0x02;
const SETTLE_PAIR = 0x0d;
const SWEEP = 0x14;

/**
 * Read-only access to Uniswap **v4** positions (a different architecture from v3: a
 * singleton PoolManager plus a PositionManager NFT). PHILIPS manages v3; this module
 * started as the reader that shows v4 positions beside them. The v4 PM is not
 * ERC721Enumerable (there is no tokenOfOwnerByIndex), so tokenIds come from the bot's own
 * records; details come from RPC.
 */

// The Uniswap v4 PositionManager per chain. Absent means v4 is unsupported there.
const V4_PM: Record<string, string> = {
  bsc: '0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b',
};

/**
 * Contract addresses are normalised AT MODULE LOAD.
 *
 * ethers rejects an address whose checksum is wrong, and pool reads are wrapped in
 * `.catch(() => 0n)` — so one wrong capital letter surfaces not as an error but as
 * "zero liquidity", quietly discarding EVERY pool on that chain. Normalising here
 * makes a typo fail loudly at startup instead of masquerading as a dead pool.
 */
for (const table of [V4_PM, V4_POOL_MANAGER]) {
  for (const [k, v] of Object.entries(table)) table[k] = ethers.getAddress(v.toLowerCase());
}

/**
 * This chain's stablecoin base, from the chain's own base list.
 *
 * Throughout this module a v4 pair's base is 'ETH' (the chain's native coin, BNB on BSC) or
 * 'USDG' (the chain's stablecoin, USDT on BSC). The names are historical and are kept because
 * they are what data/v4positions.json already stores.
 */
export function stableOf(cc: ChainCtx): { addr: string; symbol: string; decimals: number } | null {
  const b = cc.bases.find((x) => isStableBase(x.kind));
  return b ? { addr: b.address, symbol: b.symbol, decimals: b.decimals } : null;
}
/** The CORRECT base symbol for this chain, used by cards and labels. */
export function v4BaseSymbol(cc: ChainCtx, base: 'ETH' | 'USDG' | null): string {
  if (base === 'ETH') return cc.nativeSymbol;
  return base === 'USDG' ? (stableOf(cc)?.symbol ?? 'USD') : '';
}
/** v4 base decimals on this chain (USDT on BSC has 18, unlike most chains). */
export function v4BaseDecimals(cc: ChainCtx, base: 'ETH' | 'USDG' | null): number {
  return base === 'USDG' ? (stableOf(cc)?.decimals ?? 18) : 18;
}

const DYNAMIC_FEE_FLAG = 0x800000; // v4: the flag marking a dynamic fee

/**
 * Probe for the automatic retry: has an operation ALREADY landed on chain?
 * -1n means it cannot be determined (v4 unsupported, or the RPC failed), and the
 * caller MUST treat that as "it may have landed" and not retry.
 */
export async function v4PositionCount(cc: ChainCtx): Promise<bigint> {
  const addr = V4_PM[cc.key];
  if (!addr) return -1n;
  const c = new ethers.Contract(addr, ['function balanceOf(address) view returns (uint256)'], cc.provider);
  return (await c.balanceOf(cc.wallet.address)) as bigint;
}

/** A v4 position's liquidity. A change means decreaseLiquidity has landed. */
export async function v4Liquidity(cc: ChainCtx, tokenId: string): Promise<bigint> {
  const addr = V4_PM[cc.key];
  if (!addr) return -1n;
  const c = new ethers.Contract(addr, V4_ABI, cc.provider);
  return BigInt(await c.getPositionLiquidity(tokenId));
}

/**
 * Prove the close actually happened, on-chain, before anything is journalled or untracked.
 *
 * On 20 Sep 2026 a BSC v4 close reported "✅ POSITION CLOSED" for a transaction that had
 * REVERTED. The card carried its hash, the position was dropped from tracking, and
 * the position stayed alive with 9179.88 units of liquidity still owned by the
 * wallet: money in a live LP that PHILIPS no longer knew about. The only reason the bot
 * believed it had closed was that the close returned without throwing.
 *
 * So returning is not evidence. The burn is evidence. This reads the liquidity back and
 * refuses to call anything closed while it is still there, whatever the transaction
 * receipt claimed.
 *
 * The test is deliberately one-sided: only LIQUIDITY STILL PRESENT counts as proof of
 * failure. A burned position makes getPositionLiquidity revert, and so does an RPC that is
 * simply down, so "unreadable" cannot be told apart from "successfully burned" and must
 * never be treated as either. Unreadable therefore changes nothing and the close proceeds
 * exactly as it did before this check existed. That keeps the guard strictly additive: it
 * can only catch the proven failure, never invent a new one.
 */
export async function v4StillOpen(cc: ChainCtx, tokenIds: string[]): Promise<string[]> {
  const reads = await Promise.all(
    tokenIds.map(async (id) => ({ id, liq: await v4Liquidity(cc, id).catch(() => -1n) })),
  );
  return reads.filter((r) => r.liq > 0n).map((r) => r.id);
}

const V4_ABI = [
  'function getPoolAndPositionInfo(uint256) view returns (tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey, uint256 info)',
  'function getPositionLiquidity(uint256) view returns (uint128)',
];
const ERC20_SYM = ['function symbol() view returns (string)'];

export type V4Position = {
  tokenId: string;
  sym0: string;
  sym1: string;
  fee: number; // raw; 0x800000 = dynamic
  dynamicFee: boolean;
  hasHooks: boolean;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  base: 'ETH' | 'USDG' | null; // the pair's base asset, for adds and cash-outs
  poolKey: PoolKeyV4;
  valueBaseWei: bigint | null; // the PRINCIPAL in the base, null when the price could not be read
  feesBaseWei: bigint | null; // unclaimed fees, in the base
  rangePctHigh: number | null; // the near end as a % of the current price
  rangePctLow: number | null;
  inRange: boolean | null;
  currentTick: number | null; // the pool's current tick; the card uses it for the "now" mcap
  converted: boolean; // out-of-range & 100% token seberang (target tercapai)
  // How much of the OTHER token this position holds. `valueBaseWei` marks it at the
  // current pool price, and that is NOT what you would receive: selling it moves the
  // price. The card uses this figure to request a real quote before calling anything
  // a "value".
  otherAmountWei: bigint | null;
  otherAddress: string | null;
  otherDecimals: number | null;
  baseAmountWei: bigint | null; // the base side held, which never needs selling
};

/** Work out the pair's base asset, and whether the base is currency0. */
function pairBase(cc: ChainCtx, cur0: string, cur1: string): { base: 'ETH' | 'USDG' | null; baseIsCurrency0: boolean } {
  const isEth = (a: string) => a === ethers.ZeroAddress || a.toLowerCase() === cc.wethAddress.toLowerCase();
  const st = stableOf(cc);
  const isStable = (a: string) => !!st && a.toLowerCase() === st.addr.toLowerCase();
  if (isEth(cur0)) return { base: 'ETH', baseIsCurrency0: true };
  if (isEth(cur1)) return { base: 'ETH', baseIsCurrency0: false };
  if (isStable(cur0)) return { base: 'USDG', baseIsCurrency0: true };
  if (isStable(cur1)) return { base: 'USDG', baseIsCurrency0: false };
  return { base: null, baseIsCurrency0: true };
}

export function v4Supported(cc: ChainCtx): boolean {
  return !!V4_PM[cc.key];
}

// Token symbols and decimals NEVER change, so the cache is permanent. Without it,
// /positions on a 69-leg pool fired ~207 repeat RPCs for identical metadata.
const symCache = new Map<string, string>();
const decCache = new Map<string, number>();

export async function tokenSymbol(addr: string, cc: ChainCtx): Promise<string> {
  if (!addr || addr === ethers.ZeroAddress) return cc.nativeSymbol; // native currency0
  const key = `${cc.key}:${addr.toLowerCase()}`;
  const hit = symCache.get(key);
  if (hit !== undefined) return hit;
  let v: string;
  try {
    v = await new ethers.Contract(addr, ERC20_SYM, cc.provider).symbol();
  } catch {
    v = addr.slice(0, 6);
  }
  symCache.set(key, v);
  return v;
}

async function tokenDecimals(addr: string, cc: ChainCtx): Promise<number> {
  if (!addr || addr === ethers.ZeroAddress) return 18; // native
  const key = `${cc.key}:${addr.toLowerCase()}`;
  const hit = decCache.get(key);
  if (hit !== undefined) return hit;
  try {
    const v = Number(await new ethers.Contract(addr, ['function decimals() view returns (uint8)'], cc.provider).decimals());
    decCache.set(key, v);
    return v;
  } catch {
    return 18; // a guess, so not kept: the next read may go through
  }
}

/**
 * The v4 tokenIds the bot knows this wallet holds.
 *
 * Only positions the bot opened: finding one opened elsewhere needs a full-range log scan,
 * which no BSC endpoint the bot can rely on will answer.
 */
export function walletV4TokenIds(cc: ChainCtx): string[] {
  if (!V4_PM[cc.key]) return [];
  return [...new Set(allV4().filter((r) => r.chain === cc.key).map((r) => r.tokenId))];
}

const signExt24 = (v: bigint): number => Number(v >= 1n << 23n ? v - (1n << 24n) : v);

// v4 Actions (v4-periphery libraries/Actions.sol)
const DECREASE_LIQUIDITY = 0x01;
const BURN_POSITION = 0x03;
const TAKE_PAIR = 0x11;
// Used only by the escape hatch below: forfeit one currency's dust (CLEAR_OR_TAKE) and
// take the other outright (TAKE). Codes from v4-periphery's Actions.sol -- note that this
// PositionManager build rejects TAKE_ALL (0x0f) with UnsupportedAction, so TAKE it is.
const CLEAR_OR_TAKE = 0x13;
const TAKE = 0x0e;
const V4_WRITE_ABI = [
  'function getPoolAndPositionInfo(uint256) view returns (tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey, uint256 info)',
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function ownerOf(uint256) view returns (address)',
  'function modifyLiquidities(bytes unlockData, uint256 deadline) payable',
];

/**
 * amount0Min/amount1Min for BURN_POSITION. A burn never goes out without them.
 *
 * Both were once 0, on the reasoning that "a burn withdraws your own funds, it is not
 * a swap". That reasoning does NOT hold for concentrated liquidity: price can be
 * pushed to a range edge, the position exits ~100% as the asset being suppressed,
 * and price is then restored — with the tx still reporting success, so nothing flags
 * it. v3 has been guarded for a long time (withdrawMins); this closes the same hole
 * in v4.
 *
 * The floor is computed from PRINCIPAL alone (at the current pool price), while the
 * on-chain slippage check measures principal plus fees. Fees only add, so this floor
 * is conservative and will not reject a healthy burn.
 *
 * The maths lives in `withdrawFloors` (lpmath.ts), shared with v3: floors come from
 * a PRICE BAND rather than a per-side percentage. Per-side floors pinned composition
 * — which is meant to move — instead of value, and in a narrow range an ordinary
 * 0.2% price move was enough to trigger `MinimumAmountInsufficient` (0x12816f22) and
 * fail a close over and over with no attacker anywhere near it.
 *
 * A node that cannot say the price cannot send the close either, so there is nothing to
 * gain from going on without one: it is asked again, and then the close stops.
 */
async function burnMinsV4(cc: ChainCtx, pm: ethers.Contract, tokenId: string, pk: PoolKeyV4): Promise<{ min0: bigint; min1: bigint }> {
  for (let i = 1; ; i++) {
    try {
      const [, info] = await pm.getPoolAndPositionInfo(tokenId);
      const liquidity: bigint = await pm.getPositionLiquidity(tokenId);
      // Zero liquidity means no principal that price can steal; not a hole.
      if (liquidity === 0n) return { min0: 0n, min1: 0n };
      const tickLower = signExt24((BigInt(info) >> 8n) & 0xffffffn);
      const tickUpper = signExt24((BigInt(info) >> 32n) & 0xffffffn);
      const { sqrtPriceX96 } = await readPoolState(cc, pk);
      if (sqrtPriceX96 === 0n) throw new Error('the pool shows no price');
      return withdrawFloors(sqrtPriceX96, sqrtAtTick(tickLower), sqrtAtTick(tickUpper), liquidity);
    } catch (e) {
      if (i >= 3) throw new Error(`The price of v4 position #${tokenId} could not be read (${(e as Error).message.slice(0, 80)}), so there is no minimum to close it at. Nothing was sent.`);
      await sleep(800);
    }
  }
}

/**
 * A revert that means "this token will not move".
 *
 * v4 wraps an inner failure as WrappedError(target, selector, reason, details); when the
 * selector is ERC20.transfer the pool could not hand the token over. Matched on the
 * selector rather than on any message, because such tokens revert with custom errors of
 * their own that carry no text at all.
 */
function isTransferBlocked(e: unknown): boolean {
  const data = String((e as { data?: string })?.data ?? '');
  // 0x90bfb865 = WrappedError(...), and a9059cbb = transfer(address,uint256).
  return data.startsWith('0x90bfb865') && data.includes('a9059cbb');
}

/** A token side worth no more than this is given up without asking when it cannot be moved. About $1. */
const CRUMBS = { ETH: 1_500_000_000_000_000n, USDG: 10n ** 18n };

/**
 * The token of a v4 position refuses to be transferred, and its side is worth more than crumbs. The
 * position can only be closed by giving that side up, which is for the owner to say.
 */
export type StuckToken = { symbol: string; worthWei: bigint | null; base: 'ETH' | 'USDG' };
export const stuckTokenOf = (e: unknown): StuckToken | undefined => (e as { stuck?: StuckToken })?.stuck;

export type ClosedV4 = CashOut & {
  dryRun?: boolean;
  txHash?: string;
  notes: string[];
  sym0: string;
  sym1: string;
  base: 'ETH' | 'USDG' | null;
  other?: string; // the non-base token address, used by the journal
  tokenSym: string; // and its symbol
  gone: string[]; // legs that turned out not to exist on the chain
};

/**
 * Close (burn) one v4 position or every leg of a ladder: withdraw ALL liquidity plus fees, take
 * both tokens to the wallet, burn the NFTs (n x BURN_POSITION + 1 x TAKE_PAIR in one
 * modifyLiquidities), and sell the token side into the base.
 *
 * A staticCall simulation is MANDATORY first; a revert aborts before anything is sent. dryRun
 * simulates only. 'gone': there was nothing left to close.
 */
export async function closeV4(tokenIds: string[], cc: ChainCtx, opts: { dryRun: boolean; giveUpToken?: boolean }): Promise<ClosedV4 | 'gone'> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  const pm = new ethers.Contract(pmAddr, V4_WRITE_ABI, cc.wallet);
  const me = cc.wallet.address;

  // Legs that ALREADY vanished have to be filtered out first. BURN_POSITION on an id
  // that was never minted, or no longer is, reverts with 'NOT_MINTED', and since this
  // is ONE multicall the whole batch fails with it — eight legs left unclosable
  // because of a single ghost id. Only an ownership revert counts as "gone"; any
  // other read failure is rethrown, so a flaky RPC is never again read as "the
  // position does not exist".
  const alive: string[] = [];
  const gone: string[] = [];
  for (const id of tokenIds) {
    let owner: string;
    try {
      owner = await pm.ownerOf(id);
    } catch (e) {
      const m = (e as Error).message ?? '';
      if (!/NOT_MINTED|invalid token id|nonexistent/i.test(m)) throw new Error(`Could not read v4 position #${id} (${m.slice(0, 80)}). Nothing was closed.`);
      gone.push(id);
      continue;
    }
    if (owner.toLowerCase() !== me.toLowerCase()) throw new Error(`v4 position #${id} is not owned by this wallet.`);
    alive.push(id);
  }
  if (alive.length === 0) return 'gone';
  tokenIds = alive;

  // Every leg of a ladder is in the same pool.
  const [pk] = await pm.getPoolAndPositionInfo(tokenIds[0]);
  const { base, baseIsCurrency0 } = pairBase(cc, pk.currency0, pk.currency1);
  const [baseCur, token]: string[] = baseIsCurrency0 ? [pk.currency0, pk.currency1] : [pk.currency1, pk.currency0];
  const [sym0, sym1] = await Promise.all([tokenSymbol(pk.currency0, cc), tokenSymbol(pk.currency1, cc)]);
  const tokenSym = baseIsCurrency0 ? sym1 : sym0;

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const notes: string[] = [];
  /** What to send, simulated with prices of this moment. */
  const prepare = async (): Promise<{ data: string; deadline: number }> => {
    const deadline = Math.floor(Date.now() / 1000) + 600;
    // Each leg has its own range, so floors are computed per leg rather than once.
    const burns = await Promise.all(
      tokenIds.map(async (id) => {
        const { min0, min1 } = await burnMinsV4(cc, pm, id, pk);
        return coder.encode(['uint256', 'uint128', 'uint128', 'bytes'], [id, min0, min1, '0x']);
      }),
    );
    const simulated = async (...take: Array<[action: number, params: string]>) => {
      const actions = [...burns.map(() => BURN_POSITION), ...take.map(([action]) => action)];
      const data = coder.encode(['bytes', 'bytes[]'], [Uint8Array.from(actions), [...burns, ...take.map(([, params]) => params)]]);
      await pm.modifyLiquidities.staticCall(data, deadline, { from: me });
      return { data, deadline };
    };
    try {
      return await simulated([TAKE_PAIR, coder.encode(['address', 'address', 'address'], [pk.currency0, pk.currency1, me])]);
    } catch (e) {
      // A token that REFUSES to be transferred out of the pool traps the whole position.
      // A token named STANDARD did exactly this: a 0-wei transfer succeeds, any real amount
      // reverts, so TAKE_PAIR -- which moves BOTH sides -- can never complete and $350 of
      // stablecoin sat behind a few cents of untransferable dust.
      //
      // The way out gives that side up (CLEAR_OR_TAKE) and takes the base outright. It is there
      // ONLY when the base really is the base: nothing here can give up the asset the position
      // was opened with.
      if (!base || !isTransferBlocked(e)) throw e;
      // If THIS reverts too, the original error is the honest one to report.
      const baseOnly = await simulated(
        [CLEAR_OR_TAKE, coder.encode(['address', 'uint256'], [token, ethers.MaxUint256])],
        [TAKE, coder.encode(['address', 'address', 'uint256'], [baseCur, me, 0n])], // 0 = the whole delta
      ).catch(() => {
        throw e;
      });
      const legs = await Promise.all(tokenIds.map((id) => checkV4Status(cc, id)));
      const worthWei = legs.every((l) => l.val) ? legs.reduce((sum, l) => sum + l.val!.tokenSideWei, 0n) : null;
      if (!opts.giveUpToken && (worthWei === null || worthWei > CRUMBS[base])) {
        const stuck: StuckToken = { symbol: tokenSym, worthWei, base };
        throw Object.assign(new Error(`$${tokenSym} refuses to be transferred out of the pool, so the position can only be closed without it. Nothing was sent.`), { refused: true, stuck });
      }
      notes.push(`Gave up the ${tokenSym} side: the token refuses to be transferred`);
      console.log(`[v4] #${tokenIds.join(', #')}: ${tokenSym} cannot be transferred out of the pool; closing without it`);
      return baseOnly;
    }
  };

  const closing = { notes, sym0, sym1, base, other: base ? token : undefined, tokenSym, gone };
  if (opts.dryRun) {
    await prepare();
    return { ...closing, dryRun: true, outWei: null, txHashes: [] };
  }
  let txHash: string | undefined;
  const close = async (): Promise<string> => {
    const { data, deadline } = await prepare();
    const tx = await sendTxNonceSafe(cc.wallet as ethers.Wallet, await pm.modifyLiquidities.populateTransaction(data, deadline));
    return (txHash = (await tx.wait())?.hash ?? tx.hash);
  };
  // A pair without BNB or USDT has nothing to be sold into. Both sides go to the wallet.
  const result = base
    ? await cashOut({ base: baseCur, baseKind: base === 'ETH' ? 'weth' : 'usdt', token, symbol: `${sym0}/${sym1}`, tokenId: tokenIds[0], close }, cc, notes)
    : await close().then(() => ({ outWei: null, txHashes: [] }));
  return { ...closing, ...result, txHash };
}

/**
 * Collect the fees of a v4 position WITHOUT touching its liquidity.
 *
 * v4 has no "collect" action: fees are settled by any liquidity change, so a decrease
 * of ZERO moves the accrued fees out and leaves the position exactly as it was. Both
 * minimums are 0 on purpose -- the amounts here ARE the fees, and a floor would make
 * the call revert whenever the pool had earned nothing since the last read.
 *
 * The amounts collected are measured from the wallet's own balance delta, never from
 * what the call claims, matching how every other money path here reports.
 */
export async function collectFeesV4(
  tokenId: string,
  cc: ChainCtx,
): Promise<{ txHash: string; amount0: bigint; amount1: bigint; sym0: string; sym1: string; poolKey: PoolKeyV4 }> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  const pm = new ethers.Contract(pmAddr, V4_WRITE_ABI, cc.wallet);
  const owner: string = await pm.ownerOf(tokenId);
  if (owner.toLowerCase() !== cc.wallet.address.toLowerCase()) {
    throw new Error(`v4 position #${tokenId} is not owned by this wallet.`);
  }
  const [pk] = await pm.getPoolAndPositionInfo(tokenId);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const actions = ethers.concat([Uint8Array.of(DECREASE_LIQUIDITY), Uint8Array.of(TAKE_PAIR)]);
  const pDec = coder.encode(['uint256', 'uint256', 'uint128', 'uint128', 'bytes'], [tokenId, 0n, 0n, 0n, '0x']);
  const pTake = coder.encode(['address', 'address', 'address'], [pk.currency0, pk.currency1, cc.wallet.address]);
  const unlockData = coder.encode(['bytes', 'bytes[]'], [actions, [pDec, pTake]]);
  const deadline = Math.floor(Date.now() / 1000) + 600;

  const bal = async (a: string) =>
    a === ethers.ZeroAddress
      ? cc.provider.getBalance(cc.wallet.address)
      : (new ethers.Contract(a, ['function balanceOf(address) view returns (uint256)'], cc.provider).balanceOf(
          cc.wallet.address,
        ) as Promise<bigint>);

  // Simulation first: a revert aborts before any gas is spent.
  await pm.modifyLiquidities.staticCall(unlockData, deadline, { from: cc.wallet.address });
  const [b0, b1, sym0, sym1] = await Promise.all([
    bal(pk.currency0),
    bal(pk.currency1),
    tokenSymbol(pk.currency0, cc),
    tokenSymbol(pk.currency1, cc),
  ]);
  const tx = await sendTxNonceSafe(cc.wallet as ethers.Wallet, await pm.modifyLiquidities.populateTransaction(unlockData, deadline));
  const rc = await tx.wait();
  const [a0, a1] = await Promise.all([bal(pk.currency0), bal(pk.currency1)]);
  // Native gas is paid out of currency0 when it is ETH, so a delta can read negative;
  // clamp rather than report a nonsense figure.
  const delta = (before: bigint, after: bigint) => (after > before ? after - before : 0n);
  return {
    txHash: rc?.hash ?? tx.hash,
    amount0: delta(b0, a0),
    amount1: delta(b1, a1),
    sym0,
    sym1,
    poolKey: pk,
  };
}

// Per-chain cache of the v4 list (short TTL): several commands (/status,
// /positions and others) call it back to back, and without a cache each one
// re-fetches every leg.
const listCache = new Map<string, { t: number; v: V4Position[] }>();
const LIST_TTL_MS = 45_000;

/** The wallet's v4 positions. onlyLive=true returns only those with liquidity > 0. */
export async function listPositionsV4(cc: ChainCtx, { onlyLive = true }: { onlyLive?: boolean } = {}): Promise<V4Position[]> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) return [];
  const ck = `${cc.key}:${onlyLive}`;
  const hit = listCache.get(ck);
  if (hit && Date.now() - hit.t < LIST_TTL_MS) return hit.v;
  // Stale but recent: answer with it now and refresh behind. A cold read takes seconds,
  // and every open/close clears this cache, so a stale list can only be off by
  // price drift, never by a position that came or went.
  if (hit && Date.now() - hit.t < LIST_STALE_MS) {
    if (!refreshing.has(ck)) {
      refreshing.add(ck);
      listFresh(cc, onlyLive, ck).catch(() => {}).finally(() => refreshing.delete(ck));
    }
    return hit.v;
  }
  return listFresh(cc, onlyLive, ck);
}

const LIST_STALE_MS = 10 * 60_000;
const refreshing = new Set<string>();

async function listFresh(cc: ChainCtx, onlyLive: boolean, ck: string): Promise<V4Position[]> {
  const pmAddr = V4_PM[cc.key]!;
  const gen = listGen;
  const ids = walletV4TokenIds(cc);
  if (ids.length === 0) return [];
  const pm = new ethers.Contract(pmAddr, V4_ABI, cc.provider);
  // Concurrency is CAPPED: 69 legs x ~5 RPCs through Promise.all is ~300 concurrent
  // requests, which Alchemy throttles. mapLimit holds it at about 8 at a time.
  const rows = await mapLimit(ids, 8,
    async (id): Promise<V4Position | null> => {
      try {
        const [pk, info] = await pm.getPoolAndPositionInfo(id);
        const liquidity: bigint = await pm.getPositionLiquidity(id);
        if (onlyLive && liquidity === 0n) return null;
        const [sym0, sym1] = await Promise.all([tokenSymbol(pk.currency0, cc), tokenSymbol(pk.currency1, cc)]);
        const fee = Number(pk.fee);
        const tickLower = signExt24((info >> 8n) & 0xffffffn);
        const tickUpper = signExt24((info >> 32n) & 0xffffffn);
        const poolKey: PoolKeyV4 = {
          currency0: pk.currency0,
          currency1: pk.currency1,
          fee,
          tickSpacing: Number(pk.tickSpacing),
          hooks: pk.hooks,
        };
        // Valuation (value plus range %); if the price read fails, null — the card still renders.
        let val: Awaited<ReturnType<typeof valuePositionV4>> | null = null;
        try {
          val = await valuePositionV4(cc, poolKey, tickLower, tickUpper, liquidity, id);
        } catch {
          /* leave it null */
        }
        return {
          tokenId: id,
          sym0,
          sym1,
          fee,
          dynamicFee: fee === DYNAMIC_FEE_FLAG,
          hasHooks: pk.hooks !== ethers.ZeroAddress,
          tickLower,
          tickUpper,
          liquidity,
          poolKey,
          valueBaseWei: val ? val.valueBaseWei : null,
          feesBaseWei: val ? val.feesBaseWei : null,
          otherAmountWei: val ? (val.baseIsCurrency0 ? val.amount1 : val.amount0) : null,
          otherAddress: val ? (val.baseIsCurrency0 ? pk.currency1 : pk.currency0) : null,
          otherDecimals: val ? await tokenDecimals(val.baseIsCurrency0 ? pk.currency1 : pk.currency0, cc).catch(() => 18) : null,
          baseAmountWei: val ? (val.baseIsCurrency0 ? val.amount0 : val.amount1) : null,
          currentTick: val ? val.currentTick : null,
          rangePctHigh: val ? val.rangePctHigh : null,
          rangePctLow: val ? val.rangePctLow : null,
          inRange: val ? val.inRange : null,
          converted: val ? val.converted : false,
          base: pairBase(cc, pk.currency0, pk.currency1).base,
        };
      } catch {
        return null;
      }
    },
  );
  const out = rows.filter((r): r is V4Position => r !== null);
  // A close or open during this read has cleared the cache; do not put the old list back.
  if (gen === listGen) listCache.set(ck, { t: Date.now(), v: out });
  return out;
}

/** Drop the v4 list cache (called after opening or closing so /positions stays fresh). */
let listGen = 0;
export function invalidateV4ListCache(): void {
  listGen++;
  listCache.clear();
}

// ── Add (mint) a single-sided v4 position ──────────────────────────────────
export const sqrtAtTick = (tick: number): bigint => BigInt(TickMath.getSqrtRatioAtTick(tick).toString());
function liqForAmount0(a: bigint, b: bigint, amt0: bigint): bigint {
  if (a > b) [a, b] = [b, a];
  return (amt0 * ((a * b) / Q96)) / (b - a);
}
function liqForAmount1(a: bigint, b: bigint, amt1: bigint): bigint {
  if (a > b) [a, b] = [b, a];
  return (amt1 * Q96) / (b - a);
}

export type PoolKeyV4 = { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };

/**
 * The gateway's PoolKey is often wrong: currencies come back unsorted, and a
 * native-ETH pool is reported using the WETH address. The keccak poolId then does not
 * match, and modifyLiquidities reverts with PoolNotInitialized at the very last step
 * — a dead end four taps in. This tries the plausible variants and returns whichever
 * has a LIVE slot0; null means the pool does not exist.
 */
export async function resolvePoolKeyV4(
  cc: ChainCtx,
  pk: PoolKeyV4,
  baseIsCurrency0: boolean,
): Promise<{ poolKey: PoolKeyV4; baseIsCurrency0: boolean } | null> {
  if (!V4_POOL_MANAGER[cc.key]) return null;
  const baseAddr = baseIsCurrency0 ? pk.currency0 : pk.currency1;
  const otherAddr = baseIsCurrency0 ? pk.currency1 : pk.currency0;
  const isWeth = baseAddr.toLowerCase() === cc.wethAddress.toLowerCase();
  const bases = isWeth ? [baseAddr, ethers.ZeroAddress] : [baseAddr];
  // Do not take the FIRST initialised pool: the native-ETH and WETH variants can both
  // be live, and one of them may be a dying pool (liquidity near $0) whose price is
  // stuck far from the market. Pick the one with the DEEPEST liquidity.
  let best: { poolKey: PoolKeyV4; baseIsCurrency0: boolean; liq: bigint } | null = null;
  for (const b of bases) {
    const [c0, c1] = b.toLowerCase() < otherAddr.toLowerCase() ? [b, otherAddr] : [otherAddr, b];
    const cand: PoolKeyV4 = { ...pk, currency0: c0, currency1: c1 };
    const { sqrtPriceX96 } = await readPoolState(cc, cand).catch(() => ({ sqrtPriceX96: 0n }));
    if (sqrtPriceX96 === 0n) continue;
    const liq = await readPoolLiquidity(cc, cand).catch(() => 0n);
    if (!best || liq > best.liq) best = { poolKey: cand, baseIsCurrency0: c0 === b, liq };
  }
  return best ? { poolKey: best.poolKey, baseIsCurrency0: best.baseIsCurrency0 } : null;
}

/**
 * What a v4 pool looks like on-chain right now, for the decision to OPEN a position in it (poolCheck.ts).
 * tokenPrice is one token in the pool's base, null when that cannot be told. Throws when the pool
 * cannot be read: unread is not empty.
 */
export async function poolHealthV4(
  cc: ChainCtx,
  pk: PoolKeyV4,
): Promise<{ liquidity: bigint; tokenPrice: number | null; paysLps: boolean }> {
  const { base, baseIsCurrency0 } = pairBase(cc, pk.currency0, pk.currency1);
  const [liquidity, { tick }, fg, tokDec] = await Promise.all([
    readPoolLiquidity(cc, pk),
    readPoolState(cc, pk),
    // A pool that has never accrued fee growth pays its LPs nothing. Unreadable is
    // NOT the same as zero: a failed read must not condemn a healthy pool, so it
    // fails open to `true`.
    readFeeGrowth(cc, pk).catch(() => null),
    tokenDecimals(baseIsCurrency0 ? pk.currency1 : pk.currency0, cc),
  ]);
  const paysLps = fg === null ? true : fg.g0 > 0n || fg.g1 > 0n;
  const raw = Math.pow(1.0001, baseIsCurrency0 ? -tick : tick); // the base per token, both in their smallest unit
  const price = base ? raw * Math.pow(10, tokDec - v4BaseDecimals(cc, base)) : NaN;
  return { liquidity, tokenPrice: isFinite(price) && price > 0 ? price : null, paysLps };
}

async function ensurePermit2(cc: ChainCtx, token: string, spender: string, amount: bigint): Promise<void> {
  const erc = new ethers.Contract(token, ['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)'], cc.wallet);
  if ((await erc.allowance(cc.wallet.address, PERMIT2)) < amount) {
    await (await sendTxNonceSafe(cc.wallet as ethers.Wallet, await erc.approve.populateTransaction(PERMIT2, ethers.MaxUint256))).wait();
  }
  const p2 = new ethers.Contract(PERMIT2, ['function allowance(address,address,address) view returns (uint160,uint48,uint48)', 'function approve(address,address,uint160,uint48)'], cc.wallet);
  // Permit2 returns (amount, expiration, nonce). The expiration used to be DISCARDED here,
  // and only the amount decided whether to re-approve.
  //
  // An approval is written for 30 days with a max amount, so thirty days later the amount
  // is still max and this branch stays shut while every add reverts with
  // AllowanceExpired(1790118992). That is exactly what happened on 23 Sep 2026 from 06:16
  // WIB onward: the stablecoin carried a full allowance that had expired hours earlier.
  //
  // The renewal is EARLY by a day. Renewing at the moment of expiry races the block time:
  // an approval that is valid when it is read can be stale by the time the add lands.
  const [amt, exp] = await p2.allowance(cc.wallet.address, token, spender);
  const now = Math.floor(Date.now() / 1000);
  if (BigInt(amt) < amount || Number(exp) < now + 24 * 3600) {
    await (await sendTxNonceSafe(cc.wallet as ethers.Wallet, await p2.approve.populateTransaction(token, spender, (1n << 160n) - 1n, now + 30 * 24 * 3600))).wait();
  }
}

/**
 * Open a single-sided v4 position: deposit ONLY the base into a range on one side of
 * the price (base=currency0 puts the range above; base=currency1 puts it below), so
 * only the base is drawn down. Simulation is MANDATORY before sending. An ERC20 base
 * goes through Permit2.
 */
export async function openPositionV4(
  cc: ChainCtx,
  poolKey: PoolKeyV4,
  baseIsCurrency0: boolean,
  baseAmountWei: bigint,
  /** target: a limit entry's target price as a raw tick; the range hangs from it (lpmath rangeEdges). */
  opts: { widthSpacings?: number; target?: number; dryRun: boolean },
): Promise<{ dryRun?: boolean; txHash?: string; tokenId?: string; tickLower: number; tickUpper: number; liquidity: bigint; baseIsCurrency0: boolean }> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr || !V4_POOL_MANAGER[cc.key]) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  const spacing = poolKey.tickSpacing;
  const width = (opts.widthSpacings ?? 50) * spacing;
  const state = await readPoolState(cc, poolKey);
  // An empty slot0 means the poolKey matches no pool. Without this check the revert
  // only surfaces as an 'unknown custom error' (PoolNotInitialized) in the plan preview.
  if (state.sqrtPriceX96 === 0n) throw new Error('This v4 pool is not initialised. Pick another pool.');
  // Depositing currency0 puts the range ABOVE the price (a rising tick is a falling token
  // price, which fills it); currency1 puts it BELOW. The near edge is the first usable tick
  // strictly past current (flush), or a limit entry's target.
  const edge = rangeEdges(state.tick, spacing, baseIsCurrency0, width, opts.target);
  const [tickLower, tickUpper] = baseIsCurrency0 ? [edge.near, edge.far] : [edge.far, edge.near];
  const sqrtL = sqrtAtTick(tickLower);
  const sqrtU = sqrtAtTick(tickUpper);
  const liquidity = baseIsCurrency0 ? liqForAmount0(sqrtL, sqrtU, baseAmountWei) : liqForAmount1(sqrtL, sqrtU, baseAmountWei);
  if (liquidity <= 0n) {
    // Blind without numbers: log the pool, amount, spacing and tick width so it is
    // clear whether this is too small a deposit (few wei) or too wide
    // a range (large spacing).
    console.log(
      `[v4] liquidity 0: pool=${poolKey.currency0}/${poolKey.currency1} fee=${poolKey.fee} spacing=${spacing}` +
        ` baseIsC0=${baseIsCurrency0} amountWei=${baseAmountWei} widthTicks=${tickUpper - tickLower} [${tickLower},${tickUpper}]`,
    );
    throw new Error(
      `Computed liquidity is 0: the deposit is too small for this pool's range (spacing ${spacing}, width ${tickUpper - tickLower} ticks). Increase the amount, narrow the range %, or pick a finer-spacing pool.`,
    );
  }

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const amount0Max = baseIsCurrency0 ? baseAmountWei : 0n;
  const amount1Max = baseIsCurrency0 ? 0n : baseAmountWei;
  const baseCurrency = baseIsCurrency0 ? poolKey.currency0 : poolKey.currency1;
  const isNative = baseCurrency === ethers.ZeroAddress;

  const mintParam = coder.encode(
    ['tuple(address,address,uint24,int24,address)', 'int24', 'int24', 'uint256', 'uint128', 'uint128', 'address', 'bytes'],
    [[poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks], tickLower, tickUpper, liquidity, amount0Max, amount1Max, cc.wallet.address, '0x'],
  );
  const settleParam = coder.encode(['address', 'address'], [poolKey.currency0, poolKey.currency1]);
  let actions: string;
  let params: string[];
  if (isNative) {
    actions = ethers.hexlify(new Uint8Array([MINT_POSITION, SETTLE_PAIR, SWEEP]));
    params = [mintParam, settleParam, coder.encode(['address', 'address'], [ethers.ZeroAddress, cc.wallet.address])];
  } else {
    actions = ethers.hexlify(new Uint8Array([MINT_POSITION, SETTLE_PAIR]));
    params = [mintParam, settleParam];
  }
  const unlockData = coder.encode(['bytes', 'bytes[]'], [actions, params]);
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const value = isNative ? baseAmountWei : 0n;
  const pm = new ethers.Contract(pmAddr, V4_WRITE_ABI, cc.wallet);

  if (!isNative && !opts.dryRun) await ensurePermit2(cc, baseCurrency, pmAddr, baseAmountWei);

  // staticCall validates the mint before sending. For a non-native base during a
  // DRY RUN, Permit2 is not set up yet so staticCall is certain to revert; skip it.
  // The live path still validates: ensurePermit2 first, then the staticCall below,
  // then the tx.
  if (isNative || !opts.dryRun) {
    await pm.modifyLiquidities.staticCall(unlockData, deadline, { from: cc.wallet.address, value });
  }
  if (opts.dryRun) return { dryRun: true, tickLower, tickUpper, liquidity, baseIsCurrency0 };
  const tx = await sendTxNonceSafe(cc.wallet as ethers.Wallet, await pm.modifyLiquidities.populateTransaction(unlockData, deadline, { value }));
  const rc = await tx.wait();
  // The new NFT tokenId comes from the PositionManager's Transfer(from=0x0, to=wallet) event.
  let tokenId: string | undefined;
  const transferTopic = ethers.id('Transfer(address,address,uint256)');
  const toPadded = ethers.zeroPadValue(cc.wallet.address, 32).toLowerCase();
  for (const log of rc?.logs ?? []) {
    if (
      log.address.toLowerCase() === pmAddr.toLowerCase() &&
      log.topics[0] === transferTopic &&
      log.topics[1] === ethers.ZeroHash &&
      (log.topics[2] ?? '').toLowerCase() === toPadded
    ) {
      tokenId = BigInt(log.topics[3]).toString();
      break;
    }
  }
  return { txHash: rc?.hash ?? tx.hash, tokenId, tickLower, tickUpper, liquidity, baseIsCurrency0 };
}

// ── v4 Bid-Ask ladder (native batch: N MINT + 1 SETTLE in one tx) ───────────
export type V4LadderLeg = { tickLower: number; tickUpper: number; baseAmountWei: bigint; liquidity: bigint; pctHigh: number; pctLow: number };

/** Per-leg weights (index 0 is nearest the price, N-1 the furthest). spot is even, bidask scales with (i+1). */
function ladderWeightsV4(n: number, shape: 'spot' | 'bidask'): number[] {
  if (n <= 1) return [1];
  const raw = shape === 'bidask' ? Array.from({ length: n }, (_, i) => i + 1) : Array.from({ length: n }, () => 1);
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((w) => w / sum);
}

/**
 * Plan a single-sided v4 ladder (base side, buy-the-dip): split the range [now ...
 * -X%] into N weighted legs. Mirrors v3's planLadderSingleSided but uses v4 tick
  * maths (readPoolState + liqForAmount). N is auto-capped to the spacing's capacity.
 */
export async function planLadderV4(
  cc: ChainCtx,
  poolKey: PoolKeyV4,
  baseIsCurrency0: boolean,
  totalBaseWei: bigint,
  rangePercent: number,
  legs: number,
  shape: 'spot' | 'bidask',
  /** A limit entry's target price as a raw tick, as in openPositionV4. */
  target?: number,
): Promise<V4LadderLeg[]> {
  const spacing = poolKey.tickSpacing;
  const state = await readPoolState(cc, poolKey);
  if (state.sqrtPriceX96 === 0n) throw new Error('This v4 pool is not initialised. Pick another pool.');
  const current = state.tick;
  const frac = Math.min(Math.max(rangePercent, 0.1), 95) / 100;
  const width = Math.max(spacing, Math.ceil(Math.abs(Math.log(1 - frac)) / Math.log(1.0001) / spacing) * spacing);
  // The anchor is the near edge: flush against the price, or hung from a limit's target.
  const edge = rangeEdges(current, spacing, baseIsCurrency0, width, target);
  const anchor = edge.near;
  const fullWidth = Math.abs(edge.far - edge.near);
  const maxLegs = Math.max(1, Math.floor(fullWidth / spacing));
  const n = Math.max(1, Math.min(legs, 69, maxLegs));
  const legWidth = Math.max(spacing, Math.round(fullWidth / n / spacing) * spacing);
  const weights = ladderWeightsV4(n, shape);
  const sgn = baseIsCurrency0 ? -1 : 1;
  const pctOf = (tk: number) => (Math.pow(1.0001, sgn * (tk - current)) - 1) * 100;

  const out: V4LadderLeg[] = [];
  let allocated = 0n;
  for (let k = 0; k < n; k++) {
    const legWei = k === n - 1 ? totalBaseWei - allocated : (totalBaseWei * BigInt(Math.round(weights[k] * 1e9))) / 1_000_000_000n;
    allocated += legWei;
    let tickLower: number;
    let tickUpper: number;
    if (baseIsCurrency0) {
      tickLower = anchor + k * legWidth;
      tickUpper = tickLower + legWidth;
    } else {
      tickUpper = anchor - k * legWidth;
      tickLower = tickUpper - legWidth;
    }
    const sqrtL = sqrtAtTick(tickLower);
    const sqrtU = sqrtAtTick(tickUpper);
    const liquidity = baseIsCurrency0 ? liqForAmount0(sqrtL, sqrtU, legWei) : liqForAmount1(sqrtL, sqrtU, legWei);
    if (liquidity <= 0n) continue; // a dust leg, skipped
    const pcts = [pctOf(tickUpper), pctOf(tickLower)].sort((a, b) => b - a);
    out.push({ tickLower, tickUpper, baseAmountWei: legWei, liquidity, pctHigh: pcts[0], pctLow: pcts[1] });
  }
  return out;
}

/**
 * BATCH mint a v4 ladder: N legs in ONE atomic modifyLiquidities (N x MINT_POSITION
 * + 1 x SETTLE_PAIR, plus SWEEP when native). The cheapest route, settling the base
 * once at the end.
 */
export async function openLadderV4(
  cc: ChainCtx,
  poolKey: PoolKeyV4,
  baseIsCurrency0: boolean,
  legs: V4LadderLeg[],
  opts: { dryRun: boolean },
): Promise<{ dryRun?: boolean; txHash?: string; tokenIds: string[] }> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr || !V4_POOL_MANAGER[cc.key]) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const baseCurrency = baseIsCurrency0 ? poolKey.currency0 : poolKey.currency1;
  const isNative = baseCurrency === ethers.ZeroAddress;
  const totalBase = legs.reduce((s, l) => s + l.baseAmountWei, 0n);

  const mintParams = legs.map((l) => {
    const amount0Max = baseIsCurrency0 ? l.baseAmountWei : 0n;
    const amount1Max = baseIsCurrency0 ? 0n : l.baseAmountWei;
    return coder.encode(
      ['tuple(address,address,uint24,int24,address)', 'int24', 'int24', 'uint256', 'uint128', 'uint128', 'address', 'bytes'],
      [[poolKey.currency0, poolKey.currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks], l.tickLower, l.tickUpper, l.liquidity, amount0Max, amount1Max, cc.wallet.address, '0x'],
    );
  });
  const settleParam = coder.encode(['address', 'address'], [poolKey.currency0, poolKey.currency1]);
  const actionBytes = [...legs.map(() => MINT_POSITION), SETTLE_PAIR, ...(isNative ? [SWEEP] : [])];
  const params = [...mintParams, settleParam, ...(isNative ? [coder.encode(['address', 'address'], [ethers.ZeroAddress, cc.wallet.address])] : [])];
  const actions = ethers.hexlify(new Uint8Array(actionBytes));
  const unlockData = coder.encode(['bytes', 'bytes[]'], [actions, params]);
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const value = isNative ? totalBase : 0n;
  const pm = new ethers.Contract(pmAddr, V4_WRITE_ABI, cc.wallet);

  if (!isNative && !opts.dryRun) await ensurePermit2(cc, baseCurrency, pmAddr, totalBase);
  if (isNative || !opts.dryRun) {
    await pm.modifyLiquidities.staticCall(unlockData, deadline, { from: cc.wallet.address, value });
  }
  if (opts.dryRun) return { dryRun: true, tokenIds: [] };

  const tx = await sendTxNonceSafe(cc.wallet as ethers.Wallet, await pm.modifyLiquidities.populateTransaction(unlockData, deadline, { value }));
  const rc = await tx.wait();
  const transferTopic = ethers.id('Transfer(address,address,uint256)');
  const toPadded = ethers.zeroPadValue(cc.wallet.address, 32).toLowerCase();
  const tokenIds: string[] = [];
  for (const log of rc?.logs ?? []) {
    if (
      log.address.toLowerCase() === pmAddr.toLowerCase() &&
      log.topics[0] === transferTopic &&
      log.topics[1] === ethers.ZeroHash &&
      (log.topics[2] ?? '').toLowerCase() === toPadded
    ) {
      tokenIds.push(BigInt(log.topics[3]).toString());
    }
  }
  return { txHash: rc?.hash ?? tx.hash, tokenIds };
}

/**
 * The PositionManager's next position NFT id. Used to BRACKET the range of ids one
 * open attempt might produce: read before sending, read again afterwards.
 * Authoritative (straight from the contract) and independent of any indexer.
 */
export async function v4NextTokenId(cc: ChainCtx): Promise<bigint> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  return await new ethers.Contract(pmAddr, ['function nextTokenId() view returns (uint256)'], cc.provider).nextTokenId();
}

/** Owner of a v4 position NFT — a 'NOT_MINTED' revert means the position is gone. */
export async function v4OwnerOf(cc: ChainCtx, tokenId: string): Promise<string> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  return await new ethers.Contract(pmAddr, ['function ownerOf(uint256) view returns (address)'], cc.provider).ownerOf(tokenId);
}

/**
 * Ids in [from, to) owned by our wallet. For recovering a position that DID get
 * minted while its open flow failed part-way through — without this the position
 * exists on chain but has no record, so it never appears in /positions while the
 * indexer is down.
 * ponytail: capped at `cap` ids, since one open attempt always spans a small range.
 */
export async function v4OwnedIdsInRange(cc: ChainCtx, from: bigint, to: bigint, cap = 64): Promise<string[]> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr || to <= from) return [];
  const pm = new ethers.Contract(pmAddr, ['function ownerOf(uint256) view returns (address)'], cc.provider);
  const me = cc.wallet.address.toLowerCase();
  const out: string[] = [];
  for (let id = from; id < to && id - from < BigInt(cap); id++) {
    const owner = await pm.ownerOf(id).catch(() => null);
    if (owner && String(owner).toLowerCase() === me) out.push(id.toString());
  }
  return out;
}

/** A v4 position's PoolKey plus base info (for adding to the same pool). */
export async function getPoolKeyV4(cc: ChainCtx, tokenId: string): Promise<{ poolKey: PoolKeyV4; baseIsCurrency0: boolean; base: 'ETH' | 'USDG' | null }> {
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) throw new Error(`Uniswap v4 is not supported on ${cc.label}.`);
  const pm = new ethers.Contract(pmAddr, V4_ABI, cc.provider);
  const [pk] = await pm.getPoolAndPositionInfo(tokenId);
  const poolKey: PoolKeyV4 = { currency0: pk.currency0, currency1: pk.currency1, fee: Number(pk.fee), tickSpacing: Number(pk.tickSpacing), hooks: pk.hooks };
  const { base, baseIsCurrency0 } = pairBase(cc, pk.currency0, pk.currency1);
  return { poolKey, baseIsCurrency0, base };
}

// ── v4 position valuation (value in base + range %) ─────────────────────────
/** The v4 pool's current tick, used to stamp entryTick when opening. */
export async function currentTickV4(cc: ChainCtx, pk: PoolKeyV4): Promise<number> {
  return (await readPoolState(cc, pk)).tick;
}

/** Read a v4 pool's slot0: current tick and sqrtPriceX96. */
/**
 * The v4 pool id: keccak of the PoolKey. It is the pool's identity everywhere -- the
 * PoolManager's storage slots AND DexScreener's pairAddress, which is what lets the
 * detail card read TVL and volume for a pool the Uniswap index does not carry.
 */
export function poolIdV4(pk: PoolKeyV4): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(address,address,uint24,int24,address)'],
      [[pk.currency0, pk.currency1, pk.fee, pk.tickSpacing, pk.hooks]],
    ),
  );
}

async function readPoolState(cc: ChainCtx, pk: PoolKeyV4): Promise<{ tick: number; sqrtPriceX96: bigint }> {
  const mgr = new ethers.Contract(V4_POOL_MANAGER[cc.key], ['function extsload(bytes32) view returns (bytes32)'], cc.provider);
  const poolId = poolIdV4(pk);
  const slot = ethers.keccak256(ethers.concat([poolId, ethers.zeroPadValue(ethers.toBeHex(6n), 32)]));
  const raw = BigInt(await mgr.extsload(slot));
  const sqrtPriceX96 = raw & ((1n << 160n) - 1n);
  let tick = Number((raw >> 160n) & 0xffffffn);
  if (tick >= 2 ** 23) tick -= 2 ** 24;
  return { tick, sqrtPriceX96 };
}

/**
 * TOTAL pool liquidity (the pool, not a position). Pool.State layout: base slot =
 * keccak256(poolId, POOLS_SLOT=6); slot0 at offset 0, liquidity (uint128) at offset
 * 3. Used to detect a dying pool, where the price is unreliable.
 */
/**
 * The pool's own liquidity at the current price, valued in its base asset.
 *
 * Read straight from the chain, so it is available for pools the Uniswap index has not
 * picked up yet -- which is every pool for its first hours, and exactly when a position
 * card would otherwise show nothing at all. It is depth AT the price, not total TVL:
 * that is the number that decides whether a swap through this pool moves it.
 */
export async function poolDepthV4(cc: ChainCtx, pk: PoolKeyV4): Promise<bigint | null> {
  try {
    const L = await readPoolLiquidity(cc, pk);
    if (L <= 0n) return 0n;
    const { tick } = await readPoolState(cc, pk);
    // A one-spacing band around the current tick: the liquidity that a trade actually
    // meets first. A full-range valuation would overstate a concentrated pool wildly.
    const spacing = Number(pk.tickSpacing) || 1;
    const lo = Math.floor(tick / spacing) * spacing;
    const val = await valuePositionV4(cc, pk, lo, lo + spacing, L);
    return val.valueBaseWei;
  } catch {
    return null;
  }
}

async function readPoolLiquidity(cc: ChainCtx, pk: PoolKeyV4): Promise<bigint> {
  const mgr = new ethers.Contract(V4_POOL_MANAGER[cc.key], ['function extsload(bytes32) view returns (bytes32)'], cc.provider);
  const poolId = poolIdV4(pk);
  const base = BigInt(ethers.keccak256(ethers.concat([poolId, ethers.zeroPadValue(ethers.toBeHex(6n), 32)])));
  const slot = ethers.zeroPadValue(ethers.toBeHex(base + 3n), 32);
  const raw = BigInt(await mgr.extsload(slot));
  return raw & ((1n << 128n) - 1n);
}

/**
 * A pool's LIFETIME fee growth. Zero on both sides means the pool has never paid
 * its liquidity providers a single unit.
 *
 * On a hook pool with `fee = 0` the hook collects the swap fee and routes it
 * elsewhere — protocol, creator, buyback — so `feeGrowthGlobal` never moves no
 * matter how much volume passes through. Measured: $RSTR's deepest
 * pool turned over $3.4M in a day with both counters still at zero, while three
 * hookless pools on the same token had accrued normally.
 */
export async function readFeeGrowth(cc: ChainCtx, pk: PoolKeyV4): Promise<{ g0: bigint; g1: bigint }> {
  const mgr = new ethers.Contract(V4_POOL_MANAGER[cc.key], ['function extsload(bytes32) view returns (bytes32)'], cc.provider);
  const poolId = poolIdV4(pk);
  const base = BigInt(ethers.keccak256(ethers.concat([poolId, ethers.zeroPadValue(ethers.toBeHex(6n), 32)])));
  const at = async (off: bigint) => BigInt(await mgr.extsload(ethers.zeroPadValue(ethers.toBeHex(base + off), 32)));
  return { g0: await at(1n), g1: await at(2n) };
}

/**
 * slot0 plus a position's fees in a SINGLE extsload(bytes32[]). Replaces
 * readPoolState inside valuePositionV4 so the RPC count does not grow even though
 * fees are now computed too. tokenId is the v4 position's salt (owner = PositionManager).
 * Pool.State layout: slot0@0, feeGrowthGlobal0/1@1,2, ticks@4, positions@6.
 */
async function readPoolAndFees(
  cc: ChainCtx, pk: PoolKeyV4, tickLower: number, tickUpper: number, tokenId: string,
): Promise<{ tick: number; sqrtPriceX96: bigint; fee0: bigint; fee1: bigint }> {
  const mgr = new ethers.Contract(V4_POOL_MANAGER[cc.key], [
    'function extsload(bytes32[]) view returns (bytes32[])',
  ], cc.provider);
  const poolId = poolIdV4(pk);
  const h = (x: bigint) => ethers.zeroPadValue(ethers.toBeHex(x), 32);
  const base = BigInt(ethers.keccak256(ethers.concat([poolId, h(6n)])));
  const tickSlot = (t: number) => BigInt(ethers.keccak256(ethers.concat([
    h(BigInt.asUintN(256, BigInt(t))), h(base + 4n)])));
  const posKey = ethers.keccak256(ethers.solidityPacked(
    ['address', 'int24', 'int24', 'bytes32'], [V4_PM[cc.key], tickLower, tickUpper, h(BigInt(tokenId))]));
  const posSlot = BigInt(ethers.keccak256(ethers.concat([posKey, h(base + 6n)])));

  const raw: string[] = await mgr['extsload(bytes32[])']([
    h(base), h(base + 1n), h(base + 2n),
    h(tickSlot(tickLower) + 1n), h(tickSlot(tickLower) + 2n),
    h(tickSlot(tickUpper) + 1n), h(tickSlot(tickUpper) + 2n),
    h(posSlot), h(posSlot + 1n), h(posSlot + 2n),
  ]);
  const [s0, fg0, fg1, lo0, lo1, up0, up1, pl, il0, il1] = raw.map((x) => BigInt(x));

  const sqrtPriceX96 = s0 & ((1n << 160n) - 1n);
  let tick = Number((s0 >> 160n) & 0xffffffn);
  if (tick >= 2 ** 23) tick -= 2 ** 24;

  // feeGrowthInside = global - below - above (the uint256 wrap-around is intentional).
  const M = 1n << 256n;
  const wrap = (x: bigint) => ((x % M) + M) % M;
  const below0 = tick >= tickLower ? lo0 : wrap(fg0 - lo0);
  const below1 = tick >= tickLower ? lo1 : wrap(fg1 - lo1);
  const above0 = tick < tickUpper ? up0 : wrap(fg0 - up0);
  const above1 = tick < tickUpper ? up1 : wrap(fg1 - up1);
  const L = pl & ((1n << 128n) - 1n);
  const fee0 = (wrap(wrap(fg0 - below0 - above0) - il0) * L) >> 128n;
  const fee1 = (wrap(wrap(fg1 - below1 - above1) - il1) * L) >> 128n;
  return { tick, sqrtPriceX96, fee0, fee1 };
}

export type V4Valuation = {
  amount0: bigint;
  amount1: bigint;
  base: 'ETH' | 'USDG' | null;
  baseIsCurrency0: boolean;
  valueBaseWei: bigint; // the position's value in base units (raw, base decimals): PRINCIPAL only
  feesBaseWei: bigint; // unclaimed fees, valued in the base (0 when no tokenId is given)
  tokenSideWei: bigint; // what of those two is in the other token, valued in the base
  rangePctHigh: number; // the near end as a % of the current price
  rangePctLow: number;
  inRange: boolean;
  currentTick: number;
  converted: boolean; // out of range with an empty base side: 100% in the other token, the target reached
};

/** Value a v4 position (token amounts, value in base, range %). */
export async function valuePositionV4(cc: ChainCtx, pk: PoolKeyV4, tickLower: number, tickUpper: number, liquidity: bigint, tokenId?: string): Promise<V4Valuation> {
  // With a tokenId, fetch fees at the same time (same RPC count). Without one (a
  // preview of a position not yet opened), read slot0 only and treat fees as 0.
  const { tick, sqrtPriceX96, fee0, fee1 } = tokenId
    ? await readPoolAndFees(cc, pk, tickLower, tickUpper, tokenId)
    : { ...(await readPoolState(cc, pk)), fee0: 0n, fee1: 0n };
  const sqrtL = sqrtAtTick(tickLower);
  const sqrtU = sqrtAtTick(tickUpper);
  const { amount0, amount1 } = amountsForLiquidity(sqrtPriceX96, sqrtL, sqrtU, liquidity);
  const { base, baseIsCurrency0 } = pairBase(cc, pk.currency0, pk.currency1);
  // sqrtPriceX96 = sqrt(token1/token0)*Q96 (a raw ratio). Value in base terms:
  const p2 = sqrtPriceX96 * sqrtPriceX96; // (token1/token0)*Q96^2
  const inBase = (a0: bigint, a1: bigint) => baseIsCurrency0
    ? a0 + (p2 === 0n ? 0n : (a1 * Q96 * Q96) / p2)
    : a1 + (a0 * p2) / (Q96 * Q96);
  const valueBaseWei = inBase(amount0, amount1);
  const feesBaseWei = inBase(fee0, fee1);
  const tokenSideWei = baseIsCurrency0 ? inBase(0n, amount1 + fee1) : inBase(amount0 + fee0, 0n);
  const sgn = baseIsCurrency0 ? -1 : 1;
  const pctOf = (tk: number) => (Math.pow(1.0001, sgn * (tk - tick)) - 1) * 100;
  const pcts = [pctOf(tickUpper), pctOf(tickLower)].sort((a, b) => b - a);
  const inRange = tick >= tickLower && tick < tickUpper;
  // An empty base side while out of range means price has crossed the WHOLE range,
  // leaving 100% of the other token (buy-the-dip: already converted, leg target met).
  const baseAmt = baseIsCurrency0 ? amount0 : amount1;
  return {
    amount0,
    amount1,
    base,
    baseIsCurrency0,
    valueBaseWei,
    feesBaseWei,
    tokenSideWei,
    rangePctHigh: pcts[0],
    rangePctLow: pcts[1],
    inRange,
    currentTick: tick,
    converted: !inRange && baseAmt === 0n,
  };
}

/** A compact v4 position status for the monitor: does it still exist, is it in range? */
export async function checkV4Status(
  cc: ChainCtx,
  tokenId: string,
): Promise<{ exists: boolean; inRange: boolean | null; tick: number | null; val: V4Valuation | null }> {
  // inRange null means UNKNOWN (RPC failed, or a chain with no PM). Do not map it to
  // false: that fires a bogus "OUT OF RANGE" alert that drives a money decision.
  const pmAddr = V4_PM[cc.key];
  if (!pmAddr) return { exists: true, inRange: null, tick: null, val: null };
  const pm = new ethers.Contract(pmAddr, V4_ABI, cc.provider);
  try {
    const [pk, info] = await pm.getPoolAndPositionInfo(tokenId);
    const liquidity: bigint = await pm.getPositionLiquidity(tokenId);
    if (liquidity === 0n || (pk.currency0 === ethers.ZeroAddress && pk.currency1 === ethers.ZeroAddress)) {
      return { exists: false, inRange: false, tick: null, val: null };
    }
    const tickLower = signExt24((info >> 8n) & 0xffffffn);
    const tickUpper = signExt24((info >> 32n) & 0xffffffn);
    const poolKey: PoolKeyV4 = { currency0: pk.currency0, currency1: pk.currency1, fee: Number(pk.fee), tickSpacing: Number(pk.tickSpacing), hooks: pk.hooks };
    // valuePositionV4 uses ONE extsload that also carries slot0, so tick, value and
    // fees all arrive on the same RPC budget readPoolState used to need.
    const val = await valuePositionV4(cc, poolKey, tickLower, tickUpper, liquidity, tokenId);
    return { exists: true, inRange: val.inRange, tick: val.currentTick, val };
  } catch {
    return { exists: true, inRange: null, tick: null, val: null }; // transient: neither delete nor alert
  }
}

const INIT_TOPIC = ethers.id('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)');

/** The first block at or after `ts` (unix seconds), by binary search over headers. */
async function blockAtOrAfter(cc: ChainCtx, ts: number): Promise<number> {
  let hi = await cc.provider.getBlockNumber();
  let lo = Math.max(0, hi - 50_000_000);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const b = await cc.provider.getBlock(mid);
    if (!b) break;
    if (b.timestamp < ts) lo = mid;
    else hi = mid;
  }
  return hi;
}

/**
 * A v4 poolKey read straight off the chain: the PoolManager's Initialize event for this
 * pool id, found in a small window around the pool's creation time. The fallback when
 * Krystal does not know the pool (BSC's TRUMAN pools, 24 Sep 2026): without a key the
 * card could not show the bin, and the pool could not be opened at all.
 */
export async function v4KeyFromChain(cc: ChainCtx, poolId: string, createdAt: string | undefined): Promise<PoolKeyV4 | null> {
  const mgr = V4_POOL_MANAGER[cc.key];
  const t = createdAt ? Date.parse(createdAt) / 1000 : NaN;
  if (!mgr || !isFinite(t)) return null;
  // The window stays tiny: Alchemy's free tier refuses log ranges over 10 blocks, and the
  // creation time is to the second, so the binary search lands within a few blocks.
  const around = await blockAtOrAfter(cc, t);
  for (const w of [4, 40]) {
    const logs: ethers.Log[] = [];
    for (let from = around - w; from <= around + w; from += 9) {
      logs.push(
        ...(await cc.provider
          .getLogs({ address: mgr, topics: [INIT_TOPIC, poolId], fromBlock: Math.max(0, from), toBlock: Math.min(from + 8, around + w) })
          .catch(() => [] as ethers.Log[])),
      );
      if (logs.length) break;
    }
    const l = logs[0];
    if (!l) continue;
    const [fee, tickSpacing, hooks] = ethers.AbiCoder.defaultAbiCoder().decode(['uint24', 'int24', 'address', 'uint160', 'int24'], l.data);
    return {
      currency0: ethers.getAddress(ethers.dataSlice(l.topics[2], 12)),
      currency1: ethers.getAddress(ethers.dataSlice(l.topics[3], 12)),
      fee: Number(fee),
      tickSpacing: Number(tickSpacing),
      hooks: ethers.getAddress(hooks),
    };
  }
  return null;
}
