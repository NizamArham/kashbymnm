import { Request } from "express";
import { db } from "../db/connection";
import { ApiError } from "./errors";
import { logSystemAudit } from "./auditLog";

// STOPPING PASSWORD GUESSING. A password can be guessed anywhere the system asks for one: the sign-in screen, the admin-password prompt a
// cashier sees at the till, "back to admin" from cashier mode, and the "current password" box when changing one. Every one of them counts
// wrong tries here, and after too many the door shuts for a while — even for the right password, or guessing would simply continue.
//
// The count is kept in the database (table login_failures), not in memory, so restarting the server doesn't wipe it. There are two kinds
// of counter for each door: one for the LOGIN being tried (so one account can't be hammered from many computers) and one for the COMPUTER
// trying (so one computer can't try many accounts). Unknown usernames are counted the same way as real ones, so the answer never tells
// someone which usernames exist.
//
// An admin can open a locked login early (Staff page → Unlock); on the server itself `node scripts/unlock-logins.cjs` opens them all.

export type Scope = "login-user" | "login-ip" | "pw-user" | "pw-ip";

interface Rule {
  max: number; // wrong tries allowed within the window
  windowMs: number;
  lockMs: (lockouts: number) => number; // how long it stays shut; lockouts = how many times in the last day, this one included
}

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

export const RULES: Record<Scope, Rule> = {
  // five wrong passwords for one login → 15 minutes (an hour if it keeps happening)
  "login-user": { max: 5, windowMs: 15 * MIN, lockMs: (n) => (n >= 3 ? 60 * MIN : 15 * MIN) },
  // one computer trying a lot of different logins (30 is far above anything a person does, so a shared shop computer is safe)
  "login-ip": { max: 30, windowMs: 15 * MIN, lockMs: () => 15 * MIN },
  // the admin-password prompt / exit cashier mode / change password: five wrong tries for one signed-in person
  "pw-user": { max: 5, windowMs: 5 * MIN, lockMs: (n) => (n >= 3 ? 60 * MIN : 10 * MIN) },
  "pw-ip": { max: 20, windowMs: 15 * MIN, lockMs: () => 15 * MIN },
};

db.exec(`
  CREATE TABLE IF NOT EXISTS login_failures (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    fails INTEGER NOT NULL DEFAULT 0,
    window_start INTEGER NOT NULL,
    locked_until INTEGER NOT NULL DEFAULT 0,
    lockouts INTEGER NOT NULL DEFAULT 0,
    last_lockout_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  );
`);

type Row = {
  fails: number;
  window_start: number;
  locked_until: number;
  lockouts: number;
  last_lockout_at: number;
};

const getRow = (scope: Scope, key: string) =>
  db.prepare(`SELECT fails, window_start, locked_until, lockouts, last_lockout_at FROM login_failures WHERE scope = ? AND key = ?`).get(scope, key) as Row | undefined;

// A username as the counters see it: "Admin " and "admin" are the same login.
export const userKey = (username: string) => username.trim().toLowerCase().slice(0, 100);

// Milliseconds left on the lock, 0 if open.
export function lockedFor(scope: Scope, key: string): number {
  const row = getRow(scope, key);
  if (!row) return 0;
  return Math.max(0, row.locked_until - Date.now());
}

export function waitText(ms: number): string {
  const mins = Math.ceil(ms / MIN);
  return mins <= 1 ? "a minute" : `${mins} minutes`;
}

// Throws the "locked" answer if the door is shut. `message` says it in the screen's own words, with {wait} for the time left.
export function assertOpen(scope: Scope, key: string, message: string) {
  const left = lockedFor(scope, key);
  if (left > 0) {
    throw new ApiError(429, message.replace("{wait}", waitText(left)), "locked", { retry_after_seconds: Math.ceil(left / 1000) });
  }
}

// Counts one wrong try. Returns true if this try is the one that shut the door.
export function recordFailure(scope: Scope, key: string): boolean {
  const rule = RULES[scope];
  const now = Date.now();
  return db.transaction(() => {
    const row = getRow(scope, key);
    let fails = 1;
    let windowStart = now;
    if (row && row.locked_until <= now && now - row.window_start <= rule.windowMs) {
      fails = row.fails + 1;
      windowStart = row.window_start;
    }
    let lockedUntil = row && row.locked_until > now ? row.locked_until : 0;
    let lockouts = row && now - row.last_lockout_at <= DAY ? row.lockouts : 0;
    let lastLockoutAt = row?.last_lockout_at ?? 0;
    let shut = false;
    if (fails >= rule.max) {
      lockouts += 1;
      lockedUntil = now + rule.lockMs(lockouts);
      lastLockoutAt = now;
      fails = 0;
      windowStart = now;
      shut = true;
    }
    db.prepare(
      `INSERT INTO login_failures (scope, key, fails, window_start, locked_until, lockouts, last_lockout_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, key) DO UPDATE SET fails = excluded.fails, window_start = excluded.window_start, locked_until = excluded.locked_until,
         lockouts = excluded.lockouts, last_lockout_at = excluded.last_lockout_at, updated_at = excluded.updated_at`
    ).run(scope, key, fails, windowStart, lockedUntil, lockouts, lastLockoutAt, now);
    return shut;
  })();
}

// A right password: this person's wrong-try count starts over (a lock that is still running is not lifted by this — the door was refused
// before the password was even looked at).
export function clearFailures(scope: Scope, key: string) {
  db.prepare(`DELETE FROM login_failures WHERE scope = ? AND key = ? AND locked_until <= ?`).run(scope, key, Date.now());
}

// An admin opening a login early. Also clears the repeat-offence count, so it starts fresh.
export function unlockLogin(username: string): boolean {
  const r = db.prepare(`DELETE FROM login_failures WHERE scope IN ('login-user', 'pw-user') AND key = ?`).run(userKey(username));
  return r.changes > 0;
}

// For a signed-in person (by id): the same, for the password prompts.
export function unlockUserId(userId: number) {
  db.prepare(`DELETE FROM login_failures WHERE scope = 'pw-user' AND key = ?`).run(String(userId));
}

// Which of these logins are locked right now, and until when (ISO time) — for the Staff page.
export function lockedLogins(users: { id: number; username: string }[]): Map<number, string> {
  const out = new Map<number, string>();
  const now = Date.now();
  for (const u of users) {
    const a = getRow("login-user", userKey(u.username));
    const b = getRow("pw-user", String(u.id));
    const until = Math.max(a?.locked_until ?? 0, b?.locked_until ?? 0);
    if (until > now) out.set(u.id, new Date(until).toISOString());
  }
  return out;
}

// What the audit log says when a door shuts (the person who was locked out can't be a "staff member" — often it isn't anyone we know).
export function auditLocked(what: string, entityId: number | null = null) {
  logSystemAudit("Login protection", "login_locked", "login", entityId, what);
}

// The computer a request came from, as the counters see it (the server's own view of the connection; a header from the other side
// can't be trusted to name it).
export const clientIp = (req: Request) => (req.ip ?? req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");

// THE PASSWORD PROMPTS: a signed-in person is asked for a password (an admin's at the till, their own to leave cashier mode, their
// current one to change it). Call before looking at the password, again after a wrong one, and after a right one.
const PROMPT_LOCKED = "Too many wrong passwords. Please wait {wait} and try again.";

export function passwordDoorOpen(req: Request) {
  assertOpen("pw-user", String(req.user!.id), PROMPT_LOCKED);
  assertOpen("pw-ip", clientIp(req), PROMPT_LOCKED);
}

export function passwordWasWrong(req: Request) {
  const who = req.user!;
  if (recordFailure("pw-user", String(who.id))) {
    auditLocked(`${who.name ?? who.username} was locked out of password prompts after too many wrong passwords`, who.id);
  }
  if (recordFailure("pw-ip", clientIp(req))) {
    auditLocked(`Password prompts from ${clientIp(req)} were locked after too many wrong passwords`);
  }
  passwordDoorOpen(req); // if that was the try that shut it, say so now
}

export function passwordWasRight(req: Request) {
  clearFailures("pw-user", String(req.user!.id));
}

// Old rows are only useful for a day: sweep them out now and then so the table stays small.
function sweep() {
  const now = Date.now();
  db.prepare(`DELETE FROM login_failures WHERE locked_until <= ? AND updated_at < ?`).run(now, now - DAY);
}
sweep();
setInterval(sweep, 60 * MIN).unref();
