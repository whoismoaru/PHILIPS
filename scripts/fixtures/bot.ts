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

/** Everything the bot told Telegram, in order. */
export const sent: Array<{ method: string; payload: any }> = [];

/** Answers for web requests, asked newest first. Undefined passes to the next; a throw is a network failure. */
export const web: Array<(url: string, init?: any) => any> = [];

/** Answers for the BSC node: (method, params). Undefined passes to the next; a throw comes back as an RPC error. */
export const bsc: Array<(method: string, params: any[]) => any> = [];

/** Answers for the Solana RPC, the same way. */
export const solana: Array<(method: string, params: any[]) => any> = [];

const SOLANA_URL = 'https://solana.test/';

async function rpc(answers: typeof bsc, body: any): Promise<any> {
  const one = async (q: any) => {
    try {
      for (let i = answers.length - 1; i >= 0; i--) {
        const result = await answers[i](q.method, q.params ?? []);
        if (result !== undefined) return { jsonrpc: '2.0', id: q.id, result };
      }
      throw new Error(`no answer for ${q.method}`);
    } catch (e: any) {
      return { jsonrpc: '2.0', id: q.id, error: { code: e.code ?? -32000, message: e.message, data: e.data } };
    }
  };
  return Array.isArray(body) ? Promise.all(body.map(one)) : one(body);
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  const json = (v: any) => new Response(typeof v === 'string' ? v : JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  if (url.startsWith(SOLANA_URL)) return json(await rpc(solana, JSON.parse(init.body)));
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
  body: ethers.toUtf8Bytes(JSON.stringify(await rpc(bsc, JSON.parse(ethers.toUtf8String(req.body ?? new Uint8Array()))))),
}));

let messageId = 100;
// On the class: Telegraf builds a fresh client for every update.
(Object.getPrototypeOf(Telegram.prototype) as any).callApi = async (method: string, payload: any) => {
  sent.push({ method, payload });
  if (method === 'getMe') return { id: 1, is_bot: true, username: 'test' };
  return /^(send|edit)/.test(method) ? { message_id: ++messageId, date: 1, chat: { id: ME, type: 'private' }, text: payload?.text ?? '' } : true;
};

const home = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'philips-test-'));
let bot: any;

/**
 * Load the bot in a scratch folder, with a throwaway wallet connected on both chains. It runs
 * LIVE: what a test has to catch is a transaction that would have gone out.
 */
export async function start(env: Record<string, string> = {}): Promise<void> {
  mkdirSync(join(dir, 'data'));
  process.chdir(dir);
  Object.assign(process.env, {
    PHILIPS_HARNESS: '1', TELEGRAM_BOT_TOKEN: '1:test', TELEGRAM_ALLOWED_USER_ID: String(ME), PRIVATE_KEY: '0x' + '11'.repeat(32),
    WALLET_SECRET: 'smoke-test-secret-smoke-test-secret', DRY_RUN: 'false', MAX_ETH_PER_TX: 'off', MAX_STABLE_PER_TX: 'off',
    BSC_RPC_URL: 'http://bsc.test', BSC_PRIVATE_RPC: '', SOLANA_ENABLED: 'true', SOLANA_RPC_URL: SOLANA_URL, JUP_API_KEY: '',
    GMGN_API_KEY: '', KRYSTAL_API_KEY: '',
    ...env,
  });
  const { d, x } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const { encodeBase58 } = await import('../../src/solana/addr.js');
  (await import('../../src/solana/walletStore.js')).connect(encodeBase58(Buffer.concat([d!, x!].map((s) => Buffer.from(s, 'base64url')))));
  ({ bot } = await import('../../src/core.js'));
  await import('../../src/index.js');
  bot.botInfo = { id: 1, is_bot: true, first_name: 't', username: 'test' };
}

const from = { id: ME, is_bot: false, first_name: 'o' };
const chat = { id: ME, type: 'private', first_name: 'o' };
let update = 1;

export type Reply = { texts: string[]; toasts: string[]; buttons: string[]; last: string };
/** Send one update and collect what came back. `buttons` are the callback data on the last card. */
async function send(u: any): Promise<Reply> {
  const n = sent.length;
  await bot.handleUpdate({ update_id: ++update, ...u });
  const out = sent.slice(n);
  const cards = out.filter((s) => /^(send|edit)/.test(s.method) && s.payload.text);
  const texts = cards.map((s) => String(s.payload.text).replace(/<[^>]+>/g, ''));
  return {
    texts,
    toasts: out.filter((s) => s.method === 'answerCallbackQuery' && s.payload.text).map((s) => s.payload.text),
    buttons: (cards.at(-1)?.payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data ?? b.url),
    last: texts.at(-1) ?? '',
  };
}
export const say = (text: string): Promise<Reply> =>
  send({
    message: {
      message_id: ++messageId, date: Math.floor(Date.now() / 1000), from, chat, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] } : {}),
    },
  });
export const tap = (data: string): Promise<Reply> =>
  send({ callback_query: { id: String(update), from, chat_instance: '1', data, message: { message_id: messageId, date: 1, chat, text: 'x' } } });

/** Clean up and leave. The bot holds timers open, so a passing test has to say it is done. */
export function done(line: string): never {
  process.chdir(home);
  rmSync(dir, { recursive: true, force: true });
  console.log(line);
  process.exit(0);
}
