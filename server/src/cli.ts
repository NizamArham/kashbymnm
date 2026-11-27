import "dotenv/config";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import readline from "readline";
import { db } from "./db/connection";
import { DATA_DIR } from "./lib/paths";
import { APP_VERSION } from "./lib/version";

// THE INSTALLED COPY'S TOOLBOX — small jobs done from the machine itself (the `kash` command runs these):
//
//   setup [--shop "Shop name"] [--country "Sri Lanka"] [--name "Full Name"] [--username owner] [--prefix ABC]
//                                                   makes the database, the shop's details and the first login (once; does nothing if a login exists)
//   reset-password <username>                       a new temporary password for a login that forgot theirs (they choose their own after)
//   unlock [<username> | --all]                     opens logins locked for too many wrong passwords
//   backup                                          makes today's backup now (if today's isn't there yet)
//   support [--out file]                            writes a report of how this install is doing (no customer data, no passwords) to send to support
//   version
//
// None of these ever shows an existing password: a password is only ever stored scrambled. A new temporary one is shown once, here.

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function ask(question: string, fallback: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve(fallback);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} [${fallback}]: `, (answer) => {
      rl.close();
      resolve(answer.trim() || fallback);
    });
  });
}

// A temporary password a person can read out or type from a screen: no look-alike characters (0/o, 1/l/i), in three groups.
function temporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const pick = () => alphabet[crypto.randomInt(alphabet.length)];
  return Array.from({ length: 3 }, () => Array.from({ length: 4 }, pick).join("")).join("-");
}

// A brand-new database gets every table from schema.sql. A database that already has its tables is never run through it again: a
// program update brings its newer columns and tables in by itself the next time the server starts (each part adds its own). Either way the
// password columns are made sure of, so the first login can be saved with everything it needs.
async function prepareDatabase() {
  const fresh = !db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'`).get();
  if (fresh) {
    const schema = fs.readFileSync(path.join(__dirname, "db", "schema.sql"), "utf8");
    db.exec(schema);
  }
  await import("./lib/accountSecurity");
}

function systemAudit(description: string, action: string) {
  db.prepare(`INSERT INTO audit_log (staff_id, staff_name, action, entity_type, entity_id, description) VALUES (NULL, 'Server console', ?, 'staff', NULL, ?)`).run(action, description);
}

// A short code for waybills from the shop's name: the first letters of its words ("Sunrise Fashion House" → "SFH"), or the start of a
// one-word name ("Kandy" → "KAN"). Editable later in Settings.
function waybillPrefixFor(shopName: string): string {
  const words = shopName.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length >= 2) return words.map((w) => w[0]).join("").slice(0, 4);
  return (words[0] ?? "SHOP").slice(0, 3);
}

async function setup() {
  await prepareDatabase();
  const existing = (db.prepare(`SELECT COUNT(*) AS n FROM users`).get() as { n: number }).n;
  if (existing > 0) {
    console.log("Already set up — a login exists, so nothing was changed.");
    return;
  }

  const { REGION_PRESETS, setRegion, setOpenedYear } = await import("./lib/shopSettings");
  const { installCountryPack } = await import("./lib/countryPacks");
  const { SHOP_TIMEZONE, shopTodayText } = await import("./lib/shopTime");

  const shopName = flag("shop") ?? (await ask("Your shop's name", "My Shop"));
  // the country the shop is in: its currency, phone code and (for some countries) couriers follow from it
  const wantedCountry = flag("country") ?? (await ask("Which country is the shop in? (" + REGION_PRESETS.map((p) => p.country).join(", ") + ")", REGION_PRESETS[0].country));
  const preset =
    REGION_PRESETS.find((p) => p.country.toLowerCase() === wantedCountry.trim().toLowerCase()) ??
    REGION_PRESETS.find((p) => p.country.toLowerCase().startsWith(wantedCountry.trim().toLowerCase()));
  if (!preset) throw new Error(`"${wantedCountry}" isn't one of the countries listed. Pick one of them (you can change any detail later in Settings).`);

  const name = flag("name") ?? (await ask("Your name", "Shop Owner"));
  const wanted = flag("username") ?? (await ask("Choose a username to sign in with", "owner"));
  const username = wanted.trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
  if (username.length < 3) throw new Error("A username needs at least 3 letters or numbers.");

  const { setPassword } = await import("./lib/accountSecurity");
  const password = temporaryPassword();
  const prefix = (flag("prefix") ?? waybillPrefixFor(shopName)).toUpperCase().replace(/[^A-Z0-9&]/g, "").slice(0, 10) || "SHOP";

  db.transaction(() => {
    // The first login is the owner's: an admin, and (as the first one made) the account that can never be removed or demoted in the app.
    const result = db.prepare(`INSERT INTO users (username, password_hash, role, name) VALUES (?, 'x', 'admin', ?)`).run(username, name.trim());
    setPassword(Number(result.lastInsertRowid), password, true);

    // the shop itself: its name on every receipt, its money and phone code, the year it opened (customer codes count the shop's age from it)
    db.prepare(`INSERT INTO business_info (id, business_name) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET business_name = excluded.business_name`).run(shopName.trim());
    const { timezone: _tz, ...region } = preset;
    setRegion({ ...region, waybill_prefix: prefix });
    setOpenedYear(Number(shopTodayText().slice(0, 4)));
    installCountryPack(preset.country, prefix);
  })();

  console.log("");
  console.log(`${shopName.trim()} is set up: ${preset.country}, amounts in ${preset.currency_symbol} (${preset.currency_code}), phone code ${preset.dial_code}, time zone ${SHOP_TIMEZONE}.`);
  console.log("  (Change any of this later in Settings, or the time zone in the settings file.)");
  console.log("");
  console.log("The first login is ready:");
  console.log(`    Username:            ${username}`);
  console.log(`    Temporary password:  ${password}`);
  console.log("  You'll be asked to choose your own password the first time you sign in.");
  console.log("");
}

async function resetPassword() {
  const username = args[1];
  if (!username) throw new Error("Which login? Example:  kash reset-password owner");
  await prepareDatabase();
  const user = db.prepare(`SELECT id, username FROM users WHERE lower(username) = lower(?)`).get(username) as { id: number; username: string } | undefined;
  if (!user) throw new Error(`There is no login called "${username}".`);

  const { setPassword } = await import("./lib/accountSecurity");
  const { unlockLogin, unlockUserId } = await import("./lib/loginGuard");
  const password = temporaryPassword();
  setPassword(user.id, password, true);
  unlockLogin(user.username);
  unlockUserId(user.id);
  systemAudit(`Reset the password for ${user.username} from the server console`, "staff_password_reset");

  console.log("");
  console.log(`New temporary password for ${user.username}:  ${password}`);
  console.log("  They'll choose their own when they sign in. Anywhere they were signed in has been signed out.");
  console.log("");
}

async function unlock() {
  await prepareDatabase();
  const { unlockLogin, unlockUserId } = await import("./lib/loginGuard");
  const target = args[1];
  if (!target || target === "--all") {
    const n = db.prepare(`DELETE FROM login_failures`).run().changes;
    systemAudit("Opened every locked login from the server console", "login_unlocked");
    console.log(`Opened every locked login and computer (${n} counter${n === 1 ? "" : "s"} cleared).`);
    return;
  }
  const user = db.prepare(`SELECT id, username FROM users WHERE lower(username) = lower(?)`).get(target) as { id: number; username: string } | undefined;
  unlockLogin(target);
  if (user) unlockUserId(user.id);
  systemAudit(`Opened the login ${user?.username ?? target} from the server console`, "login_unlocked");
  console.log(`Opened the login "${target}".`);
}

async function backup() {
  await prepareDatabase();
  const { runBackup, backupStatus } = await import("./lib/autoBackup");
  const result = await runBackup();
  const s = backupStatus();
  if (result === "off") console.log("Backups are switched off (BACKUP_DIR=off in the config).");
  else if (result === "already_done") console.log(`Today's backup is already there (${s.newest_file}) in ${s.folder}.`);
  else console.log(`Backup saved: ${s.newest_file} in ${s.folder}.`);
}

// A report to send when something is wrong: what is installed, whether the database is healthy, how backups are doing, the settings with
// every secret blanked, and the end of the log. It holds counts of records, never the records themselves, and no passwords.
async function support() {
  await prepareDatabase();
  const os = await import("os");
  const { backupStatus } = await import("./lib/autoBackup");
  const { SHOP_TIMEZONE, shopNowText } = await import("./lib/shopTime");
  const { shopProfile } = await import("./lib/shopSettings");

  const lines: string[] = [];
  const say = (s = "") => lines.push(s);
  const configPath = process.env.DOTENV_CONFIG_PATH;

  say("KASH SUPPORT REPORT");
  say(`Made:        ${new Date().toISOString()}  (shop time ${shopNowText()}, ${SHOP_TIMEZONE})`);
  say(`Kash:        ${APP_VERSION}`);
  say(`Computer:    ${os.platform()} ${os.release()} ${os.arch()}, Node ${process.version}`);
  say(`Data folder: ${DATA_DIR}`);
  const shop = shopProfile();
  say(`Shop:        ${shop.shop_name || "(no name)"} — ${shop.country}, ${shop.currency_symbol} ${shop.currency_code}, phone code ${shop.dial_code}`);

  say("");
  say("DATABASE");
  const dbFile = path.join(DATA_DIR, "mm-clothing.db");
  try {
    say(`  size:      ${(fs.statSync(dbFile).size / 1048576).toFixed(1)} MB`);
  } catch {
    say("  size:      (not found)");
  }
  say(`  integrity: ${db.pragma("integrity_check", { simple: true })}`);
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[];
  const counts = tables.map((t) => `${t.name}=${(db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n}`);
  say(`  records:   ${counts.join("  ")}`);

  say("");
  say("BACKUPS");
  const b = backupStatus();
  say(`  folder:    ${b.folder ?? "(switched off)"}`);
  say(`  copies:    ${b.count}, newest ${b.newest_file ?? "none"}${b.newest_at ? ` (${b.newest_at})` : ""}`);
  say(`  last error: ${b.last_error ?? "none"}`);

  say("");
  say("SETTINGS (secrets blanked)");
  if (configPath && fs.existsSync(configPath)) {
    for (const raw of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 0) continue;
      const key = line.slice(0, eq);
      const value = line.slice(eq + 1);
      say(`  ${key}=${/PASS|SECRET|TOKEN|KEY|USER|EMAIL|MAIL/i.test(key) ? (value ? "(set)" : "(empty)") : value}`);
    }
  } else say("  (no settings file found)");

  say("");
  say("LAST LINES OF THE LOG");
  const logFile = configPath ? path.join(path.dirname(configPath), "logs", "server.log") : null;
  if (logFile && fs.existsSync(logFile)) {
    const tail = fs.readFileSync(logFile, "utf8").split(/\r?\n/).slice(-200);
    for (const l of tail) say("  " + l);
  } else say("  (no log file found)");

  const out = flag("out");
  const text = lines.join("\n") + "\n";
  if (out) {
    fs.writeFileSync(out, text);
    console.log(`Saved: ${out}`);
  } else process.stdout.write(text);
}

const commands: Record<string, () => Promise<void>> = { setup, "reset-password": resetPassword, unlock, backup, support };

(async () => {
  if (cmd === "version" || cmd === "--version") {
    console.log(`Kash ${APP_VERSION} (data in ${DATA_DIR})`);
    return;
  }
  const run = cmd ? commands[cmd] : undefined;
  if (!run) {
    console.log("Commands: setup | reset-password <username> | unlock [<username> | --all] | backup | support | version");
    process.exitCode = cmd ? 1 : 0;
    return;
  }
  await run();
})()
  .catch((err) => {
    console.error(`\nStopped: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  })
  .finally(() => {
    // the program keeps timers for the server's sake; a one-off job should end when it is done
    setTimeout(() => process.exit(process.exitCode ?? 0), 50);
  });
