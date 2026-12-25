import { ethers } from 'ethers';
import { config } from './config.js';

/**
 * The connection layer: provider, wallet and contracts.
 * The ABIs here are deliberately minimal -- only the functions actually called.
 */

// Providers live in chains.ts (per chain, with fallbacks); the wallet in walletStore.

export const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
];

export const WETH_ABI = [
  ...ERC20_ABI,
  'function deposit() payable',
  'function withdraw(uint256 wad)',
];

export const FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
];

export const POSITION_MANAGER_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) payable returns (uint256 amount0, uint256 amount1)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) payable returns (uint256 amount0, uint256 amount1)',
  'function burn(uint256 tokenId) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
];

// No default-chain contract instances are built here, on purpose: every path is already
// chain-aware through chains.ts (cc.factory, cc.positionManager, cc.weth), and
// `new Contract('')` with an empty env used to blow up at import time.

/**
 * Approve EXACTLY what is being spent, never MaxUint256.
 *
 * An unlimited approval lets every router and position manager we have ever touched pull
 * the entire balance of that token, for good -- and if one of them is ever compromised,
 * what is lost is not just the transaction's amount. LI.FI already used the exact-amount
 * pattern here; this brings the rest in line.
 *
 * Some USDT-style tokens refuse to move a non-zero allowance straight to another non-zero
 * value, so any remaining allowance is zeroed first.
 *
 * @returns the approve transaction hashes actually sent (empty when the allowance sufficed).
 */
export async function approveExact(
  token: string,
  spender: string,
  amountWei: bigint,
  wallet: ethers.Signer,
): Promise<string[]> {
  const c = new ethers.Contract(token, ERC20_ABI, wallet);
  const owner = await wallet.getAddress();
  const current: bigint = await c.allowance(owner, spender);
  if (current >= amountWei) return [];
  const hashes: string[] = [];
  if (current > 0n) {
    const zero = await c.approve(spender, 0n);
    await zero.wait();
    hashes.push(zero.hash);
  }
  const tx = await c.approve(spender, amountWei);
  await tx.wait();
  hashes.push(tx.hash);
  return hashes;
}

/** Multicall3, at the same address on every chain that carries it. */
export const MULTICALL = '0xcA11bde05977b3631167028862bE2a173976CA11';
const M3 = new ethers.Interface([
  'function aggregate3Value((address target, bool allowFailure, uint256 value, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);
export type Call = { to: string; data: string; value?: bigint };

/**
 * Simulate these calls in one request: in order, each on top of the ones before it. One that fails
 * does not stop the rest. `tx` is for who sends them and with how much gas.
 */
export async function multicall(provider: ethers.Provider, calls: Call[], tx: ethers.TransactionRequest = {}): Promise<Array<{ ok: boolean; data: string }>> {
  const raw = await provider.call({
    ...tx,
    to: MULTICALL,
    value: calls.reduce((sum, c) => sum + (c.value ?? 0n), 0n),
    data: M3.encodeFunctionData('aggregate3Value', [calls.map((c) => [c.to, true, c.value ?? 0n, c.data])]),
  });
  return M3.decodeFunctionResult('aggregate3Value', raw)[0].map(([ok, data]: [boolean, string]) => ({ ok, data }));
}

/**
 * Headers for public HTTP data sources (DexScreener). Several sit behind bot protection
 * that answers 403 to a request without a User-Agent, which reads as missing data.
 */
export const EXPLORER_HEADERS = {
  accept: 'application/json',
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
};
