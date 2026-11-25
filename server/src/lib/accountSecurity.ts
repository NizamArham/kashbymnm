import bcrypt from "bcryptjs";
import { db } from "../db/connection";
import { DEFAULT_PASSWORD } from "./seedDefaults";

// What the system remembers about each login's password, beyond the password itself:
//   must_change_password — 1 until the person has chosen their own. Set when an admin creates the login or resets its password (the
//                          password the admin typed is only a first one), and at sign-in when the password they typed wouldn't pass
//                          today's rules (an old short one, or the one the system started with). While it is set the server lets the
//                          person do nothing but change their password (see requireAuth).
//   password_changed_at  — when (seconds) the password last changed. Any session that began before that moment stops working, so
//                          resetting a password also signs out whoever was using the old one.
//
// Additive lazy migration, like the other modules that grew the schema.
{
  const cols = db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (cols.length > 0) {
    if (!cols.some((c) => c.name === "must_change_password")) db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
    if (!cols.some((c) => c.name === "password_changed_at")) db.exec(`ALTER TABLE users ADD COLUMN password_changed_at INTEGER`);
  }
}

const HASH_ROUNDS = 10;
export const hashPassword = (password: string) => bcrypt.hashSync(password, HASH_ROUNDS);

// Sets a login's password. `mustChange` = the person has to replace it at their next step (an admin chose it, not them).
export function setPassword(userId: number, password: string, mustChange: boolean) {
  db.prepare(`UPDATE users SET password_hash = ?, must_change_password = ?, password_changed_at = ? WHERE id = ?`).run(
    hashPassword(password),
    mustChange ? 1 : 0,
    Math.floor(Date.now() / 1000),
    userId
  );
}

export function markMustChange(userId: number) {
  db.prepare(`UPDATE users SET must_change_password = 1 WHERE id = ?`).run(userId);
}

// A dummy hash, so signing in with a username that doesn't exist takes as long as a real one (the answer's timing gives nothing away).
export const DUMMY_HASH = hashPassword("not-a-real-password-just-for-timing");

// A reminder in the server's log while any login still has the password the system started with.
setImmediate(() => {
  try {
    const rows = db.prepare(`SELECT username, password_hash FROM users`).all() as { username: string; password_hash: string }[];
    const stillDefault = rows.filter((r) => bcrypt.compareSync(DEFAULT_PASSWORD, r.password_hash)).map((r) => r.username);
    if (stillDefault.length > 0) {
      console.warn(`⚠  Login "${stillDefault.join('", "')}" still has the password the system started with. Sign in and choose your own (Profile → Change password).`);
    }
  } catch {
    // only a reminder
  }
});
