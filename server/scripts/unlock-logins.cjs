// Opens logins that were locked after too many wrong passwords — for the day nobody can sign in to unlock them from the Staff page
// (for example the only admin typed their password wrong too often). Run it on the machine the system is installed on.
//
//   node scripts/unlock-logins.cjs                 shows what is locked (changes nothing)
//   node scripts/unlock-logins.cjs --all           opens every locked login and every locked computer
//   node scripts/unlock-logins.cjs <username>      opens just that login
// Add --db <file> to work on a copy of the database instead.
//
// Only the "wrong tries" counters are cleared. No password is changed or shown.

const path = require("path");
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const dbArg = args.indexOf("--db");
const DB_FILE = dbArg >= 0 ? args[dbArg + 1] : path.join(__dirname, "..", "data", "mm-clothing.db");
const rest = args.filter((a, i) => !(dbArg >= 0 && (i === dbArg || i === dbArg + 1)));
const ALL = rest.includes("--all");
const username = rest.find((a) => !a.startsWith("--"));

const db = new Database(DB_FILE);
const has = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'login_failures'`).get();
if (!has) {
  console.log("Nothing is locked (the lock table doesn't exist yet — the server has never recorded a wrong password).");
  process.exit(0);
}

const now = Date.now();
const locked = db.prepare(`SELECT scope, key, locked_until FROM login_failures WHERE locked_until > ? ORDER BY locked_until DESC`).all(now);
const label = { "login-user": "login", "login-ip": "computer (sign-in)", "pw-user": "password prompts for user id", "pw-ip": "computer (password prompts)" };

console.log(locked.length === 0 ? "Nothing is locked right now." : "Locked right now:");
for (const r of locked) {
  const mins = Math.ceil((r.locked_until - now) / 60000);
  console.log(`  ${label[r.scope] ?? r.scope}: ${r.key}  — ${mins} more minute(s)`);
}

if (!ALL && !username) {
  if (locked.length > 0) console.log('\nTo open them:  node scripts/unlock-logins.cjs --all     or     node scripts/unlock-logins.cjs <username>');
  process.exit(0);
}

let changes;
let what;
if (ALL) {
  changes = db.prepare(`DELETE FROM login_failures`).run().changes;
  what = "every locked login and computer";
} else {
  const user = db.prepare(`SELECT id, username FROM users WHERE lower(username) = lower(?)`).get(username);
  const key = username.trim().toLowerCase();
  changes = db.prepare(`DELETE FROM login_failures WHERE scope = 'login-user' AND key = ?`).run(key).changes;
  if (user) changes += db.prepare(`DELETE FROM login_failures WHERE scope = 'pw-user' AND key = ?`).run(String(user.id)).changes;
  what = `the login "${username}"`;
  if (!user) console.log(`(No login called "${username}" exists — cleared any counter under that name anyway.)`);
}

db.prepare(`INSERT INTO audit_log (staff_id, staff_name, action, entity_type, entity_id, description) VALUES (NULL, ?, 'login_unlocked', 'login', NULL, ?)`).run(
  "Server console",
  `Opened ${what} from the server console`
);
console.log(`\nOpened ${what} (${changes} counter(s) cleared). They can try again now.`);
