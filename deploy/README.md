# Packaging Kash

How Kash gets from this repository onto a shop's computer. (For the person installing it, see [docs/INSTALL-MAC.md](../docs/INSTALL-MAC.md).)

## Build a release

```
deploy/make-release.sh          # → release/kash-<version>-mac.tar.gz
```

- The version is `"version"` in `server/package.json`. Change it before a release you hand to someone.
- It is built from **git HEAD**, not the working folder — commit first. It prints a note if you have uncommitted changes (they are not in it).
- It compiles the server (`tsc`, copying `schema.sql` beside it) and the web app (`vite build`), and packs only what an install needs: compiled
  server, built web app, the installer, `package-lock.json` (the installer runs `npm ci --omit=dev` on the customer's machine). No source,
  no source maps, no data, no settings.

## What an installed copy looks like (Mac)

```
~/Kash/
  app/        the release (server/, client/dist, deploy/) — replaced on every update; app.old = the previous one
  data/       the database, .jwt-secret, before-update-… safety copies — never touched by an update
  kash.env    settings (port, folders, hosting) — never overwritten by an update
  logs/       server.log
  kash        the `kash` command (status / restart / logs / backup / reset-password / unlock / uninstall)
  node-path, service-label
~/Library/LaunchAgents/com.kash.pos.plist     starts it when the person signs in; restarts it if it stops
```

Updating = running the new release's installer over it (`install.sh` is install and update): stop, copy the data, `npm ci` the new program
into `app.new`, check the database part loads, swap it in, start, wait for `/api/health`.

## Test a release without touching anything real

```
tar -xzf release/kash-1.0.0-mac.tar.gz -C /some/scratch/folder
cd /some/scratch/folder/kash-1.0.0
KASH_HOME=/some/scratch/folder/home KASH_LABEL=com.kash.scratchtest ./install.sh --no-service --no-open --port 4392
```

- `--no-service` skips the launch service (run it with `<home>/kash run`). Leave it off to test the service too — then use a throwaway `KASH_LABEL` and finish with `<home>/kash uninstall`.
- **Before starting a scratch copy, edit its `kash.env`: `BACKUP_DIR=off`.** On a Mac with iCloud Drive the installer points backups at *iCloud Drive/Kash Backups/<install folder name>* — a folder of its own, so it can't clash with another install. (Releases before 2026-11-27 pointed straight at *Kash Backups*, the same folder a development copy writes to with the same file names: an installed copy that saved its day's file first would make the other skip its backup. If you have such an install, set its `BACKUP_DIR` to `off` or to its own folder in `kash.env` and `kash restart`.)
- Compare a fresh install's database with a real one: a fresh install gets its tables from `server/src/db/schema.sql` plus each module's own start-up migration. Anything created only by a one-off migrate script or only when a screen is first opened is missing on a new install (that is how the three courier tables were found).

## Getting a shop's data in, and looking after it

- **Import** (Settings → Import; `lib/dataImport.ts`, `routes/imports.ts`): suppliers, customers, and products-with-opening-stock from CSV, with a template for each. Checked first, imported all-or-nothing, with a safety copy of the database before each (`data/before-import-*.db`, newest five kept). Opening stock becomes one paid "opening stock" purchase per supplier plus one piece per unit (own SKU and barcode), and the categories join the app's category list. Cash book is not touched. Opening cash/bank balances are a separate small form.
- **Getting started** card on the home screen (`routes/appSettings.ts` `/getting-started`): shown to admins of a shop with no sales yet, hidden once they sell or hide it.
- **`kash support`** (`cli.ts support`): writes a report — versions, database integrity, record *counts*, backup status, settings with secrets blanked, last 200 log lines. `SUPPORT_CONTACT` in `kash.env` is shown in Settings → About Kash.
- The papers for selling it (pricing options, licence terms, privacy notice, support policy) are drafts in `docs/business/`; they are not part of a release.

## Making it fit a shop

Nothing about one shop is built into the program any more. Where each thing lives:

| | Where it's set | |
|---|---|---|
| Shop name, address, phone, bank details | Settings → Business Info (`business_info`) | printed on every receipt; nothing is filled in on a shop's behalf |
| Country, currency (sign, code, name), phone code, waybill code | Settings → Country and currency (`app_settings` key `region`; `lib/shopSettings.ts`) | `cur()`/`sym()`/`code()` in the client (`lib/shop.ts`) and server |
| Logo | Settings → Logo (`app_settings` key `logo`) | no logo → the shop's name is printed in its place |
| Time zone | `TIMEZONE` in `kash.env` (`lib/shopTime.ts`; SQL uses `shop_now()` / `shop_today()`) | unset = Asia/Colombo, how it always ran |
| Year the shop opened | set once by `cli setup` | customer codes count the shop's age from it |
| Couriers | Shipments → Delivery partners; Sri Lanka's are a **country pack** (`lib/countryPacks.ts`) that `cli setup` installs only for a Sri Lankan shop | add another country's pack there |

`cli setup` (run by the installer) asks the shop's name and country and sets all of the above. `server/scripts/migrate-shop-settings.cjs` was a one-off that moved the original shop's logo and website out of the code into its settings; it is not part of a release.

A database created before this existed reads as the original Sri Lanka values (Rs., LKR, +94, Asia/Colombo, prefix MNM, opened 2024), so nothing changed for it. Its tables keep the old `+330 minutes` defaults, which are identical in that zone; a **new** database gets `shop_now()` defaults, so it can only be written by this program (which registers the function) — not by a bare `sqlite3` session.

**Known limits:** amounts are not formatted to a fixed two decimals (fine for rupees; a shop priced in dollars and cents will see 12.5 rather than 12.50 — that formatting still needs adding); the thousands separator follows the browser's language; the post-office city list is Sri Lanka's only (other countries type the city); the cheque layout is a Sri Lankan one; and the Sri Lankan courier integrations (Fardar, CityPak) are Sri Lanka-only by nature.

## What is Mac-specific, and the plan for Windows

Mac-specific: `deploy/mac/*` — the installer, launchd service, `kash` command, `caffeinate`, iCloud default for backups.
Not Mac-specific (the same release content works anywhere Node runs): the compiled server, the web app, `kash.env`-style settings, `server/src/cli.ts` (setup / reset-password / unlock / backup).

For Windows, add `deploy/windows/` with a PowerShell installer that does the same steps — check/install Node 20+ (winget), copy the release to
`%LOCALAPPDATA%\Kash`, `npm ci --omit=dev`, write the settings, run `cli setup`, register a Scheduled Task (at log-on, restart on failure) or a
service wrapper, wait for `/api/health` — plus a `kash.cmd`, and have `make-release` also produce a `.zip`. Backups default to a folder in the
user's Documents (OneDrive-synced if it is). Nothing in the server needs to change.

## Not done yet

- Signing and notarising the Mac download (needs an Apple Developer ID); until then the first open needs right-click → Open (see the guide).
- A bundled Node (so the customer needn't install it).
- A Linux server guide for hosting (Caddy + a systemd unit) — the settings for it exist (`HOST`, `TRUST_PROXY`, `ALLOWED_ORIGINS`, `COOKIE_SECURE`).
