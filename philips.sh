#!/bin/bash

clear
HEADER_WIDTH=52
TITLE="PHILIPS"
SUB="Single-Sided LP Bot by @moaru"

printf '=%.0s' $(seq 1 $HEADER_WIDTH); echo
printf "%*s%s\n" $(( (HEADER_WIDTH - ${#TITLE}) / 2 )) "" "$TITLE"
printf "%*s%s\n" $(( (HEADER_WIDTH - ${#SUB}) / 2 )) "" "$SUB"
printf '=%.0s' $(seq 1 $HEADER_WIDTH); echo
echo

set -e

APP_DIR="${APP_DIR:-$HOME/philips}"
REPO="https://github.com/whoismoaru/PHILIPS.git"
SERVICE="${SERVICE:-philips-bot}"

ok()   { echo -e "[✓] $*"; }
info() { echo -e "[+] $*"; }
warn() { echo -e "[!] $*"; }

ask() { # ask "Question" "default" -> the answer lands in $REPLY_VAL
  local q="$1" def="$2" a
  if [ -n "$def" ]; then read -rp "    $q [$def]: " a; else read -rp "    $q: " a; fi
  REPLY_VAL="${a:-$def}"
}

# ── 1. Node.js ──────────────────────────────────────────────────────
function install_node() {
  if command -v node >/dev/null 2>&1; then
    local v; v="$(node -v | sed 's/v//;s/\..*//')"
    if [ "$v" -ge 20 ]; then
      # Ubuntu's own nodejs package ships WITHOUT npm, and npm ci is the next step.
      if ! command -v npm >/dev/null 2>&1; then
        info "Node $(node -v) is here but npm is not, installing npm..."
        sudo apt-get install -y npm
        command -v npm >/dev/null 2>&1 || { warn "npm could not be installed. Run: sudo apt install npm"; return 1; }
      fi
      ok "Node $(node -v) is already here, skipping."; return
    fi
    warn "Node $(node -v) is too old; PHILIPS needs 20 or newer."
  fi
  info "Installing Node.js 20..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
  command -v npm >/dev/null 2>&1 || { warn "npm is missing after the Node install. Run: sudo apt install npm"; return 1; }
  ok "Node $(node -v) installed."
}

# git and curl are NOT on a minimal Ubuntu image, and the first thing that needs them is
# a clone that would otherwise die with "command not found" halfway through the install.
# The FONTS matter just as much and fail far more quietly: the PnL card draws its text in
# Liberation Sans and DejaVu Mono, and a server with no fonts installed renders the card
# with the artwork and NO TEXT AT ALL -- no error anywhere, because a missing font is
# caught and ignored so that a close never fails over decoration.
FONT_PKGS=(fonts-liberation fonts-dejavu-core fonts-dejavu-mono)
FONT_PROBE=/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf

function install_tools() {
  local missing=()
  for t in git curl; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
  [ -f "$FONT_PROBE" ] || missing+=("${FONT_PKGS[@]}")
  [ ${#missing[@]} -eq 0 ] && return 0
  info "Installing ${missing[*]}..."
  sudo apt-get update -qq && sudo apt-get install -y "${missing[@]}"
  for t in git curl; do
    command -v "$t" >/dev/null 2>&1 || { warn "$t could not be installed. Install it by hand, then run this again."; return 1; }
  done
  # Missing fonts do not stop the install -- the bot works, only its cards come out bare.
  [ -f "$FONT_PROBE" ] || warn "The card fonts are still missing; PnL cards will render without text."
  ok "${missing[*]} installed."
}

# -- 2. Fetch the code ----------------------------------------------
function clone_repo() {
  if [ -d "$APP_DIR/.git" ]; then
    info "The repo is already at $APP_DIR, pulling the latest version..."
    git -C "$APP_DIR" pull --ff-only || warn "pull skipped: there are local changes."
  else
    info "Downloading PHILIPS into $APP_DIR..."
    git clone "$REPO" "$APP_DIR" || { warn "Download failed. Check the network, then run this again."; return 1; }
  fi
  info "Installing dependencies (this takes a minute or two)..."
  # Checked by hand: the menu calls this under `|| true`, which turns set -e off, so a failed
  # npm ci used to fall through to "Code ready." and a service whose tsx did not exist.
  if ! ( cd "$APP_DIR" && npm ci --include=dev ); then  # tsx is a devDependency and the service needs it
    warn "npm install failed (see the error above). Low RAM? Add swap, then run this again."
    return 1
  fi
  [ -x "$APP_DIR/node_modules/.bin/tsx" ] || { warn "tsx is missing after install. Run this again."; return 1; }
  ok "Code ready."
}


# -- Telegram check -----------------------------------------------------------
# The two commonest installs that "work" but stay silent: a token that is fine but
# already being polled by ANOTHER instance, and an allowed-id that is not the id of
# the person typing. Neither shows up in the log as an error, so both are checked
# here, against Telegram itself, before the user is told the install succeeded.
# grep/sed only: jq is not on a fresh Ubuntu. curl runs WITHOUT -f on purpose: Telegram
# puts the reason (and the 409) in the body of a 4xx, which -f would throw away.
function tg_field() { sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p" <<<"$1" | head -1; }

function check_token() { # $1 = token -> prints @username
  local r; r="$(curl -sS --max-time 15 "https://api.telegram.org/bot$1/getMe" 2>/dev/null)"
  if [[ "$r" != *'"ok":true'* ]]; then
    warn "Telegram rejected that token$( [ -n "$r" ] && echo ": $(tg_field "$r" description)" )."
    warn "Open @BotFather -> /mybots -> your bot -> API Token, and copy the whole line."
    return 1
  fi
  ok "Token belongs to @$(tg_field "$r" username)."
}

function check_delivery() { # $1 = token, $2 = id, $3 = text
  local r; r="$(curl -sS --max-time 15 -X POST "https://api.telegram.org/bot$1/sendMessage" \
      --data-urlencode "chat_id=$2" --data-urlencode "text=$3" 2>/dev/null)"
  if [[ "$r" == *'"ok":true'* ]]; then ok "Test message delivered to id $2. Check Telegram."; return 0; fi
  local d; d="$(tg_field "$r" description)"
  warn "Telegram would not deliver to id $2${d:+: $d}"
  case "$d" in
    *"chat not found"*) warn "Either the id is wrong, or you have never messaged the bot. Open the bot, send /start, then run this again." ;;
    *"blocked"*)        warn "You blocked this bot. Unblock it in Telegram, then run this again." ;;
    *)                  warn "Check TELEGRAM_ALLOWED_USER_ID: it is YOUR numeric id from @userinfobot, not the bot's." ;;
  esac
  return 1
}

# A webhook and long polling are mutually exclusive: with a webhook set, the bot polls
# forever and receives NOTHING. Deterministic, unlike racing getUpdates for a 409.
function check_webhook() { # $1 = token
  local r u; r="$(curl -sS --max-time 15 "https://api.telegram.org/bot$1/getWebhookInfo" 2>/dev/null)"
  u="$(tg_field "$r" url)"
  [ -z "$u" ] && return 0
  warn "A webhook is set on this token ($u), so long polling receives nothing."
  ask "Remove the webhook now? (Y/n)" "Y"
  [[ "$REPLY_VAL" =~ ^[Nn]$ ]] && return 0
  curl -sS --max-time 15 "https://api.telegram.org/bot$1/deleteWebhook" >/dev/null 2>&1
  ok "Webhook removed."
}

# One token can only be POLLED by one process. The loser gets a 409 and sees nothing,
# which looks exactly like a broken bot. The bot logs that 409 itself, so the journal is
# the honest place to read it -- racing getUpdates here would steal a poll from a healthy
# instance and still answer at random.
function warn_if_conflicting() {
  sudo journalctl -u "$SERVICE" --since "-2 min" --no-pager 2>/dev/null | grep -qiE "409|terminated by other getUpdates" || return 0
  warn "The log shows a 409: this token is ALREADY being polled by another instance."
  warn "Two bots cannot share one token. Stop the other one, or create a second bot"
  warn "with @BotFather and put its token in .env (option 3)."
}

# eth_chainId must answer 0x38 (56). An endpoint for another network answers every call
# politely and wrongly, so the bot would start and then find nothing.
function check_bsc_rpc() { # $1 = rpc
  local id
  id="$(curl -sS --max-time 20 -X POST "$1" -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null \
      | sed -n 's/.*"result": *"\(0x[0-9a-fA-F]*\)".*/\1/p')"
  case "$id" in
    0x38) ok "That RPC answers as BSC." ;;
    "")   warn "That RPC did not answer eth_chainId. Check the URL and the key in it."; return 1 ;;
    *)    warn "That RPC is for chain $((id)), not BSC (56)."; return 1 ;;
  esac
}

# -- 3. Configuration -----------------------------------------------
function setup_env() {
  local f="$APP_DIR/.env"
  if [ -f "$f" ]; then
    ask ".env already exists. Overwrite it? (y/N)" "N"
    [[ "$REPLY_VAL" =~ ^[Yy]$ ]] || { ok "Keeping the existing .env."; return; }
    cp "$f" "$f.bak-$(date +%s)"
    info "A backup of the old one was saved."
  fi

  echo
  echo "  --- Telegram ---"
  echo "  The token comes from @BotFather, your numeric id from @userinfobot."
  ask "TELEGRAM_BOT_TOKEN" ""; local TOKEN="$REPLY_VAL"
  [ -n "$TOKEN" ] || { warn "The token cannot be empty."; return 1; }
  ask "TELEGRAM_ALLOWED_USER_ID" ""; local UID_TG="$REPLY_VAL"
  [ -n "$UID_TG" ] || { warn "The Telegram id cannot be empty."; return 1; }
  [[ "$UID_TG" =~ ^[0-9]+$ ]] || { warn "The Telegram id is digits only (get it from @userinfobot)."; return 1; }
  # Checked against Telegram NOW, not after a service has been built on top of it.
  check_token "$TOKEN" || return 1
  check_webhook "$TOKEN"
  check_delivery "$TOKEN" "$UID_TG" "PHILIPS: token and id confirmed. Setup continues." || return 1

  echo
  echo "  --- BSC ---"
  echo "  Use your own keyed RPC; public ones get rate limited."
  ask "BSC_RPC_URL (Enter = the public dataseed)" ""; local BSC_RPC="$REPLY_VAL"
  # Checked here, where it is still one question, instead of in the journal after the
  # install reports success. A wrong network is refused: every read on it would fail.
  if [ -n "$BSC_RPC" ]; then
    [[ "$BSC_RPC" =~ ^https?:// ]] || { warn "BSC_RPC_URL must start with http:// or https://"; return 1; }
    check_bsc_rpc "$BSC_RPC" || return 1
  fi

  echo
  echo "  --- Solana (optional) ---"
  echo "  Meteora DLMM on Solana needs a keyed Solana RPC (Helius, QuickNode, Triton)."
  ask "Enable Solana? (y/N)" "N"; local SOL="false" SOL_RPC="" JUP="" RELAY=""
  if [[ "$REPLY_VAL" =~ ^[Yy]$ ]]; then
    ask "SOLANA_RPC_URL" ""; SOL_RPC="$REPLY_VAL"
    if [[ "$SOL_RPC" =~ ^https?:// ]]; then
      SOL="true"
      echo "  A free Jupiter key (developers.jup.ag/portal) keeps swaps off the shared rate limit."
      ask "JUP_API_KEY (Enter = none)" ""; JUP="$REPLY_VAL"
      echo "  /bridge to and from BSC needs a Relay key (dashboard.relay.link, Apps, Create an App)."
      ask "RELAY_API_KEY (Enter = none)" ""; RELAY="$REPLY_VAL"
    else
      warn "No valid Solana RPC given, so Solana stays off."
    fi
  fi

  echo
  echo "  --- Safety limits ---"
  echo "  The most one buy or LP may spend. 'off' removes the cap. Selling has none."
  ask "Max native per tx (BNB)" "0.05"; local MAXETH="$REPLY_VAL"
  ask "Max stablecoin per tx (USD)"      "250";  local MAXSTABLE="$REPLY_VAL"
  local MAXSOL=1
  if [ "$SOL" = "true" ]; then ask "Max SOL per tx" "1"; MAXSOL="$REPLY_VAL"; fi

  local SECRET="" SECRET_NOTE="A WALLET_SECRET was generated for you."
  for old in "$f" "$f".bak-*; do
    [ -f "$old" ] || continue
    SECRET="$(grep -m1 '^WALLET_SECRET=' "$old" 2>/dev/null | cut -d= -f2-)"
    [ -n "$SECRET" ] && break
  done
  if [ -n "$SECRET" ]; then
    SECRET_NOTE="The previous WALLET_SECRET was kept, so the keystore still opens."
  else
    SECRET="$(head -c 32 /dev/urandom | base64 | tr -d '\n=/+' | head -c 40)"
  fi

  # API keys the questions above do not ask for survive a re-run of this step.
  local old_env=""; for old in "$f" "$f".bak-*; do [ -f "$old" ] && { old_env="$old"; break; }; done
  # Always succeeds: under set -e a failed lookup on a FRESH install (no old .env) would
  # end the installer on the spot, silently.
  keep() { [ -n "$old_env" ] && grep -m1 "^$1=" "$old_env" 2>/dev/null | cut -d= -f2-; return 0; }
  [ -z "$JUP" ] && JUP="$(keep JUP_API_KEY)"
  [ -z "$RELAY" ] && RELAY="$(keep RELAY_API_KEY)"
  # Read BEFORE the heredoc: its redirect truncates $f, which may be the file read from.
  local GMGN_K KRYSTAL_K; GMGN_K="$(keep GMGN_API_KEY)"; KRYSTAL_K="$(keep KRYSTAL_API_KEY)"

  umask 077
  cat > "$f" <<EOF
TELEGRAM_BOT_TOKEN=$TOKEN
TELEGRAM_ALLOWED_USER_ID=$UID_TG

WALLET_SECRET=$SECRET

BSC_RPC_URL=$BSC_RPC

MAX_ETH_PER_TX=$MAXETH
MAX_STABLE_PER_TX=$MAXSTABLE
MAX_SOL_PER_TX=$MAXSOL

SOLANA_ENABLED=$SOL
SOLANA_RPC_URL=$SOL_RPC
JUP_API_KEY=$JUP
RELAY_API_KEY=$RELAY

# Keep this true until you have checked /status and /positions.
DRY_RUN=true

GMGN_API_KEY=$GMGN_K
KRYSTAL_API_KEY=$KRYSTAL_K
EOF
  chmod 600 "$f"
  ok ".env written with mode 600. $SECRET_NOTE"
  warn "DRY_RUN=true: the bot simulates and sends no transactions yet."
}

# ── 4. systemd ──────────────────────────────────────────────────────
# Ask systemd, not the filesystem. Reading /etc/systemd/system/<name>.service by hand
# reported "does not exist" for three different situations -- the unit living somewhere
# else (/lib, /usr/lib, a drop-in), a grep built without PCRE, and the file genuinely
# missing -- and the caller then told the user to reinstall a bot that was running fine.
function service_dir() {
  systemctl show -p WorkingDirectory --value "$1" 2>/dev/null | head -1
}

# Whether the unit exists at all, which is a different question from where it points.
function service_exists() {
  [ -n "$(systemctl show -p FragmentPath --value "$1" 2>/dev/null)" ]
}

function ensure_free_service() {
  service_exists "$SERVICE" || return 0
  local existing; existing="$(service_dir "$SERVICE")"
  [ -z "$existing" ] && return 0
  [ "$existing" = "$APP_DIR" ] && return 0

  echo
  warn "Service '$SERVICE' is ALREADY used by another installation:"
  warn "  installed folder : $existing"
  warn "  current folder   : $APP_DIR"
  warn "Overwriting it stops that bot, and its position monitoring with it."
  echo
  echo "    1) Use a different service name (safe, both run side by side)"
  echo "    2) Cancel"
  ask "Choose" "1"
  [ "$REPLY_VAL" = "1" ] || { warn "Cancelled. The existing installation was left alone."; return 1; }

  local suggest; suggest="philips-bot-$(basename "$APP_DIR")"
  ask "New service name" "$suggest"
  SERVICE="$REPLY_VAL"
  ! service_exists "$SERVICE" || { warn "The name '$SERVICE' is taken as well. Try another."; return 1; }
  ok "Using service '$SERVICE'."
}

# The bot itself, not the tsx launcher: on a stop that one kills a bot which is busy for a moment.
RUN="/usr/bin/env node --import tsx src/index.ts"
# How long a stop may take. The bot finishes a transaction that is running first, in 90 seconds at most.
STOP_SEC=100

function setup_service() {
  ensure_free_service || return 1
  info "Creating the systemd service '$SERVICE'..."
  sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null <<EOF
[Unit]
Description=PHILIPS LP Bot
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$USER
WorkingDirectory=$APP_DIR
ExecStart=$RUN
Restart=always
RestartSec=10
TimeoutStopSec=$STOP_SEC
# 78 means a configuration error: a bad .env or an invalid token. Retrying every 10
# seconds would only flood the log, so stop and wait for a human to fix it.
RestartPreventExitStatus=78

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable "$SERVICE" >/dev/null 2>&1
  sudo systemctl restart "$SERVICE"
  verify_running "The bot is running." || return 1
  # The install is only finished when a message actually ARRIVES. Sending it from here
  # means a silent bot is caught now rather than after the user has waited for one.
  local f="$APP_DIR/.env"
  local T I; T="$(grep -m1 '^TELEGRAM_BOT_TOKEN=' "$f" | cut -d= -f2-)"; I="$(grep -m1 '^TELEGRAM_ALLOWED_USER_ID=' "$f" | cut -d= -f2-)"
  check_delivery "$T" "$I" "PHILIPS is installed and running in DRY RUN. Send /start to begin." \
    || warn "The service is up but Telegram would not deliver. Fix the reason above and pick 5."
  warn_if_conflicting
}

function verify_running() {
  sleep 3
  if systemctl is-active --quiet "$SERVICE"; then
    ok "${1:-The bot is running.}"
    return 0
  fi
  warn "The bot is NOT running. Here is why:"
  sudo journalctl -u "$SERVICE" -n 15 --no-pager | grep -vE "^\s*at |systemd\[1\]" | tail -8
  return 1
}

function assert_ours() {
  if ! service_exists "$SERVICE"; then
    warn "Service '$SERVICE' does not exist yet; run option 1 first."
    return 1
  fi
  local d; d="$(service_dir "$SERVICE")"
  # The unit is there but does not say where it runs: old unit, hand-edited, or a
  # drop-in. Refusing here would be wrong -- it exists, and it is the one asked for.
  if [ -z "$d" ]; then
    warn "Service '$SERVICE' exists but names no WorkingDirectory; continuing anyway."
    return 0
  fi
  if [ "$d" != "$APP_DIR" ]; then
    warn "Service '$SERVICE' belongs to $d, not $APP_DIR."
    warn "Run it again as: SERVICE=<your-service-name> bash philips.sh"
    return 1
  fi
}

# Restart or stop the bot. A service made by an older installer cuts it off after 15 seconds, so that
# is put right first; one that was edited by hand is left alone.
function end_bot() { # $1 = restart or stop
  local unit; unit="$(systemctl show -p FragmentPath --value "$SERVICE" 2>/dev/null)"
  if grep -qx 'TimeoutStopSec=15' "$unit" 2>/dev/null; then
    sudo sed -i "s|^TimeoutStopSec=15$|TimeoutStopSec=$STOP_SEC|" "$unit"
    ( cd "$APP_DIR" && node --import tsx -e 0 ) 2>/dev/null && sudo sed -i "s|^ExecStart=.*/tsx src/index.ts$|ExecStart=$RUN|" "$unit"
    sudo systemctl daemon-reload
  fi
  info "A transaction that is running is finished first, which can take 90 seconds..."
  sudo systemctl "$1" "$SERVICE"
}

# assert_ours guards each of these with && , never ; -- with a semicolon a refusal is
# printed and the command runs anyway, which once stopped a DIFFERENT installation's bot.
function show_logs()   { assert_ours && sudo journalctl -u "$SERVICE" -f; }
function restart_bot() { assert_ours && end_bot restart && verify_running "The bot restarted and is running."; }
function stop_bot()    { assert_ours && end_bot stop && ok "The bot was stopped."; }

function go_live() {
  local f="$APP_DIR/.env"
  [ -f "$f" ] || { warn ".env does not exist yet; run option 1 first."; return 1; }
  echo
  warn "LIVE means the bot sends REAL transactions with your money."
  warn "Make sure you have checked /status, /positions, and one dry /add_lp."
  ask "Continue? type LIVE to confirm" ""
  [ "$REPLY_VAL" = "LIVE" ] || { ok "Cancelled, staying in DRY RUN."; return; }
  assert_ours || return 1
  sed -i 's/^DRY_RUN=.*/DRY_RUN=false/' "$f"
  end_bot restart
  verify_running "LIVE mode is on. Start small."
}

function install_all() {
  install_tools || return 1
  install_node  || return 1
  clone_repo    || return 1
  # A refused .env (an empty token, say) must stop the install HERE. Carrying on would
  # create a systemd service with nothing to read, and the first thing the user sees is
  # a bot that will not start.
  setup_env    || { warn "Configuration not written, so no service was created. Pick 1 again."; return 1; }

  if ! setup_service; then
    echo
    warn "Installation stopped here. Fix the cause above, then:"
    echo "      - change the config : run this script again and pick 3"
    echo "      - try starting it   : pick 5"
    return 1
  fi
  echo
  ok "Done. Next steps, in Telegram:"
  echo "      1. /start"
  echo "      2. /settings -> Connect Wallet (and Connect SOL Wallet) -> paste a private key or seed phrase"
  echo "      3. /portfolio, to confirm the balances read correctly"
  echo "      4. come back here and pick 6 when you are ready to go LIVE"
}

function print_menu() {
  echo
  echo "=== PHILIPS Installer ==="
  echo "1. Install everything (Node + code + config + service)"
  echo "2. Update the code only"
  echo "3. Edit the configuration (.env)"
  echo "4. Follow the live log"
  echo "5. Restart the bot"
  echo "6. Switch to LIVE mode"
  echo "7. Stop the bot"
  echo "0. Quit"
  echo -n "Choose an option: "
}

while true; do
  print_menu
  read -r opt
  case "$opt" in
    1) install_all || true ;;
    2) { clone_repo && restart_bot; } || true ;;
    3) { setup_env && restart_bot; } || true ;;
    4) show_logs || true ;;
    5) restart_bot || true ;;
    6) go_live || true ;;
    7) stop_bot || true ;;
    0) echo "See you."; exit 0 ;;
    *) warn "Unknown option." ;;
  esac
done
