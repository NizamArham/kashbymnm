import { db } from "../db/connection";
import { getOpenedYear } from "./shopSettings";

/**
 * Generates the next sequential code for a given prefix by looking at the
 * highest existing number for that prefix and adding 1. Works entirely off
 * existing data, so there's no separate "counter" table to get out of sync.
 *
 * Example: for prefix "P" it looks at existing codes like "P-0006" and
 * returns "P-0007".
 */
function nextSequentialCode(
  table: string,
  codeColumn: string,
  prefix: string,
  padLength = 4
): string {
  const row = db
    .prepare(
      `SELECT ${codeColumn} as code FROM ${table}
       WHERE ${codeColumn} LIKE ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(`${prefix}-%`) as { code: string } | undefined;

  let nextNum = 1;
  if (row?.code) {
    const parts = row.code.split("-");
    const num = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(num)) nextNum = num + 1;
  }

  return `${prefix}-${String(nextNum).padStart(padLength, "0")}`;
}

export function nextProductCode(): string {
  // products table doesn't store a product_code column per the finalized
  // schema (it's identified by numeric id) — kept here in case you want
  // a human-readable code later. Not used by default.
  return nextSequentialCode("products", "id", "P");
}

export type CustomerGender = "male" | "female" | "unspecified";

const GENDER_LETTER: Record<CustomerGender, string> = { male: "M", female: "F", unspecified: "U" };

// The year the shop opened is "Year 1" for the customer-code shop-year digit below (2024 for the shop this was first built for; a new shop's
// setup records its own — see getOpenedYear). A single digit only covers years 1-9; after that the digit needs to become 2 digits (or switch to a letter) —
// a one-time format bump, same kind of change as this feature itself.

// Format: C{shopYear}{MM}{sequence}{GenderLetter}, e.g. C3090001M — the
// single leading digit is the shop's OWN age (2024 = year 1, 2025 = year
// 2, ...) rather than the calendar year, then MM is the join month, so
// the code shows how long someone's been a customer at a glance without
// revealing the actual calendar year. The 4-digit sequence is a lifetime
// running number shared across every gender — same "never resets" design
// as invoice/purchase codes, see nextInvoiceCode — and the trailing
// letter (M/F/U) makes gender visible in the code for quick campaign
// segmentation.
//
// Older customers (before this format) look like C-0001 — the regex
// below requires a fixed run of digits right after "C" with no dash, so
// those are safely skipped rather than mismatched.
export function nextCustomerCode(gender: CustomerGender, joinedAt: Date = new Date()): string {
  const shopYear = joinedAt.getFullYear() - getOpenedYear() + 1;
  const mm = String(joinedAt.getMonth() + 1).padStart(2, "0");

  const rows = db.prepare(`SELECT customer_code FROM customers WHERE customer_code LIKE 'C%'`).all() as {
    customer_code: string;
  }[];
  let nextNum = 1;
  for (const { customer_code } of rows) {
    const match = customer_code.match(/^C\d{3}(\d{4})[MFU]$/);
    if (!match) continue;
    const n = parseInt(match[1], 10);
    if (!isNaN(n) && n + 1 > nextNum) nextNum = n + 1;
  }

  return `C${shopYear}${mm}${String(nextNum).padStart(4, "0")}${GENDER_LETTER[gender]}`;
}

export function nextSupplierCode(): string {
  return nextSequentialCode("suppliers", "supplier_code", "S");
}

// Formula: first 3 consonants of the name (uppercased, skipping vowels)
// + the last 2 digits of the phone number. E.g. "Rushdi" + "773026781"
// -> "RSH" + "81" -> "RSH81". If the name has fewer than 3 consonants,
// pads with the name's remaining letters (including vowels) rather than
// leaving the code short. If no phone is given, pads with "00" instead
// of leaving those digits blank. Falls back to the old sequential S001
// style only if a collision can't be resolved by appending a number.
export function generateSupplierCode(name: string, phone: string | null | undefined): string {
  const letters = name.toUpperCase().replace(/[^A-Z]/g, "");
  const consonants = letters.split("").filter((c) => !"AEIOU".includes(c));
  let namePart = consonants.slice(0, 3).join("");
  if (namePart.length < 3) {
    // Not enough consonants (e.g. a short or vowel-heavy name) — fill out
    // with whatever letters are left so the code is still 3 characters.
    namePart = (namePart + letters).slice(0, 3);
  }
  namePart = namePart.padEnd(3, "X"); // final fallback if the name has no letters at all

  const digits = (phone ?? "").replace(/\D/g, "");
  const phonePart = digits.length >= 2 ? digits.slice(-2) : digits.padStart(2, "0") || "00";

  let code = `${namePart}${phonePart}`;
  // Codes must be unique — if this exact combination is already taken
  // (e.g. two suppliers with very similar names and phone endings),
  // append a running number rather than silently colliding.
  let suffix = 1;
  let candidate = code;
  while (db.prepare(`SELECT id FROM suppliers WHERE supplier_code = ?`).get(candidate)) {
    suffix += 1;
    candidate = `${code}${suffix}`;
  }
  return candidate;
}

export type InvoiceCategory = "STR" | "SCR" | "OCD" | "OCR" | "OPS";

// Format: {CATEGORY}{day-of-360}X{sequence}, e.g. SCR263X0240 — a real
// date is still in there (month/day on a 360-day-year basis: (month-1)
// * 30 + day), but not in the obvious YYMMDD shape anyone can decode
// in two seconds. "X" is just a fixed separator letter, same for every
// category. The sequence is a lifetime running number shared across
// every category, never resetting, starting at 0240 rather than 1 —
// so the very first invoice under this format doesn't read as
// "customer number one."
// STR = in-store, paid now (cash/card/bank)
// SCR = in-store, credit (balance due)
// OCD = online, cash on delivery
// OCR = online, credit (balance due, delivery fee still COD)
// OPS = online, fully paid upfront (nothing owed, no COD needed)
//
// Older invoices (before this format) look like STR26090047 or
// STR26092301 or STR-8 — none of them contain an "X", so filtering on
// that safely excludes all of them; nothing here parses those, they
// stay as historical records.
export function nextInvoiceCode(category: InvoiceCategory): string {
  return `${category}${currentDayPart()}X${String(nextSequenceNumber()).padStart(4, "0")}`;
}

// {day-of-360}, same obfuscated date shown in every invoice code.
function currentDayPart(): string {
  const { day360 } = db
    .prepare(
      `SELECT (CAST(strftime('%m', shop_now()) AS INTEGER) - 1) * 30
              + CAST(strftime('%d', shop_now()) AS INTEGER) AS day360`
    )
    .get() as { day360: number };
  return String(day360).padStart(3, "0");
}

// The next number in the one lifetime running sequence shared by every
// invoice AND every quotation — so a quote and the invoice it becomes
// carry the same number, and the count never starts over. It's the
// highest number already used by any code containing an "X" (invoices
// and quotes alike), or the persisted high-water mark if that's higher
// — the mark is what stops a cancelled quote from freeing up its number
// to be handed to someone else's quote later. Starts at 0240.
function nextSequenceNumber(): number {
  const rows = db.prepare(`SELECT invoice FROM sales WHERE invoice LIKE '%X%'`).all() as { invoice: string }[];
  let highest = 239;
  for (const { invoice } of rows) {
    const match = invoice.match(/^[A-Z]+\d{3}X(\d{4})$/);
    if (!match) continue;
    const n = parseInt(match[1], 10);
    if (!isNaN(n) && n > highest) highest = n;
  }
  const mark = db.prepare(`SELECT last_seq FROM invoice_counter WHERE id = 1`).get() as { last_seq: number } | undefined;
  if (mark && mark.last_seq > highest) highest = mark.last_seq;

  const next = highest + 1;
  db.prepare(
    `INSERT INTO invoice_counter (id, last_seq) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET last_seq = excluded.last_seq`
  ).run(next);
  return next;
}

// Format: QUO{day-of-360}X{sequence}, e.g. QUO272X0263 — drawn from the
// same running sequence as real invoices (see nextSequenceNumber), so
// when the quotation is later checked out, its invoice is this exact
// number with the category prefix swapped in (see
// invoiceCodeFromQuotation) — e.g. QUO272X0263 -> STR272X0263.
export function nextQuotationCode(): string {
  return `QUO${currentDayPart()}X${String(nextSequenceNumber()).padStart(4, "0")}`;
}

// The invoice a quotation turns into: same day code and sequence
// number, just with the real category prefix (STR/SCR/OCD/OCR/OPS) in
// place of QUO — which category isn't known until checkout, since it
// depends on how it ends up being paid. The day code stays the day it
// was first quoted. Null if the quotation's own number isn't in this
// format, in which case the caller issues a fresh invoice number.
export function invoiceCodeFromQuotation(quotationInvoice: string, category: InvoiceCategory): string | null {
  const match = quotationInvoice.match(/^QUO(\d{3}X\d{4})$/);
  return match ? `${category}${match[1]}` : null;
}

// Format: P{YY}{MM}{sequence}, e.g. P26090001 — same style as invoice
// codes (STR26090001 etc.), just with the "P" prefix for Purchases and
// its own independent sequence. No separators, matching the established
// pattern rather than the old "PO-0001" format.
export function nextPurchaseCode(): string {
  const now = new Date();
  const yymm = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, "0")}`;

  const row = db
    .prepare(`SELECT purchase_code FROM purchases WHERE purchase_code LIKE 'P%' ORDER BY id DESC LIMIT 1`)
    .get() as { purchase_code: string } | undefined;

  let nextNum = 1;
  if (row?.purchase_code) {
    const digits = row.purchase_code.slice(1); // drop the "P"
    const existingSeq = parseInt(digits.slice(4), 10); // drop YYMM
    if (!isNaN(existingSeq)) nextNum = existingSeq + 1;
  }

  return `P${yymm}${String(nextNum).padStart(4, "0")}`;
}

// Every cash_book row gets one of these — a plain, permanent, never-reset
// sequence (unlike invoice/purchase codes, a cash book entry has no
// natural date-based or category-based grouping worth encoding), so it's
// just a flat running number: TXN-0001, TXN-0002, ...
export function nextTransactionCode(): string {
  return nextSequentialCode("cash_book", "transaction_code", "TXN");
}

export function nextSku(productId: number): string {
  // SKU derived from product id + a running count of its inventory rows,
  // e.g. product 12's 3rd unit -> SKU-0012-003
  const row = db
    .prepare(`SELECT COUNT(*) as cnt FROM inventory WHERE product_id = ?`)
    .get(productId) as { cnt: number };
  const nextCount = row.cnt + 1;
  return `SKU-${String(productId).padStart(4, "0")}-${String(nextCount).padStart(3, "0")}`;
}
