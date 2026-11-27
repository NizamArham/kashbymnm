import "dotenv/config";
import express from "express";
import helmet from "helmet";
import { corsMiddleware, blockForeignWebsites } from "./lib/security";
import { errorHandler } from "./lib/errors";

import { businessInfoRouter } from "./routes/businessInfo";
import { appSettingsRouter } from "./routes/appSettings";
import { customersRouter } from "./routes/customers";
import { suppliersRouter } from "./routes/suppliers";
import { productsRouter } from "./routes/products";
import { categoriesRouter } from "./routes/categories";
import { findRouter } from "./routes/find";
import { analyticsRouter } from "./routes/analytics";
import { inventoryRouter } from "./routes/inventory";
import { salesRouter } from "./routes/sales";
import { purchasesRouter } from "./routes/purchases";
import { supplierPaymentsRouter } from "./routes/supplierPayments";
import { chequesRouter } from "./routes/cheques";
import { deliveriesRouter } from "./routes/deliveries";
import { courierReconciliationRouter } from "./routes/courierReconciliation";
import { cashBookRouter } from "./routes/cashBook";
import { authRouter } from "./routes/auth";
import { returnsRouter } from "./routes/returns";
import { attendanceRouter } from "./routes/attendance";
import { couponsRouter } from "./routes/coupons";
import { auditLogRouter } from "./routes/auditLog";
import { backupRouter } from "./routes/backup";
import { giftVouchersRouter } from "./routes/giftVouchers";
import { deliveryPartnersRouter } from "./routes/deliveryPartners";
import { webhooksRouter } from "./routes/webhooks";
import { exchangesRouter } from "./routes/exchanges";
import { stockRecountsRouter } from "./routes/stockRecounts";
import { shrinkageRouter } from "./routes/shrinkage";
import { returnPickupsRouter } from "./routes/returnPickups";
import { manualItemsRouter } from "./routes/manualItems";
import { startCourierSync } from "./lib/courierSync";
import { startAutoBackup } from "./lib/autoBackup";
import { serveClient } from "./lib/staticApp";
import { brandingRouter } from "./routes/branding";
import { importRouter } from "./routes/imports";
import { requireAuth, requireRole } from "./lib/auth";
import { APP_VERSION } from "./lib/version";

const app = express();
const PORT = process.env.PORT || 4000;
// All the network's addresses by default (the till, a phone and a laptop on the shop's Wi-Fi all reach it). HOST=127.0.0.1 keeps it to
// this machine only — what you want when a web server (Caddy, nginx) on the same machine is the only thing facing the network.
const HOST = process.env.HOST?.trim() || "0.0.0.0";

// BEHIND A WEB SERVER. When the system is hosted, a proxy (Caddy, nginx...) on the same machine takes the HTTPS and passes requests on,
// stamping each with X-Forwarded-For / -Proto. TRUST_PROXY=1 says "the proxy is on this machine, believe those stamps": the sign-in
// protection then sees the real visitor's address instead of the proxy's, and cookies are marked Secure when the visitor used HTTPS.
// (Any other value is passed to Express as it is — a list of trusted proxy addresses.) Leave it unset otherwise: anyone could fake a stamp.
const TRUST_PROXY = process.env.TRUST_PROXY?.trim() ?? "";
const behindProxy = TRUST_PROXY !== "" && !["0", "false", "no", "off"].includes(TRUST_PROXY.toLowerCase());
if (behindProxy) app.set("trust proxy", ["1", "true", "yes"].includes(TRUST_PROXY.toLowerCase()) ? "loopback" : TRUST_PROXY);

// Fardar's status callback reaches this machine through a public tunnel
// (ngrok etc.), which would otherwise put the whole API on the internet.
// A tunnel stamps every request it forwards with X-Forwarded-For, which
// requests straight from this machine or the shop's network never carry —
// so anything that came through one may only reach the webhook routes.
// (Not applied when TRUST_PROXY is set: then every request comes through the proxy, and the proxy is the thing facing the internet.)
app.use((req, res, next) => {
  if (behindProxy) return next();
  const viaTunnel = Boolean(req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]);
  if (viaTunnel && !req.path.startsWith("/api/webhooks/")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  next();
});

// Security headers on every answer (no sniffing, no framing, no referrer, HTTPS-only hint for when it is hosted...). The API only ever
// returns data or files, never a page, so its content policy allows nothing to load.
app.disable("x-powered-by");
app.use(
  helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } },
    hsts: { maxAge: 15552000, includeSubDomains: false },
    crossOriginResourcePolicy: { policy: "same-site" },
    frameguard: { action: "deny" },
    referrerPolicy: { policy: "no-referrer" },
  })
);
// Only the shop's own app (and addresses listed in ALLOWED_ORIGINS) may use the system from a web page — see lib/security.ts.
app.use(corsMiddleware);
app.use(blockForeignWebsites);
// Importing a shop's spreadsheets (Settings → Import data) sends whole files, so that one route takes a bigger body than the rest — and only
// after the login has been checked, so nobody can make the server read a big body without signing in as an admin first.
app.use("/api/import", requireAuth, requireRole("admin"), express.json({ limit: "12mb" }), importRouter);

// Large enough for the shop's logo picture (a few hundred KB); everything else sent is tiny.
app.use(express.json({ limit: "1mb" }));





// Simple health check — useful to confirm the server is actually running
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", version: APP_VERSION, time: new Date().toISOString() });
});

// The one thing shown before signing in: the shop's name (see routes/branding.ts).
app.use("/api/branding", brandingRouter);
app.use("/api/auth", authRouter);
app.use("/api/business-info", businessInfoRouter);
app.use("/api/app-settings", appSettingsRouter);
app.use("/api/customers", customersRouter);
app.use("/api/suppliers", suppliersRouter);
app.use("/api/products", productsRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/find", findRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/sales", salesRouter);
app.use("/api/returns", returnsRouter);
app.use("/api/purchases", purchasesRouter);
app.use("/api/supplier-payments", supplierPaymentsRouter);
app.use("/api/cheques", chequesRouter);
app.use("/api/deliveries", deliveriesRouter);
app.use("/api/courier-reconciliation", courierReconciliationRouter);
app.use("/api/cash-book", cashBookRouter);
app.use("/api/attendance", attendanceRouter);
app.use("/api/coupons", couponsRouter);
app.use("/api/audit-log", auditLogRouter);
app.use("/api/backup", backupRouter);
app.use("/api/gift-vouchers", giftVouchersRouter);
app.use("/api/delivery-partners", deliveryPartnersRouter);
app.use("/api/exchanges", exchangesRouter);
app.use("/api/stock-recounts", stockRecountsRouter);
app.use("/api/shrinkage", shrinkageRouter);
app.use("/api/return-pickups", returnPickupsRouter);
app.use("/api/manual-items", manualItemsRouter);
// Called by outside services rather than logged-in staff, so each route
// guards itself (a secret in its address) — see routes/webhooks.ts.
app.use("/api/webhooks", webhooksRouter);

// The web app itself, when it has been built (an installed copy): everything that isn't /api. See lib/staticApp.ts.
const servingApp = serveClient(app);

// Must be registered last — Express error-handling middleware.
app.use(errorHandler);

app.listen(Number(PORT), HOST, () => {
  console.log(`Kash server v${APP_VERSION} running at http://localhost:${PORT}${servingApp ? " (with the web app)" : ""}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
  startCourierSync();
  startAutoBackup();
});
