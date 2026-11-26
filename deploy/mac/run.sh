#!/bin/bash
# Starts Kash. This is what the Mac's launch service runs (and what `kash run` runs in the foreground).
# Plain bash and the system's own tools only: a Mac whose PATH has odd tools in it (XAMPP and the like) can't break this.
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

# …/Kash/app/deploy/mac/run.sh  →  …/Kash
KASH_HOME="${KASH_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"

# Which Node to use: the one the installer found; if that has moved (Node was updated), look in the usual places.
NODE=""
if [ -f "$KASH_HOME/node-path" ]; then NODE="$(cat "$KASH_HOME/node-path")"; fi
if [ ! -x "$NODE" ]; then
  NODE=""
  for candidate in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then NODE="$candidate"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  echo "Kash can't find Node.js. Install it from https://nodejs.org (the LTS version), then run:  $KASH_HOME/kash restart"
  exit 1
fi

# The settings file is the one place everything is configured (see kash.env).
export DOTENV_CONFIG_PATH="$KASH_HOME/kash.env"
export DOTENV_CONFIG_QUIET=true
export NODE_ENV=production

# Keep the log from growing for ever: past 10 MB the old one is set aside (one older copy is kept).
LOG="$KASH_HOME/logs/server.log"
if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG" 2>/dev/null || echo 0)" -gt 10485760 ]; then
  mv -f "$LOG" "$LOG.1"
fi

cd "$KASH_HOME/app/server" || exit 1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] starting Kash $(cat "$KASH_HOME/app/VERSION" 2>/dev/null)"
# caffeinate stops the Mac from going to sleep on its own while Kash runs (the screen may still turn off).
exec /usr/bin/caffeinate -i "$NODE" dist/index.js
