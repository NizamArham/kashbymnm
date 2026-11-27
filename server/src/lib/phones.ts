import { db } from "../db/connection";
import { ApiError } from "./errors";
import { homeDialCode } from "./shopSettings";

// Phone numbers are saved in one of two shapes (the client's lib/phone.ts
// builds the same ones):
//   the shop's own country — the digits without the leading 0 or country code, e.g. 701290648 (Sri Lanka: always 9 digits)
//   anywhere else          — "+" and the full international number, e.g. +447911123456
// Anything that arrives in another shape (0701290648, +94 70 129 0648,
// 0094…) is tidied into one of those; a number that can't be one of them is
// refused rather than saved wrong.

// Longest first, so "880" is tried before anything shorter could swallow it.
const KNOWN_CODES = ["880", "960", "965", "966", "968", "971", "973", "974", "977", "353", "254", "234", "91", "92", "94", "44", "49", "60", "61", "64", "65", "81", "33", "39", "27", "1"];

const SRI_LANKA_ERROR = (n: number) => `A Sri Lankan phone number is 9 digits without the leading 0 (like 701290648) — this one has ${n}.`;

export function normalizePhone(raw: string | null | undefined): string | undefined {
  const text = (raw ?? "").trim();
  const digits = text.replace(/\D/g, "");
  if (!digits) return undefined;

  const international = text.startsWith("+") ? digits : text.startsWith("00") ? digits.slice(2) : null;

  const home = homeDialCode();

  if (international === null) {
    let national = digits.replace(/^0+/, "");
    if (home === "94") {
      if (national.length === 11 && national.startsWith("94")) national = national.slice(2);
      if (national.length !== 9) throw new ApiError(400, SRI_LANKA_ERROR(national.length));
    } else if (national.length < 6 || national.length > 13) {
      throw new ApiError(400, `That phone number doesn't look right — a number here has 6 to 13 digits without the leading 0 (this one has ${national.length}).`);
    }
    return national;
  }

  const code = KNOWN_CODES.find((c) => international.startsWith(c)) ?? (international.startsWith(home) ? home : undefined);
  if (code === home) {
    // a number written with the shop's own country code is the plain home shape
    const national = international.slice(code.length).replace(/^0+/, "");
    if (code === "94" && national.length !== 9) throw new ApiError(400, SRI_LANKA_ERROR(national.length));
    if (code !== "94" && (national.length < 6 || national.length > 13)) {
      throw new ApiError(400, "That phone number doesn't look right — check the digits.");
    }
    return national;
  }
  const national = code ? international.slice(code.length).replace(/^0+/, "") : international;
  const total = (code?.length ?? 0) + national.length;
  if (total < 8 || total > 15) {
    throw new ApiError(400, "That phone number doesn't look right — an international number has 8 to 15 digits including the country code.");
  }
  return `+${code ?? ""}${national}`;
}

// A phone number belongs to ONE customer: it is how a person is recognised at the till, and two records for the same number split their
// orders, points and balance between them. Checked against both of a customer's numbers (phone and phone2). `exceptId` leaves out the
// customer being edited, so keeping their own number is never a clash. Numbers are stored in the shapes normalizePhone makes, so a plain
// comparison is enough.
export function customerWithPhone(phone: string | null | undefined, exceptId?: number): { id: number; name: string; customer_code: string } | undefined {
  if (!phone) return undefined;
  return db
    .prepare(`SELECT id, name, customer_code FROM customers WHERE (phone = ? OR phone2 = ?) AND id <> ? LIMIT 1`)
    .get(phone, phone, exceptId ?? -1) as { id: number; name: string; customer_code: string } | undefined;
}

export function assertPhoneFree(phone: string | null | undefined, exceptId?: number): void {
  const owner = customerWithPhone(phone, exceptId);
  if (owner) {
    throw new ApiError(409, `This number already belongs to ${owner.name} (${owner.customer_code}).`, "duplicate_phone", { customer: owner });
  }
}

// The database's own guard behind the check above: no two customers can hold the same main number. Added here, once — and only when the
// existing records allow it (a database that already holds a duplicate keeps working, and gets the guard on the first start after the
// duplicate is cleaned up).
{
  const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'customers'`).get();
  if (hasTable) {
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_phone_unique ON customers(phone) WHERE phone IS NOT NULL AND phone <> ''`);
    } catch {
      console.warn("Customer phone numbers aren't enforced unique by the database yet: two customers already share a number. Remove the duplicate and restart.");
    }
  }
}
