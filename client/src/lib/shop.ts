import { useSyncExternalStore } from "react";
import { api } from "./api";

// WHO AND WHERE THE SHOP IS, for every screen and printout: its name, logo, currency, country, phone code and time zone. They come from
// the server once after sign-in (Settings changes them) and are kept here, in plain module state, so code that isn't a React component —
// the PDF and receipt builders, message texts — can read them just as easily:
//
//   cur()        "Rs. " / "$" — what goes before an amount (a space after letters, none after a sign): `${cur()}${n.toLocaleString()}`
//   sym()        "Rs." / "$"  — the bare sign, for a heading like "Cost price (Rs.)"
//   shopName()   the shop's name
//   code()       "LKR" / "USD" — the three-letter code, where one is printed
//   shop()       everything
//
// Until the answer arrives these read as the original Sri Lanka values, so nothing flickers for a shop that hasn't changed them.

export interface ShopLogo {
  data_url: string;
  aspect: number; // width ÷ height
}

export interface RegionPreset {
  country: string;
  currency_symbol: string;
  currency_code: string;
  currency_name: string;
  currency_minor: string;
  dial_code: string;
  timezone: string;
}

export interface ShopProfile {
  shop_name: string;
  currency_symbol: string;
  currency_code: string;
  currency_name: string;
  currency_minor: string;
  country: string;
  waybill_prefix: string;
  dial_code: string;
  timezone: string;
  logo: ShopLogo | null;
  version?: string;
  support_contact?: string | null;
  presets?: RegionPreset[];
}

const DEFAULTS: ShopProfile = {
  shop_name: "",
  currency_symbol: "Rs.",
  currency_code: "LKR",
  currency_name: "Rupees",
  currency_minor: "Cents",
  country: "Sri Lanka",
  waybill_prefix: "MNM",
  dial_code: "+94",
  timezone: "Asia/Colombo",
  logo: null,
};

interface State {
  profile: ShopProfile;
  loaded: boolean;
}

let state: State = { profile: DEFAULTS, loaded: false };
const listeners = new Set<() => void>();

function publish(profile: ShopProfile, loaded: boolean) {
  state = { profile, loaded };
  // the browser tab reads "<shop> — Kash"
  if (typeof document !== "undefined") document.title = `${profile.shop_name.trim() || "Your shop"} — ${PRODUCT.name}`;
  listeners.forEach((l) => l());
}

// Before anyone has signed in the only thing known about the shop is its name (the sign-in page shows it).
export async function loadBranding(): Promise<void> {
  try {
    const { shop_name } = await api.get<{ shop_name: string }>("/branding");
    if (!state.loaded) publish({ ...state.profile, shop_name }, false);
  } catch {
    // the sign-in page works without it
  }
}

export async function loadShop(): Promise<void> {
  try {
    publish(await api.get<ShopProfile>("/app-settings/shop"), true);
  } catch {
    // Couldn't ask (not signed in, server away): carry on with what is known rather than blocking the screen.
    publish(state.profile, true);
  }
}

// After Settings saves, the answer it got back is the new truth.
export function applyShop(profile: ShopProfile) {
  publish(profile, true);
}

export const shop = (): ShopProfile => state.profile;
export const sym = (): string => state.profile.currency_symbol;
export const cur = (): string => {
  const s = state.profile.currency_symbol;
  return /[A-Za-z.]$/.test(s) ? `${s} ` : s;
};
export const code = (): string => state.profile.currency_code; // "LKR"
export const waybillPrefix = (): string => state.profile.waybill_prefix; // "MNM" — the shop's short code on courier waybills ("MNM X FDR")
export const currencyName = (): string => state.profile.currency_name; // "Rupees"
export const currencyMinor = (): string => state.profile.currency_minor; // "Cents"
export const shopName = (): string => state.profile.shop_name.trim() || "Your shop";
// The shop's name made safe to start a file name with ("M&M Clothing" → "M&M"): the first word, letters and digits only.
export const shopFileTag = (): string => (shopName().split(/\s+/)[0] || "Shop").replace(/[^A-Za-z0-9&_-]/g, "") || "Shop";

// The product itself — the program's name and who makes it — as opposed to the shop that uses it. Shown on the sign-in page and in the
// sidebar. One place to change if the program is ever sold under another name.
export const PRODUCT = { name: "Kash", by: "M&M" };

export function useShop(): State {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state
  );
}

// ---- the shop's clock ----------------------------------------------------------------------------------------------------------------
// "Today" and other date boundaries mean the SHOP's calendar day in the shop's own time zone (daylight saving included) — not whatever zone
// the viewing device is set to. Stored stamps are already shop wall-clock time and are read as written.

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      f = formatterFor(DEFAULTS.timezone);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

// A Date whose UTC getters (getUTCHours, getUTCDate…) read the shop's wall clock right now.
export function shopNow(): Date {
  const p: Record<string, string> = {};
  for (const part of formatterFor(state.profile.timezone).formatToParts(new Date())) p[part.type] = part.value;
  return new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)));
}

// "YYYY-MM-DD" for today in the shop, for prefix-matching against stored "YYYY-MM-DD HH:MM:SS" stamps.
export function todayInShop(): string {
  const d = shopNow();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
