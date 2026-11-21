// Addresses are Sri Lankan unless they say otherwise: an address with no country (every one saved before the Country field existed)
// is a Sri Lankan one, and "Sri Lanka" typed in counts the same. Anything else is an international address.

export const HOME_COUNTRY = "Sri Lanka";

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

export function isInternational(country?: string | null): boolean {
  const name = (country ?? "").trim();
  return !!name && !/^sri\s*lanka$/i.test(name);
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
