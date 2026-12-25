import 'dotenv/config';

/**
 * Reads and validates the configuration in .env.
 * When something required is missing, the program stops with a clear message naming
 * exactly what has not been filled in.
 */

// This used to throw on the FIRST empty field, so a new installation meant
// run-fail-edit four times over to discover four missing values. They are now collected
// and reported together.
const missing: string[] = [];

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    missing.push(name);
    return '';
  }
  return v.trim();
}

function optional(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : fallback;
}

export const config = {
  telegram: {
    botToken: required('TELEGRAM_BOT_TOKEN'),
    allowedUserId: Number(required('TELEGRAM_ALLOWED_USER_ID')),
  },
  // BSC is the bot's EVM chain and always on. A keyed endpoint is strongly preferred: the
  // public dataseed rate-limits, and then every read fails at once.
  bsc: {
    rpcUrl: process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org',
  },
  /**
   * Solana (Meteora DLMM). NOT an entry in the CHAINS registry: a ChainCtx is an ethers
   * object (provider, Contract, Wallet) and Solana has none of those, so it lives in
   * src/solana/ behind its own context. There is no default URL, because the free endpoints are not good enough to run on. During the
   * Meteora survey publicnode DISABLED getProgramAccounts outright and mainnet-beta
   * rate-limited every burst, and reading positions depends on exactly that call.
   *
   * An empty SOLANA_RPC_URL does not hide the feature, it degrades it: token screening is
   * pure HTTP and still works, while anything needing chain reads says so on the card
   * rather than printing '?' and letting it look like missing data.
   */
  solana: {
    enabled: (process.env.SOLANA_ENABLED ?? 'false').toLowerCase() === 'true',
    rpcUrl: process.env.SOLANA_RPC_URL || '',
    /**
     * The wallet to READ positions for. An address, never a key: stage 2 is read-only and
     * signing lives in its own keystore later. Left blank until the owner sets it, which
     * keeps /positions exactly as it was for anyone not using Solana.
     */
    wallet: process.env.SOLANA_WALLET || '',
  },
  wallet: {
    // Optional since /connect exists: used once to adopt an older installation into the
    // encrypted keystore (walletStore.ts), and safe to delete afterwards.
    privateKey: optional('PRIVATE_KEY', ''),
  },
  safety: {
    // The most one buy or LP may spend, in BNB, in USDT and in SOL. What an empty one means is
    // in core.ts.
    maxEthPerTx: optional('MAX_ETH_PER_TX', ''),
    maxStablePerTx: optional('MAX_STABLE_PER_TX', ''),
    maxSolPerTx: process.env.MAX_SOL_PER_TX,
    // A ceiling on one transaction's GAS COST, in that chain's native asset. 'off' or '0'
    // means no ceiling; empty falls back to the default in chains.ts. This is not a limit
    // on the transaction's own amount.
    dryRun: optional('DRY_RUN', 'true').toLowerCase() === 'true',
  },
  // The Krystal Cloud API: a far more complete pool source than Uniswap's gateway, which
  // misses deep ETH/token pools. Empty switches it off and falls back to the gateway.
  krystal: {
    apiKey: optional('KRYSTAL_API_KEY', ''),
  },
  // Relay: the bridge between BSC and Solana, and one of the swap routes on BSC. It quotes for
  // nobody without a key. Empty means no bridge, and swaps over the other routes.
  relay: {
    apiKey: optional('RELAY_API_KEY', ''),
  },
};

/**
 * The exit code for a CONFIGURATION error (EX_CONFIG). The systemd unit sets
 * RestartPreventExitStatus=78, so a mistake that waiting will never fix is not retried
 * every ten seconds forever -- it fails once, stops, and waits for a human to fix .env.
 */
export const EXIT_CONFIG = 78;

if (missing.length > 0) {
  console.error(
    `Missing ${missing.length} required field${missing.length === 1 ? '' : 's'} in your .env file:\n` +
      missing.map((m) => `  - ${m}`).join('\n') +
      '\nEvery field is documented in .env.example.',
  );
  process.exit(EXIT_CONFIG);
}

