import { officialHighFees } from './feeOracle.js';
import { ethers } from 'ethers';
import { config } from './config.js';
import * as walletStore from './walletStore.js';
import { RETIRED_CHAINS, chainOf } from './retiredChains.js';
import {
  ERC20_ABI,
  WETH_ABI,
  FACTORY_ABI,
  POSITION_MANAGER_ABI,
} from './chain.js';

/**
 * The EVM chain registry. BSC is the only entry: the bot supports BSC and Solana, and
 * Solana lives in src/solana/ because a ChainCtx is made of ethers objects.
 */

export type ChainCtx = {
  key: string; // the internal id, e.g. 'bsc'
  label: string; // tampilan
  chainId: number;
  nativeSymbol: string; // BNB
  dexKey: string; // chainId versi DexScreener
  dexLabel: string; // the DEX a position is opened on ('Uniswap' | 'PancakeSwap')
  venue?: string; // a non-default DEX on this chain (e.g. 'uniswapv3' on BSC); empty means the default
  provider: ethers.Provider; // a JsonRpcProvider, or a FallbackProvider where backup RPCs exist
  /** The PRIMARY endpoint's URL. `provider` may be a FallbackProvider, which has no .send(),
   *  so a caller needing a vendor-specific method (alchemy_getTokenBalances) builds its own. */
  rpcUrl: string;
  /** The active signer. A VoidSigner (address 0x0) when no wallet is connected. */
  wallet: ethers.Wallet | ethers.VoidSigner;
  /** Every transaction broadcast on this chain since it was built, oldest first (spendOnce.ts). */
  sent: Array<{ hash: string; nonce: number }>;
  factory: ethers.Contract;
  positionManager: ethers.Contract;
  weth: ethers.Contract;
  wethAddress: string; // the wrapped native (WBNB)
  usdtAddress: string;
  /** LP pairing assets available on this chain. Decimals and symbols belong to the
   *  CHAIN, not to some global constant: USDT on BSC has 18 decimals, not 6. */
  bases: BaseAsset[];
  /** Fee tiers actually registered in this chain's factory, with their tick spacing.
   *  Uniswap: 100/500/3000/10000. PancakeSwap: 100/500/2500/10000 (no 3000). */
  feeTiers: number[];
  tickSpacing: Record<number, number>;
  pmAddress: string;
  routerAddress: string;
  quoterAddress: string;
  /** Router takes an exactInputSingle struct WITH a `deadline` (the original v3
   *  SwapRouter, and PancakeSwap). Uniswap's SwapRouter02 dropped it, and the wrong
   *  struct reverts with no data — confirmed by staticCall against both shapes. */
  routerHasDeadline: boolean;
};

// --- Base assets (LP pairing assets): the wrapped native and USDT. ---
export type BaseKind = 'weth' | 'usdt'; // 'weth' means "the wrapped native", WBNB here; the name is stored in data files
export type BaseAsset = {
  kind: BaseKind;
  address: string;
  decimals: number; // CRITICAL for parseUnits: never assume a stablecoin has 6
  symbol: string; // 'WBNB' | 'USDT'
  wrappable: boolean; // WBNB can be wrapped from native BNB; a stablecoin is a plain ERC20 you must already hold
};

/** This chain's asset for a base kind, or undefined when the chain does not carry it. */
export function baseAssetOf(ctx: { bases: BaseAsset[] }, kind: BaseKind): BaseAsset | undefined {
  return ctx.bases.find((b) => b.kind === kind);
}

/** true when this base is a dollar stablecoin (~ $1, non-wrappable). */
export const isStableBase = (kind: BaseKind): boolean => kind === 'usdt';

/** Display symbol for a base kind: the chain's own symbol when `ctx` is given. */
export const baseSymbolOf = (kind: BaseKind | undefined, ctx: ChainCtx = getChain()): string =>
  baseOf(ctx, kind ?? 'weth').symbol;

/**
 * Pair label for cards and messages. The `symbol` on a position record is NOT
 * uniform: some are already pairs ('AGI/USDT', 'USDT/CLAN'), some are just a token
 * name ('PONS'). Appending the base blindly produces 'USDT / AGI/USDT'. When a pair
 * is already there, the side matching the base is dropped and the rest is used.
 */
export const pairLabel = (baseSym: string, symbol: string): string => {
  const parts = symbol.split('/').map((x) => x.trim()).filter(Boolean);
  const other = parts.length > 1 ? parts.find((x) => x.toLowerCase() !== baseSym.toLowerCase()) : undefined;
  return `${baseSym} / ${other ?? parts[parts.length - 1] ?? symbol}`;
};

/** Base assets available on this chain. */
export function basesFor(ctx: ChainCtx): BaseAsset[] {
  return ctx.bases;
}

/** Base asset by kind, falling back to the wrapped native when the kind is absent. */
export function baseOf(ctx: ChainCtx, kind: BaseKind): BaseAsset {
  return basesFor(ctx).find((b) => b.kind === kind) ?? basesFor(ctx)[0];
}

/**
 * Base decimals on a chain — the ONLY source of truth.
 *
 * NEVER write `isStableBase(k) ? 6 : 18` again. USDT on BSC is 18; reading it as 6
 * shifts every amount by 10^12 — the journal and PnL cards once showed
 * "48,000,000,000,000 USDT" for 48 USDT. Closed trades from removed chains have their own
 * decimals, in journal.ts.
 */
export function baseDecimalsOf(chain: string | undefined, kind: BaseKind | undefined): number {
  return baseOf(getChain(chain), kind ?? 'weth').decimals;
}

/** Detect the base from a pool's (token0, token1). null when it is not a base pool. */
export function detectBase(ctx: ChainCtx, token0: string, token1: string): BaseAsset | null {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  for (const b of basesFor(ctx)) {
    const a = b.address.toLowerCase();
    if (a === t0 || a === t1) return b;
  }
  return null;
}
type Def = {
  label: string;
  chainId: number;
  nativeSymbol: string;
  dexKey: string;
  dexLabel: string;
  rpc: string;
  factory: string;
  pm: string;
  router: string;
  quoter: string;
  weth: string;
  usdt: string;
  wrappedSymbol: string;
  stableDecimals: number; // this chain's USDT decimals (18 on BSC)
  feeTiers: number[];
  tickSpacing: Record<number, number>;
  noBatch?: boolean; // public RPCs that refuse JSON-RPC batching, bsc-dataseed for one
  routerHasDeadline?: boolean; // default false (SwapRouter02 Uniswap)
  fallbackRpc?: string[]; // backup RPCs for when the primary `rpc` is down (FallbackProvider, in priority order)
  privateRpc?: string; // a private relay for broadcasting, which protects against MEV and sandwiching
};

/** Uniswap v3's own tiers, for its venue on BSC. */
const UNI_FEES = [100, 500, 3000, 10000];
const UNI_SPACING: Record<number, number> = { 100: 1, 500: 10, 3000: 60, 10000: 200 };

const DEFS: Record<string, Def> = {
  bsc: {
    label: 'BSC',
    chainId: 56,
    nativeSymbol: 'BNB',
    dexKey: 'bsc',
    dexLabel: 'PancakeSwap',
    rpc: config.bsc.rpcUrl,
    // PancakeSwap v3 — a Uniswap v3 fork with an identical position-manager
    // ABI. Every address verified on-chain (PM.factory and PM.WETH9 match).
    factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    pm: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364',
    router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14', // PancakeSwap v3 SwapRouter
    quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', // QuoterV2
    weth: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', // WBNB
    usdt: '0x55d398326f99059fF775485246999027B3197955',
    wrappedSymbol: 'WBNB',
    // USDT on BSC has 18 decimals, NOT the 6 it has elsewhere. Using 6 here shifts
    // every amount by 10^12.
    stableDecimals: 18,
    // Registered in Pancake's factory: 100/500/2500/10000. 3000 does NOT exist.
    feeTiers: [100, 500, 2500, 10000],
    tickSpacing: { 100: 1, 500: 10, 2500: 50, 10000: 200 },
    noBatch: true,
    routerHasDeadline: true, // PancakeSwap v3 SwapRouter, verified with a staticCall
    // Primary RPC is BSC_RPC_URL (Alchemy). If it goes down the public one
    // takes over, and once it recovers the next request returns to it
    // (FallbackProvider re-evaluates priority per request).
    fallbackRpc: ['https://bsc-dataseed.binance.org', 'https://bsc-dataseed1.defibit.io'],
    // Broadcast through 48 Club's private relay (anti-sandwich). Set
    // BSC_PRIVATE_RPC='' to disable and fall back to the public mempool.
    privateRpc: process.env.BSC_PRIVATE_RPC ?? 'https://rpc-bsc.48.club',
  },
};

function basesOf(d: Def): BaseAsset[] {
  return [
    { kind: 'weth', address: d.weth, decimals: 18, symbol: d.wrappedSymbol, wrappable: true },
    { kind: 'usdt', address: d.usdt, decimals: d.stableDecimals, symbol: 'USDT', wrappable: false },
  ];
}

/**
 * How often tx.wait() asks for the receipt. ethers' default is 4s, which cost up to 4s per
 * step on chains with sub-second blocks (a close waits 2-3 times). Polling only runs while
 * something is waiting: the bot keeps no permanent block listener.
 */
const POLL_MS = 500;

/**
 * The node read the transaction and turned it down, so it cannot land. A timeout says nothing of
 * the kind, nor does "already known"; and a used nonce may have been used by this very transaction,
 * through the relay tried before.
 */
const refusedByNode = (e: any): boolean =>
  e?.code === 'INSUFFICIENT_FUNDS' || e?.code === 'REPLACEMENT_UNDERPRICED' || (typeof e?.error?.message === 'string' && !/already known|known transaction|nonce/i.test(e.error.message));

function build(key: string, d: Def): ChainCtx {
  // staticNetwork: we already know the chainId, so do not spend a round-trip
  // detecting it. batchMaxCount 1: public BSC RPCs reject batched JSON-RPC and
  // ethers batches by default, which failed every read at once ("failed to detect
  // network").
  const jsonOpts = { staticNetwork: true, pollingInterval: POLL_MS, ...(d.noBatch ? { batchMaxCount: 1 } : {}) };
  const mkJson = (url: string) => new ethers.JsonRpcProvider(url, d.chainId, jsonOpts);
  // One RPC gives a plain JsonRpcProvider. With a backup it becomes a
  // FallbackProvider: the primary (priority 1) is used while healthy; on a
  // failure or stall it falls to the public one, and as soon as the primary
  // recovers the next request returns to it (quorum 1, evaluated per call).
  //
  // Members fail FAST. ethers retries a 429 with growing backoff, and FallbackProvider
  // waits on every member before its first answer, so one throttled RPC froze the whole
  // chain: 29 Sep 2026, Alchemy's monthly cap hung every read for 45s+ while
  // both public RPCs were healthy (sweep-weth failed ~400 times in 24h).
  const mkMember = (url: string) => {
    const req = new ethers.FetchRequest(url);
    req.timeout = 10_000;
    req.setThrottleParams({ maxAttempts: 1 });
    return new ethers.JsonRpcProvider(req, d.chainId, jsonOpts);
  };
  const provider: ethers.Provider =
    d.fallbackRpc && d.fallbackRpc.length
      ? new ethers.FallbackProvider(
          [
            { provider: mkMember(d.rpc), priority: 1, stallTimeout: 1500, weight: 1 },
            ...d.fallbackRpc.map((u, i) => ({ provider: mkMember(u), priority: 2 + i, stallTimeout: 1500, weight: 1 })),
          ],
          d.chainId,
          { quorum: 1, pollingInterval: POLL_MS },
        )
      : mkJson(d.rpc);

  // MEV protection: broadcast through a PRIVATE relay, so the tx never hits the
  // public mempool and cannot be sandwiched. ONLY the broadcast is diverted; nonce,
  // gas and wait still go through the main provider, because private relays often
  // will not serve receipt reads. If the private path fails it falls back to a
  // public broadcast so a tx NEVER fails to land. Active when d.privateRpc is set.
  if (d.privateRpc) {
    const req = new ethers.FetchRequest(d.privateRpc);
    req.timeout = 10_000; // ethers waits 5 minutes by default, and a stalled relay would hold the swap that long
    const priv = new ethers.JsonRpcProvider(req, d.chainId, jsonOpts);
    const publicBroadcast = provider.broadcastTransaction.bind(provider);
    provider.broadcastTransaction = async (signedTx: string) => {
      let resp;
      try {
        resp = await priv.broadcastTransaction(signedTx);
      } catch (e) {
        console.log('[mev] the private broadcast failed, falling back to public:', (e as Error).message.slice(0, 80));
        return publicBroadcast(signedTx);
      }
      // Track the receipt through the main provider, not the private relay. That one hands over the
      // receipt of a failed transaction like any other, where ethers' own wait() throws. So this
      // throws the same error, or a send, an LP or a bridge that failed is reported as done.
      resp.wait = async (confirms?: number, timeout?: number) => {
        const receipt = await provider.waitForTransaction(resp.hash, confirms, timeout);
        if (receipt?.status === 0) {
          throw ethers.makeError('transaction execution reverted', 'CALL_EXCEPTION', {
            action: 'sendTransaction', data: null, reason: null, invocation: null, revert: null,
            transaction: { to: receipt.to, from: receipt.from, data: '' }, receipt,
          });
        }
        return receipt;
      };
      return resp;
    };
  }

  // What was sent, for a swap route that fails without knowing whether its transaction got out.
  // Noted before the answer comes: an answer that never comes is the case that matters.
  const sent: ChainCtx['sent'] = [];
  {
    const broadcast = provider.broadcastTransaction.bind(provider);
    provider.broadcastTransaction = async (signedTx: string) => {
      const { hash, nonce } = ethers.Transaction.from(signedTx);
      const tx = { hash: hash!, nonce };
      sent.push(tx);
      try {
        return await broadcast(signedTx);
      } catch (e) {
        // One node can take it without answering, and the next then calls its nonce used. That
        // error made the caller sign it again under a new nonce, which pays twice.
        for (let i = 0; i < 3; i++) {
          if (i) await new Promise((r) => setTimeout(r, 700)); // a node a block behind does not know it yet
          const got = await provider.getTransaction(hash!).catch(() => null);
          if (got) return got;
        }
        if (refusedByNode(e)) sent.splice(sent.indexOf(tx), 1);
        throw e;
      }
    };
  }

  // GAS PRICE: the chain's official "high" rate on every transaction (feeOracle.ts), with
  // the provider's own figures only when the official endpoint does not answer.
  {
    const own = provider.getFeeData.bind(provider);
    provider.getFeeData = async () => (await officialHighFees(d.chainId)) ?? own();
  }

  // No wallet connected yet gives a VoidSigner: READS keep working (balances,
  // positions, token audits) while WRITES fail loudly instead of using a ghost key.
  const wallet: ethers.Wallet | ethers.VoidSigner =
    walletStore.signerFor(provider) ?? new ethers.VoidSigner(ethers.ZeroAddress, provider);
  return {
    key,
    label: d.label,
    chainId: d.chainId,
    nativeSymbol: d.nativeSymbol,
    dexKey: d.dexKey,
    dexLabel: d.dexLabel,
    provider,
    wallet,
    sent,
    factory: new ethers.Contract(d.factory, FACTORY_ABI, wallet),
    positionManager: new ethers.Contract(d.pm, POSITION_MANAGER_ABI, wallet),
    weth: new ethers.Contract(d.weth, WETH_ABI, wallet),
    rpcUrl: d.rpc,
    wethAddress: d.weth,
    usdtAddress: d.usdt,
    pmAddress: d.pm,
    routerAddress: d.router,
    quoterAddress: d.quoter,
    routerHasDeadline: d.routerHasDeadline ?? false,
    bases: basesOf(d),
    feeTiers: d.feeTiers,
    tickSpacing: d.tickSpacing,
  };
}

/**
 * A VENUE is a second DEX on the SAME chain.
 *
 * ChainCtx holds one contract set per chain, so BSC could only ever "see"
 * PancakeSwap. Yet Uniswap v3 lives on BSC too, with its own factory, and its pools
 * are often the deepest for a given token (SAUCE/USDT, for instance: PancakeSwap
 * has no pool at all, while Uniswap v3 holds $14.7k TVL on $263k of 24h volume).
 * Dropping it means hiding real single-sided pools.
 *
 * Venues are deliberately kept OUT of CHAINS: `Object.values(CHAINS)` drives the
 * per-chain balance and WETH sweeps, and a chain appearing twice would be processed
 * twice. Instead venueCtx() clones the ChainCtx and swaps only its CONTRACTS —
 * provider, wallet, bases and RPC stay shared, so there is no extra connection and
 * no second nonce queue.
 */
export type VenueDef = {
  dexLabel: string;
  factory: string;
  pm: string;
  router: string;
  quoter: string;
  feeTiers?: number[];
  tickSpacing?: Record<number, number>;
  routerHasDeadline?: boolean;
};

// Addresses verified on-chain: PM.factory() matches and PM.WETH9() is WBNB.
export const VENUES: Record<string, Record<string, VenueDef>> = {
  bsc: {
    uniswapv3: {
      dexLabel: 'Uniswap',
      factory: '0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7',
      pm: '0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613',
      router: '0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2',
      quoter: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077',
      // Uniswap uses 3000, PancakeSwap 2500 — do not inherit it.
      feeTiers: UNI_FEES,
      tickSpacing: UNI_SPACING,
    },
  },
};

/** Names of the non-default venues available on a chain. */
export const venuesFor = (key: string): string[] => Object.keys(VENUES[key] ?? {});

/**
 * ChainCtx for a venue. An empty or unknown venue returns the original ctx (the
 * chain's default DEX). Wallet and provider are reused, so the nonce queue stays
 * single-file.
 */
export function venueCtx(cc: ChainCtx, venue?: string): ChainCtx {
  if (!venue) return cc;
  const v = VENUES[cc.key]?.[venue];
  if (!v) return cc;
  return {
    ...cc,
    dexLabel: v.dexLabel,
    factory: new ethers.Contract(v.factory, FACTORY_ABI, cc.wallet),
    positionManager: new ethers.Contract(v.pm, POSITION_MANAGER_ABI, cc.wallet),
    pmAddress: v.pm,
    routerAddress: v.router,
    quoterAddress: v.quoter,
    routerHasDeadline: v.routerHasDeadline ?? false,
    feeTiers: v.feeTiers ?? cc.feeTiers,
    tickSpacing: v.tickSpacing ?? cc.tickSpacing,
    venue,
  };
}

// Built LAZILY and rebuildable: a new wallet only exists after /connect, and the
// contracts hold their signer inside. The Proxy exists so the ~100 places that use
// `CHAINS[...]` / `Object.values(CHAINS)` need no changes at all.
let ctxCache: Record<string, ChainCtx> | null = null;
function chains(): Record<string, ChainCtx> {
  // Self-heal a cache built before the wallet existed. The first module to touch
  // CHAINS decides what every context holds, and if that happened before the keystore
  // was readable, every chain froze around a VoidSigner -- reads kept working, so the
  // only symptom was an address of 0x0 on cards, while every write would have failed.
  // rebuildChains() alone does not cover it: it is called on /connect, and a wallet
  // adopted from .env never goes through /connect.
  if (ctxCache && walletStore.isConnected()) {
    const anyCtx = Object.values(ctxCache)[0];
    if (anyCtx && anyCtx.wallet.address === ethers.ZeroAddress) ctxCache = null;
  }
  if (!ctxCache) ctxCache = Object.fromEntries(Object.entries(DEFS).map(([k, d]) => [k, build(k, d)]));
  return ctxCache;
}

/** Call after connect/disconnect: existing contracts still hold the old signer. */
export function rebuildChains(): void {
  ctxCache = null;
}

export const CHAINS: Record<string, ChainCtx> = new Proxy({} as Record<string, ChainCtx>, {
  get: (_t, k: string) => chains()[k],
  has: (_t, k: string) => k in chains(),
  ownKeys: () => Reflect.ownKeys(chains()),
  getOwnPropertyDescriptor: (_t, k: string) => ({
    value: chains()[k],
    enumerable: true,
    configurable: true,
  }),
});

export const DEFAULT_CHAIN = 'bsc';
/**
 * ChainCtx for a position or journal record: its chain plus its venue. A position
 * opened on a non-default DEX (Uniswap v3 on BSC, say) MUST be closed and read
 * through that DEX's contracts too — using the chain's cc.factory would point at
 * the wrong pool, or at nothing.
 */
export const ctxOf = (rec: { chain?: string; venue?: string }): ChainCtx =>
  venueCtx(getChain(chainOf(rec)), rec.venue);

/**
 * The context for a chain key; no key means BSC.
 *
 * An unknown key THROWS. It used to fall back to the default chain, which was harmless
 * while every key in old data was a live chain. Now a removed chain's key can still arrive
 * from a data file or a button on an old card, and answering it with BSC would run one
 * chain's position id or token address against another chain's contracts.
 */
export function getChain(key: string = DEFAULT_CHAIN): ChainCtx {
  const cc = CHAINS[key];
  if (!cc) throw new Error(`${RETIRED_CHAINS[key]?.label ?? key} is not supported by this bot (BSC and Solana only).`);
  return cc;
}

/** Detect which chains this token address EXISTS on (has contract code). */
export async function detectChains(tokenAddress: string): Promise<ChainCtx[]> {
  const checks = await Promise.all(
    Object.values(CHAINS).map(async (c) => {
      try {
        const code = await c.provider.getCode(tokenAddress);
        return code && code !== '0x' ? c : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter((c): c is ChainCtx => c !== null);
}

/** Re-export the ERC20 ABI for cross-module use. */
export { ERC20_ABI };

/** Transaction page on each chain's explorer, keyed like CHAINS (plus 'solana'). */
export const EXPLORER_TX: Record<string, string> = {
  bsc: 'https://bscscan.com/tx/',
  solana: 'https://solscan.io/tx/',
};

/**
 * One "🔍 View Tx" button per hash, on the chain it was sent on, two to a row; numbered
 * when there are several (an approve then the deposit).
 */
export function txButtons(chainKey: string, hashes: string[]): Array<Array<{ text: string; url: string }>> {
  const base = EXPLORER_TX[chainKey];
  if (!base) return [];
  const btns = hashes.map((h, i) => ({ text: hashes.length > 1 ? `🔍 View Tx ${i + 1}` : '🔍 View Tx', url: `${base}${h}` }));
  const rows: Array<Array<{ text: string; url: string }>> = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  return rows;
}
