import { shop } from "./shop";

// Addresses are in the shop's own country unless they say otherwise: an address with no country (every one saved before the Country
// field existed) is a home one, and the home country's name typed in counts the same. Anything else is an international address.

// The shop's own country (Settings → Country and currency).
export const homeCountry = (): string => shop().country;

// Where customers are most likely to be ordering from; "Other country" in the picker lets any other name be typed.
export const COUNTRY_NAMES = [
  "Sri Lanka",
  "Pakistan",
  "India",
  "Maldives",
  "Bangladesh",
  "United Arab Emirates",
  "Saudi Arabia",
  "Qatar",
  "Kuwait",
  "Oman",
  "Bahrain",
  "United Kingdom",
  "United States",
  "Canada",
  "Australia",
  "New Zealand",
  "Singapore",
  "Malaysia",
  "Italy",
  "Germany",
  "France",
  "Japan",
];

// The shop's own country first, then the usual list (the shop's own is added if it isn't in it).
export function countryNames(): string[] {
  const home = homeCountry();
  return [home, ...COUNTRY_NAMES.filter((n) => n.toLowerCase() !== home.toLowerCase())];
}

const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();

export function isInternational(country?: string | null): boolean {
  const name = (country ?? "").trim();
  return !!name && squash(name) !== squash(homeCountry());
}

// One line for an address — the country is added only when it's an overseas one.
export function addressText(
  a: { address_line1?: string | null; address_line2?: string | null; city?: string | null; country?: string | null } | null | undefined
): string {
  if (!a) return "";
  return [a.address_line1, a.address_line2, a.city, isInternational(a.country) ? a.country?.trim() : null].filter(Boolean).join(", ");
}

// The city line of a shipping label. A Sri Lankan address reads "Kandy [20000]." (the post-office code when there is one); an overseas
// one reads "Karachi, PAKISTAN." — the city as typed, then the country. No address and no country leaves it empty for an order that
// needs none (a rider), or the blank template's "City".
export function labelCityLine(d: { city: string; cityPostalCode?: string; country?: string; addressNotNeeded?: boolean }): string {
  const place = d.city ? (d.cityPostalCode ? `${d.city} [${d.cityPostalCode}]` : d.city) : "";
  const country = isInternational(d.country) ? (d.country ?? "").trim().toUpperCase() : "";
  if (place || country) return `${[place, country].filter(Boolean).join(", ")}.`;
  return d.addressNotNeeded ? "" : "City";
}
