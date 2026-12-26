import { bot } from '../core.js';
import { RETIRED_CHAINS } from '../retiredChains.js';
import * as store from '../store.js';
import * as v4store from '../v4store.js';

/**
 * Buttons on messages sent before a chain was removed. Chat history keeps them tappable, and
 * two things must not happen on a tap: a chain key that no longer exists must not reach a
 * flow, and a position id must not be looked up on BSC -- ids are per chain, so BSC may have a
 * different position under the same number, and "already closed" would be untrue as well.
 *
 * Imported first in index.ts: Telegraf runs handlers in the order they are registered.
 */
const text = (label: string) => `${label} is no longer supported here. Manage it on the chain's own app.`;
const alert = { show_alert: true };

const KEYS = Object.keys(RETIRED_CHAINS).join('|');
bot.action(new RegExp(`^(?:x|chn|hubchn|buychain|snd|claim:v3|claim:v4):(${KEYS}):`), (ctx) =>
  ctx.answerCbQuery(text(RETIRED_CHAINS[ctx.match[1]].label), alert),
);
bot.action(new RegExp(`^buychain:(${KEYS})$`), (ctx) =>
  ctx.answerCbQuery(text(RETIRED_CHAINS[ctx.match[1]].label), alert),
);

bot.action(
  /^(?:pos_detail_|detail:|back:card:|stop:|close:|claim:|rm:|rmpct:|rmok:|posv4:|closev4:|closev4go:|(?:tp|sl):v[34]:)(\d+)(?::\d+)?$/,
  (ctx, next) => {
    const id = ctx.match[1];
    if (store.get(id) || v4store.getV4(id)) return next();
    const label = store.retiredLabel(id) ?? v4store.retiredLabelV4(id);
    return label ? ctx.answerCbQuery(text(label), alert) : next();
  },
);
