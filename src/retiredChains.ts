/**
 * The chains this bot used to trade on and no longer supports.
 *
 * The bot runs on BSC and Solana only. Older installations still hold data files that name
 * the removed chains, and those files are never rewritten to forget them: the closed trades
 * stay in the PnL history, and the open-position records stay on disk, untouched and unused.
 * This table is what makes the history readable (names, units, decimals). Nothing here can
 * reach a chain, and nothing here should ever be used to send a transaction.
 *
 * A leaf module on purpose: the stores and chains.ts both read it.
 */

/** A record written before the `chain` field existed was always a Robinhood one. */
export const LEGACY_CHAIN = 'robinhood';

/** The chain key of a stored record, with the pre-`chain` records resolved. */
export const chainOf = (rec: { chain?: string }): string => rec.chain ?? LEGACY_CHAIN;

type Retired = { label: string; nativeSymbol: string };

export const RETIRED_CHAINS: Record<string, Retired> = {
  robinhood: { label: 'Robinhood', nativeSymbol: 'ETH' },
  base: { label: 'Base', nativeSymbol: 'ETH' },
  hyperevm: { label: 'HyperEVM', nativeSymbol: 'HYPE' },
  arc: { label: 'Arc', nativeSymbol: 'USDC' },
  ink: { label: 'Ink', nativeSymbol: 'ETH' },
};

/** The chains records can still be acted on. Anything else on disk is history. */
const SUPPORTED = new Set(['bsc', 'solana']);
export const isSupported = (chain: string): boolean => SUPPORTED.has(chain);

/** Every stablecoin base on the removed chains had 6 decimals; their native coins had 18. */
export const retiredDecimals = (baseKind: string | undefined): number =>
  baseKind === undefined || baseKind === 'weth' ? 18 : 6;

/** Where to price a removed chain's coin, for closed trades written before rates were stamped. */
export const RETIRED_UNIT_PRICE: Record<string, { dexKey: string; token: string }> = {
  ETH: { dexKey: 'ethereum', token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' },
  HYPE: { dexKey: 'hyperevm', token: '0x5555555555555555555555555555555555555555' },
};

/**
 * Split a data file into the records the bot works with and the ones it only keeps.
 *
 * The kept ones must stay out of the working list entirely, not merely be filtered on read:
 * token ids are per chain, so a removed chain's #123 and BSC's #123 can both exist, and an
 * update or a delete looked up by id alone would hit whichever came first.
 */
export function partition<T extends { chain?: string }>(all: T[]): { live: T[]; retired: T[] } {
  const live: T[] = [];
  const retired: T[] = [];
  for (const r of all) (isSupported(chainOf(r)) ? live : retired).push(r);
  return { live, retired };
}
