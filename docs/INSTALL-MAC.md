# Kash on a Mac

Kash runs on one Mac in the shop. The tills, phones and laptops on the same Wi-Fi open it in their browser — nothing is installed on them.

## What you need

- A Mac (Apple chip or Intel) that stays on at the shop.
- **Node.js 20 or newer** — a free download from <https://nodejs.org> (choose the LTS version and open it). The installer tells you if it's missing.
- An internet connection **during the install only**.

## Install (about two minutes)

1. Unpack the download (double-click the `.tar.gz`). You get a folder called `kash-…`.
2. Open the folder and double-click **Install Kash**.
   - If the Mac says it can't check the file ("unidentified developer"): right-click **Install Kash** → **Open** → **Open**. You only do this once.
   - Still blocked? Open Terminal and run `xattr -dr com.apple.quarantine ` followed by a space, then drag the folder into the Terminal window and press Return. Then double-click **Install Kash** again.
3. It asks four things: **your shop's name**, **which country the shop is in**, **your name** and **a username**. The country sets the money (£, $, Rs., AED…), the phone code and dates for your shop — and, for Sri Lanka, the usual couriers. Press Return to accept what's suggested.
4. At the end it shows your **first sign-in** — a username and a temporary password. **Write them down.** Your browser opens; sign in, and choose your own password straight away.
5. Follow the **"Let's get your shop ready"** list on the home screen. It starts with **Admin → General settings**: your shop's address, phone and bank details, and your **logo**. Everything printed — receipts, slips, reports, waybills — uses these. Until a bank account is entered, none is printed.
6. **Bring in your lists:** if your suppliers, products and customers are on a spreadsheet, **General settings → Import** loads them (it checks the file first and imports nothing unless it is all right). The **User guide** (next to this file) explains the everyday jobs.

The installer puts everything in a `Kash` folder in your home folder, and sets Kash to **start by itself whenever you sign in to the Mac**.

> **Keep the Mac signed in and awake.** Kash starts when you sign in, and works while the Mac is awake. Kash stops the Mac sleeping on its own, but a closed laptop lid still sleeps it. For a shop, set *System Settings → Lock Screen* so the Mac doesn't log out, and leave the lid open (or use a Mac mini).

## Using it from the tills and phones

On any device on the same Wi-Fi, open the address the installer printed — it looks like `http://your-mac.local:4000` (or the number form, `http://192.168.1.20:4000`). Bookmark it, or "Add to Home Screen" on a phone.

The first time, the Mac may ask **"Do you want node to accept incoming network connections?"** — choose **Allow**. If other devices can't connect, that's the usual cause (*System Settings → Network → Firewall*).

Everyone signs in with their own login (**Directory → Staff** to make them). A new login gets a first password from you and chooses their own when they first sign in.

## Looking after it

Open Terminal and use the `kash` command in the Kash folder:

| | |
|---|---|
| `~/Kash/kash status` | is it running, and at what address |
| `~/Kash/kash restart` | restart it (after changing settings) |
| `~/Kash/kash logs` | watch what it's saying — send this to support if something is wrong |
| `~/Kash/kash backup` | make today's backup now |
| `~/Kash/kash support` | make a report to send to support when something is wrong (no customer details, no passwords) |
| `~/Kash/kash reset-password <username>` | a new temporary password for someone who forgot theirs |
| `~/Kash/kash unlock --all` | open logins locked for too many wrong passwords (an admin can also do this on the Staff page) |

Settings are in `~/Kash/kash.env`. Change one, then `~/Kash/kash restart`.

**Support contact.** Add `SUPPORT_CONTACT=your email or phone` to `kash.env` and it appears under **General settings → Business Info → About Kash**, so your shop knows who to ask.

**Time zone.** Every date and time in Kash is in your shop's time zone, daylight saving included. The installer takes it from the Mac (`TIMEZONE=Europe/London` in `kash.env`); if it isn't right, change it there — a name like `Asia/Colombo`, `America/New_York` or `Australia/Sydney` — and restart. Country, currency and phone code are changed in the app (Admin → General settings → Country and currency).

## Backups

A copy of the data is saved **every day** (the newest 30 are kept) — to **iCloud Drive → Kash Backups → Kash** if this Mac uses iCloud Drive, otherwise to `~/Kash/backups`. The exact place is printed at the end of the install and shown in Settings. Each copy is checked after it's made.

A backup on the same Mac is not enough if the Mac is lost or broken: also copy the backup folder to a USB drive now and then, or use the iCloud location. To use another place, change `BACKUP_DIR` in `kash.env`.

Before every update the installer also saves a separate copy of the data in `~/Kash/data/before-update-…`.

## Updating

Unpack the new download and double-click its **Install Kash** — the same as installing. It saves a copy of your data first, replaces the program, and keeps your data and settings. The previous version stays beside it (`~/Kash/app.old`) until the next update.

## Moving to another Mac

1. On the old Mac: `~/Kash/kash stop`, then copy the whole `~/Kash/data` folder and `~/Kash/kash.env` somewhere safe (a USB drive).
2. On the new Mac: run **Install Kash**, then `~/Kash/kash stop`, and put the copied `data` folder and `kash.env` into `~/Kash` (replace the new ones). Open `kash.env` and fix the folder lines (`DATA_DIR`, `BACKUP_DIR`) if your username is different. Then `~/Kash/kash restart`.

Keep `data/.jwt-secret` with the data: it's what keeps people signed in.

## Putting it online (later)

Kash can sit behind a web server that provides the secure `https://` address (Caddy and nginx are common). In `kash.env`:

```
HOST=127.0.0.1                         # only the web server on this machine may reach Kash
TRUST_PROXY=1                          # believe the web server about who is visiting
ALLOWED_ORIGINS=https://pos.yourshop.com
CORS_ALLOW_LAN=0                      # stop accepting shop-network addresses
COOKIE_SECURE=1
```

Then point the web server at `127.0.0.1:<port>`. With Caddy the whole config is two lines: `pos.yourshop.com { reverse_proxy 127.0.0.1:4000 }`. Sign-in protection (5 wrong tries locks a login) works per visitor address, so keep `TRUST_PROXY` set when using a web server.

## Removing it

`~/Kash/kash uninstall` removes the program and the start-at-sign-in service. **Your data is kept** unless you type a confirmation to delete it too.

## If something goes wrong

- *"Port 4000 is in use"* — the installer picks the next free port by itself; or run it with `--port 4100` in Terminal (`./install.sh --port 4100`).
- *The page doesn't open* — `~/Kash/kash status`, then `~/Kash/kash logs`.
- *Locked out* — `~/Kash/kash reset-password <username>` gives a new temporary password.
- *You updated and something looks wrong* — your data is safe: the before-update copy is in `~/Kash/data`, and the previous program is in `~/Kash/app.old`.
