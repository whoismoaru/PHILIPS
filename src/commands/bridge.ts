import { Markup } from 'telegraf';
import { config } from '../config.js';
import { bot, html } from '../core.js';
import * as msg from '../messages.js';
import { solBridgeChains, clearSolBridge } from './bridgeSol.js';

/**
 * /bridge -- pick a direction between BSC and Solana. Everything after the pick (asset,
 * amount, quote, execution) lives in bridgeSol.ts.
 *
 * The direction is chosen explicitly, with no default a stray tap could take: once sent, the
 * funds are on the other chain and only another bridge brings them back.
 */
export async function cmdBridge(ctx: any) {
  const chains = solBridgeChains();
  if (chains.length === 0) return ctx.reply(msg.msgBridgeUnavailable('solana'), html);
  if (!config.relay.apiKey) return ctx.reply(msg.msgBridgeUnavailable('key'), html);
  clearSolBridge(ctx.from.id);
  const rows = chains.map((c) => [
    Markup.button.callback(`${c.label} → Solana`, `brs:${c.key}:in`),
    Markup.button.callback(`Solana → ${c.label}`, `brs:${c.key}:out`),
  ]);
  rows.push([Markup.button.callback('⬅️ Back to Menu', 'positions_back')]);
  const listed = chains.flatMap((c) => [
    { from: c.label, to: 'Solana' },
    { from: 'Solana', to: c.label },
  ]);
  return ctx.reply(msg.msgBridgePick(listed), { ...html, ...Markup.inlineKeyboard(rows) });
}
bot.command('bridge', cmdBridge);

bot.action('br:back', async (ctx) => {
  await ctx.answerCbQuery();
  return cmdBridge(ctx);
});

// Buttons of the removed EVM-to-EVM bridge, still tappable in messages already sent.
bot.action(/^(?:br|bra|brpct):/, (ctx) => ctx.answerCbQuery('Chain unavailable.'));
