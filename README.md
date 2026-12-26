# PHILIPS

**A Telegram bot that opens single-sided liquidity positions for you, on BSC and Solana.**

You deposit one asset: BNB, SOL or USDT. The position sits below the
current price like a limit buy. While it waits it earns trading fees, and if the price
comes down to it, your deposit turns into the token. You were paid to wait for your
entry.

There is no dashboard and no browser wallet. Everything happens in a Telegram chat.


## Install

On a fresh Ubuntu server:

```bash
curl -fsSL https://raw.githubusercontent.com/whoismoaru/PHILIPS/main/philips.sh -o philips.sh && bash philips.sh
```

Pick **option 1**. The script installs Node, downloads the code, asks a few questions
and starts the bot as a system service. It never asks for your private key; you give
that to the bot later, inside Telegram.

Have these ready:

| What | Where |
|---|---|
| A bot token | [@BotFather](https://t.me/BotFather), send `/newbot` |
| Your Telegram user id | [@userinfobot](https://t.me/userinfobot) |
| A BSC RPC endpoint | A keyed provider such as Alchemy. Public endpoints rate-limit and then every read fails. |
| For Solana | A keyed Solana RPC (Helius, QuickNode, Triton) and a free Jupiter API key from [developers.jup.ag/portal](https://developers.jup.ag/portal) |

BSC also has public backup RPCs that take over when yours errors or stalls.

---

## First run

1. **Send `/start`.** The installer already sent you a test message, so a wrong token
   or user id shows up before this point. If the bot stays silent, run
   `journalctl -u philips-bot -n 50`. A 409 there means another copy of the bot is
   using the same token.
2. **Connect a wallet.** `/settings` → **Connect Wallet** for BSC, **Connect SOL Wallet**
   for Solana. Paste a private key or seed phrase. The bot deletes your message right
   away and stores the key encrypted on your server (`data/keystore.json`, scrypt + AES,
   file mode 600).
3. **Send `/portfolio`.** If your balances show up, the bot can read the chains.
4. **Paste a token's contract address** and try the flow. The bot starts in **DRY RUN**:
   it simulates everything and sends nothing.
5. **Go live.** Run `bash philips.sh` again and pick **option 6**. Start small.

---

## Chains

| Chain | Where it LPs | You deposit | On by default |
|---|---|---|---|
| BSC | PancakeSwap v3, Uniswap v3 + v4 | BNB, USDT | always |
| Solana | Meteora DLMM | SOL | when `SOLANA_ENABLED` and an RPC are set |

Solana can be switched on and off at any time: `/settings` → **Chains on/off**. While it is
off, its take profits wait.

**Solana** runs on its own code path rather than through the BSC one. It
LPs only in Meteora DLMM pools, and every close ends in native SOL.

**Coming from an older version?** Robinhood, Base, HyperEVM, Ink and Arc are no longer
supported. Close positions and move balances there with the old version *before* you update.
Old records in `data/` are kept as they are: closed trades still show in `/pnl`, but positions
on those chains are no longer listed, monitored or closable from the bot. The settings
`RPC_URL`, `CHAIN_ID`, `UNISWAP_V3_*`, `WETH_ADDRESS`, `BSC_ENABLED` and the other chains'
`*_ENABLED` and `*_RPC_URL` are ignored and can be deleted from `.env`.

---

## Looking at a token

Paste any contract address, BSC or Solana. The bot shows one card:

```
📊 TOKEN STATISTICS

$TRUMAN | Truman World (BSC)
├ Price: $0.001164
├ MCap: $1.16M
├ Liq: $79.2K
├ Vol 24h: $1.17M
└ Age: 4d 3h

💦 AVAILABLE POOLS :
1. $TRUMAN/$USDT (v4, fee 4.7%)
   └ Tvl: $10.3K | Vol: $5.1K | Bin: 9.86%
2. $TRUMAN/$USDT (v4, fee 5.2%)
   └ Tvl: $8.1K | Vol: $0 | Bin: 0.01%
```

Under it are buttons to **buy** (four fixed amounts and four percentages of your
balance), one button per pool to **open an LP** in it, and **Sell** or **Close LP** if
you already hold the token or have a position in it.

**Bin** is the price step between two usable ticks: the width of one rung in the pool.
Token stats come from GMGN, with GeckoTerminal as the fallback. Pools come from
GeckoTerminal. When a v4 pool's key is not known to any API, the bot reads it from the
pool's creation event on-chain.

### What gets a token blocked

Every pasted token is checked before its card appears. When one fails, the card says
**BLOCKED: HIGH RISK** and why, and every way to buy the token or open an LP with it is
off, including the buttons on older cards and limit entries. There is no override. Selling
it and closing a position you already have always stay possible.

**On BSC**, a token is blocked when:

- **a test sell fails.** The bot simulates buying a little and selling it back in the
  token's deepest pool. Nothing is signed or sent.
- **GMGN or GoPlus reports it as a honeypot.**
- **its buy or sell tax is above 10%.** Above 5% the card warns.
- **its deepest pool holds less than $2,000.**
- **it had more than 20 buys in 24 hours and not one sell.**

The test sell is strict: a token that refuses to be sold by a contract, or in the same
block it was bought in, is blocked too. It covers PancakeSwap v2 and v3 and Uniswap v3. A
token that trades only in v4 pools is left to GMGN and GoPlus. When no source can tell
whether a token can be sold again, the card warns and the buttons stay.

**On Solana**, the bot reads what the token lets its creator do. It is blocked when:

- **it cannot be sold now**: it is not transferable, its transfers are paused, or new
  holders start out frozen.
- **every transfer costs more than 10%.**
- **its creator can freeze your tokens, take them, or stop a transfer.** Issuers of
  stablecoins and tokenized stocks keep these powers too, so a token Jupiter lists as
  verified gets a warning instead of a block.

When the token cannot be read, nothing is bought until it can be.

---

## Opening a position

Tap a pool on the token card.

A [blocked token](#what-gets-a-token-blocked) stops here. For the full audit of a BSC token
(is the contract verified, how concentrated are the holders, how old is the pool), type
`/buy` followed by its address.

A v4 pool is checked once more, because anyone can create one, with any price and any hook. The
bot does not open a position in it when:

- it has no active liquidity, or it pays its liquidity providers no fees.
- its price is more than 20% below or 25% above the market.
- its hook could block a withdrawal, or keep part of a deposit or a withdrawal.

**Pick a range**: `-10%`, `-30%`, `-50%`, `-70%` or `-90%` below the current price. Every
position here is single-sided from the top: you deposit the base (BNB, SOL or
USDT), never the token, and it converts only as the price falls into your range.

**Pick an amount.** Tap one of four fixed amounts or four percentages, or type a number.
Percentages come from your usable balance, after the gas reserve is set aside.

**The amount is the last step, and it opens the position.** There is no extra confirm
screen. You get a POSITION OPENED card with the gas you paid and a link to the
transaction.

### Spot or bid-ask

`/settings` → **LP shape** decides how every deposit is laid out, on both BSC and Solana.

- **Spot**: one position across the whole range. Simple, and it earns the most fees.
- **Bid-ask**: a ladder of several positions with more money at the lower prices. It
  buys more of the token the further it drops, but earns less in fees. After the range,
  the bot asks how many legs you want. The choices come from **Ladder legs** in settings.

On BSC, all the legs open in one batched transaction. On Solana each leg is its own
DLMM position and opens in its own transaction.

### Solana notes

- **Rent.** Opening a DLMM position locks about 0.057 SOL of rent, which you get back
  when you close. Sometimes a range is the first to use part of a pool, and Meteora
  charges extra rent to set that part up. That extra part is **not** refunded. The bot
  quotes the cost before sending, and it refuses to open anything where less than 90%
  of the cost comes back.
- **Wide ranges.** One DLMM position holds at most 69 bins. With bid-ask, a range that
  needs more bins is split across legs, so `-90%` still works.
- **The range is shown as market cap**, the same way as on BSC.

---

## Closing a position

`/positions` lists everything that is open, on both chains:

```
📊 POSITIONS

🟢 $VYNEX/USDT | #1234568 (V4)
├ Chain: BSC
├ Strategy: USDT Single Side (buy the dip)
├ Invested: $199.08 USDT
├ Total Fees: +$6,70
├ PnL: +3.1% / $7
├ Range: $1.68M ⇄ $165.5K / now $1.70M
└ Status: Active (in range), 25m
```

Tap one for detail and a **Close Position** button. Closing runs straight away:
withdraw the liquidity, collect the fees, swap the token back, and send you a POSITION
CLOSED card plus a PnL picture.

- **BSC** positions cash out into what you deposited (BNB or USDT).
- **Solana** positions always cash out into native SOL.
- **A ladder closes as one**: every leg, one swap, one card, one PnL. When a leg fails to close on
  Solana, the others are sold and booked all the same. The card says what is still open and has a
  button that closes it.
- **A sale that would push the token's price down by more than 10% waits.** The position
  still closes, and the tokens stay in your wallet. The card says so and has a button that sells
  them anyway. The bot looks again every 30 minutes and sells them once the drop is within the
  limit. The PnL picture comes when they are sold.
- **A v4 token that refuses to be transferred** cannot be paid out by its pool, so the position
  can only be closed without it. The bot asks you first, unless that side is worth about $1 or less.
- **If the swap back fails**, the tokens stay in your wallet, the card has a button to try again, and
  the bot tries by itself: every minute on Solana for the first 15 minutes, and every 6 hours after
  that and on BSC. What it brings in is added to that position's PnL.

`/stop` shows every open position with its own close button, and **Close All** in
`/positions` closes them all, BSC and Solana.

![Closed position card](assets/pnl-closed.jpg)

To use your own artwork behind the PnL card, send the bot a photo from `/settings` →
**PnL bg**. The text is drawn in Liberation Sans and DejaVu Mono. On a server with no
fonts installed you get the picture and no text, so install them with
`apt install fonts-liberation fonts-dejavu-core fonts-dejavu-mono` (the installer does
this for you).

---

## Limit orders

So you don't have to watch the chart. Both are based on **market cap**.

- **Limit entry.** Walk through the LP flow as usual, and at the amount step tap
  **⏰ Limit Entry** instead of an amount. Type the target market cap and the amount,
  for example `500K 100`. The bot places the position on-chain right away, with the pool
  and legs you picked, and with the range starting at the target and reaching down by
  the range you picked. It is a range order: it buys only from the target down, so a
  fast dump cannot drag it lower. It shows in `/positions` and earns fees once the price
  gets there.
- **Take profit.** Open a position from `/positions` and tap **🎯 Take Profit**. Type
  the market cap to close at, for example `2M`. When it gets there, the bot closes the
  position exactly as the Close button would.

`/limits` lists your open take-profit orders and lets you cancel them.

How it works, and what that means for you:

- A limit entry spends the deposit now: it sits in the pool until the price comes down.
  To cancel, close the position. The deposit comes back, and on Solana so does the
  position rent (a new bin array's rent does not, and the usual 90%-refundable rule
  applies).
- If the price is already below the target by the time the position lands, the range
  starts at the price instead. Its bottom still sits at the target minus your range.
- Take profit is watched by the bot, every few seconds. Nothing is placed on-chain: if
  the bot is stopped, it does not fire. A move that starts and ends between two checks
  can be missed.
- When a take profit fires, the bot replays the same taps you would make, so every
  normal check still applies. It fills at the price of that moment, not at your target.
- A take profit runs once. If it fails, the bot tells you why and removes it. If your
  Solana positions cannot be read when it is due, nothing has run yet: the bot says so,
  keeps the order, and tries again until they can be read.
- Take profit only runs in LIVE mode.

---

## Commands

| Command | What it does |
|---|---|
| `/start` | The main menu |
| `/portfolio` | Total equity, what is in LP, and your balances on both chains |
| `/positions` | Open positions on both chains; tap one to see it, close it, or set a take profit |
| `/limits` | Your take-profit orders |
| `/pnl` | Pick a chain and a period; the recap comes back as a picture |
| paste an address | The token card: buy, sell, or open an LP |
| `/swap` | Sell anything in your wallets, BSC or Solana, sorted by value |
| `/bridge` | Move funds between BSC and Solana |
| `/withdraw` | Send funds to another address. Paste a `0x…` or a Solana address |
| `/claim_fees` | Collect fees and keep the position running |
| `/gas` | What a swap, an LP and a withdrawal cost right now on each chain, in USD and Rupiah |
| `/alerts` | Choose which notifications you get |
| `/settings` | Presets, LP shape, chains, wallets |
| `/help` | A short guide |

`/stop`, `/buy`, `/unwrap` and `/add_lp` still work when you type them, but they are
kept off the menu: each one starts somewhere else now. `/sell`, `/send` and `/status`
are old names for `/swap`, `/withdraw` and `/portfolio`.

**Nothing asks twice.** Buying, selling, bridging, withdrawing and opening an LP all run
the moment you pick the amount, and closing runs on the tap. The checks still happen
first: balance, gas reserve, price impact and slippage.

**One tap, one transaction.** A double tap runs once, and a Cancel tapped while a quote is
still being read stops the order. The quick-buy buttons stay on the token card, so there the
same button counts as a double tap for three seconds after a buy, and buys again after that.

**Only the newest card is live.** The buttons of a buy, a swap, an LP, a bridge or a
withdrawal work while theirs is the one you opened last. Paste another address or start
something else, and the older card answers "Expired" and does nothing. Closing a position
always works, from any card.

**A failed swap is checked before it is tried again.** On BSC the bot has several routes, and
it moves on to the next one only once the chain shows that the last one spent nothing. On Solana
it says that trying again is safe only once no block can take the transaction any more. When it
cannot tell, it stops and says that the transaction may still land.

**A restart finishes what is running.** Stopping the bot waits for a transaction that is on its
way, up to 90 seconds. If something was cut off all the same, the bot tells you when it is back. It
does not start a limit entry again after that, and still runs a take profit. What you send while the
bot is away is dropped, so a tap never runs late.

---

## Settings

`/settings` has two sections, one per chain family, plus a few shared options.

**EVM Settings**
- **Buy, Swap and Add LP presets.** Each has four amounts and four percentages. Native
  presets are in BNB. Stablecoin presets are in dollars and are used when a pool or
  purchase is paid in USDT.
- **LP shape** and **Ladder legs**.
- **Close LP %**: the buttons for a partial close.

**SOL Settings**
- **Buy, Swap and Add LP presets**, in SOL.
- **Range -%**: the range buttons for a Solana LP.
- **LP shape** and **Ladder legs**, the same settings as on EVM.

**Shared**: **Bridge %**, **Withdraw %**, **Chains on/off**, **PnL bg**, and
connecting or disconnecting each wallet.

A preset is edited in one line, amounts first:

```
0.01 0.05 0.1 0.5 & 10% 25% 50% 100%
```

Everything is saved in `data/` and survives restarts.

---

## Limits the bot enforces

These are fixed in the code, on both chains:

| Rule | Value |
|---|---|
| Price impact, buying | 3% max |
| Price impact, selling | 10% max |
| Swap slippage on BSC | 10% max |
| Swap slippage on Solana | 3%, and up to 10% when closing a position |
| Bridge price impact | 3% max |
| Gas | each chain's official "high" rate, no ceiling, so transactions land. On BSC with 200,000 gas to spare: what is not used is not paid |
| Solana priority fee | the official RPC's "high" rate for that account |

On BSC, price impact is measured against a trade one tenth the size, so the pool's own fee is not
counted as impact. On Solana it is what Jupiter says it is.

The most one buy or one LP may spend is yours to set, in `.env`: `MAX_ETH_PER_TX` in BNB,
`MAX_STABLE_PER_TX` in USDT and `MAX_SOL_PER_TX` in SOL. `off` removes the limit. Selling,
closing, bridging and withdrawing have none.

---

## Bridging

`/bridge` moves funds between BSC and Solana through Relay, in both directions. You choose
the asset to send (BNB or USDT, or SOL), and when sending from Solana, whether to receive
BNB or USDT.

Relay answers only with an API key. Create one at [dashboard.relay.link](https://dashboard.relay.link)
(Apps, Create an App), add it to `.env` as `RELAY_API_KEY`, and restart the bot. Without it
`/bridge` says what is missing, and swaps on BSC use their other routes.

The result card shows what arrives, the bridge fee, the gas, and buttons to the
explorer and the bridge's tracker. It says **BRIDGE SENT** as soon as the funds have left, and
turns into **BRIDGE FILLED** when Relay confirms that they have landed. If that has not happened
after a minute and a half it stays as it is: follow it in the tracker, and do not send it again.

---

## Before you fund it

This bot holds hot wallet keys and signs transactions by itself. Treat it like a hot
wallet, not a vault.

- **One owner.** Your Telegram user id is the only access control. Whoever controls that
  Telegram account controls the wallets.
- **It signs unattended.** A background loop sells tokens a close could not sell and unwraps
  stray wrapped native once a minute.
- **There is no stop-loss.** Alerts tell you when a position moves. They don't act.
  Take profit is the only automatic close.
- **Take profit acts on its own.** When its target is crossed, the bot closes the
  position without asking.
- **Gas has no ceiling.** The bot pays whatever each chain's official "high" rate is at
  that moment. During a spike that can be expensive.
- **Your keystore is only as strong as `WALLET_SECRET`.** The installer generates a
  random one. Anyone who can read your disk and your `.env` can open the wallets.

What the bot does to protect you:

- **Approvals are for the exact amount**, never unlimited.
- **Swaps have a floor.** The minimum output comes from a quote and is never zero.
- **Closes have a price band.** A withdrawal reverts rather than fill after someone moves
  the pool against it (3% band). A v4 close is not sent at all while its price cannot be read.
- **Closing sells only what the position returned.** Tokens you already held are left alone.
  On BSC the amount is written down before the sale, and whatever does not sell is retried
  up to that amount. Tokens you buy later are not touched.
- **On BSC, transactions go through a private relay**, so they never sit in the public
  mempool waiting to be sandwiched.
- **Every BSC transaction is simulated first.** If the simulation fails, nothing is sent.
- **A Solana transaction is sent to your RPC and the official one**, and re-sent every
  2 seconds until the chain says what became of it. It is signed once, so it can land only once.
- **A Solana position is dropped only once the chain says it is gone.** When your RPC fails
  or lags behind, the cards say that positions can be missing, and the deposit, the ladder,
  auto-flip and take profit are all kept.

---

## Your data

Everything lives in `data/`, which is never committed.

- **Back these up**: `keystore.json`, `keystore-sol.json` (your encrypted keys),
  `positions.json`, `v4positions.json`, `solpositions.json`, `journal.jsonl`,
  `leftovers.json` (tokens from closed positions still to be sold)
- **Settings**: `pctpresets.json`, `lpshape.json`, `chains-off.json`, `alerts.json`,
  `pnl-bg.jpg`
- **Safe to delete**: `poolkeys.json`, `pctpending.json`, `running.json`, and `sweep.json`, which
  is no longer used

`journal.jsonl` and the positions files are the only record of what you paid for each
position. Lose them and PnL is lost with them.

---

## Running it yourself

```bash
git clone https://github.com/whoismoaru/PHILIPS.git philips && cd philips
npm ci
cp .env.example .env      # every setting is explained inside
npm start
```

Needs Node 20 or newer.

**Checks that never send a transaction:**

```bash
npm run check                                        # typecheck
for f in scripts/smoke-*.ts; do npx tsx "$f"; done   # the smoke tests
```

The smoke scripts cover the parts where a mistake costs money: slippage, approval
amounts, withdrawal floors, sell routing and PnL accounting. Some are pure maths; the
rest read live chains but never sign.

Set `PHILIPS_HARNESS=1` to load every handler without connecting to Telegram or starting
the background loops. That lets a script drive the bot through `bot.handleUpdate` with
a fake Telegram API.

---

## When something breaks

| Symptom | What to do |
|---|---|
| The bot doesn't reply | `sudo journalctl -u philips-bot -n 50`. Usually a wrong user id |
| "Missing X in your .env file" | That setting is empty. `bash philips.sh` → option 3 |
| Every read fails at once | Your RPC is rate-limiting you. Use a keyed endpoint |
| "Insufficient funds" | Not enough native coin left for gas. Try `/unwrap` |
| A Solana swap or LP is slow | Your Solana RPC is rate-limiting (HTTP 429). A paid plan fixes it |
| "Solana could not be read in full" | Your Solana RPC failed or is behind. Nothing is lost: look again in a moment |
| A position won't close | Check `journalctl`. The bot holds tokens rather than dump them at any price |
| A close kept the tokens | Selling them would move the price too much. Tap **Sell Anyway** on the card, or let the bot try again |

---

## Not supported

Several users on one bot, signing without holding the key, stop-loss orders.

---

MIT licensed. Run your own copy.
