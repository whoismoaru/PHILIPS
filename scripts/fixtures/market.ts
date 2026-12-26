/**
 * A make-believe market for the tests that drive the bot: a few tokens on BSC and on Solana, and
 * what the nodes and the data websites would answer about them. A token exists once addToken made it,
 * or once it is in `solTokens`. One of it is worth one of what its pools are against.
 */
import { createRequire } from 'node:module';
import { PublicKey } from '@solana/web3.js';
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
  /** The one exchange that has a pool of it, on v3. It is on PancakeSwap v2 and v3 when left out. */
  only?: 'pancakeswap' | 'uniswap';
  /** Somebody made a v3 pool of it at every other fee too, against BNB and against USDT, and put nothing in. */
  empties?: boolean;
  /** The pool it is listed with is on Uniswap v4, against BNB itself or USDT. Anything odd about its v4 pools is in here. */
  v4?: boolean | V4Pool;
  /** The contract refuses to be sent out of Uniswap v4. */
  stuck?: boolean;
  /** Selling this much of it into its pools brings in half of what it is worth, and buying it is the same. No size matters when left out. */
  depth?: bigint;
  /** The same for LI.FI and Relay, when they reach further than its pools. */
  reach?: bigint;
  /** What the wallet holds. */
  held?: bigint;
  /** Dollars in its pools. 80,000 when left out. */
  usd?: number;
};
/** What a v4 pool has besides its two tokens. Left out: no hook, the price of the market, liquidity, and fees for its LPs. */
export type V4Pool = { hook?: string; tick?: number; liquidity?: bigint; earned?: bigint };
export const bscTokens: Record<string, BscToken> = {};
/** Add a token under an address nobody used yet. */
export function addToken(t: Partial<BscToken> = {}): string {
  const n = Object.keys(bscTokens).length + 1;
  const ca = ethers.getAddress(ethers.toBeHex((BigInt(n) << 32n) | 0xc0den, 20));
  bscTokens[ca] = { sym: `T${n}`, ...t };
  return ca;
}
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
  'function withdraw(uint256 amount)',
  'function getPool(address a, address b, uint24 fee) view returns (address)',
  'function getPair(address a, address b) view returns (address)',
  'function getAmountsOut(uint256 amount, address[] path) view returns (uint256[])',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amount, uint256 min, address[] path, address, uint256)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p) payable returns (uint256)',
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) p) payable returns (uint256)',
  // The same two without a deadline, for Uniswap.
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p) payable returns (uint256)',
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) p) payable returns (uint256)',
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) p) returns (uint256, uint160, uint32, uint256)',
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256, uint160[], uint32[], uint256)',
  // What an aggregator's transaction does here. The real ones are calldata nobody reads.
  'function swapAt(address from, address to, uint256 amount) payable',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)',
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) p) payable returns (uint256, uint128, uint256, uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed id)',
  // Closing a position, on a v3 position manager and on the v4 one.
  'function positions(uint256 id) view returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128)',
  'function decreaseLiquidity((uint256 id, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) p) payable returns (uint256, uint256)',
  'function collect((uint256 id, address recipient, uint128 amount0Max, uint128 amount1Max) p) payable returns (uint256, uint256)',
  'function burn(uint256 id) payable',
  'function multicall(bytes[] calls) payable returns (bytes[])',
  'function ownerOf(uint256 id) view returns (address)',
  'function getPoolAndPositionInfo(uint256 id) view returns ((address, address, uint24, int24, address), uint256)',
  'function getPositionLiquidity(uint256 id) view returns (uint128)',
  'function modifyLiquidities(bytes data, uint256 deadline) payable',
  // Opening one on v4, where a pool is read straight out of storage.
  'function nextTokenId() view returns (uint256)',
  'function extsload(bytes32 slot) view returns (bytes32)',
  'function extsload(bytes32[] slots) view returns (bytes32[])',
]);
const coder = ethers.AbiCoder.defaultAbiCoder();
const LIQUIDITY = 10n ** 15n; // in the range below that is 0.0002 of either side, less than a position here pays out
type Sides = Array<[token: string, amount: bigint]>;
/** Each open position: its two sides in pool order, with what closing it pays out of each. */
const positions: Record<string, Sides> = {};
/** The ticks of a position: around the price, or on one side of it when it is all in one of its tokens. */
const rangeOf = ([[, a], [, b]]: Sides): [lower: number, upper: number] => (a > 0n === b > 0n ? [-5000, 5000] : a > 0n ? [5000, 10_000] : [-10_000, -5000]);
/** Give the wallet a position that pays this out when it is closed. Only a v4 pool can pay in BNB itself. */
export function addPosition(...pays: Sides): string {
  const id = String(5001 + Object.keys(positions).length);
  positions[id] = pays.sort(([a], [b]) => (lc(a) < lc(b) ? -1 : 1));
  const [[a], [b]] = positions[id];
  const inPool = ethers.solidityPackedKeccak256(['address', 'int24', 'int24', 'uint256'], [V4_PM, ...rangeOf(positions[id]), id]);
  v4Held.set(BigInt(ethers.keccak256(ethers.concat([inPool, ethers.toBeHex(v4Start(v4Key(a, b)) + 6n, 32)]))), id);
  return id;
}
/** The events of the transaction being run. */
let logs: Array<{ address: string; topics: string[]; data: string }> = [];

/** Stands for BNB itself, in the books and in a quote. */
export const BNB = ethers.ZeroAddress;

const V4_KEY = ['tuple(address,address,uint24,int24,address)'];
/** The fee of the v3 pool of two tokens: that of BNB and USDT is the same everywhere. */
const tierOf = (a: string, b: string): bigint => {
  const t = token(a) ?? token(b);
  return !t ? 500n : t.only === 'uniswap' ? 3000n : 2500n;
};
const UNI_ROUTER = '0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2';
/** What a token's pools are against. A v4 pool holds BNB itself. */
const pairedWith = (ca: string): string => (token(ca)?.stable ? USDT : WBNB);
const v4Pool = (ca: string): V4Pool => (typeof token(ca)?.v4 === 'object' ? (token(ca)!.v4 as V4Pool) : {});
const v4Key = (a: string, b: string) => [...[a, b].sort((x, y) => (lc(x) < lc(y) ? -1 : 1)), 2500, 50, (v4Pool(a).hook ?? v4Pool(b).hook) || ethers.ZeroAddress];
const v4Id = (key: unknown[]): string => ethers.keccak256(coder.encode(V4_KEY, [key]));
/** The key of the pool a token is listed with. */
const v4Listed = (ca: string) => v4Key(ca, token(ca)!.stable ? USDT : BNB);
const V4_PM = '0x7A4a5c919aE2541AeD11041A1AEeE68f1287f95b';
const v4Starts = new Map<string, bigint>();
/** Where the storage of a v4 pool starts. */
function v4Start(key: unknown[]): bigint {
  const at = v4Starts.get(String(key)) ?? BigInt(ethers.keccak256(ethers.concat([v4Id(key), ethers.toBeHex(6, 32)])));
  v4Starts.set(String(key), at);
  return at;
}
/** Where a pool keeps the liquidity of each position. */
const v4Held = new Map<bigint, string>();
/**
 * Storage of the v4 pools. Every token has one against BNB and one against USDT, and two tokens have one
 * once there is a position in it. The rest reads as zero, like all storage.
 */
function v4Slot(slot: string): bigint {
  if (v4Held.has(BigInt(slot))) return LIQUIDITY;
  const pairs = [USDT, ...Object.keys(bscTokens)].flatMap((ca) => [BNB, USDT].filter((base) => base !== ca).map((base) => [ca, base]));
  for (const [ca, other] of [...pairs, ...Object.values(positions).map(([[a], [b]]) => [a, b])]) {
    const at = BigInt(slot) - v4Start(v4Key(ca, other));
    if (at < 0n || at > 3n) continue;
    const { tick = 0, liquidity = 10n ** 20n, earned = 1n } = v4Pool(ca);
    const sqrtPrice = tick ? BigInt(Math.floor(1.0001 ** (tick / 2) * 2 ** 96)) : 2n ** 96n;
    return [(BigInt.asUintN(24, BigInt(tick)) << 160n) | sqrtPrice, earned, earned, liquidity][Number(at)];
  }
  return 0n;
}
/** What the BNB balances start with. */
const FUNDS = ethers.parseEther('5');
/** What one is worth in dollars. */
const usdOf = (a: string): bigint => (same(a, USDT) || token(a)?.stable ? 1n : BNB_USD);
/** What `n` of `a` brings in of `b`, at a place where that much of the token halves its price. */
function swapOut(n: bigint, a: string, b: string, depth: bigint | undefined): bigint {
  const worth = (n * usdOf(a)) / usdOf(b);
  return depth ? (worth * depth) / (depth + n) : worth;
}
/** The same for LI.FI and Relay. */
const aggregated = (n: bigint, a: string, b: string): bigint => {
  const t = token(a) ?? token(b);
  return swapOut(n, a, b, t?.reach ?? t?.depth);
};
/** PancakeSwap and Uniswap have no pool to swap in while this is off. LI.FI and Relay do not mind. */
export const pools = { open: true };

const PLENTY = Number.MAX_VALUE;
/** The gas that the read being answered has left. A transaction is not held to any. */
let gas = PLENTY;
/** What a quote uses up in a pool that holds nothing: it goes on to the end of the price range, by steps as small as the fee is low. */
const TO_THE_END: Record<string, number> = { 100: 25_000_000, 500: 2_500_000, 2500: 500_000, 3000: 400_000, 10000: 125_000 };
function use(amount: number): void {
  if ((gas -= amount) < 0) throw new Error('out of gas');
}

/** One contract call against `moved`, what earlier calls of the same simulation changed. */
function evm(to: string, data: string, value: bigint, from: string, moved: Map<string, bigint>): string {
  const call = EVM.parseTransaction({ data });
  if (!call) throw new Error('execution reverted');
  const { name, args } = call;
  const ret = (...v: unknown[]): string => EVM.encodeFunctionResult(call.fragment, v);
  const key = (t: string, who: string): string => `${lc(t)}:${lc(who)}`;
  const start = (t: string, who: string): bigint => {
    if (same(t, BNB)) return FUNDS;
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
  /** A revert that says why. */
  const revert = (data: string): Error => Object.assign(new Error('execution reverted'), { code: 3, data });
  const position = (id: bigint): Sides => {
    const opened = moved.get(`v4:${id}`); // the tokens of its pool, side by side
    if (opened !== undefined) return [opened >> 160n, BigInt.asUintN(160, opened)].map((t) => [ethers.getAddress(ethers.toBeHex(t, 20)), 0n]);
    if (!positions[String(id)] || moved.has(`burned:${id}`)) throw revert(ethers.concat(['0x08c379a0', coder.encode(['string'], [same(to, V4_PM) ? 'NOT_MINTED' : 'Invalid token ID'])]));
    return positions[String(id)];
  };
  const nextV4 = (): bigint => moved.get('v4') ?? 9001n;
  /** Pay the wallet out of a pool's own pocket. */
  const payOut = (t: string, n: bigint): void => add(t, from, n - (n * BigInt(Math.round((token(t)?.tax ?? 0) * 100))) / 10_000n);
  const pairOf = (kind: 'aa' | 'bb', a: string, b: string): string => {
    const ca = [a, b].find((x) => token(x));
    return ca && [a, b].some((x) => same(x, pairedWith(ca))) && !(kind === 'bb' && token(ca)!.only) ? poolOf(kind, ca) : ethers.ZeroAddress;
  };
  /**
   * What the pool of two tokens gives for `n`. A token has one on PancakeSwap v2 and one on v3, both
   * against the same coin. BNB and USDT have pools together everywhere.
   */
  const quoteIn = (kind: 'aa' | 'bb', a: string, b: string, n: bigint, fee: bigint): bigint => {
    const coins = [a, b].every((x) => same(x, WBNB) || same(x, USDT));
    if (kind === 'aa' && (token(a) ?? token(b))?.empties && (fee !== tierOf(a, b) || pairOf(kind, a, b) === ethers.ZeroAddress)) use(TO_THE_END[String(fee)]);
    if (!pools.open || (coins ? same(a, b) : pairOf(kind, a, b) === ethers.ZeroAddress) || (kind === 'aa' && fee !== tierOf(a, b))) throw new Error('execution reverted');
    const out = swapOut(n, a, b, (token(a) ?? token(b))?.depth);
    return kind === 'aa' ? (out * (1_000_000n - fee)) / 1_000_000n : out; // v2 takes nothing here, which makes it as good as LI.FI
  };
  /** Do that swap, for whoever is calling. */
  const swapIn = (kind: 'aa' | 'bb', a: string, b: string, n: bigint, fee: bigint): bigint => {
    const pool = pairOf(kind, a, b);
    const arrived = move(a, from, pool, n);
    // A v3 pool insists on being paid in full, so a token that arrives short cannot be sold into one.
    if (kind === 'aa' && arrived < n) throw new Error('execution reverted');
    const out = quoteIn(kind, a, b, arrived, fee);
    add(b, pool, out);
    move(b, pool, from, out);
    return out;
  };
  /** A v3 path: token, fee, token, and so on. */
  const hopsOf = (path: string): Array<[a: string, b: string, fee: bigint]> => {
    const at = (i: number) => ethers.getAddress(ethers.dataSlice(path, 23 * i, 23 * i + 20));
    return Array.from({ length: (ethers.dataLength(path) - 20) / 23 }, (_, i) => [at(i), at(i + 1), BigInt(ethers.dataSlice(path, 23 * i + 20, 23 * i + 23))]);
  };
  /** An order for a v3 router, which has to be in the shape that this one takes. */
  const orderOf = (p: any): any => {
    if ((p.deadline === undefined) !== same(to, UNI_ROUTER)) throw new Error('execution reverted');
    return p;
  };
  const atLeast = (out: bigint, min: bigint): bigint => {
    if (out < min) throw new Error('execution reverted: Too little received');
    return out;
  };

  switch (name) {
    case 'positions': {
      const [[a], [b]] = position(args.id);
      return ret(0, ethers.ZeroAddress, a, b, 2500, ...rangeOf(position(args.id)), moved.has(`out:${args.id}`) ? 0n : LIQUIDITY, 0, 0, 0, 0);
    }
    case 'decreaseLiquidity': {
      const [[, a], [, b]] = position(args.p.id);
      if (a < args.p.amount0Min || b < args.p.amount1Min) throw new Error('execution reverted: Price slippage check');
      moved.set(`out:${args.p.id}`, 1n);
      return ret(0n, 0n);
    }
    case 'collect': if (moved.has(`out:${args.p.id}`)) for (const [t, n] of position(args.p.id)) payOut(t, n); return ret(0n, 0n);
    case 'burn': position(args.id); moved.set(`burned:${args.id}`, 1n); return '0x';
    case 'multicall': return ret(args.calls.map((c: string) => evm(to, c, 0n, from, moved)));
    case 'ownerOf': position(args.id); return ret(wallet);
    case 'getPositionLiquidity': return ret(moved.has(`burned:${args.id}`) ? 0n : LIQUIDITY);
    case 'getPoolAndPositionInfo': {
      const [[a], [b]] = position(args.id);
      const [lower, upper] = rangeOf(position(args.id)).map((tick) => BigInt.asUintN(24, BigInt(tick)));
      return ret(v4Key(a, b), (upper << 32n) | (lower << 8n));
    }
    case 'modifyLiquidities': {
      const [actions, params] = coder.decode(['bytes', 'bytes[]'], args.data);
      const owed = new Map<string, bigint>(); // what the pool has yet to hand over of each token
      const take = (t: string): void => {
        const n = owed.get(lc(t)) ?? 0n;
        owed.delete(lc(t));
        // WrappedError(token, transfer, its own reason, the pool's)
        if (n > 0n && token(t)?.stuck) throw revert(ethers.concat(['0x90bfb865', coder.encode(['address', 'bytes4', 'bytes', 'bytes'], [t, '0xa9059cbb', '0x', '0xf27f64e4'])]));
        payOut(t, n);
      };
      ethers.getBytes(actions).forEach((action, i) => {
        const read = (...types: string[]) => coder.decode(types, params[i]);
        if (action === 0x02) {
          // Opening. The BNB came with the call, so only the NFT is left to hand out.
          const [[a, b], , , , , , owner] = read(...V4_KEY, 'int24', 'int24', 'uint256', 'uint128', 'uint128', 'address', 'bytes');
          const id = nextV4();
          moved.set(`v4:${id}`, (BigInt(a) << 160n) | BigInt(b));
          moved.set('v4', id + 1n);
          add(to, owner, 1n);
          logs.push({ address: to, ...EVM.encodeEventLog('Transfer', [ethers.ZeroAddress, owner, id]) });
        } else if (action === 0x03) {
          const [id, ...least] = read('uint256', 'uint128', 'uint128', 'bytes');
          position(id).forEach(([t, n], side) => {
            if (n < least[side]) throw revert(ethers.concat(['0x12816f22', coder.encode(['uint256', 'uint256'], [least[side], n])]));
            owed.set(lc(t), (owed.get(lc(t)) ?? 0n) + n);
          });
          moved.set(`burned:${id}`, 1n);
        } else if (action === 0x11) read('address', 'address', 'address').slice(0, 2).forEach(take);
        else if (action === 0x0e) take(read('address', 'address', 'uint256')[0]);
        else if (action === 0x13) owed.delete(lc(read('address', 'uint256')[0])); // given up. What else there is to do is not needed here
      });
      if ([...owed.values()].some((n) => n > 0n)) throw revert('0x5212cba1'); // CurrencyNotSettled()
      return '0x';
    }
    case 'nextTokenId': return ret(nextV4());
    case 'extsload': {
      const one = (slot: string): string => ethers.toBeHex(v4Slot(slot), 32);
      return ret(Array.isArray(args[0]) ? args[0].map(one) : one(args[0]));
    }
    case 'aggregate3Value': {
      const out: Array<[boolean, string]> = [];
      for (const c of args[0]) {
        const before = new Map(moved);
        const kept = gas / 64; // the most that a call may use is all but this
        gas -= kept;
        try {
          out.push([true, evm(c.target, c.callData, c.value, to, moved)]);
        } catch {
          // A failed step leaves no trace.
          moved.clear();
          before.forEach((v, k) => moved.set(k, v));
          out.push([false, '0x']);
        }
        gas = Math.max(gas, 0) + kept;
      }
      use(20_000); // to hand the answers over
      return ret(out);
    }
    case 'decimals': return ret(18);
    case 'symbol': case 'name': return ret(token(to)?.sym ?? 'WBNB');
    case 'balanceOf': return ret(bal(to, args.who));
    case 'allowance': return ret(ethers.MaxUint256);
    case 'approve': return ret(true);
    case 'deposit': add(to, from, value); return '0x';
    case 'withdraw': move(to, from, to, args.amount); add(BNB, from, args.amount); return '0x';
    case 'transfer': move(to, from, args.to, args.amount); return ret(true);
    case 'getPool': return ret(args.fee === tierOf(args.a, args.b) ? pairOf('aa', args.a, args.b) : ethers.ZeroAddress);
    case 'getPair': return ret(pairOf('bb', args.a, args.b));
    case 'getAmountsOut': {
      const amounts: bigint[] = [args.amount];
      args.path.slice(1).forEach((b: string, i: number) => amounts.push(quoteIn('bb', args.path[i], b, amounts[i], 0n)));
      return ret(amounts);
    }
    case 'swapExactTokensForTokensSupportingFeeOnTransferTokens': {
      // How much came out is seen in the balance, after the token has taken its share.
      let amount: bigint = args.amount;
      args.path.slice(1).forEach((b: string, i: number) => {
        const had = bal(b, from);
        swapIn('bb', args.path[i], b, amount, 0n);
        amount = bal(b, from) - had;
      });
      atLeast(amount, args.min);
      return '0x';
    }
    case 'quoteExactInputSingle': return ret(quoteIn('aa', args.p.tokenIn, args.p.tokenOut, args.p.amountIn, args.p.fee), 0n, 0n, 0n);
    case 'quoteExactInput': return ret(hopsOf(args.path).reduce((n, [a, b, fee]) => quoteIn('aa', a, b, n, fee), args.amountIn as bigint), [], [], 0n);
    case 'exactInputSingle': {
      const { tokenIn, tokenOut, amountIn, fee, amountOutMinimum } = orderOf(args.p);
      return ret(atLeast(swapIn('aa', tokenIn, tokenOut, amountIn, fee), amountOutMinimum));
    }
    case 'exactInput': {
      const { path, amountIn, amountOutMinimum } = orderOf(args.p);
      return ret(atLeast(hopsOf(path).reduce((n, [a, b, fee]) => swapIn('aa', a, b, n, fee), amountIn as bigint), amountOutMinimum));
    }
    case 'token0': case 'token1': {
      const ca = Object.keys(bscTokens).find((t) => same(to, poolOf('aa', t)))!;
      const pair = [ca, pairedWith(ca)].sort((a, b) => (lc(a) < lc(b) ? -1 : 1));
      return ret(pair[name === 'token0' ? 0 : 1]);
    }
    case 'liquidity': return ret(10n ** 20n);
    case 'slot0': return ret(2n ** 96n, 0, 0, 1, 1, 0, true);
    case 'mint': {
      const p = args.p;
      const pool = pairOf('aa', p.token0, p.token1);
      move(p.token0, from, pool, p.amount0Desired);
      move(p.token1, from, pool, p.amount1Desired);
      add(to, p.recipient, 1n); // the position NFT
      const id = 1000n + bal(to, p.recipient);
      logs.push({ address: to, ...EVM.encodeEventLog('Transfer', [ethers.ZeroAddress, p.recipient, id]) });
      return ret(id, 1n, p.amount0Desired, p.amount1Desired);
    }
    case 'swapAt': {
      const [a, b, amount] = args as unknown as [string, string, bigint];
      if (!same(a, BNB)) move(a, from, to, amount); // BNB arrived with the call
      add(b, from, aggregated(amount, a, b));
      return '0x';
    }
  }
  throw new Error('execution reverted');
}

/** The connected BSC wallet: whose balances `held` describes. The key is the one start() sets. */
const wallet = new ethers.Wallet('0x' + '11'.repeat(32)).address;
/** Raw transactions the BSC node was handed. A test that expects none checks this. */
export const broadcast: string[] = [];

/**
 * The chain behind the node. It turns every transaction down until a test sets `mining`; from then
 * on each one makes a block, and the swap websites hand out transactions to send.
 */
export const chain = {
  mining: false,
  /** The most gas that a node spends on one read. */
  gas: 50_000_000,
  /** Which transactions fail once they are mined, by the function they call. No simulation shows it, just as with a price that moves in between. */
  fails: (_call: string): boolean => false,
  /** How many blocks behind the node is that answers for a balance. */
  behind: 0,
  /** What every transaction so far changed, one entry per block. */
  books: [new Map<string, bigint>()],
  /** `call` is the contract function it called, empty for a plain transfer of BNB. */
  mined: [] as Array<{ tx: ethers.Transaction; hash: string; call: string; block: number; ok: boolean; logs: typeof logs }>,
};
/** How many transactions of this kind went through. */
export const count = (call: string): number => chain.mined.filter((m) => m.ok && m.call === call).length;
const FIRST_BLOCK = 16;
const ESTIMATE = 200_000n;
const GAS_USED = 100_000n;
const GAS = GAS_USED * 10n ** 8n; // at the gas price below, 0.1 gwei
const tip = (): number => FIRST_BLOCK + chain.books.length - 1;
/** The books a read at `tag` sees. */
function booksAt(tag: string): Map<string, bigint> {
  const reached = tip() - chain.behind;
  const block = tag.startsWith('0x') ? Number(tag) : reached;
  if (block > reached) throw new Error('header not found');
  return new Map(chain.books[Math.max(0, block - FIRST_BLOCK)]);
}
/** What the wallet holds of a token now, or of BNB. */
export const holding = (t: string): bigint => (chain.books.at(-1)!.get(`${lc(t)}:${lc(wallet)}`) ?? 0n) + (same(t, BNB) ? FUNDS : (token(t)?.held ?? 0n));

/** Close a position outside the bot. */
export const vanish = (id: string): void => void chain.books.at(-1)!.set(`burned:${id}`, 1n);
/** Tokens that come in outside the bot, or go out when `n` is negative. */
export function receive(t: string, n: bigint): void {
  const key = `${lc(t)}:${lc(wallet)}`;
  chain.books.at(-1)!.set(key, (chain.books.at(-1)!.get(key) ?? 0n) + n);
}

/** Run one transaction, keep what it changed, and give its hash. */
export function mine(raw: string): string {
  const tx = ethers.Transaction.from(raw);
  if (tx.nonce !== chain.mined.length) throw new Error(tx.nonce < chain.mined.length ? 'nonce too low' : 'nonce too high');
  const from = `${lc(BNB)}:${lc(tx.from!)}`;
  const pay = (books: Map<string, bigint>, n: bigint): unknown => books.set(from, (books.get(from) ?? 0n) - n);
  let books = new Map(chain.books.at(-1));
  let ok = true;
  logs = [];
  const call = EVM.parseTransaction(tx)?.name ?? '';
  try {
    if (chain.fails(call)) throw new Error('execution reverted');
    if (tx.data !== '0x') {
      if (tx.gasLimit <= ESTIMATE) throw new Error('out of gas'); // a moment later it always takes a little more
      evm(tx.to!, tx.data, tx.value, tx.from!, books);
    }
    pay(books, tx.value);
  } catch {
    books = new Map(chain.books.at(-1));
    logs = [];
    ok = false;
  }
  pay(books, GAS);
  chain.books.push(books);
  chain.mined.push({ tx, hash: tx.hash!, call, block: tip(), ok, logs });
  return tx.hash!;
}
const hex = (n: bigint | number): string => ethers.toQuantity(n);
const minedTx = (hash: string) => chain.mined.find((m) => m.hash === hash);

bsc.push((method, p) => {
  switch (method) {
    case 'eth_chainId': return '0x38';
    case 'eth_blockNumber': return hex(tip());
    case 'eth_getBalance': return hex(FUNDS + (booksAt(p[1]).get(`${lc(BNB)}:${lc(p[0])}`) ?? 0n));
    case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x5f5e100';
    case 'eth_getCode': return token(p[0]) ? '0x6000' : '0x';
    case 'eth_getTransactionCount': return hex(chain.mined.length);
    case 'eth_estimateGas':
      if ((p[0].data ?? '0x') !== '0x') evm(p[0].to, p[0].data, BigInt(p[0].value ?? 0), p[0].from, booksAt('latest'));
      return hex(ESTIMATE);
    case 'eth_getBlockByNumber':
      return {
        number: hex(tip()), hash: ethers.ZeroHash, parentHash: ethers.ZeroHash, timestamp: '0x5', nonce: '0x0000000000000000', difficulty: '0x0',
        gasLimit: '0x1c9c380', gasUsed: '0x0', miner: ethers.ZeroAddress, extraData: '0x', baseFeePerGas: '0x5f5e100', transactions: [],
      };
    case 'eth_call':
      gas = chain.gas;
      try {
        return evm(p[0].to, p[0].data ?? p[0].input, BigInt(p[0].value ?? 0), p[0].from ?? ethers.ZeroAddress, booksAt(p[1]));
      } finally {
        gas = PLENTY;
      }
    case 'eth_sendRawTransaction':
      broadcast.push(p[0]);
      if (!chain.mining) throw new Error('nothing is ever sent');
      return mine(p[0]);
    case 'eth_getTransactionReceipt': {
      const m = minedTx(p[0]);
      return m
        ? {
            transactionHash: m.hash, transactionIndex: '0x0', blockHash: ethers.ZeroHash, blockNumber: hex(m.block), from: m.tx.from, to: m.tx.to, contractAddress: null,
            logs: m.logs.map((l, i) => ({ ...l, transactionHash: m.hash, transactionIndex: '0x0', blockHash: ethers.ZeroHash, blockNumber: hex(m.block), logIndex: hex(i), removed: false })),
            logsBloom: `0x${'00'.repeat(256)}`, cumulativeGasUsed: hex(GAS_USED), gasUsed: hex(GAS_USED), effectiveGasPrice: '0x5f5e100', status: m.ok ? '0x1' : '0x0', type: '0x2',
          }
        : null;
    }
    case 'eth_getLogs': {
      // The one event looked up this way is the start of a v4 pool.
      const ca = Object.keys(bscTokens).find((a) => token(a)!.v4 && v4Id(v4Listed(a)) === p[0].topics[1]);
      if (!ca) return [];
      const [a, b, fee, spacing, hook] = v4Listed(ca);
      return [{
        address: p[0].address, topics: [...p[0].topics, ethers.zeroPadValue(String(a), 32), ethers.zeroPadValue(String(b), 32)], blockNumber: p[0].fromBlock, blockHash: ethers.ZeroHash, transactionHash: ethers.ZeroHash,
        data: coder.encode(['uint24', 'int24', 'address', 'uint160', 'int24'], [fee, spacing, hook, 2n ** 96n, 0]), transactionIndex: '0x0', logIndex: '0x0', removed: false,
      }];
    }
    case 'eth_getTransactionByHash': {
      const m = minedTx(p[0]);
      return m
        ? {
            hash: m.hash, blockHash: ethers.ZeroHash, blockNumber: hex(m.block), transactionIndex: '0x0', type: '0x2', chainId: '0x38', from: m.tx.from, to: m.tx.to, nonce: hex(m.tx.nonce),
            gas: hex(m.tx.gasLimit), gasPrice: '0x5f5e100', maxFeePerGas: hex(m.tx.maxFeePerGas!), maxPriorityFeePerGas: hex(m.tx.maxPriorityFeePerGas!), value: hex(m.tx.value), input: m.tx.data,
            accessList: [], r: m.tx.signature!.r, s: m.tx.signature!.s, v: hex(m.tx.signature!.yParity), yParity: hex(m.tx.signature!.yParity),
          }
        : null;
    }
  }
});

/**
 * Relay, held to its documentation: a quote comes from /quote/v3 and nowhere else, for whoever brings
 * the key, and for an order without a field it does not know. `answer` says what the quote is.
 */
export function relayQuotes(url: string, init: any, answer: (order: any) => { details: any; send: any[]; [more: string]: any }): any {
  const no = (status: number, errorCode: string) => new Response(JSON.stringify({ message: `Relay says ${errorCode}`, errorCode }), { status });
  if (url !== 'https://api.relay.link/quote/v3') return no(404, 'NOT_FOUND');
  if (new Headers(init.headers).get('x-api-key') !== process.env.RELAY_API_KEY) return no(401, 'UNAUTHORIZED_QUOTE');
  const order = JSON.parse(init.body);
  if (Object.keys(order).sort().join(' ') !== 'amount destinationChainId destinationCurrency originChainId originCurrency recipient tradeType user') return no(400, 'INVALID_REQUEST_PARAMS');
  const { send, ...rest } = answer(order);
  return { requestId: '0x1d', fees: {}, steps: send.map((data) => ({ id: 'deposit', action: '', description: '', kind: 'transaction', status: 'incomplete', data })), ...rest };
}

/** The BSC swap quotes asked for, newest last: what each would have bought or sold. */
export const quotes: string[] = [];
/** The contract LI.FI's transactions go to. Relay's go wherever Relay says. */
export const DIAMOND = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE';
export const RELAY = '0x00000000000000000000000000000000000be1a7';
/** An aggregator's transaction: `amount` of `a` into `b`, at the market price. */
export const swapAt = (to: string, a: string, b: string, amount: bigint) => ({ to, data: EVM.encodeFunctionData('swapAt', [a, b, amount]), value: hex(same(a, BNB) ? amount : 0n) });

web.push((url, init) => {
  const [ca, t] = Object.entries(bscTokens).find(([a]) => lc(url).includes(lc(a))) ?? [];
  if (url.includes('li.quest')) {
    quotes.push(url);
    const q = new URL(url).searchParams;
    const [a, b, amount] = [q.get('fromToken')!, q.get('toToken')!, BigInt(q.get('fromAmount')!)];
    return { estimate: { toAmount: String(aggregated(amount, a, b)), approvalAddress: DIAMOND }, transactionRequest: chain.mining ? swapAt(DIAMOND, a, b, amount) : undefined };
  }
  if (url.includes('api.relay.link')) {
    quotes.push(String(init?.body));
    return relayQuotes(url, init, (q) => {
      const [a, b, amount] = [q.originCurrency, q.destinationCurrency, BigInt(q.amount)];
      return { details: { currencyOut: { amount: String(aggregated(amount, a, b)) } }, send: chain.mining ? [swapAt(RELAY, a, b, amount)] : [] };
    });
  }
  if (url.includes(`api.dexscreener.com/token-pairs/v1/bsc/${WBNB}`))
    return [{ chainId: 'bsc', dexId: 'pancakeswap', baseToken: { address: WBNB, symbol: 'WBNB' }, quoteToken: { address: USDT, symbol: 'USDT' }, priceUsd: String(BNB_USD), liquidity: { usd: 1e7 } }];
  if (!ca || !t) return undefined;
  const usd = t.usd ?? 80_000;
  const [quote, quoteSym] = t.stable ? [USDT, 'USDT'] : t.v4 ? [BNB, 'BNB'] : [WBNB, 'WBNB'];
  if (url.includes('api.dexscreener.com'))
    return {
      pairs: [{
        chainId: 'bsc', dexId: 'pancakeswap', pairAddress: poolOf('aa', ca), baseToken: { address: ca, symbol: t.sym, name: t.sym }, quoteToken: { address: quote, symbol: quoteSym },
        priceUsd: String(usdOf(ca)), priceNative: '1', liquidity: { usd }, volume: { h24: 90_000 }, txns: { h24: { buys: 300, sells: 250 } }, marketCap: 1e6, pairCreatedAt: Date.now() - 5 * 86_400_000,
      }],
    };
  if (url.includes('api.gopluslabs.io'))
    return { result: { [lc(ca)]: { is_open_source: '1', is_proxy: '0', holder_count: '900', is_honeypot: '0', buy_tax: '0', sell_tax: '0', owner_address: ethers.ZeroAddress, ...t.goplus } } };
  if (url.includes('api.geckoterminal.com') && url.includes('/pools'))
    return {
      data: [{
        attributes: { name: `${t.sym} / ${quoteSym} 0.25%`, reserve_in_usd: String(usd), volume_usd: { h24: '9000' }, address: t.v4 ? v4Id(v4Listed(ca)) : poolOf('aa', ca), pool_created_at: new Date().toISOString() },
        relationships: { dex: { data: { id: t.v4 ? 'uniswap-v4-bsc' : 'pancakeswap-v3-bsc' } }, base_token: { data: { id: `bsc_${lc(ca)}` } }, quote_token: { data: { id: `bsc_${lc(quote)}` } } },
      }],
    };
});

// ── Solana ──────────────────────────────────────────────────────────────────
export const WSOL = 'So11111111111111111111111111111111111111112';
const DLMM_PROGRAM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export type SolToken = {
  sym: string;
  /** The mint its pool is against, SOL when left out. */
  base?: string;
  /** Its mint account, on top of one whose creator gave everything up. */
  mint?: { mintAuthority?: string; freezeAuthority?: string; extensions?: Array<{ extension: string; state?: any }> };
  /** Whether Jupiter lists it as verified. */
  verified?: boolean;
  /** The node cannot read its mint account right now. */
  unreadable?: boolean;
  /** Its market cap, 1M when left out. */
  mcap?: number;
};
export const solTokens: Record<string, SolToken> = {};
/** What a token's pool is against. */
export const poolBase = (mint: string): string => solTokens[mint]?.base ?? WSOL;
/** Turns off Jupiter's token list, and nothing else of Jupiter. */
export const jupiter = { listDown: false };
/** Swap quotes and swap transactions asked of Jupiter, as input mint > output mint. */
export const solQuotes: string[] = [];
export const solSwaps: string[] = [];

/** Pools the bot asked Meteora to open a position in. Like every Solana transaction here, none gets signed. */
export const solOpens: string[] = [];
type Key = { toBase58(): string };
const key = (address: string): Key => ({ toBase58: () => address });
/**
 * The open Meteora positions by address, each 1 SOL (or 1,000 of another base) in bins 0 to 9 of the token's
 * pool, or the `rest` of that. `fees` is how much of it is fees, of the token and of the other side. A closed one is gone from here.
 */
export const solPositions = new Map<string, { owner: string; mint: string; rest?: number; fees?: [number, number] }>();
/** What the account of a position holds in lamports. */
export const RENT = 57_000_000;
const inPosition = { lowerBinId: 0, upperBinId: 9, totalXAmount: '0', totalYAmount: '1000000000', feeX: 0, feeY: 0 };
const account = { owner: DLMM_PROGRAM, data: ['', 'base64'], executable: false, lamports: RENT, rentEpoch: 0 };
/** What the node knows of them when it is behind: a position it has not heard of yet, or one that is still open to it. */
export const solNode: { lists: (position: string) => boolean; has: (position: string) => boolean; reading: (position: string) => void; closing: (position: string) => void } = {
  lists: (position) => solPositions.has(position),
  has: (position) => solPositions.has(position),
  reading: () => {}, // called before a position is read, to make that fail
  closing: () => {}, // called before a position closes, to make that fail
};
const dlmm = createRequire(import.meta.url)('@meteora-ag/dlmm');
dlmm.create = async (_: unknown, pool: Key) => ({
  lbPair: { binStep: 100, activeId: 0, tokenXMint: pool, tokenYMint: key(poolBase(pool.toBase58())) },
  getActiveBin: async () => ({ binId: 0 }),
  quoteCreatePosition: async () => ({ positionCost: 0.057, binArrayCost: 0, bitmapExtensionCost: 0 }),
  refetchStates: async () => {},
  initializePositionAndAddLiquidityByStrategy: async () => {
    solOpens.push(pool.toBase58());
    throw new Error('nothing is ever signed');
  },
  getPosition: async (position: Key) => {
    solNode.reading(position.toBase58());
    const p = solPositions.get(position.toBase58());
    if (!p) throw new Error('position account not found');
    const [x, y] = p.fees ?? [0, 0];
    const [totalYAmount, feeX, feeY] = [1e9 - y, x, y].map((n) => `${Math.round(n * (p.rest ?? 1))}`);
    return { publicKey: position, positionData: { ...inPosition, totalYAmount, feeX, feeY } };
  },
  // Closing takes no transaction here: the position is simply gone.
  removeLiquidity: async ({ position }: { position: Key }) => {
    solNode.closing(position.toBase58());
    solPositions.delete(position.toBase58());
    return [];
  },
});
const seen = new Map<string, { owner: string; mint: string }>(); // also the ones that are closed by now
dlmm.getAllLbPairPositionsByUser = async (conn: any, owner: Key) => {
  await conn.getProgramAccounts(owner); // so a test can make it fail like every other request
  for (const [position, p] of solPositions) seen.set(position, p);
  const pools = new Map<string, any>();
  for (const [position, p] of seen) {
    if (p.owner !== owner.toBase58() || !solNode.lists(position)) continue;
    const pool = pools.get(p.mint) ?? {
      tokenX: { publicKey: key(p.mint), mint: { decimals: 6 } },
      tokenY: { publicKey: key(poolBase(p.mint)), mint: { decimals: poolBase(p.mint) === WSOL ? 9 : 6 } },
      lbPair: { binStep: 100, activeId: 20 },
      lbPairPositionsData: [],
    };
    pool.lbPairPositionsData.push({ publicKey: key(position), positionData: inPosition });
    pools.set(p.mint, pool);
  }
  return pools;
};

/** The account of a token's Meteora pool: bin step 100, base fee 1% (the layout is in src/solana/lbpair.ts). */
function lbPair(mint: string): string {
  const data = Buffer.alloc(152);
  data.writeUInt16LE(10_000, 8);
  data.writeUInt16LE(100, 80);
  [mint, poolBase(mint)].forEach((m, i) => new PublicKey(m).toBuffer().copy(data, 88 + 32 * i));
  return data.toString('base64');
}

solana.push((method, p) => {
  if (method === 'getBalance') return { value: 5_000_000_000 };
  if (method === 'getTokenAccountsByOwner') return { value: [] };
  if (method === 'getProgramAccounts') return [];
  if (method === 'getMultipleAccounts')
    return { context: { slot: 1 }, value: p[0].map((k: string) => (solNode.has(k) ? account : null)) };
  if (method !== 'getAccountInfo') return undefined;
  // Each token has one pool, which sits at the token's own address and is told apart by how it is asked for.
  const t = solTokens[p[0]];
  if (!t) return { context: { slot: 1 }, value: solNode.has(p[0]) ? account : null };
  if (p[1]?.encoding !== 'jsonParsed') return { value: { data: [lbPair(p[0]), 'base64'] } };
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
  if (url.includes('api.dexscreener.com/tokens/v1/solana/') && url.includes(WSOL))
    return [{ chainId: 'solana', dexId: 'raydium', baseToken: { address: WSOL, symbol: 'SOL' }, quoteToken: { address: USDC, symbol: 'USDC' }, priceUsd: '150', liquidity: { usd: 1e7 } }];
  const [mint, t] = Object.entries(solTokens).find(([m]) => url.includes(m)) ?? [];
  if (!mint || !t) return undefined;
  if (url.includes('jup.ag/tokens/')) return jupiter.listDown ? undefined : [{ id: mint, isVerified: !!t.verified }];
  if (url.includes('api.dexscreener.com'))
    return {
      pairs: [{
        chainId: 'solana', dexId: 'meteora', labels: ['DLMM'], pairAddress: mint, baseToken: { address: mint, symbol: t.sym, name: t.sym }, quoteToken: { address: WSOL, symbol: 'SOL' },
        priceUsd: '0.01', priceNative: '0.0001', liquidity: { usd: 90_000 }, volume: { h24: 50_000 }, txns: { h24: { buys: 10, sells: 10 } }, marketCap: t.mcap ?? 1e6, pairCreatedAt: Date.now() - 5 * 86_400_000,
      }],
    };
});
