import { db } from "../db/connection";
import { getSetting, setSetting } from "./appSettings";
import { SHOP_TIMEZONE } from "./shopTime";
import { APP_VERSION } from "./version";

// WHO AND WHERE THE SHOP IS — the things that used to be fixed in the code for one shop in Sri Lanka:
//   the shop's name and details   business_info (Settings → Business Info; printed on every receipt)
//   currency, country, phone code region settings (below)            — stored with the other shop settings
//   time zone                     TIMEZONE in the config (see lib/shopTime.ts)
//   logo                          the shop's own picture, shown on receipts and reports
// Anything not set yet reads as the original Sri Lanka values, so a shop that has been running keeps looking exactly as it did.

export interface RegionSettings {
  currency_symbol: string; // printed before every amount: "Rs.", "$", "£", "AED"
  currency_code: string; // the three-letter code, for where one is printed: "LKR", "USD"
  currency_name: string; // what the money is called when amounts are written in words: "Rupees", "Dollars", "Pounds"
  currency_minor: string; // and its hundredth: "Cents", "Pence", "Paise"
  country: string; // the shop's own country — addresses in any other country are "overseas"
  waybill_prefix: string; // the shop's short code on courier waybills: "MNM" gives "MNM X FDR"
  dial_code: string; // the phone code numbers start with unless the person picks another: "+94"
}

export const REGION_DEFAULTS: RegionSettings = {
  currency_symbol: "Rs.",
  currency_code: "LKR",
  currency_name: "Rupees",
  currency_minor: "Cents",
  country: "Sri Lanka",
  waybill_prefix: "MNM",
  dial_code: "+94",
};

// Printed documents (PDF) can only draw plain Latin letters and a few symbols, so the currency sign is kept to those.
export const CURRENCY_SYMBOL_PATTERN = /^[A-Za-z0-9.$£€¥]{1,6}$/;

const REGION_KEY = "region";
const LOGO_KEY = "logo";

// Read often (every message that names an amount), changed rarely: kept for a few seconds. (Another process, such as the `kash` command,
// can change it too, which is why it isn't kept for good.)
let regionCache: { at: number; value: RegionSettings } | null = null;

export function getRegion(): RegionSettings {
  if (regionCache && Date.now() - regionCache.at < 5000) return regionCache.value;
  const value = { ...REGION_DEFAULTS, ...getSetting<Partial<RegionSettings>>(REGION_KEY, {}) };
  regionCache = { at: Date.now(), value };
  return value;
}

export function setRegion(region: RegionSettings) {
  setSetting(REGION_KEY, region);
  regionCache = null;
}

// What goes in front of an amount: the symbol, with a space after it when it is letters ("Rs. 500", "AED 500") and none when it is a sign
// ("$500", "£500").
export function currencyPrefix(symbol: string = getRegion().currency_symbol): string {
  return /[A-Za-z.]$/.test(symbol) ? `${symbol} ` : symbol;
}

// For writing amounts in the server's own texts (audit descriptions, messages): `${cur()}${amount}` → "Rs. 500" / "$500", and sym() is the bare sign.
export const cur = (): string => currencyPrefix();
export const sym = (): string => getRegion().currency_symbol;
export const code = (): string => getRegion().currency_code;
export const waybillPrefix = (): string => getRegion().waybill_prefix;

export interface ShopLogo {
  data_url: string; // data:image/png;base64,… or image/jpeg
  aspect: number; // width ÷ height
}

export function getLogo(): ShopLogo | null {
  const logo = getSetting<ShopLogo | null>(LOGO_KEY, null);
  return logo && typeof logo.data_url === "string" && logo.data_url.startsWith("data:image/") ? logo : null;
}

export function setLogo(logo: ShopLogo | null) {
  if (logo) setSetting(LOGO_KEY, logo);
  else db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(LOGO_KEY);
}

// The shop's own phone code without the "+" ("94"), and its country in the form used to compare (lower case, letters only: "srilanka").
export const homeDialCode = (): string => getRegion().dial_code.replace(/\D/g, "") || "94";
export const homeCountryKey = (): string => getRegion().country.toLowerCase().replace(/[^a-z]/g, "");

export function shopName(): string {
  const row = db.prepare(`SELECT business_name FROM business_info WHERE id = 1`).get() as { business_name: string | null } | undefined;
  return row?.business_name?.trim() || "";
}

// Countries to choose from when setting a shop up. `timezone` is the zone most shops there are in (TIMEZONE in the config is what is
// actually used — a country with several zones needs the right one chosen there).
export interface RegionPreset extends Omit<RegionSettings, "waybill_prefix"> {
  timezone: string;
}
export const REGION_PRESETS: RegionPreset[] = [
  { country: "Sri Lanka", currency_symbol: "Rs.", currency_code: "LKR", currency_name: "Rupees", currency_minor: "Cents", dial_code: "+94", timezone: "Asia/Colombo" },
  { country: "India", currency_symbol: "Rs.", currency_code: "INR", currency_name: "Rupees", currency_minor: "Paise", dial_code: "+91", timezone: "Asia/Kolkata" },
  { country: "Pakistan", currency_symbol: "Rs.", currency_code: "PKR", currency_name: "Rupees", currency_minor: "Paisa", dial_code: "+92", timezone: "Asia/Karachi" },
  { country: "Bangladesh", currency_symbol: "Tk", currency_code: "BDT", currency_name: "Taka", currency_minor: "Paisa", dial_code: "+880", timezone: "Asia/Dhaka" },
  { country: "Nepal", currency_symbol: "Rs.", currency_code: "NPR", currency_name: "Rupees", currency_minor: "Paisa", dial_code: "+977", timezone: "Asia/Kathmandu" },
  { country: "Maldives", currency_symbol: "MVR", currency_code: "MVR", currency_name: "Rufiyaa", currency_minor: "Laari", dial_code: "+960", timezone: "Indian/Maldives" },
  { country: "United Arab Emirates", currency_symbol: "AED", currency_code: "AED", currency_name: "Dirhams", currency_minor: "Fils", dial_code: "+971", timezone: "Asia/Dubai" },
  { country: "Saudi Arabia", currency_symbol: "SAR", currency_code: "SAR", currency_name: "Riyals", currency_minor: "Halalas", dial_code: "+966", timezone: "Asia/Riyadh" },
  { country: "Qatar", currency_symbol: "QAR", currency_code: "QAR", currency_name: "Riyals", currency_minor: "Dirhams", dial_code: "+974", timezone: "Asia/Qatar" },
  { country: "United Kingdom", currency_symbol: "£", currency_code: "GBP", currency_name: "Pounds", currency_minor: "Pence", dial_code: "+44", timezone: "Europe/London" },
  { country: "Ireland", currency_symbol: "€", currency_code: "EUR", currency_name: "Euros", currency_minor: "Cents", dial_code: "+353", timezone: "Europe/Dublin" },
  { country: "Germany", currency_symbol: "€", currency_code: "EUR", currency_name: "Euros", currency_minor: "Cents", dial_code: "+49", timezone: "Europe/Berlin" },
  { country: "France", currency_symbol: "€", currency_code: "EUR", currency_name: "Euros", currency_minor: "Cents", dial_code: "+33", timezone: "Europe/Paris" },
  { country: "United States", currency_symbol: "$", currency_code: "USD", currency_name: "Dollars", currency_minor: "Cents", dial_code: "+1", timezone: "America/New_York" },
  { country: "Canada", currency_symbol: "$", currency_code: "CAD", currency_name: "Dollars", currency_minor: "Cents", dial_code: "+1", timezone: "America/Toronto" },
  { country: "Australia", currency_symbol: "$", currency_code: "AUD", currency_name: "Dollars", currency_minor: "Cents", dial_code: "+61", timezone: "Australia/Sydney" },
  { country: "New Zealand", currency_symbol: "$", currency_code: "NZD", currency_name: "Dollars", currency_minor: "Cents", dial_code: "+64", timezone: "Pacific/Auckland" },
  { country: "Singapore", currency_symbol: "$", currency_code: "SGD", currency_name: "Dollars", currency_minor: "Cents", dial_code: "+65", timezone: "Asia/Singapore" },
  { country: "Malaysia", currency_symbol: "RM", currency_code: "MYR", currency_name: "Ringgit", currency_minor: "Sen", dial_code: "+60", timezone: "Asia/Kuala_Lumpur" },
  { country: "Kenya", currency_symbol: "KSh", currency_code: "KES", currency_name: "Shillings", currency_minor: "Cents", dial_code: "+254", timezone: "Africa/Nairobi" },
  { country: "Nigeria", currency_symbol: "NGN", currency_code: "NGN", currency_name: "Naira", currency_minor: "Kobo", dial_code: "+234", timezone: "Africa/Lagos" },
  { country: "South Africa", currency_symbol: "R", currency_code: "ZAR", currency_name: "Rand", currency_minor: "Cents", dial_code: "+27", timezone: "Africa/Johannesburg" },
];

// The year the shop opened. Customer codes carry the shop's AGE (opening year = 1) rather than the calendar year (see lib/codes.ts).
// Shops that were already running read 2024; a new shop's setup records the year it was set up.
const OPENED_KEY = "opened_year";
export const getOpenedYear = (): number => getSetting<number>(OPENED_KEY, 2024);
export const setOpenedYear = (year: number) => setSetting(OPENED_KEY, year);

// Everything the screens need to know about the shop, in one answer.
export function shopProfile() {
  // support_contact: who to ask for help — SUPPORT_CONTACT in the settings file (the seller of the program sets it: "help@example.com · +44 …")
  return { shop_name: shopName(), ...getRegion(), timezone: SHOP_TIMEZONE, logo: getLogo(), version: APP_VERSION, support_contact: process.env.SUPPORT_CONTACT?.trim() || null };
}
