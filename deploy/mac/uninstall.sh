#!/bin/bash
# Removes Kash's program from this Mac. Your shop's data is KEPT unless you choose to delete it.
PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

KASH_HOME="${KASH_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
LABEL="$(cat "$KASH_HOME/service-label" 2>/dev/null || echo com.kash.pos)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# Never act on an empty or too-short folder name.
case "$KASH_HOME" in ""|"/"|"$HOME"|"$HOME/") echo "Refusing: that doesn't look like a Kash folder ($KASH_HOME)."; exit 1 ;; esac
[ -f "$KASH_HOME/kash.env" ] || [ -d "$KASH_HOME/app" ] || { echo "Refusing: $KASH_HOME doesn't look like a Kash install."; exit 1; }

echo "This stops Kash and removes the program from $KASH_HOME."
echo "Your shop's data (sales, stock, customers…) and backups are NOT touched."
printf "Continue? (yes/no) "
read -r answer
[ "$answer" = "yes" ] || { echo "Nothing was changed."; exit 0; }

launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1
[ -f "$PLIST" ] && rm -f "$PLIST"
rm -rf "$KASH_HOME/app" "$KASH_HOME/app.old" "$KASH_HOME/app.new"
rm -f "$KASH_HOME/node-path" "$KASH_HOME/service-label"
echo "Removed the program and the start-at-sign-in service."
echo "Still here, on purpose:  $KASH_HOME/data   $KASH_HOME/kash.env   $KASH_HOME/logs"

echo
echo "To delete the data too — every sale, customer and stock record, FOR GOOD — type DELETE EVERYTHING below."
echo "(Anything else keeps it. Backups outside $KASH_HOME, such as in iCloud, are never touched.)"
printf "> "
read -r sure
if [ "$sure" = "DELETE EVERYTHING" ]; then
  rm -rf "$KASH_HOME/data" "$KASH_HOME/logs" "$KASH_HOME/backups" "$KASH_HOME/kash.env" "$KASH_HOME/kash"
  rmdir "$KASH_HOME" 2>/dev/null
  echo "Deleted."
else
  echo "Kept. To remove it later, drag the folder $KASH_HOME to the Bin."
fi
