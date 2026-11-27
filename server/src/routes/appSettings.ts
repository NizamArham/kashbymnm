import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../lib/auth";
import { RETURN_SPLIT_FALLBACK, RETURN_SPLIT_KEY, ReturnSplitDefaults, getSetting, setSetting } from "../lib/appSettings";
import { CURRENCY_SYMBOL_PATTERN, REGION_PRESETS, setLogo, setRegion, shopProfile } from "../lib/shopSettings";
import { logAudit } from "../lib/auditLog";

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
