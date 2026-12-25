/**
 * The whole bot, driven by messages and button taps, with everything outside the process faked:
 * Telegram, every website, the BSC node and the Solana RPC. The keys are made up, and a request
 * no test has an answer for fails at once, so a test cannot reach the network or send anything.
 *
 * Import this before anything from src/: those modules read the environment as they load.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Telegram } from 'telegraf';

export const ME = 42;

/** Everything the bot told Telegram, in order. `id` is the message it is about. */
export const sent: Array<{ method: string; payload: any; id?: number }> = [];

/**
 * Set `fail` to make Telegram fail: called with every request, and what it throws is what the bot
 * gets. Set `answer` to answer for it: undefined leaves the answer as it is.
 */
export const telegram: { fail?: (method: string, payload: any) => void; answer?: (method: string, payload: any, signal?: AbortSignal) => any } = {};

/** Answers for web requests, asked newest first. Undefined passes to the next; a throw is a network failure. */
export const web: Array<(url: string, init?: any) => any> = [];

/** The error of a request that got no answer. Whether it arrived is another matter. */
export const noAnswer = (): Error => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

/**
 * Answers for the BSC node: (method, params, its address). Undefined passes to the next; a throw
 * comes back as an RPC error, except noAnswer(), which breaks the connection.
 */
export const bsc: Array<(method: string, params: any[], url: string) => any> = [];

/** Answers for the Solana RPC, the same way. */
export const solana: typeof bsc = [];

const SOLANA_URL = 'https://solana.test/';

async function rpc(answers: typeof bsc, body: any, url: string): Promise<any> {
  const one = async (q: any) => {
    try {
      for (let i = answers.length - 1; i >= 0; i--) {
        const result = await answers[i](q.method, q.params ?? [], url);
        if (result !== undefined) return { jsonrpc: '2.0', id: q.id, result };
      }
      throw new Error(`no answer for ${q.method}`);
    } catch (e: any) {
      if (e.name === 'TimeoutError') throw e; // no answer at all, which is not the same as a no
      return { jsonrpc: '2.0', id: q.id, error: { code: e.code ?? -32000, message: e.message, data: e.data } };
    }
  };
  return Array.isArray(body) ? Promise.all(body.map(one)) : one(body);
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  const json = (v: any) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  if (url.startsWith(SOLANA_URL)) return json(await rpc(solana, JSON.parse(init.body), url));
  for (let i = web.length - 1; i >= 0; i--) {
    const v = await web[i](url, init);
    if (v !== undefined) return v instanceof Response ? v : json(v);
  }
  throw new TypeError(`no answer for ${url.slice(0, 100)}`);
}) as typeof fetch;

// ethers talks to the node through its own client, not through fetch.
ethers.FetchRequest.registerGetUrl(async (req) => ({
  statusCode: 200,
  statusMessage: 'OK',
  headers: { 'content-type': 'application/json' },
  body: ethers.toUtf8Bytes(JSON.stringify(await rpc(bsc, JSON.parse(ethers.toUtf8String(req.body ?? new Uint8Array())), req.url))),
}));

let messageId = 100;
const buttonsOf = (payload: any): string[] => (payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url);
/** The buttons each message shows now, oldest message first. */
const shown = new Map<number, string[]>();
// On the class: Telegraf builds a fresh client for every update.
(Object.getPrototypeOf(Telegram.prototype) as any).callApi = async (method: string, payload: any, { signal }: { signal?: AbortSignal } = {}) => {
  telegram.fail?.(method, payload);
  const answer = await telegram.answer?.(method, payload, signal);
  if (answer !== undefined) return answer;
  const id: number | undefined = /^(send|edit)/.test(method) ? (payload.message_id ?? ++messageId) : undefined;
  sent.push({ method, payload, id });
  if (method === 'getMe') return { id: 1, is_bot: true, username: 'test' };
  if (id === undefined) return true;
  shown.set(id, buttonsOf(payload));
  return { message_id: id, date: 1, chat: { id: ME, type: 'private' }, text: payload.text ?? '' };
};

const home = process.cwd();
/** A test that starts the bot more than once says where, so that the next one finds what the last one kept. */
const dir = process.env.PHILIPS_TEST_DIR ?? mkdtempSync(join(tmpdir(), 'philips-test-'));
let bot: any;

/**
 * Load the bot in a scratch folder, with a throwaway wallet connected on both chains. It runs
 * LIVE: what a test has to catch is a transaction that would have gone out.
 */
export async function start(env: Record<string, string> = {}): Promise<void> {
  mkdirSync(join(dir, 'data'), { recursive: true });
  process.chdir(dir);
  Object.assign(process.env, {
    PHILIPS_HARNESS: '1', TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_ALLOWED_USER_ID: String(ME), PRIVATE_KEY: '0x' + '11'.repeat(32),
    WALLET_SECRET: 'smoke-test-secret-smoke-test-secret', DRY_RUN: 'false', MAX_ETH_PER_TX: 'off', MAX_STABLE_PER_TX: 'off', MAX_SOL_PER_TX: 'off',
    BSC_RPC_URL: 'http://bsc.test', BSC_PRIVATE_RPC: '', SOLANA_ENABLED: 'true', SOLANA_RPC_URL: SOLANA_URL, JUP_API_KEY: '',
    GMGN_API_KEY: '', KRYSTAL_API_KEY: '', RELAY_API_KEY: 'relay-test-key',
    ...env,
  });
  const { d, x } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const { encodeBase58 } = await import('../../src/solana/addr.js');
  const solWallet = await import('../../src/solana/walletStore.js');
  if (!solWallet.address()) solWallet.connect(encodeBase58(Buffer.concat([d!, x!].map((s) => Buffer.from(s, 'base64url')))));
  ({ bot } = await import('../../src/core.js'));
  await import('../../src/index.js');
  bot.botInfo = { id: 1, is_bot: true, first_name: 't', username: 'test' };
}

const from = { id: ME, is_bot: false, first_name: 'o' };
const chat = { id: ME, type: 'private', first_name: 'o' };
let update = 1;

export type Reply = { texts: string[]; toasts: string[]; buttons: string[]; last: string; id: number };
/** Send one update and collect what came back. `buttons` are the callback data on the last card, `id` its message. */
async function send(u: any): Promise<Reply> {
  const n = sent.length;
  await bot.handleUpdate({ update_id: ++update, ...u });
  const out = sent.slice(n);
  const cards = out.filter((s) => /^(send|edit)/.test(s.method) && s.payload.text);
  const texts = cards.map((s) => String(s.payload.text).replace(/<[^>]+>/g, ''));
  return {
    texts,
    toasts: out.filter((s) => s.method === 'answerCallbackQuery' && s.payload.text).map((s) => s.payload.text),
    buttons: buttonsOf(cards.at(-1)?.payload ?? {}),
    last: texts.at(-1) ?? '',
    id: cards.at(-1)?.id ?? 0,
  };
}
export const say = (text: string): Promise<Reply> =>
  send({
    message: {
      message_id: ++messageId, date: Math.floor(Date.now() / 1000), from, chat, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
    },
  });
const press = (id: string, data: string, on: number): Promise<Reply> =>
  send({ callback_query: { id, from, chat_instance: '1', data, message: { message_id: on, date: 1, chat, text: 'x' } } });
/** Tap a button on message `on`. Left out, it is the newest message that shows the button. */
export const tap = (data: string, on = [...shown].filter(([, buttons]) => buttons.includes(data)).at(-1)?.[0] ?? messageId): Promise<Reply> =>
  press(String(update), data, on);
/** The same button pressed by a limit order. It has no card in front of it, so it gets past every check of the card. */
export const limitTap = (data: string): Promise<Reply> => press(`lim-${update}`, data, ++messageId);

/** Clean up and leave. The bot holds timers open, so a passing test has to say it is done. */
export function done(line: string): never {
  process.chdir(home);
  rmSync(dir, { recursive: true, force: true });
  console.log(line);
  process.exit(0);
}
