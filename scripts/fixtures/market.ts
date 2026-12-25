/**
 * A make-believe market for the tests that drive the bot: a few tokens on BSC and on Solana, and
 * what the nodes and the data websites would answer about them. Add a token to `bscTokens` or
 * `solTokens` and it exists. Every price is 1 to 1, except the dollar price of a coin.
 */
import { ethers } from 'ethers';
import { bsc, solana, web } from './bot.js';

const lc = (a: string): string => a.toLowerCase();
const same = (a: string, b: string): boolean => lc(a) === lc(b);

// ── BSC ─────────────────────────────────────────────────────────────────────
export const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
export const USDT = '0x55d398326f99059fF775485246999027B3197955';
const BNB_USD = 600n;

export type BscToken = {
  sym: string;
  /** The contract refuses every transfer into a pool: it can be bought and never sold. */
  trap?: boolean;
  /** Share of every transfer the contract keeps, in percent. */
  tax?: number;
  /** What GoPlus says on top of a clean report. */
  goplus?: Record<string, string>;
  /** Its pools are against USDT instead of BNB. */
  stable?: boolean;
  /** What the wallet holds. */
  held?: bigint;
  /** Dollars in its pools. 80,000 when left out. */
  usd?: number;
};
export const bscTokens: Record<string, BscToken> = {};
export const token = (ca: string): BscToken | undefined => Object.entries(bscTokens).find(([a]) => same(a, ca))?.[1];

/** A pool address says what it is: its kind in the first byte, its token in the rest. */
const poolOf = (kind: 'aa' | 'bb', ca: string): string => `0x${kind}${lc(ca).slice(4)}`;
const isPool = (a: string): boolean => Object.keys(bscTokens).some((ca) => same(a, poolOf('aa', ca)) || same(a, poolOf('bb', ca)));

const EVM = new ethers.Interface([
  'function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function balanceOf(address who) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function deposit() payable',
  'function getPool(address a, address b, uint24 fee) view returns (address)',
  'function getPair(address a, address b) view returns (address)',
  'function getAmountsOut(uint256 amount, address[] path) view returns (uint256[])',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amount, uint256, address[] path, address, uint256)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p) payable returns (uint256)',
]);

/** One contract call against `moved`, what earlier calls of the same simulation changed. */
function evm(to: string, data: string, value: bigint, from: string, moved: Map<string, bigint>): string {
  const call = EVM.parseTransaction({ data });
  if (!call) throw new Error('execution reverted');
  const { name, args } = call;
  const ret = (...v: unknown[]): string => EVM.encodeFunctionResult(call.fragment, v);
  const key = (t: string, who: string): string => `${lc(t)}:${lc(who)}`;
  const start = (t: string, who: string): bigint => {
    if (!isPool(who)) return token(t)?.held && same(who, wallet) ? token(t)!.held! : 0n;
    const usd = BigInt(Object.entries(bscTokens).find(([ca]) => same(who, poolOf('aa', ca)) || same(who, poolOf('bb', ca)))![1].usd ?? 80_000);
    return ethers.parseEther('1') * (same(t, WBNB) ? usd / BNB_USD : usd);
  };
  const bal = (t: string, who: string): bigint => start(t, who) + (moved.get(key(t, who)) ?? 0n);
  const add = (t: string, who: string, n: bigint): void => void moved.set(key(t, who), (moved.get(key(t, who)) ?? 0n) + n);
  /** Move tokens the way their contract does. Returns what arrived. */
  const move = (t: string, a: string, b: string, n: bigint): bigint => {
    const k = token(t);
    if (n > bal(t, a) || (k?.trap && isPool(b))) throw new Error('execution reverted');
    const arrived = n - (n * BigInt(Math.round((k?.tax ?? 0) * 100))) / 10_000n;
    add(t, a, -n);
    add(t, b, arrived);
    return arrived;
  };
  const price = (n: bigint, a: string, b: string): bigint => (same(a, WBNB) && same(b, USDT) ? n * BNB_USD : same(a, USDT) && same(b, WBNB) ? n / BNB_USD : n);
  const pairOf = (kind: 'aa' | 'bb', a: string, b: string): string => {
    const ca = [a, b].find((x) => token(x));
    return ca && [a, b].some((x) => same(x, token(ca)!.stable ? USDT : WBNB)) ? poolOf(kind, ca) : ethers.ZeroAddress;
  };

  switch (name) {
    case 'aggregate3Value': {
      const out: Array<[boolean, string]> = [];
      for (const c of args[0]) {
        const before = new Map(moved);
        try {
          out.push([true, evm(c.target, c.callData, c.value, to, moved)]);
        } catch {
          // A failed step leaves no trace.
          moved.clear();
          before.forEach((v, k) => moved.set(k, v));
          out.push([false, '0x']);
        }
      }
      return ret(out);
    }
    case 'decimals': return ret(18);
    case 'symbol': case 'name': return ret(token(to)?.sym ?? 'WBNB');
    case 'balanceOf': return ret(bal(to, args.who));
    case 'allowance': return ret(ethers.MaxUint256);
    case 'approve': return ret(true);
    case 'deposit': add(to, from, value); return '0x';
    case 'transfer': move(to, from, args.to, args.amount); return ret(true);
    case 'getPool': return ret(args.fee === 2500n ? pairOf('aa', args.a, args.b) : ethers.ZeroAddress);
    case 'getPair': return ret(pairOf('bb', args.a, args.b));
    case 'getAmountsOut': return ret([args.amount, price(args.amount, args.path[0], args.path[1])]);
    case 'swapExactTokensForTokensSupportingFeeOnTransferTokens': {
      const [a, b] = args.path as string[];
      const amount: bigint = args.amount;
      const pool = pairOf('bb', a, b);
      if (pool === ethers.ZeroAddress) {
        // BNB to USDT, the only pair without a token of ours.
        add(a, from, -amount);
        add(b, from, price(amount, a, b));
        return '0x';
      }
      const out = price(move(a, from, pool, amount), a, b);
      add(b, pool, out);
      move(b, pool, from, out);
      return '0x';
    }
    case 'exactInputSingle': {
      const { tokenIn, tokenOut, amountIn } = args.p;
      const pool = pairOf('aa', tokenIn, tokenOut);
      // A v3 pool insists on being paid in full, so a token that arrives short cannot be sold into one.
      if (move(tokenIn, from, pool, amountIn) < amountIn) throw new Error('execution reverted');
      const out = (price(amountIn, tokenIn, tokenOut) * 9_975n) / 10_000n;
      add(tokenOut, pool, out);
      move(tokenOut, pool, from, out);
      return ret(out);
    }
  }
  throw new Error('execution reverted');
}

/** The connected BSC wallet: whose balances `held` describes. The key is the one start() sets. */
const wallet = new ethers.Wallet('0x' + '11'.repeat(32)).address;
/** Raw transactions the BSC node was handed. A test that expects none checks this. */
export const broadcast: string[] = [];
bsc.push((method, p) => {
  switch (method) {
    case 'eth_chainId': return '0x38';
    case 'eth_blockNumber': return '0x10';
    case 'eth_getBalance': return ethers.toBeHex(ethers.parseEther('5'));
    case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x5f5e100';
    case 'eth_getCode': return token(p[0]) ? '0x6000' : '0x';
    case 'eth_getBlockByNumber':
      return {
        number: '0x10', hash: ethers.ZeroHash, parentHash: ethers.ZeroHash, timestamp: '0x5', nonce: '0x0000000000000000', difficulty: '0x0',
        gasLimit: '0x1c9c380', gasUsed: '0x0', miner: ethers.ZeroAddress, extraData: '0x', baseFeePerGas: '0x5f5e100', transactions: [],
      };
    case 'eth_call': return evm(p[0].to, p[0].data ?? p[0].input, BigInt(p[0].value ?? 0), p[0].from ?? ethers.ZeroAddress, new Map());
    case 'eth_sendRawTransaction': broadcast.push(p[0]); throw new Error('nothing is ever sent');
  }
});

/** The BSC swap quotes asked for, newest last: what each would have bought or sold. */
export const quotes: string[] = [];

web.push((url, init) => {
  const [ca, t] = Object.entries(bscTokens).find(([a]) => lc(url).includes(lc(a))) ?? [];
  if (url.includes('li.quest')) {
    quotes.push(url);
    return { estimate: { toAmount: '1000000000000000000' } };
  }
  if (url.includes('api.relay.link')) {
    quotes.push(String(init?.body));
    return { details: { currencyOut: { amount: '1000000000000000000' } }, steps: [] };
  }
  if (!ca || !t) return undefined;
  const usd = t.usd ?? 80_000;
  if (url.includes('api.dexscreener.com'))
    return {
      pairs: [{
        chainId: 'bsc', dexId: 'pancakeswap', pairAddress: poolOf('aa', ca), baseToken: { address: ca, symbol: t.sym, name: t.sym }, quoteToken: { address: WBNB, symbol: 'WBNB' },
        priceUsd: String(BNB_USD), priceNative: '1', liquidity: { usd }, volume: { h24: 90_000 }, txns: { h24: { buys: 300, sells: 250 } }, marketCap: 1e6, pairCreatedAt: Date.now() - 5 * 86_400_000,
      }],
    };
  if (url.includes('api.gopluslabs.io'))
    return { result: { [lc(ca)]: { is_open_source: '1', is_proxy: '0', holder_count: '900', is_honeypot: '0', buy_tax: '0', sell_tax: '0', owner_address: ethers.ZeroAddress, ...t.goplus } } };
  if (url.includes('api.geckoterminal.com') && url.includes('/pools'))
    return {
      data: [{
        attributes: { name: `${t.sym} / WBNB 0.25%`, reserve_in_usd: String(usd), volume_usd: { h24: '9000' }, address: poolOf('aa', ca) },
        relationships: { dex: { data: { id: 'pancakeswap-v3-bsc' } }, base_token: { data: { id: `bsc_${lc(ca)}` } }, quote_token: { data: { id: `bsc_${lc(WBNB)}` } } },
      }],
    };
});

// ── Solana ──────────────────────────────────────────────────────────────────
export const WSOL = 'So11111111111111111111111111111111111111112';

export type SolToken = {
  sym: string;
  /** Its mint account, on top of one whose creator gave everything up. */
  mint?: { mintAuthority?: string; freezeAuthority?: string; extensions?: Array<{ extension: string; state?: any }> };
  /** Whether Jupiter lists it as verified. */
  verified?: boolean;
  /** The node cannot read its mint account right now. */
  unreadable?: boolean;
};
export const solTokens: Record<string, SolToken> = {};
/** Turns off Jupiter's token list, and nothing else of Jupiter. */
export const jupiter = { listDown: false };
/** Swap quotes and swap transactions asked of Jupiter, as input mint > output mint. */
export const solQuotes: string[] = [];
export const solSwaps: string[] = [];

/** The account of a Meteora pool: bin step 100, base fee 1% (the layout is in src/solana/lbpair.ts). */
const lbPair = Buffer.alloc(152);
lbPair.writeUInt16LE(10_000, 8);
lbPair.writeUInt16LE(100, 80);

solana.push((method, p) => {
  if (method === 'getBalance') return { value: 5_000_000_000 };
  if (method !== 'getAccountInfo') return undefined;
  // Each token has one pool, which sits at the token's own address and is told apart by how it is asked for.
  const t = solTokens[p[0]];
  if (!t) return { value: null };
  if (p[1]?.encoding !== 'jsonParsed') return { value: { data: [lbPair.toString('base64'), 'base64'] } };
  if (t.unreadable) throw new Error('rate limited');
  return { value: { data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000000000000000', mintAuthority: null, freezeAuthority: null, extensions: [], ...t.mint } } } } };
});

web.push((url, init) => {
  if (url.includes('jup.ag/swap/v1/quote')) {
    const q = new URL(url).searchParams;
    solQuotes.push(`${q.get('inputMint')} > ${q.get('outputMint')}`);
    return { inputMint: q.get('inputMint'), outputMint: q.get('outputMint'), inAmount: q.get('amount'), outAmount: '1000000', otherAmountThreshold: '900000', priceImpactPct: '0.001', routePlan: [] };
  }
  if (url.includes('jup.ag/swap/v1/swap')) {
    const { quoteResponse: q } = JSON.parse(init.body);
    solSwaps.push(`${q.inputMint} > ${q.outputMint}`);
    return { error: 'nothing is ever signed' };
  }
  const [mint, t] = Object.entries(solTokens).find(([m]) => url.includes(m)) ?? [];
  if (!mint || !t) return undefined;
  if (url.includes('jup.ag/tokens/')) return jupiter.listDown ? undefined : [{ id: mint, isVerified: !!t.verified }];
  if (url.includes('api.dexscreener.com'))
    return {
      pairs: [{
        chainId: 'solana', dexId: 'meteora', labels: ['DLMM'], pairAddress: mint, baseToken: { address: mint, symbol: t.sym, name: t.sym }, quoteToken: { address: WSOL, symbol: 'SOL' },
        priceUsd: '0.01', priceNative: '0.0001', liquidity: { usd: 90_000 }, volume: { h24: 50_000 }, txns: { h24: { buys: 10, sells: 10 } }, marketCap: 1e6, pairCreatedAt: Date.now() - 5 * 86_400_000,
      }],
    };
});
