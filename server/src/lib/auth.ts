import jwt from "jsonwebtoken";
import { Request, Response, NextFunction } from "express";
import { ApiError } from "./errors";

// In a real hosted app this would be a long random secret kept out of code.
// Since this system runs entirely on your own machine with no public
// internet exposure, a fixed secret here is fine — nobody outside your
// computer can ever reach this server to attempt to forge a token.
const JWT_SECRET = process.env.JWT_SECRET || "mm-clothing-local-secret-change-if-you-ever-host-this";

export type UserRole = "admin" | "staff";

export interface AuthUser {
  id: number;
  username: string;
  role: UserRole;
  name: string | null;
  // An admin working the till: the session is staff-level (so the server really does refuse
  // admin actions), but it is still that admin — their name goes on the sales they ring up.
  cashier_mode?: boolean;
}

export function signToken(user: AuthUser): string {
  return jwt.sign(user, JWT_SECRET, { expiresIn: "12h" });
}

// Extends Express's Request type so req.user is recognized by TypeScript
// everywhere after the requireAuth middleware runs.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      // The admin who OK'd this one action at a cashier's screen with their password (see approval.ts).
      approver?: AuthUser;
    }
  }
}

// THE LOGIN COOKIE. In a browser the login token lives in a cookie the page's own code can never read (HttpOnly), so even if a script
// were ever injected into a page it could not steal the session. It is only sent to this server, for the same site (SameSite=Lax), and
// over HTTPS only when the system is reached over HTTPS (Secure — a browser refuses a Secure cookie on plain http, so it is added only
// when the connection really is HTTPS, or when COOKIE_SECURE=1 says it is hosted behind HTTPS).
// Scripts and other programs can still send "Authorization: Bearer <token>" instead, as before.
export const SESSION_COOKIE = "mm_session";
const SESSION_HOURS = 12; // the same as the token's own life

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

const cookieSecure = (req: Request) => process.env.COOKIE_SECURE === "1" || req.secure;

export function setSessionCookie(req: Request, res: Response, token: string) {
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: cookieSecure(req), maxAge: SESSION_HOURS * 3600 * 1000, path: "/" });
}

export function clearSessionCookie(req: Request, res: Response) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: "lax", secure: cookieSecure(req), path: "/" });
}

// A web page (the app) rather than a script: pages always send an Origin, and the app marks its own requests with X-MM-Client.
export const isBrowserRequest = (req: Request) => Boolean(req.headers.origin) || req.headers["x-mm-client"] === "web";

// Starts a session: signs the token, puts it in the cookie, and builds the answer. A browser gets the cookie only (the token is never
// handed to the page's code); a script that sent no Origin also gets the token in the answer, to use as a Bearer header.
export function startSession(req: Request, res: Response, user: AuthUser, extra: Record<string, unknown> = {}) {
  const token = signToken(user);
  setSessionCookie(req, res, token);
  return { ...(isBrowserRequest(req) ? {} : { token }), user, ...extra };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Reads the login — the "Authorization: Bearer <token>" header, or else the login cookie — verifies it, and attaches the decoded user to
// req.user. Every protected route needs this middleware to run first.
//
// A cookie is sent by the browser on its own, so a request that changes something and arrives with only the cookie must also carry the
// app's own header (X-MM-Client). Another website can't add a custom header without the server's permission (see lib/security.ts), so
// this is what stops a foreign page from making your logged-in browser do something. A Bearer token is never sent on its own, so it
// needs no such check.
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  let token: string | null = null;
  let viaCookie = false;
  if (header?.startsWith("Bearer ")) {
    token = header.slice("Bearer ".length);
  } else {
    token = readCookie(req.headers.cookie, SESSION_COOKIE);
    viaCookie = token !== null;
  }
  if (!token) throw new ApiError(401, "Not logged in");

  let decoded: AuthUser;
  try {
    decoded = jwt.verify(token, JWT_SECRET) as AuthUser;
  } catch {
    throw new ApiError(401, "Session expired or invalid — please log in again");
  }
  if (viaCookie && !SAFE_METHODS.has(req.method) && req.headers["x-mm-client"] !== "web") {
    throw new ApiError(403, "That request didn't come from the app, so it was refused.", "csrf");
  }
  req.user = decoded;
  next();
}

// Restricts a route to specific roles. Use after requireAuth.
// Example: router.post("/", requireAuth, requireRole("admin"), handler)
export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      throw new ApiError(401, "Not logged in");
    }
    if (!allowedRoles.includes(req.user.role)) {
      throw new ApiError(403, "You don't have permission to do this");
    }
    next();
  };
}
