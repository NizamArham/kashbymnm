import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "../db/connection";
import { startSession, clearSessionCookie, requireAuth, requireRole } from "../lib/auth";
import { ApiError, asyncHandler } from "../lib/errors";
import { logAudit, logSystemAudit } from "../lib/auditLog";
import { findAdminByPassword } from "../lib/approval";
import { passwordProblem } from "../lib/passwordPolicy";
import { setPassword, markMustChange, hashPassword, DUMMY_HASH } from "../lib/accountSecurity";
import {
  assertOpen,
  recordFailure,
  clearFailures,
  userKey,
  clientIp,
  auditLocked,
  unlockLogin,
  unlockUserId,
  lockedLogins,
  passwordDoorOpen,
  passwordWasRight,
  passwordWasWrong,
} from "../lib/loginGuard";

export const authRouter = Router();

// The very first account ever created for this shop (Nizam Arham) — the
// actual owner's login. Hardcoded so it can never be demoted or deleted
// through the app, no matter who else becomes an admin later.
const PROTECTED_ADMIN_ID = 1;

const loginInput = z.object({
  username: z.string().min(1).max(100),
  password: z.string().min(1).max(1000),
});

// What the sign-in screen says when a door is shut (the same words whether or not the username is a real one).
const LOGIN_USER_LOCKED = "Too many wrong tries for this login. Please wait {wait} and try again, or ask an admin to unlock it.";
const LOGIN_IP_LOCKED = "Too many wrong tries from this computer. Please wait {wait} and try again.";

const createUserInput = z.object({
  username: z.string().min(3),
  password: z.string().min(1, "Enter a first password"),
  role: z.enum(["admin", "staff"]),
  name: z.string().optional(),
  job_title: z.string().optional(),
  joined_date: z.string().optional(),
  nic: z.string().optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  salary: z.number().nonnegative().optional(),
  bank_name: z.string().optional(),
  bank_account_no: z.string().optional(),
  bank_account_name: z.string().optional(),
  reports_to: z.number().int().positive().optional(),
});

// Same fields, all optional — used for editing an existing profile.
// Username is editable here (unlike at creation, it's not required) so an
// admin can fix or rename a login the same way they'd reset its password.
const updateUserInput = createUserInput.partial().omit({ password: true });

// Basic HR fields any staff member can see about themself or a colleague
// — no salary, no bank details. Admins get the full row via a separate
// select; this is what a non-admin's own profile (and any lookups like
// "who does this person report to") is built from.
const BASIC_FIELD_LIST = ["id", "username", "role", "name", "job_title", "joined_date", "nic", "phone", "address", "reports_to", "created_at"];
const FULL_FIELD_LIST = [...BASIC_FIELD_LIST, "salary", "bank_name", "bank_account_no", "bank_account_name"];

function selectClause(fields: string[], alias: string): string {
  return fields.map((f) => `${alias}.${f}`).join(", ");
}

// POST /api/auth/login
authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const data = loginInput.parse(req.body);
    const ip = clientIp(req);
    const who = userKey(data.username);

    // Too many wrong tries and the door stays shut — even for the right password — until the time is up (or an admin unlocks it).
    assertOpen("login-ip", ip, LOGIN_IP_LOCKED);
    assertOpen("login-user", who, LOGIN_USER_LOCKED);

    const user = db
      .prepare(`SELECT * FROM users WHERE username = ?`)
      .get(data.username) as any;

    // A username that doesn't exist is checked against a dummy hash, so it takes as long (and answers the same) as a real one.
    const valid = bcrypt.compareSync(data.password, user ? user.password_hash : DUMMY_HASH) && Boolean(user);
    if (!valid) {
      if (recordFailure("login-user", who) && user) {
        auditLocked(`The login "${user.username}" was locked after too many wrong passwords (from ${ip})`, user.id);
      }
      if (recordFailure("login-ip", ip)) auditLocked(`Sign-in attempts from ${ip} were locked after too many wrong passwords`);
      // the try that shuts the door says so at once
      assertOpen("login-user", who, LOGIN_USER_LOCKED);
      assertOpen("login-ip", ip, LOGIN_IP_LOCKED);
      throw new ApiError(401, "Incorrect username or password");
    }
    clearFailures("login-user", who);

    // A password that wouldn't be accepted today (an old short one, or the one the system started with) is allowed in once — to choose a
    // better one. Until then the server lets this session do nothing else.
    if (user.must_change_password !== 1 && passwordProblem(data.password, { username: user.username, name: user.name })) {
      markMustChange(user.id);
      user.must_change_password = 1;
    }

    // Record this login so the person's profile can show a real activity
    // log (when they logged in, and for how long once they log out).
    const loginResult = db.prepare(`INSERT INTO login_activity (user_id) VALUES (?)`).run(user.id);

    // The browser gets the login as a protected cookie; a script also gets the token (see startSession).
    res.json(
      startSession(
        req,
        res,
        { id: user.id, username: user.username, role: user.role, name: user.name, must_change_password: user.must_change_password === 1 },
        { login_activity_id: loginResult.lastInsertRowid }
      )
    );
  })
);

// POST /api/auth/logout — records the logout timestamp against the login
// row created at sign-in, so a session's duration can be shown later.
authRouter.post(
  "/logout",
  requireAuth,
  asyncHandler(async (req, res) => {
    const bodySchema = z.object({ login_activity_id: z.number().int().positive().optional() });
    const { login_activity_id } = bodySchema.parse(req.body);

    if (login_activity_id) {
      db.prepare(`UPDATE login_activity SET logout_at = datetime('now', '+330 minutes') WHERE id = ? AND user_id = ?`).run(
        login_activity_id,
        req.user!.id
      );
    } else {
      // Fallback: close out this user's most recent still-open session,
      // in case the frontend didn't have the id handy (e.g. after a
      // page reload wiped in-memory state).
      db.prepare(
        `UPDATE login_activity SET logout_at = datetime('now', '+330 minutes')
         WHERE user_id = ? AND logout_at IS NULL
         ORDER BY id DESC LIMIT 1`
      ).run(req.user!.id);
    }

    clearSessionCookie(req, res);
    res.status(204).send();
  })
);

// POST /api/auth/cashier-mode — an admin steps into a staff-level session to work the till. They stay
// themselves (same name on the sales, same audit trail), but the session is staff in every way the
// server checks, so admin screens and actions are really closed, not just hidden.
authRouter.post(
  "/cashier-mode",
  requireAuth,
  asyncHandler(async (req, res) => {
    const me = db.prepare(`SELECT id, username, role, name FROM users WHERE id = ?`).get(req.user!.id) as
      | { id: number; username: string; role: "admin" | "staff"; name: string | null }
      | undefined;
    if (!me || me.role !== "admin") throw new ApiError(403, "Only an admin can switch to cashier mode");

    const user = { id: me.id, username: me.username, role: "staff" as const, name: me.name, cashier_mode: true };
    if (!req.user!.cashier_mode) logAudit(req.user!, "cashier_mode_on", "staff", me.id, `${me.name ?? me.username} switched to cashier mode`);
    res.json(startSession(req, res, user));
  })
);

// POST /api/auth/exit-cashier-mode — back to the admin session. Needs the admin's own password, so
// nobody else at the till can step up to admin from a cashier-mode screen. A wrong password is a 403,
// not a 401: the app treats a 401 on a logged-in request as an expired session and signs you out.
authRouter.post(
  "/exit-cashier-mode",
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user!.cashier_mode) throw new ApiError(400, "This session isn't in cashier mode");
    const { password } = z.object({ password: z.string().min(1, "Enter your password") }).parse(req.body);

    const me = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user!.id) as any;
    if (!me || me.role !== "admin") throw new ApiError(403, "This account is no longer an admin");
    passwordDoorOpen(req);
    if (!bcrypt.compareSync(password, me.password_hash)) {
      passwordWasWrong(req);
      throw new ApiError(403, "That password isn't right");
    }
    passwordWasRight(req);

    const user = { id: me.id, username: me.username, role: "admin" as const, name: me.name };
    logAudit(req.user!, "cashier_mode_off", "staff", me.id, `${me.name ?? me.username} went back to admin`);
    res.json(startSession(req, res, user));
  })
);

// POST /api/auth/verify-admin — checks that a password is some admin's, so the approval prompt on a
// cashier's screen can say "wrong password" on the spot. Nothing is remembered: the action it unlocks
// sends the password again with its own request.
authRouter.post(
  "/verify-admin",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { password } = z.object({ password: z.string().min(1, "Enter an admin's password") }).parse(req.body);
    const admin = findAdminByPassword(password, req);
    if (!admin) throw new ApiError(403, "That isn't an admin's password.", "wrong_approval");
    res.json({ ok: true, admin_name: admin.name ?? admin.username });
  })
);

// POST /api/auth/change-password — a person changes their OWN password. Needs the current one (so a borrowed, unlocked screen can't
// quietly take over the account), holds the new one to the password rules, and keeps this session going under the new password — every
// other session of theirs is signed out. This is also the one thing a person who has to choose a password can do.
authRouter.post(
  "/change-password",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { current_password, new_password } = z
      .object({
        current_password: z.string().min(1, "Enter your current password").max(1000),
        new_password: z.string().min(1, "Enter a new password").max(1000),
      })
      .parse(req.body);

    const me = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.user!.id) as any;
    if (!me) throw new ApiError(401, "This login no longer exists — please sign in again");

    passwordDoorOpen(req);
    if (!bcrypt.compareSync(current_password, me.password_hash)) {
      passwordWasWrong(req);
      throw new ApiError(403, "That isn't your current password.", "wrong_password");
    }
    passwordWasRight(req);

    if (new_password === current_password) throw new ApiError(400, "Choose a password different from the current one", "weak_password");
    const problem = passwordProblem(new_password, { username: me.username, name: me.name });
    if (problem) throw new ApiError(400, problem, "weak_password");

    setPassword(me.id, new_password, false);
    // recorded without the person's id on it, so a login that only ever set its password can still be removed (see DELETE below)
    logSystemAudit(me.name ?? me.username, "password_changed", "staff", me.id, `${me.name ?? me.username} changed their own password`);

    // The old session ended with the change; this one carries on (still in cashier mode if that is where they were).
    const keep = req.user!;
    res.json(
      startSession(req, res, {
        id: me.id,
        username: me.username,
        role: keep.role,
        name: me.name,
        ...(keep.cashier_mode ? { cashier_mode: true } : {}),
        must_change_password: false,
      })
    );
  })
);

// GET /api/auth/me — confirms who you are, useful for the frontend on page load
authRouter.get(
  "/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(req.user);
  })
);

// POST /api/auth/users — admin-only: create a new login (e.g. a staff account)
authRouter.post(
  "/users",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const data = createUserInput.parse(req.body);

    const existing = db.prepare(`SELECT id FROM users WHERE username = ?`).get(data.username);
    if (existing) throw new ApiError(409, "That username is already taken");

    if (data.reports_to) {
      const manager = db.prepare(`SELECT id FROM users WHERE id = ?`).get(data.reports_to);
      if (!manager) throw new ApiError(400, "The selected manager does not exist");
    }

    const problem = passwordProblem(data.password, { username: data.username, name: data.name });
    if (problem) throw new ApiError(400, problem, "weak_password");

    const password_hash = hashPassword(data.password);

    // The password an admin types is only a first one: the person chooses their own when they first sign in.
    const result = db
      .prepare(
        `INSERT INTO users
           (username, password_hash, role, name, job_title, joined_date, nic, phone, address,
            salary, bank_name, bank_account_no, bank_account_name, reports_to, must_change_password, password_changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, strftime('%s','now'))`
      )
      .run(
        data.username,
        password_hash,
        data.role,
        data.name ?? null,
        data.job_title ?? null,
        data.joined_date ?? null,
        data.nic ?? null,
        data.phone ?? null,
        data.address ?? null,
        data.salary ?? null,
        data.bank_name ?? null,
        data.bank_account_no ?? null,
        data.bank_account_name ?? null,
        data.reports_to ?? null
      );

    const created = db.prepare(`SELECT ${FULL_FIELD_LIST.join(", ")} FROM users WHERE id = ?`).get(result.lastInsertRowid);
    res.status(201).json(created);
  })
);

// GET /api/auth/users — admin-only: list all logins with full HR details
// (salary/bank included), used for the admin's staff management view.
authRouter.get(
  "/users",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (_req, res) => {
    const rows = db
      .prepare(
        `SELECT ${selectClause(FULL_FIELD_LIST, "u")}, manager.name as reports_to_name
         FROM users u
         LEFT JOIN users manager ON manager.id = u.reports_to
         ORDER BY u.id`
      )
      .all() as { id: number; username: string }[];
    const locked = lockedLogins(rows);
    res.json(rows.map((r) => ({ ...r, locked_until: locked.get(r.id) ?? null })));
  })
);

// GET /api/auth/users/:id — a person's own basic profile, or an admin
// viewing anyone's full profile. Staff can only fetch their own id here;
// enforced below rather than trusting the frontend to ask nicely.
authRouter.get(
  "/users/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    const isSelf = targetId === req.user!.id;
    const isAdmin = req.user!.role === "admin";

    if (!isSelf && !isAdmin) {
      throw new ApiError(403, "You can only view your own profile");
    }

    const fields = isAdmin ? FULL_FIELD_LIST : BASIC_FIELD_LIST;
    const row = db
      .prepare(
        `SELECT ${selectClause(fields, "u")}, manager.name as reports_to_name
         FROM users u
         LEFT JOIN users manager ON manager.id = u.reports_to
         WHERE u.id = ?`
      )
      .get(targetId);

    if (!row) throw new ApiError(404, "User not found");
    res.json(row);
  })
);

// PUT /api/auth/users/:id — admin-only: edit a staff member's HR details
// (including salary/bank). Staff cannot edit their own record through
// this endpoint — per the business rule, bank detail changes go through
// an admin request, not self-service.
authRouter.put(
  "/users/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "User not found");

    const data = updateUserInput.parse(req.body);
    const merged = { ...existing, ...data };

    if (merged.reports_to && Number(merged.reports_to) === Number(req.params.id)) {
      throw new ApiError(400, "A user cannot report to themself");
    }

    if (Number(req.params.id) === PROTECTED_ADMIN_ID && merged.role !== "admin") {
      throw new ApiError(400, "The primary admin account's role can't be changed");
    }

    if (data.username && data.username !== existing.username) {
      const usernameTaken = db.prepare(`SELECT id FROM users WHERE username = ? AND id != ?`).get(data.username, req.params.id);
      if (usernameTaken) throw new ApiError(409, "That username is already taken");
    }

    db.prepare(
      `UPDATE users SET
         username = ?, name = ?, job_title = ?, joined_date = ?, nic = ?, phone = ?, address = ?,
         salary = ?, bank_name = ?, bank_account_no = ?, bank_account_name = ?, reports_to = ?, role = ?
       WHERE id = ?`
    ).run(
      merged.username,
      merged.name,
      merged.job_title,
      merged.joined_date,
      merged.nic,
      merged.phone,
      merged.address,
      merged.salary,
      merged.bank_name,
      merged.bank_account_no,
      merged.bank_account_name,
      merged.reports_to,
      merged.role,
      req.params.id
    );

    if (merged.role !== existing.role) {
      logAudit(
        req.user!,
        "staff_role_change",
        "staff",
        Number(req.params.id),
        `Changed ${existing.username}'s role from ${existing.role} to ${merged.role}`
      );
    } else {
      logAudit(req.user!, "staff_edit", "staff", Number(req.params.id), `Edited staff details for ${existing.username}`);
    }

    const updated = db.prepare(`SELECT ${FULL_FIELD_LIST.join(", ")} FROM users WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/auth/users/:id/password — admin-only: set a new password for
// a login, no old password required. This is the "staff forgot their
// password" recovery path — an admin can always reset it, since staff
// have no self-service password change of their own.
authRouter.put(
  "/users/:id/password",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT id, username, name FROM users WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "User not found");
    if (existing.id === req.user!.id) {
      throw new ApiError(400, "To change your own password use Profile → Change password (it asks for your current one).");
    }

    const { password } = z.object({ password: z.string().min(1, "Enter a new password").max(1000) }).parse(req.body);
    const problem = passwordProblem(password, { username: existing.username, name: existing.name });
    if (problem) throw new ApiError(400, problem, "weak_password");

    // A first password only: they choose their own at their next sign-in, and anywhere they were signed in with the old one ends.
    setPassword(existing.id, password, true);
    unlockLogin(existing.username);
    unlockUserId(existing.id);

    logAudit(req.user!, "staff_password_reset", "staff", Number(req.params.id), `Reset password for ${existing.username}`);

    res.status(204).send();
  })
);

// POST /api/auth/users/:id/unlock — admin-only: open a login that was locked for too many wrong passwords, without waiting.
authRouter.post(
  "/users/:id/unlock",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const target = db.prepare(`SELECT id, username, name FROM users WHERE id = ?`).get(req.params.id) as any;
    if (!target) throw new ApiError(404, "User not found");
    unlockLogin(target.username);
    unlockUserId(target.id);
    logAudit(req.user!, "login_unlocked", "staff", target.id, `Unlocked the login ${target.username}`);
    res.status(204).send();
  })
);

// DELETE /api/auth/users/:id — admin-only: remove a login
authRouter.delete(
  "/users/:id",
  requireAuth,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT * FROM users WHERE id = ?`).get(req.params.id);
    if (!existing) throw new ApiError(404, "User not found");

    if (Number(req.params.id) === PROTECTED_ADMIN_ID) {
      throw new ApiError(403, "The primary admin account can't be removed");
    }

    // Attendance is real payroll history, not disposable — unlike
    // login_activity below, it's never safe to silently delete just
    // because the account is going away.
    const attendanceCount = db.prepare(`SELECT COUNT(*) as cnt FROM attendance WHERE user_id = ?`).get(req.params.id) as {
      cnt: number;
    };
    if (attendanceCount.cnt > 0) {
      throw new ApiError(
        409,
        `This staff member has ${attendanceCount.cnt} attendance record(s) on file. Removing their login would leave that history pointing at nobody, so it can't be done while it exists.`
      );
    }

    // login_activity is only ever read back through this same user's own
    // profile page — once the account is gone there's nothing left to
    // view it against, so it's safe (and necessary) to clear before the
    // FK on user_id would otherwise block the delete below.
    db.prepare(`DELETE FROM login_activity WHERE user_id = ?`).run(req.params.id);
    db.prepare(`DELETE FROM users WHERE id = ?`).run(req.params.id);
    res.status(204).send();
  })
);

// GET /api/auth/users/:id/activity — a person's own login history, or an
// admin viewing anyone's. This is what the profile's "Activity Log" tab
// is built from — when they logged in and out, and for how long.
authRouter.get(
  "/users/:id/activity",
  requireAuth,
  asyncHandler(async (req, res) => {
    const targetId = parseInt(req.params.id, 10);
    const isSelf = targetId === req.user!.id;
    const isAdmin = req.user!.role === "admin";

    if (!isSelf && !isAdmin) {
      throw new ApiError(403, "You can only view your own activity log");
    }

    const rows = db
      .prepare(`SELECT * FROM login_activity WHERE user_id = ? ORDER BY login_at DESC LIMIT 100`)
      .all(targetId);

    res.json(rows);
  })
);
