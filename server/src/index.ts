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

const app = express();
const PORT = process.env.PORT || 4000;
const HOST = "0.0.0.0";

// Fardar's status callback reaches this machine through a public tunnel
// (ngrok etc.), which would otherwise put the whole API on the internet.
// A tunnel stamps every request it forwards with X-Forwarded-For, which
// requests straight from this machine or the shop's network never carry —
// so anything that came through one may only reach the webhook routes.
app.use((req, res, next) => {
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
app.use(express.json());





// Simple health check — useful to confirm the server is actually running
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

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

// Must be registered last — Express error-handling middleware.
app.use(errorHandler);

app.listen(Number(PORT), HOST, () => {
  console.log(`M&M Clothing server running at http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
  startCourierSync();
  startAutoBackup();
});
