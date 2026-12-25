/**
 * Positions for the tests that close them, one of every kind the bot has on BSC. Import this after
 * start(), like anything else that reads the bot's own records.
 */
import { ethers } from 'ethers';
import * as store from '../../src/store.js';
import * as v4store from '../../src/v4store.js';
import { tap, type Reply } from './bot.js';
import { BNB, USDT, WBNB, addPosition, token } from './market.js';

const COIN = 10n ** 18n;
export const KINDS = ['v3', 'v3 ladder', 'v4', 'v4 ladder'] as const;
let groups = 0;

/** Open a position that has turned into `amount` of the token, and `rest` of the base for each leg. Gives the tap that closes it. */
export function open(
  kind: (typeof KINDS)[number], ca: string, base: string, amount: bigint, legs = kind.endsWith('ladder') ? 2 : 1, rest = COIN / 10n,
): { id: string; close: () => Promise<Reply> } {
  const v4 = kind.startsWith('v4');
  const ladder = legs > 1 ? { groupId: `g${++groups}`, legCount: legs, shape: 'spot' as const } : {};
  const ids = Array.from({ length: legs }, (_, legIndex) => {
    const other = v4 && base === WBNB ? BNB : base; // a v4 pool holds BNB itself
    const tokenId = addPosition([ca, amount / BigInt(legs)], [other, rest]);
    const [currency0, currency1] = [ca, other].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
    if (v4) v4store.trackV4({ tokenId, chain: 'bsc', currency0, currency1, fee: 2500, tickSpacing: 50, hooks: ethers.ZeroAddress, base: base === USDT ? 'USDG' : 'ETH', baseIsCurrency0: currency0 === other, entryBaseWei: `${COIN}`, ...ladder, legIndex });
    else store.add({ tokenId, chain: 'bsc', ca, fee: 2500, symbol: token(ca)!.sym, baseKind: base === USDT ? 'usdt' : 'weth', initialWethWei: `${COIN}`, openedAt: Date.now(), status: 'ACTIVE', ...ladder, legIndex });
    return tokenId;
  });
  return { id: ids[0], close: () => tap(`${v4 ? 'closev4go' : 'close'}:${ids[0]}`) };
}
