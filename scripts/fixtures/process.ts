/**
 * The bot as a process of its own, with its loops on, for a test that stops it or kills it:
 *
 *   PHILIPS_TEST_DIR=<folder> node --import tsx scripts/fixtures/process.ts <scene>
 *
 * Runs in the same folder follow each other the way they do on the server. Telegram lives there too,
 * and keeps an update until the bot asks for the ones after it. The chain starts afresh each time.
 * What happens is printed, one JSON line for each thing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ME, say, start, telegram } from './bot.js';
import { solPositions, solTokens } from './market.js';
import { add, ledger } from './ledger.js';
import { Keypair } from '@solana/web3.js';

const tell = (line: Record<string, unknown>): void => void process.stdout.write(`@${JSON.stringify(line)}\n`);

// A second takes 50 ms, and nothing starts by itself before the scene is set.
const FAST = 20;
let ready = false;
const [timeout, interval, now, t0] = [globalThis.setTimeout, globalThis.setInterval, Date.now, Date.now()];
globalThis.setTimeout = ((f: () => void, ms = 0, ...a: []) => timeout(f, ms / FAST, ...a)) as typeof setTimeout;
globalThis.setInterval = ((f: () => void, ms = 0) => interval(() => ready && f(), ms / FAST)) as typeof setInterval;
Date.now = () => t0 + (now() - t0) * FAST;
timeout(() => process.exit(99), 40_000); // a test that is gone leaves nothing behind

const FILE = join(process.env.PHILIPS_TEST_DIR!, 'telegram.json');
const keep = (updates: any[]): any[] => (writeFileSync(FILE, JSON.stringify(updates)), updates);
const kept = (): any[] => {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    return [];
  }
};
telegram.answer = async (method, payload, signal) => {
  if (payload?.text) tell({ card: String(payload.text).replace(/<[^>]+>/g, ''), replyTo: payload.reply_parameters?.message_id });
  if (method === 'deleteWebhook') return payload.drop_pending_updates && keep([]), true;
  if (method !== 'getUpdates') return undefined;
  for (;;) {
    const updates = keep(kept().filter((u) => u.update_id >= payload.offset));
    if (updates.length || payload.limit) return updates;
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    await new Promise((over) => timeout(over, 20));
  }
};

const [TOKEN, POSITION] = [7, 8].map((n) => Keypair.fromSeed(new Uint8Array(32).fill(n)).publicKey.toBase58());
solTokens[TOKEN] = { sym: 'AAA' };
ledger.fate = (what) => (tell({ sent: what }), { after: 20_000 });
add(TOKEN, 1_000_000n);

await start({ PHILIPS_HARNESS: '' });
const limits = await import('../../src/limits.js');
const solStore = await import('../../src/solana/store.js');
const { stopping } = await import('../../src/running.js');
const { setShape } = await import('../../src/pctPresets.js');
const owner = (await import('../../src/solana/walletStore.js')).address()!;
const pause = (s: number): Promise<void> => new Promise((over) => setTimeout(over, s * 1_000));
/** An order to open a position, which is due at once. */
const order = (amount: string) =>
  limits.add({ kind: 'entry', chain: 'solana', ca: TOKEN, symbol: 'AAA', poolRef: TOKEN, poolLabel: 'AAA/SOL', rangePct: 10, amount, unit: 'SOL', targetMcap: 5e5, dir: 'above' });
function position(more: Partial<Parameters<typeof solStore.record>[0]> = {}): void {
  solPositions.set(POSITION, { owner, mint: TOKEN });
  solStore.record({ position: POSITION, pool: TOKEN, mint: TOKEN, symbol: 'AAA', baseSymbol: 'SOL', entryBase: '1000000000', openedAt: Date.now() - 3_600_000, rangePct: 50, bins: 10, entryUsd: 150, ...more });
}

setShape('spot');
const scene = process.argv[2];
if (scene === 'a buy') {
  const { id } = await say(TOKEN);
  const message = { message_id: id, date: 1, chat: { id: ME, type: 'private' }, text: 'x' };
  keep([{ update_id: 900, callback_query: { id: '900', from: { id: ME, is_bot: false, first_name: 'o' }, chat_instance: '1', data: `qsa:5000000:${TOKEN}`, message } }]);
  tell({ card: 'the card of the token', id });
  // An order and a flip that come due while the bot is stopping.
  const late = interval(() => stopping() && (clearInterval(late), order('0.7'), position({ autoFlip: 'flipping', flipBins: [0, 9] })), 5);
}
if (scene === 'two orders') {
  order('0.5');
  await pause(1);
  order('0.6');
}
if (scene.startsWith('a take profit')) {
  position();
  if (scene === 'a take profit') {
    limits.add({ kind: 'tp', chain: 'solana', ca: TOKEN, symbol: 'AAA', posRef: `sol:${POSITION}`, targetMcap: 5e5 });
  }
}
process.on('exit', () => tell({ landed: ledger.landed }));
ready = true;
await pause(30);
tell({ quiet: true });
