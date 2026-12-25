/** Price impact allowed when buying or bridging, on every chain. Gas has no cap: see feeOracle.ts. */
export const TRADE_LIMIT_PCT = 3;
/**
 * Price impact allowed when SELLING, on every chain. Looser than a buy on purpose: refusing
 * a thin token's exit at 3% can trap the position (24 Sep 2026: a 5.4% sell was refused).
 * The owner set 10%.
 */
export const SELL_IMPACT_PCT = 10;
/**
 * Slippage allowed on a BSC swap: buying, selling and closing alike. Raised from 3 on 11 Oct 2026
 * (owner's call): at 3% a fast token stayed in the wallet after a close and kept falling. Asked
 * again about buys alone on 25 Dec 2026, the owner kept them at 10 too.
 */
export const SLIP_MAX_PCT = 10;
/** 3%, which is what a DLMM-era token actually needs. Not yet adjustable from /settings. */
export const SOL_SLIPPAGE_BPS = 300;
/** Sell retries (close, sweep) widen step by step, never past 10% -- same ceiling as SLIP_MAX_PCT on BSC. */
export const SOL_SLIP_LADDER = [300, 500, 800, 1000];
/**
 * What a token keeps of its own transfers: a tax in the contract on BSC, a transfer fee on
 * Solana. Past the first figure it is worth a warning. Past the second the token is refused:
 * no sale here gives up more than 10%, so it could be bought and never sold again.
 */
export const TAX_WARN_PCT = 5;
export const TAX_MAX_PCT = 10;
