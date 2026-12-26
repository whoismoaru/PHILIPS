import { planAddSingleSided } from '../src/uniswap.js';
import { getChain, baseOf } from '../src/chains.js';
const p = await planAddSingleSided('0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82', 2500, '0.02', 10, baseOf(getChain(), 'weth'));
console.log('price now :', p.currentPrice, 'WETH');
console.log('Rentang %  :', p.pctHigh.toFixed(1)+'%', 's/d', p.pctLow.toFixed(1)+'%');
console.log('Rentang WETH:', p.priceLower, '..', p.priceUpper);
process.exit(0);
