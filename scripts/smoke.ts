import { ethers } from 'ethers';
import { getChain, baseOf } from '../src/chains.js';
import { priceInfo, planAddSingleSided } from '../src/uniswap.js';

// Reads only: the CAKE/WBNB pools on BSC, and what a single-sided deposit there would look like.
const cc = getChain('bsc');
const CAKE = '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82';

const found: number[] = [];
for (const fee of cc.feeTiers) {
  const pool = await cc.factory.getPool(cc.wethAddress, CAKE, fee);
  if (pool && pool !== ethers.ZeroAddress) {
    found.push(fee);
    console.log(`pool WBNB/CAKE fee ${fee}: ${pool}`);
  }
}
if (found.length === 0) {
  console.log('No WBNB/CAKE pool found. Try another token.');
  process.exit(0);
}

const fee = found[0];
console.log('\n--- priceInfo ---');
console.log(await priceInfo(CAKE, fee, baseOf(cc, 'weth')));

console.log('\n--- planAddSingleSided 0.01 BNB, 10% range ---');
const plan = await planAddSingleSided(CAKE, fee, '0.01', 10, baseOf(cc, 'weth'));
console.log({
  baseIsToken0: plan.baseIsToken0,
  tickLower: plan.tickLower,
  tickUpper: plan.tickUpper,
  priceRange: `${plan.priceLower}..${plan.priceUpper}`,
  deposit: ethers.formatUnits(plan.baseAmountWei, plan.baseDecimals) + ' ' + plan.baseSymbol,
  otherToken: plan.otherSymbol,
});
process.exit(0);
