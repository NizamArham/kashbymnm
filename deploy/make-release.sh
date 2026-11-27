#!/bin/bash
# Builds the Mac release:   deploy/make-release.sh      →   release/kash-<version>-mac.tar.gz
#
# It is built from what is COMMITTED (git HEAD), never from the working folder, so unfinished work can't slip into something you send out.
# It installs the build tools fresh (needs the internet or a warm npm cache), compiles the server and the web app, and packs only what an
# installed copy needs: no source code, no source maps, no data, no settings.
#
# The version is "version" in server/package.json — change it there before a release you will give to someone.
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
set -eu

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./server/package.json').version")"
COMMIT="$(git rev-parse --short HEAD)"
NAME="kash-$VERSION"

if [ -n "$(git status --porcelain -- server client deploy docs)" ]; then
  echo "Note: you have changes that are not committed. They are NOT in this release (it is built from commit $COMMIT)."
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "▸ Taking commit $COMMIT"
git archive HEAD server client deploy docs | tar -x -C "$WORK"

echo "▸ Building the server"
( cd "$WORK/server" && npm ci --no-audit --no-fund --prefer-offline --loglevel=error && npm run build --silent )

echo "▸ Building the web app"
( cd "$WORK/client" && npm ci --no-audit --no-fund --prefer-offline --loglevel=error && npm run build --silent )

echo "▸ Packing"
PKG="$WORK/$NAME"
mkdir -p "$PKG/server" "$PKG/client" "$PKG/deploy"
cp "$WORK/server/package.json" "$WORK/server/package-lock.json" "$PKG/server/"
cp -R "$WORK/server/dist" "$PKG/server/dist"
find "$PKG/server/dist" -name '*.map' -delete
# one-off scripts that belong to the first shop's own history (opening-stock imports, old migrations, the developer seed): not part of a release
rm -f "$PKG/server/dist/db/"import-*.js "$PKG/server/dist/db/"migrate-*.js "$PKG/server/dist/db/seed.js"
cp -R "$WORK/client/dist" "$PKG/client/dist"
cp -R "$WORK/deploy/mac" "$PKG/deploy/mac"
cp "$WORK/deploy/mac/install.sh" "$PKG/install.sh"
cp "$WORK/deploy/mac/Install Kash.command" "$PKG/Install Kash.command"
cp "$WORK/docs/INSTALL-MAC.md" "$PKG/READ ME FIRST.md"
cp "$WORK/docs/USER-GUIDE.md" "$PKG/USER GUIDE.md"
echo "$VERSION ($COMMIT, built $(date '+%Y-%m-%d'))" > "$PKG/VERSION"
chmod +x "$PKG/install.sh" "$PKG/Install Kash.command" "$PKG/deploy/mac/run.sh" "$PKG/deploy/mac/kash" "$PKG/deploy/mac/uninstall.sh" "$PKG/deploy/mac/install.sh"

mkdir -p "$ROOT/release"
OUT="$ROOT/release/$NAME-mac.tar.gz"
tar -czf "$OUT" -C "$WORK" "$NAME"
echo
echo "Done: $OUT  ($(du -h "$OUT" | cut -f1))"
