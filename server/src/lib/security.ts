import cors from "cors";
import { NextFunction, Request, Response } from "express";

// WHICH WEBSITES MAY USE THE SYSTEM.
//
// The app in a browser talks to this server from a web page, and a browser will let ANY website do that unless the server says otherwise
// (that is what the old open `cors()` allowed). Now only the shop's own app may: a page whose address is
//
//   · listed in ALLOWED_ORIGINS in server/.env (comma-separated, e.g. https://pos.example.com) — what you set when it is hosted; or
//   · the app on the shop's own network: `localhost`, a private address (192.168.x.x, 10.x.x.x, 172.16-31.x.x), a `.local` / `.lan` name
//     or a single-word name, on the app's usual port (5173, 4173 or the server's own) — AND on the same machine the request is sent to
//     (the app always calls the machine it was opened from), so another device's page, or an attacker's site that points its name at this
//     machine, is not accepted. CORS_ALLOW_LAN=0 turns this local rule off (use it when hosting); UI_PORTS adds ports.
//
// Requests that carry no Origin header (scripts, the courier's webhook, tests) are not browser pages and are not affected.

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./];

const list = (name: string): string[] =>
  (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

// A name that only makes sense inside a shop's own network.
function isShopHostName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return PRIVATE_V4.some((r) => r.test(h));
  return !h.includes(".") && !h.includes(":"); // a single word, like a computer's name
}

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  // "[::1]:4000" or "192.168.1.5:4000" or "shop.local"
  const m = hostHeader.match(/^\[([^\]]+)\](?::\d+)?$/) ?? hostHeader.match(/^([^:]+)(?::\d+)?$/);
  return (m?.[1] ?? "").toLowerCase();
}

export function originAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true; // not a web page
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // "null" (a file or sandboxed page) and anything unreadable
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (list("ALLOWED_ORIGINS").includes(`${url.protocol}//${url.host}`)) return true;
  if (process.env.CORS_ALLOW_LAN === "0") return false;

  const ports = new Set(["5173", "4173", String(process.env.PORT || 4000), ...list("UI_PORTS")]);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const pageHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return isShopHostName(pageHost) && pageHost === hostnameOf(hostHeader) && ports.has(port);
}

// CORS: tells the browser which pages may read the answers, and lets them send the login cookie.
export const corsMiddleware = cors((req, callback) => {
  const origin = req.headers.origin;
  callback(null, {
    origin: origin && originAllowed(origin, req.headers.host) ? origin : false,
    credentials: true,
    maxAge: 600,
  });
});

// The server's own refusal, for a page that isn't the shop's app: CORS only stops a page from READING an answer, not from sending the
// request, so anything from a foreign page is turned away here before it does anything. The courier's webhook and the health check are
// exempt (they are not web pages, and the webhook has its own secret).
export function blockForeignWebsites(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  if (!origin || originAllowed(origin, req.headers.host)) return next();
  if (req.path.startsWith("/api/webhooks/") || req.path === "/api/health") return next();
  res.status(403).json({
    error: "This website address isn't allowed to use the system. If it is yours, add it to ALLOWED_ORIGINS in server/.env.",
    code: "origin_not_allowed",
  });
}
