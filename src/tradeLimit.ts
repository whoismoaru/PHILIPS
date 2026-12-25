/** Price impact and slippage stop here, on every chain. Gas has no cap: see feeOracle.ts. */
export const TRADE_LIMIT_PCT = 3;
/**
 * Price impact allowed when SELLING, on every chain. Looser than a buy on purpose: refusing
 * a thin token's exit at 3% can trap the position (24 Sep 2026: a 5.4% sell was refused).
 * The owner set 10%.
 */
export const SELL_IMPACT_PCT = 10;
/**
 * What a token keeps of its own transfers: a tax in the contract on BSC, a transfer fee on
 * Solana. Past the first figure it is worth a warning. Past the second the token is refused:
 * no sale here gives up more than 10%, so it could be bought and never sold again.
 */
export const TAX_WARN_PCT = 5;
export const TAX_MAX_PCT = 10;
