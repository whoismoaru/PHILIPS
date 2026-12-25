import { Telegram, TelegramError } from 'telegraf';
import { bot, registerFlowReset } from './core.js';

/**
 * Which buttons still work, and for what.
 *
 * A wizard's buttons say "50%" or "pool 2". What that is 50% of sits in memory, one answer per
 * user, while Telegram keeps every card it ever got tappable. So a tap on an old card used to act
 * on whatever token was opened last. Now a button works only on a card that still shows it, and
 * only while the flow that card was drawn for is the open one.
 *
 * What a card was drawn for is read off the messages as they go out, in the one place they all pass
 * through: no card has to say it, and a new one cannot forget to.
 *
 * Imported second in index.ts, right after the retired buttons: the check has to run before the
 * buttons it guards.
 */
type Binding = {
  buttons: RegExp;
  /** The answer to a tap on a card whose flow is no longer the open one. */
  expired?: string;
  /** The flow these buttons act on, when they need one. Which object it is, is what counts. */
  flowOf?: (uid: number) => object | undefined;
};
const bindings: Binding[] = [];

/** Tie buttons to the card they are on. Without a `flowOf` they only stop working once the card no longer shows them. */
export function bindButtons(buttons: RegExp, expired?: string, flowOf?: Binding['flowOf']): void {
  bindings.push({ buttons, expired, flowOf });
}

/** What a message shows right now: its buttons, and the flow each kind of them was drawn for. */
type Card = { drawn: number; buttons: Set<string>; flows: Map<Binding, object | undefined> };
const cards = new Map<number, Card>();
const CARDS_MAX = 500;
let draws = 0;

const proto = Telegram.prototype as any;
const callApi = proto.callApi;
proto.callApi = async function (method: string, payload: any, ...rest: unknown[]) {
  if (!/^(send|edit)/.test(method) || payload?.chat_id === undefined) return callApi.call(this, method, payload, ...rest);
  // Read now, not when Telegram answers: the flow open at this moment is the one being drawn.
  const data: string[] = (payload.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data).filter(Boolean);
  const card: Card = { drawn: ++draws, buttons: new Set(data), flows: new Map() };
  for (const b of bindings) if (b.flowOf && data.some((d) => b.buttons.test(d))) card.flows.set(b, b.flowOf(Number(payload.chat_id)));
  const edited: number | undefined = payload.message_id;
  const remember = (id: number | undefined): void => {
    if (id === undefined || (cards.get(id)?.drawn ?? 0) > card.drawn) return;
    cards.delete(id);
    cards.set(id, card);
    if (cards.size > CARDS_MAX) cards.delete(cards.keys().next().value!);
  };
  try {
    const r = await callApi.call(this, method, payload, ...rest);
    remember(edited ?? r?.message_id);
    return r;
  } catch (e) {
    if (/message is not modified/.test(String((e as Error)?.message))) remember(edited);
    // Telegram refused it, so the message is as it was. Any other failure leaves open what is on screen.
    else if (edited !== undefined && !(e instanceof TelegramError && e.code < 500)) cards.delete(edited);
    throw e;
  }
};

bot.use((ctx: any, next) => {
  const q = ctx.callbackQuery;
  const b = q?.data && bindings.find((x) => x.buttons.test(q.data));
  // A limit order taps from no card: it goes through the steps by itself (replay, in index.ts).
  if (!b || q.id.startsWith('lim-')) return next();
  const card = cards.get(q.message?.message_id);
  const refuse = (text: string) => ctx.answerCbQuery(text).catch(() => {});
  // The first tap already changed the card, and this one was on its way.
  if (card && !card.buttons.has(q.data)) return refuse('Already done: this card has moved on.');
  if (b.flowOf) {
    const open = b.flowOf(ctx.from.id);
    if (!open || card?.flows.get(b) !== open) return refuse(b.expired!);
  }
  return next();
});

const closers: Array<(uid: number) => void> = [];
/** Something that waits for a typed answer and must stop waiting when a flow opens. */
export function endWhenFlowOpens(end: (uid: number) => void): void {
  closers.push(end);
}

/**
 * The open flow of each user for one kind of wizard, and the buttons that drive it.
 *
 * Opening one ends the others. A typed amount goes to the first flow that is waiting for one, so a
 * wizard left half done would take the amount meant for the card opened after it.
 */
export class FlowMap<F extends object> extends Map<number, F> {
  constructor(buttons: RegExp, expired: string) {
    super();
    bindButtons(buttons, expired, (uid) => this.get(uid));
    registerFlowReset((uid) => void this.delete(uid));
    endWhenFlowOpens((uid) => void this.delete(uid));
  }

  set(uid: number, flow: F): this {
    if (this.get(uid) !== flow) for (const end of closers) end(uid);
    return super.set(uid, flow);
  }

  /**
   * Use a flow up, in the moment before its money moves. False when it is not the open one any
   * more: another tap got here first, or Cancel did.
   */
  spend(uid: number, flow: F): boolean {
    return this.get(uid) === flow && this.delete(uid);
  }
}

/**
 * How soon after a buy the same button counts as the same tap.
 *
 * Taps are handled one at a time, so the second half of a double tap waits until the first buy is
 * done and then starts at once, sooner than anyone could have read the result and tapped again.
 */
const DOUBLE_TAP_MS = 3_000;
const justTapped = new Set<string>();

/** Run a button that stays on its card for the next buy, once per tap. */
export async function oncePerTap(ctx: any, run: () => Promise<unknown>): Promise<unknown> {
  const q = ctx.callbackQuery;
  const button = `${q.message?.message_id}:${q.data}`;
  if (justTapped.has(button)) return ctx.answerCbQuery('Taken as a double tap, so this one bought nothing. Tap again to buy more.');
  justTapped.add(button);
  try {
    return await run();
  } finally {
    setTimeout(() => justTapped.delete(button), DOUBLE_TAP_MS).unref();
  }
}
