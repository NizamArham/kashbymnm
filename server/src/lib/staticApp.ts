import fs from "fs";
import path from "path";
import express, { Express, NextFunction, Request, Response } from "express";
import { CLIENT_DIST } from "./paths";

// SERVING THE WEB APP. An installed copy is ONE program on ONE address: this server answers /api/... with data and everything else with the
// built web app (client/dist), so the till, the phone and the owner's laptop all just open http://<this machine>:<port>. While developing
// there is no client/dist, nothing here switches on, and the web app comes from Vite on its own port as before.
//
// The page gets its own content policy (the API's is "load nothing"): only this server's own scripts and styles, no framing, and no
// connections anywhere but back here. Inline styles are allowed because React sets style attributes and the loading mark is inline CSS;
// blob: lets the PDF preview and downloads work.
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function clientIsBuilt(): boolean {
  return fs.existsSync(path.join(CLIENT_DIST, "index.html"));
}

export function serveClient(app: Express): boolean {
  if (!clientIsBuilt()) return false;

  const withPolicy = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Content-Security-Policy", APP_CSP);
    next();
  };

  // Built files have a fingerprint in their name, so a browser may keep them for good; the page itself is never kept, so an update shows
  // up at the next load.
  app.use(
    withPolicy,
    express.static(CLIENT_DIST, {
      index: false,
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        else res.setHeader("Cache-Control", "no-cache");
      },
    })
  );

  // Any other address that isn't the API is a page of the app (it has its own routes: /pos, /staff, ...). A missing FILE is a plain 404.
  app.get(/^(?!\/api(\/|$)).*/, withPolicy, (req, res, next) => {
    if (path.extname(req.path)) return next();
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(path.join(CLIENT_DIST, "index.html"));
  });

  return true;
}
