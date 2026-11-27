#!/bin/bash
# Installs Kash on this Mac — or updates it. Running it again on a Mac that already has Kash is the update: the program is replaced,
# the shop's data and settings are not touched (and a copy of the data is kept first).
#
#   ./install.sh                     normal install / update (asks a few questions the first time)
#   ./install.sh --no-service        install but don't set it to start at sign-in (run it yourself:  ~/Kash/kash run)
#   ./install.sh --no-open           don't open the browser at the end
#   ./install.sh --port 4100         use this port the first time (default 4000, or the next free one)
#   ./install.sh --shop "Shop name" --country "Sri Lanka" --name "Full Name" --username owner     skip the first-time questions
#   KASH_HOME=/some/folder ./install.sh                  install somewhere other than ~/Kash
#
# Plain bash and the system's own tools: a Mac whose PATH has odd tools in it (XAMPP and the like) can't break this.
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
set -u
set -o pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KASH_HOME="${KASH_HOME:-$HOME/Kash}"
LABEL="${KASH_LABEL:-com.kash.pos}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
WANT_SERVICE=1
WANT_OPEN=1
WANT_PORT="${KASH_PORT:-}"
SETUP_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --no-service) WANT_SERVICE=0 ;;
    --no-open) WANT_OPEN=0 ;;
    --port) shift; WANT_PORT="${1:-}" ;;
    --shop) shift; SETUP_ARGS+=(--shop "${1:-}") ;;
    --country) shift; SETUP_ARGS+=(--country "${1:-}") ;;
    --name) shift; SETUP_ARGS+=(--name "${1:-}") ;;
    --username) shift; SETUP_ARGS+=(--username "${1:-}") ;;
    -h|--help) /usr/bin/sed -n '2,13p' "${BASH_SOURCE[0]}" | /usr/bin/sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
  shift
done

say() { printf '%s\n' "$*"; }
step() { printf '\n▸ %s\n' "$*"; }
fail() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------------------------------------------------------------
say "Kash — installer"
[ "$(uname -s)" = "Darwin" ] || fail "This installer is for a Mac. (Windows is coming later.)"
[ -d "$HERE/server/dist" ] && [ -d "$HERE/client/dist" ] && [ -f "$HERE/server/package.json" ] || fail "Run this from inside the unpacked Kash folder (the one that has server, client and deploy in it)."
NEW_VERSION="$(cat "$HERE/VERSION" 2>/dev/null || echo unknown)"

# ---------------------------------------------------------------------------------------------------------------------------------
step "Looking for Node.js (the engine Kash runs on)"
find_node() {
  local c major
  for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    major="$("$c" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "${major:-0}" -ge 20 ] 2>/dev/null; then printf '%s' "$c"; return 0; fi
  done
  return 1
}
NODE="$(find_node)" || fail "Kash needs Node.js 20 or newer, and this Mac doesn't have it.
   1. Go to https://nodejs.org and download the LTS version, then open it to install.
   2. Run this installer again."
NODE_DIR="$(dirname "$NODE")"
export PATH="$NODE_DIR:$PATH" # npm starts Node by name
say "  Using Node $("$NODE" -v) ($NODE)"
[ -x "$NODE_DIR/npm" ] || fail "Node is there but npm isn't ($NODE_DIR). Reinstall Node from https://nodejs.org and try again."

# ---------------------------------------------------------------------------------------------------------------------------------
UPDATING=0
OLD_VERSION=""
if [ -d "$KASH_HOME/app" ]; then
  UPDATING=1
  OLD_VERSION="$(cat "$KASH_HOME/app/VERSION" 2>/dev/null || echo unknown)"
  step "Updating Kash: $OLD_VERSION  →  $NEW_VERSION"
else
  step "Installing Kash $NEW_VERSION into $KASH_HOME"
fi
mkdir -p "$KASH_HOME/data" "$KASH_HOME/logs"

# Stop the running one first, so its data is quiet while it is copied and replaced.
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  say "  Stopping the running Kash…"
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1
  sleep 2
fi

# A safety copy of the data before an update — kept, newest three.
if [ "$UPDATING" = "1" ] && [ -f "$KASH_HOME/data/mm-clothing.db" ]; then
  STAMP="$(date '+%Y%m%d-%H%M%S')"
  SAFE="$KASH_HOME/data/before-update-$STAMP"
  mkdir -p "$SAFE"
  cp "$KASH_HOME"/data/mm-clothing.db* "$SAFE"/ 2>/dev/null
  say "  Saved a copy of your data first: $SAFE"
  ls -dt "$KASH_HOME"/data/before-update-* 2>/dev/null | tail -n +4 | while IFS= read -r old; do rm -rf "$old"; done
fi

# ---------------------------------------------------------------------------------------------------------------------------------
step "Copying the program and installing its parts (needs the internet; about a minute)"
STAGE="$KASH_HOME/app.new"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -R "$HERE/server" "$HERE/client" "$HERE/deploy" "$STAGE"/
cp "$HERE/VERSION" "$STAGE/VERSION" 2>/dev/null
if ! ( cd "$STAGE/server" && npm ci --omit=dev --no-audit --no-fund --loglevel=error ); then
  rm -rf "$STAGE"
  if [ "$UPDATING" = "1" ] && [ -f "$PLIST" ]; then launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1; fi
  if [ "$UPDATING" = "1" ]; then AGAIN=" (the old version is running again)"; else AGAIN=""; fi
  fail "Couldn't install the program's parts — usually the internet connection. Nothing was changed$AGAIN. Try again."
fi
( cd "$STAGE/server" && "$NODE" -e "new (require('better-sqlite3'))(':memory:').close()" ) || {
  rm -rf "$STAGE"
  fail "The database part didn't load on this Mac. Nothing was changed. Please send the message above to your Kash contact."
}

# Swap it in. The previous version is kept beside it (app.old) until the next update.
rm -rf "$KASH_HOME/app.old"
[ -d "$KASH_HOME/app" ] && mv "$KASH_HOME/app" "$KASH_HOME/app.old"
mv "$STAGE" "$KASH_HOME/app"

printf '%s' "$NODE" > "$KASH_HOME/node-path"
printf '%s' "$LABEL" > "$KASH_HOME/service-label"
cp "$KASH_HOME/app/deploy/mac/kash" "$KASH_HOME/kash"
chmod +x "$KASH_HOME/kash" "$KASH_HOME/app/deploy/mac/"*.sh "$KASH_HOME/app/deploy/mac/kash"

# ---------------------------------------------------------------------------------------------------------------------------------
# Settings: made once, never overwritten (so an update keeps what you changed).
setting() {
  local line
  while IFS= read -r line; do
    case "$line" in "$1="*) printf '%s' "${line#*=}"; return ;; esac
  done < "$KASH_HOME/kash.env" 2>/dev/null
}
port_free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
# This Mac's time zone as a name like Asia/Colombo (what /etc/localtime points at), UTC if it can't be found.
detect_timezone() {
  local link
  link="$(readlink /etc/localtime 2>/dev/null)"
  case "$link" in */zoneinfo/*) printf '%s' "${link##*/zoneinfo/}"; return ;; esac
  printf 'UTC'
}

if [ ! -f "$KASH_HOME/kash.env" ]; then
  step "Writing your settings"
  PORT="${WANT_PORT:-4000}"
  if [ -z "$WANT_PORT" ]; then
    while ! port_free "$PORT" && [ "$PORT" -lt 4020 ]; do PORT=$((PORT + 1)); done
  fi
  port_free "$PORT" || fail "Port $PORT is already in use by something else. Run the installer again with a free one:  ./install.sh --port 4100"

  # Where the daily backups go: iCloud Drive if this Mac has it (it copies itself off the Mac), else a folder here. In iCloud each install
  # gets a folder of its own (named after its install folder), so two copies of Kash on one Mac — or one beside a development copy that
  # writes straight into "Kash Backups" — can never save over each other's daily file.
  ICLOUD="$HOME/Library/Mobile Documents/com~apple~CloudDocs"
  if [ -d "$ICLOUD" ]; then BACKUPS="$ICLOUD/Kash Backups/$(basename "$KASH_HOME")"; else BACKUPS="$KASH_HOME/backups"; fi

  cat > "$KASH_HOME/kash.env" <<EOF
# Kash settings. After changing anything here, run:  ~/Kash/kash restart

# The port people connect to: http://this-mac.local:$PORT
PORT=$PORT

# The shop's time zone — every date and time in Kash (receipts, reports, "today") is in this zone, daylight saving included.
# Found from this Mac. A name like Asia/Colombo, Europe/London or America/New_York.
TIMEZONE=$(detect_timezone)

# Who to ask for help — shown to everyone under General settings → Business Info → About Kash. Fill this in if you support this install.
#SUPPORT_CONTACT=

# Where the shop's data lives, and where a safety copy is saved every day (the newest 30 days are kept).
DATA_DIR=$KASH_HOME/data
BACKUP_DIR=$BACKUPS
BACKUP_KEEP_DAYS=30

# --- Optional -----------------------------------------------------------------------------------------------------------------
# Put Kash on the internet behind a web address (see the guide, "Putting it online"):
#   ALLOWED_ORIGINS=https://pos.yourshop.com
#   TRUST_PROXY=1
#   HOST=127.0.0.1
#   COOKIE_SECURE=1
#
# Email a backup from Settings (a Gmail address and an app password):
#   GMAIL_USER=
#   GMAIL_APP_PASSWORD=
#   BACKUP_EMAIL_TO=
EOF
  chmod 600 "$KASH_HOME/kash.env"
  say "  Saved: $KASH_HOME/kash.env  (port $PORT)"
fi
PORT="$(setting PORT)"; PORT="${PORT:-4000}"
mkdir -p "$(setting DATA_DIR)" 2>/dev/null

# ---------------------------------------------------------------------------------------------------------------------------------
run_tool() {
  ( cd "$KASH_HOME/app/server" && DOTENV_CONFIG_PATH="$KASH_HOME/kash.env" DOTENV_CONFIG_QUIET=true NODE_ENV=production "$NODE" dist/cli.js "$@" )
}

FIRST_LOGIN_FILE="$(mktemp -t kash-first-login)"
trap 'rm -f "$FIRST_LOGIN_FILE"' EXIT
step "Setting up the database"
if ! run_tool setup ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"} | tee "$FIRST_LOGIN_FILE"; then
  fail "The first-time setup didn't finish (see above). Your data was not touched."
fi

# ---------------------------------------------------------------------------------------------------------------------------------
if [ "$WANT_SERVICE" = "1" ]; then
  step "Setting Kash to start by itself whenever you sign in to this Mac"
  esc() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$(esc "$LABEL")</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(esc "$KASH_HOME")/app/deploy/mac/run.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KASH_HOME</key><string>$(esc "$KASH_HOME")</string>
  </dict>
  <key>WorkingDirectory</key><string>$(esc "$KASH_HOME")/app/server</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(esc "$KASH_HOME")/logs/server.log</string>
  <key>StandardErrorPath</key><string>$(esc "$KASH_HOME")/logs/server.log</string>
</dict>
</plist>
EOF
  plutil -lint "$PLIST" >/dev/null || fail "Couldn't write the start-up file ($PLIST)."
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1
  launchctl bootstrap "$DOMAIN" "$PLIST" || fail "The Mac wouldn't start the service. You can still run Kash in this window with:  $KASH_HOME/kash run"
  launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1
fi

# ---------------------------------------------------------------------------------------------------------------------------------
if [ "$WANT_SERVICE" = "1" ]; then
  step "Waiting for Kash to start"
  UP=0
  for _ in $(seq 1 60); do
    ANSWER="$(curl -s -m 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null)"
    case "$ANSWER" in *'"status":"ok"'*) UP=1; break ;; esac
    sleep 1
  done
  if [ "$UP" != "1" ]; then
    say "  It didn't answer in a minute. The last lines of its log:"
    tail -n 15 "$KASH_HOME/logs/server.log" 2>/dev/null | sed 's/^/    /'
    fail "Kash didn't start. Look at the lines above, or run  $KASH_HOME/kash logs"
  fi
  say "  Running."
fi

# ---------------------------------------------------------------------------------------------------------------------------------
HOSTNAME_LOCAL="$(scutil --get LocalHostName 2>/dev/null)"
IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null)"

printf '\n══════════════════════════════════════════════════════════════════════\n'
if [ "$UPDATING" = "1" ]; then say "  Kash is updated to $NEW_VERSION. Your data and settings were kept."; else say "  Kash $NEW_VERSION is installed."; fi
say ""
say "  On this Mac:           http://localhost:$PORT"
[ -n "$HOSTNAME_LOCAL" ] && say "  On the shop network:   http://$HOSTNAME_LOCAL.local:$PORT"
[ -n "$IP" ] && say "                         http://$IP:$PORT   (the same thing, by number)"
say "  (Open either on a till, phone or laptop connected to the same Wi-Fi.)"
if grep -q "Temporary password" "$FIRST_LOGIN_FILE" 2>/dev/null; then
  say ""
  say "  FIRST SIGN-IN — write this down, you'll need it once:"
  grep -E "Username:|Temporary password:" "$FIRST_LOGIN_FILE" | sed 's/^ */    /'
  say "  You'll choose your own password straight after."
fi
say ""
say "  Time zone:             $(setting TIMEZONE)   (in $KASH_HOME/kash.env if it isn't right)"
say "  Daily backups:         $(setting BACKUP_DIR)"
say "  Your data:             $(setting DATA_DIR)"
say "  Look after it with:    $KASH_HOME/kash help"
printf '══════════════════════════════════════════════════════════════════════\n'

if [ "$WANT_SERVICE" != "1" ]; then
  say ""
  say "  Not set to start by itself (you chose --no-service). Start it with:  $KASH_HOME/kash run"
elif [ "$WANT_OPEN" = "1" ]; then
  open "http://localhost:$PORT" >/dev/null 2>&1
fi
exit 0
