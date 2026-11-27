import { shop } from "./shop";

// Phone numbers are saved in one of two shapes, so every existing record keeps working exactly as it is:
//   the shop's own country — the digits without the leading 0 and without the country code, e.g. 701290648 (Sri Lanka)
//   anywhere else          — "+" and the full international number, e.g. +447911123456
// (WhatsApp, couriers and the receipts all read these two shapes.) Which country is "the shop's own" is Settings → Country and currency.

export interface Country {
  code: string; // dialling code, no "+"
  name: string;
}

export const OTHER_COUNTRY = "other";

// The shop's own country code, without the "+" ("94"). Called when needed, since it is only known once the shop's settings have loaded.
export const homeCode = (): string => shop().dial_code.replace(/\D/g, "") || "94";

// Every country the pickers know, in no particular order — countryList() puts the shop's own first. "Other" covers anything else: the
// full number, country code included, is typed in.
export const COUNTRIES: Country[] = [
  { code: "94", name: "Sri Lanka" },
  { code: "977", name: "Nepal" },
  { code: "353", name: "Ireland" },
  { code: "254", name: "Kenya" },
  { code: "234", name: "Nigeria" },
  { code: "27", name: "South Africa" },
  { code: "91", name: "India" },
  { code: "960", name: "Maldives" },
  { code: "971", name: "United Arab Emirates" },
  { code: "966", name: "Saudi Arabia" },
  { code: "974", name: "Qatar" },
  { code: "965", name: "Kuwait" },
  { code: "968", name: "Oman" },
  { code: "973", name: "Bahrain" },
  { code: "44", name: "United Kingdom" },
  { code: "1", name: "United States / Canada" },
  { code: "61", name: "Australia" },
  { code: "64", name: "New Zealand" },
  { code: "65", name: "Singapore" },
  { code: "60", name: "Malaysia" },
  { code: "92", name: "Pakistan" },
  { code: "880", name: "Bangladesh" },
  { code: "39", name: "Italy" },
  { code: "49", name: "Germany" },
  { code: "33", name: "France" },
  { code: "81", name: "Japan" },
];

// The shop's own country first, then the rest as listed.
export function countryList(): Country[] {
  const home = COUNTRIES.find((c) => c.code === homeCode());
  return home ? [home, ...COUNTRIES.filter((c) => c !== home)] : COUNTRIES;
}

const SRI_LANKA_DIGITS = 9;
const MAX_INTERNATIONAL_DIGITS = 15; // the international standard, country code included

export interface ParsedPhone {
  code: string; // a COUNTRIES code, or OTHER_COUNTRY
  national: string; // digits after the country code, no leading 0
}

// Tidies the digits typed after a country code: a leading 0 (the "trunk"
// prefix people dial at home) is dropped, a Sri Lankan number is cut to its
// 9 digits, and a pasted 94-prefixed Sri Lankan number loses the 94.
export function cleanNational(code: string, digits: string): string {
  let d = digits.replace(/\D/g, "").replace(/^0+/, "");
  if (code === "94") {
    if (d.length === 11 && d.startsWith("94")) d = d.slice(2);
    return d.slice(0, SRI_LANKA_DIGITS);
  }
  const room = code === OTHER_COUNTRY ? MAX_INTERNATIONAL_DIGITS : MAX_INTERNATIONAL_DIGITS - code.length;
  return d.slice(0, room);
}

function countryOf(internationalDigits: string): Country | undefined {
  return COUNTRIES.filter((c) => internationalDigits.startsWith(c.code)).sort((a, b) => b.code.length - a.code.length)[0];
}

// Reads a saved or typed number back into country + digits. Anything with a
// "+" (or 00) in front is international; anything else is taken to be a
// number in `fallbackCode`'s country, as typed.
export function parsePhone(raw: string | null | undefined, fallbackCode: string = homeCode()): ParsedPhone {
  const text = (raw ?? "").trim();
  const digits = text.replace(/\D/g, "");
  if (!digits) return { code: fallbackCode, national: "" };

  if (text.startsWith("+") || text.startsWith("00")) {
    const international = text.startsWith("+") ? digits : digits.slice(2);
    const country = countryOf(international);
    if (country) return { code: country.code, national: cleanNational(country.code, international.slice(country.code.length)) };
    return { code: OTHER_COUNTRY, national: cleanNational(OTHER_COUNTRY, international) };
  }
  return { code: fallbackCode, national: cleanNational(fallbackCode, digits) };
}

// The saved form of a country + digits ("" while no digits are typed yet).
export function buildPhone(code: string, national: string): string {
  if (!national) return "";
  if (code === homeCode()) return national;
  return code === OTHER_COUNTRY ? `+${national}` : `+${code}${national}`;
}

// Anything typed or pasted, in whatever shape, as the saved form.
export function normalizePhone(raw: string | null | undefined): string {
  const { code, national } = parsePhone(raw);
  return buildPhone(code, national);
}

// Why a number can't be saved, or null when it's fine (or empty — whether a
// number is required is up to the form).
export function phoneError(raw: string | null | undefined): string | null {
  const { code, national } = parsePhone(raw);
  if (!national) return null;
  if (code === "94") {
    return national.length === SRI_LANKA_DIGITS
      ? null
      : `A Sri Lankan number is 9 digits without the leading 0 (like 701290648) — this has ${national.length}.`;
  }
  const total = (code === OTHER_COUNTRY ? 0 : code.length) + national.length;
  return total >= 8 ? null : "That number looks too short — check it includes the country code and all digits.";
}

// What goes after wa.me/ — the full international number, digits only.
// Saved numbers of the shop's own country get its code put in front;
// international ones already carry theirs.
export function whatsappNumber(stored: string): string {
  const text = stored.trim();
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+")) return digits;
  return `${homeCode()}${digits.replace(/^0/, "")}`;
}
