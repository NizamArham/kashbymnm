import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../lib/auth";
import { RETURN_SPLIT_FALLBACK, RETURN_SPLIT_KEY, ReturnSplitDefaults, getSetting, setSetting } from "../lib/appSettings";
import { CURRENCY_SYMBOL_PATTERN, REGION_PRESETS, setLogo, setRegion, shopProfile } from "../lib/shopSettings";
import { logAudit } from "../lib/auditLog";
import { db } from "../db/connection";
import { getLogo } from "../lib/shopSettings";

export const appSettingsRouter = Router();

appSettingsRouter.use(requireAuth);

const share = z.number().int().refine((n) => n === 0 || n === 50 || n === 100, "Choose Us, 50-50 or Customer");
const splitInput = z.object({ our_fault: share, customer_choice: share });

// GET /api/app-settings/courier-return-split — everyone reads it (the inspection report starts from it); only an admin changes it.
appSettingsRouter.get("/courier-return-split", (_req, res) => {
  res.json(getSetting<ReturnSplitDefaults>(RETURN_SPLIT_KEY, RETURN_SPLIT_FALLBACK));
});

appSettingsRouter.put("/courier-return-split", requireRole("admin"), (req, res) => {
  const data = splitInput.parse(req.body);
  setSetting(RETURN_SPLIT_KEY, data);
  res.json(data);
});

// WHO AND WHERE THE SHOP IS (see lib/shopSettings.ts). Everyone signed in reads it — every screen and printout needs the currency, the
// shop's name and its logo; only an admin changes it.
appSettingsRouter.get("/shop", (_req, res) => {
  res.json({ ...shopProfile(), presets: REGION_PRESETS });
});

const regionInput = z.object({
  currency_symbol: z.string().trim().regex(CURRENCY_SYMBOL_PATTERN, "The currency sign can only be letters, numbers, . $ £ € or ¥ (up to 6) — printed documents can't draw anything else"),
  currency_code: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "The currency code is three letters, like USD"),
  currency_name: z.string().trim().regex(/^[A-Za-z ]{2,20}$/, "Name the money in letters, like Dollars"),
  currency_minor: z.string().trim().regex(/^[A-Za-z ]{2,20}$/, "Name the hundredth in letters, like Cents"),
  country: z.string().trim().min(2, "Enter the country").max(60),
  waybill_prefix: z.string().trim().regex(/^[A-Za-z0-9&]{1,10}$/, "The waybill code is 1 to 10 letters or numbers, like MNM"),
  dial_code: z.string().trim().regex(/^\+\d{1,4}$/, "The phone code looks like +94"),
});

appSettingsRouter.put("/shop", requireRole("admin"), (req, res) => {
  const data = regionInput.parse(req.body);
  setRegion(data);
  logAudit(req.user!, "shop_settings_change", "settings", null, `Set the shop's country to ${data.country}, currency to ${data.currency_symbol} (${data.currency_code}, ${data.currency_name}), phone code ${data.dial_code}`);
  res.json({ ...shopProfile(), presets: REGION_PRESETS });
});

// GETTING STARTED — the short checklist a brand-new shop sees on its dashboard. It only appears for a shop that hasn't made a sale yet (one
// that is already trading never sees it) and until an admin hides it.
const HIDDEN_KEY = "getting_started_hidden";
const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;

appSettingsRouter.get("/getting-started", requireRole("admin"), (_req, res) => {
  const hidden = getSetting<boolean>(HIDDEN_KEY, false);
  const sales = count(`SELECT COUNT(*) AS n FROM sales`);
  const info = db.prepare(`SELECT address_line1, phone FROM business_info WHERE id = 1`).get() as { address_line1: string | null; phone: string | null } | undefined;
  const items = [
    { key: "details", label: "Add your shop's address and phone", hint: "They're printed on every receipt.", done: !!(info?.address_line1?.trim() || info?.phone?.trim()), to: "/settings/general" },
    { key: "logo", label: "Upload your logo", hint: "It goes at the top of receipts, slips and reports.", done: !!getLogo(), to: "/settings/general" },
    { key: "suppliers", label: "Add your suppliers", hint: "Import a spreadsheet, or add them one by one.", done: count(`SELECT COUNT(*) AS n FROM suppliers`) > 0, to: "/settings/general?tab=import" },
    { key: "products", label: "Add your products and stock", hint: "Import what's on your shelves, or add products one at a time.", done: count(`SELECT COUNT(*) AS n FROM products`) > 0, to: "/settings/general?tab=import" },
    { key: "staff", label: "Add your staff", hint: "Everyone who uses the till gets their own login.", done: count(`SELECT COUNT(*) AS n FROM users`) > 1, to: "/staff/add" },
    { key: "sale", label: "Make your first sale", hint: "Open the till and sell something.", done: sales > 0, to: "/pos" },
  ];
  res.json({ visible: !hidden && sales === 0, items });
});

appSettingsRouter.post("/getting-started/hide", requireRole("admin"), (_req, res) => {
  setSetting(HIDDEN_KEY, true);
  res.status(204).send();
});

// The shop's logo, as a picture inside the answer (a data URL) so the screens and the PDFs can use it without a separate file.
const logoInput = z.object({
  data_url: z
    .string()
    .max(700_000, "That picture is too big — use one under about 500 KB")
    .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/, "Use a PNG or JPEG picture"),
  aspect: z.number().min(0.2).max(20),
});

appSettingsRouter.put("/logo", requireRole("admin"), (req, res) => {
  const data = logoInput.parse(req.body);
  setLogo(data);
  logAudit(req.user!, "shop_settings_change", "settings", null, "Changed the shop's logo");
  res.json({ ...shopProfile(), presets: REGION_PRESETS });
});

appSettingsRouter.delete("/logo", requireRole("admin"), (req, res) => {
  setLogo(null);
  logAudit(req.user!, "shop_settings_change", "settings", null, "Removed the shop's logo");
  res.json({ ...shopProfile(), presets: REGION_PRESETS });
});
