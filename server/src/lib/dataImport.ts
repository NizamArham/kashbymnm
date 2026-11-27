import fs from "fs";
import path from "path";
import { db } from "../db/connection";
import { DATA_DIR } from "./paths";
import { generateSupplierCode, nextPurchaseCode, nextTransactionCode } from "./codes";
import { freeSku, nextBarcodeBatch, normalizeColor, normalizeSize } from "./stockEntry";
import { normalizePhone } from "./phones";
import { cur, getOpenedYear, getRegion } from "./shopSettings";
import { ApiError } from "./errors";

// BRINGING A SHOP'S EXISTING LISTS IN. A shop that already has its suppliers, customers and stock on a spreadsheet loads them from one place
// instead of typing them in one by one: Settings → Import data. Three kinds of file, each a plain CSV (a spreadsheet saved as "CSV"):
//   suppliers   — name, phone, city, notes
//   customers   — name, phone(s), gender, starting loyalty points, address
//   products    — one line per size/colour: product, category, prices, quantity, supplier. Becomes the product, ONE paid "opening stock"
//                 purchase per supplier, and one stock piece per unit (with its own SKU and barcode) — exactly what the app itself creates
//                 when stock is bought.
// Every file is CHECKED first (preview) and imported only if nothing is wrong, all at once: a problem is fixed in the spreadsheet and the file
// tried again, never half-imported. A copy of the database is saved just before each import.

export type ImportKind = "suppliers" | "customers" | "products";
export const IMPORT_KINDS: ImportKind[] = ["suppliers", "customers", "products"];

const MAX_ROWS = 20000;
const MAX_UNITS = 60000;

// ---- the CSV reader --------------------------------------------------------------------------------------------------------------------
// Quoted fields (with commas, line breaks and "" inside), a leading byte-order mark, any line ending; the separator (comma, semicolon or
// tab — Excel in some countries saves with semicolons) is worked out from the header line.
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^﻿/, "");
  const firstLine = text.split(/\r\n|\n|\r/, 1)[0] ?? "";
  const counts: [string, number][] = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length - 1]);
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0][1] > 0 ? counts[0][0] : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === "") {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

// ---- what each file looks like ------------------------------------------------------------------------------------------------------------
interface Column {
  key: string;
  label: string; // the header in the template
  aliases?: string[]; // other headers that mean the same thing (compared without case, spaces or punctuation)
  required?: boolean;
  help: string;
}

const COLUMNS: Record<ImportKind, Column[]> = {
  suppliers: [
    { key: "name", label: "Name", aliases: ["supplier", "supplier name"], required: true, help: "The supplier's name" },
    { key: "phone", label: "Phone", help: "Phone number" },
    { key: "city", label: "City", aliases: ["town"], help: "City or town" },
    { key: "notes", label: "Notes", aliases: ["note", "remarks"], help: "Anything worth remembering" },
  ],
  customers: [
    { key: "name", label: "Name", aliases: ["customer", "customer name", "full name"], required: true, help: "The customer's name" },
    { key: "phone", label: "Phone", aliases: ["mobile", "phone 1", "phone number", "telephone"], help: "Main phone number. A number can belong to only one customer" },
    { key: "phone2", label: "Phone 2", aliases: ["second phone", "other phone", "phone2"], help: "A second number (optional)" },
    { key: "gender", label: "Gender", aliases: ["sex"], help: "Male, Female, or leave empty" },
    { key: "points", label: "Loyalty points", aliases: ["points", "bonus points", "opening points", "loyalty"], help: "Points they already have (whole number, optional)" },
    { key: "address_line1", label: "Address line 1", aliases: ["address", "address1", "street"], help: "Address (optional)" },
    { key: "address_line2", label: "Address line 2", aliases: ["address2"], help: "Address, second line (optional)" },
    { key: "city", label: "City", aliases: ["town"], help: "City or town" },
    { key: "country", label: "Country", help: "Leave empty for the shop's own country" },
  ],
  products: [
    { key: "product", label: "Product", aliases: ["product name", "title", "item", "name", "product title"], required: true, help: "The product's name. Lines with the same Product (and Brand) are sizes and colours of ONE product" },
    { key: "brand", label: "Brand", help: "Brand (optional)" },
    { key: "category", label: "Category", help: "Category, e.g. Shirts (optional)" },
    { key: "sub_category", label: "Sub-category", aliases: ["subcategory", "sub category"], help: "Sub-category, e.g. Linen Shirts (optional)" },
    { key: "gender", label: "For", aliases: ["gender", "department", "audience"], help: "Men, Women or Kids — so it shows under the right heading in Inventory (optional)" },
    { key: "type", label: "Type", aliases: ["product type"], help: "OG original, FO factory outlet, OR overrun, OP own production, IM import — empty means OG" },
    { key: "size", label: "Size", help: "Size, e.g. M or 32 (empty if it has none)" },
    { key: "color", label: "Colour", aliases: ["color", "colour"], help: "Colour (empty if it has none)" },
    { key: "quantity", label: "Quantity", aliases: ["qty", "stock", "pieces", "units"], required: true, help: "How many pieces you have of this size and colour (0 to add the product with no stock)" },
    { key: "cost_price", label: "Cost price", aliases: ["cost", "buying price", "purchase price"], required: true, help: "What one piece cost you" },
    { key: "selling_price", label: "Selling price", aliases: ["price", "sell price", "retail price", "selling"], required: true, help: "What one piece sells for" },
    { key: "supplier", label: "Supplier", aliases: ["supplier name", "vendor"], help: "Who it came from. A name you haven't entered yet is created; empty means \"Opening stock\"" },
  ],
};

const EXAMPLES: Record<ImportKind, string[][]> = {
  suppliers: [
    ["Silk Route Traders", "0771234567", "Colombo", "Pays on delivery"],
    ["Island Garments", "", "Kandy", ""],
  ],
  customers: [
    ["Anna Perera", "0771234567", "", "Female", "120", "12 Lake Road", "", "Colombo", ""],
    ["Ravi Kumar", "0719876543", "", "Male", "", "", "", "", ""],
  ],
  products: [
    ["Linen Shirt", "Harbour", "Shirts", "Linen Shirts", "Men", "OG", "M", "White", "6", "1800", "3200", "Silk Route Traders"],
    ["Linen Shirt", "Harbour", "Shirts", "Linen Shirts", "Men", "OG", "L", "White", "4", "1800", "3200", "Silk Route Traders"],
    ["Linen Shirt", "Harbour", "Shirts", "Linen Shirts", "Men", "OG", "M", "Navy", "5", "1800", "3200", "Silk Route Traders"],
    ["Canvas Belt", "", "Accessories", "", "", "", "", "Black", "10", "450", "950", ""],
  ],
};

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

// The file a shop fills in: the headers, and a couple of example lines to replace.
export function templateCsv(kind: ImportKind): string {
  const lines = [COLUMNS[kind].map((c) => c.label), ...EXAMPLES[kind]];
  return "﻿" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export const importColumns = (kind: ImportKind) => COLUMNS[kind].map((c) => ({ label: c.label, required: !!c.required, help: c.help }));

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

interface Table {
  records: { row: number; cells: Record<string, string> }[]; // row = the spreadsheet row number (the header is row 1)
  problems: ImportProblem[];
}

export interface ImportProblem {
  row: number; // 0 = about the file as a whole
  message: string;
}

function readTable(kind: ImportKind, csv: string): Table {
  const problems: ImportProblem[] = [];
  const grid = parseCsv(csv);
  if (grid.length === 0) return { records: [], problems: [{ row: 0, message: "The file is empty." }] };

  const header = grid[0].map(squash);
  const columns = COLUMNS[kind];
  const at: Record<string, number> = {};
  for (const col of columns) {
    const names = [col.label, ...(col.aliases ?? [])].map(squash);
    const idx = header.findIndex((h) => names.includes(h));
    if (idx >= 0) at[col.key] = idx;
    else if (col.required) problems.push({ row: 0, message: `The first row must have a "${col.label}" column — it's missing. (Download the template to see the columns.)` });
  }
  if (problems.length > 0) return { records: [], problems };

  const records = grid.slice(1).map((cells, i) => {
    const out: Record<string, string> = {};
    for (const col of columns) out[col.key] = at[col.key] === undefined ? "" : (cells[at[col.key]] ?? "").trim();
    return { row: i + 2, cells: out };
  });
  if (records.length === 0) problems.push({ row: 0, message: "The file has headings but no lines under them." });
  if (records.length > MAX_ROWS) problems.push({ row: 0, message: `That's more than ${MAX_ROWS.toLocaleString()} lines — split the file and import it in parts.` });
  return { records, problems };
}

// ---- checking ----------------------------------------------------------------------------------------------------------------------------
interface SupplierRow { row: number; name: string; phone: string | null; city: string | null; notes: string | null }
interface CustomerRow {
  row: number;
  name: string;
  phone: string | null;
  phone2: string | null;
  gender: "male" | "female" | "unspecified";
  points: number;
  address: { line1: string | null; line2: string | null; city: string | null; country: string | null } | null;
}
interface ProductLine { row: number; size: string | null; color: string | null; quantity: number; cost: number; price: number }
interface ProductGroup {
  title: string;
  brand: string | null;
  category: string | null; // "Category / Sub-category (Male)" — the form the app groups Inventory by
  categoryName: string | null;
  subCategoryName: string | null;
  type: string;
  supplier: string; // as typed, or the placeholder
  lines: ProductLine[];
}

const OPENING_SUPPLIER = "Opening stock";

function number(raw: string): number | null {
  if (raw === "") return null;
  const n = Number(raw.replace(/[\s,]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function checkSuppliers(t: Table) {
  const problems = [...t.problems];
  const rows: SupplierRow[] = [];
  const seen = new Map<string, number>();
  const existing = new Set((db.prepare(`SELECT name FROM suppliers`).all() as { name: string }[]).map((s) => s.name.trim().toLowerCase()));
  for (const { row, cells } of t.records) {
    if (!cells.name) { problems.push({ row, message: "The name is empty." }); continue; }
    if (cells.name.length > 120) { problems.push({ row, message: "The name is too long (120 letters at most)." }); continue; }
    const key = cells.name.toLowerCase();
    if (seen.has(key)) { problems.push({ row, message: `"${cells.name}" is already on row ${seen.get(key)} of this file.` }); continue; }
    if (existing.has(key)) { problems.push({ row, message: `"${cells.name}" is already one of your suppliers.` }); continue; }
    seen.set(key, row);
    rows.push({ row, name: cells.name, phone: cells.phone || null, city: cells.city || null, notes: cells.notes || null });
  }
  return { rows, problems };
}

function genderOf(raw: string): "male" | "female" | "unspecified" | null {
  const g = raw.trim().toLowerCase();
  if (g === "") return "unspecified";
  if (["m", "male", "man", "boy", "gents"].includes(g)) return "male";
  if (["f", "female", "woman", "girl", "ladies"].includes(g)) return "female";
  if (["u", "other", "unspecified", "unknown", "-", "n/a"].includes(g)) return "unspecified";
  return null;
}

function checkCustomers(t: Table) {
  const problems = [...t.problems];
  const rows: CustomerRow[] = [];
  const home = getRegion().country.trim().toLowerCase();
  const filePhones = new Map<string, number>();
  const owner = db.prepare(`SELECT name, customer_code FROM customers WHERE phone = ? OR phone2 = ? LIMIT 1`);
  for (const { row, cells } of t.records) {
    const before = problems.length;
    if (!cells.name) problems.push({ row, message: "The name is empty." });
    const gender = genderOf(cells.gender);
    if (gender === null) problems.push({ row, message: `Gender "${cells.gender}" isn't understood — use Male, Female, or leave it empty.` });
    let points = 0;
    if (cells.points !== "") {
      const p = number(cells.points);
      if (p === null || p < 0 || !Number.isInteger(p)) problems.push({ row, message: `Loyalty points "${cells.points}" must be a whole number, 0 or more.` });
      else points = p;
    }
    const phones: (string | null)[] = [];
    for (const [label, raw] of [["Phone", cells.phone], ["Phone 2", cells.phone2]] as const) {
      if (!raw) { phones.push(null); continue; }
      try {
        const n = normalizePhone(raw) ?? null;
        phones.push(n);
        if (n) {
          const inFile = filePhones.get(n);
          const inShop = owner.get(n, n) as { name: string; customer_code: string } | undefined;
          if (inFile) problems.push({ row, message: `${label} ${raw} is already row ${inFile} of this file — one number can belong to only one customer.` });
          else if (inShop) problems.push({ row, message: `${label} ${raw} already belongs to ${inShop.name} (${inShop.customer_code}).` });
        }
      } catch (err) {
        problems.push({ row, message: `${label} ${raw}: ${err instanceof ApiError ? err.message : "isn't a phone number I can read."}` });
        phones.push(null);
      }
    }
    if (phones[0] && phones[0] === phones[1]) problems.push({ row, message: "Phone 2 is the same number as Phone." });
    if (problems.length > before) continue;
    for (const n of phones) if (n) filePhones.set(n, row);

    const hasAddress = [cells.address_line1, cells.address_line2, cells.city, cells.country].some(Boolean);
    const country = cells.country && cells.country.trim().toLowerCase() !== home ? cells.country.trim() : null;
    rows.push({
      row,
      name: cells.name,
      phone: phones[0],
      phone2: phones[1],
      gender: gender!,
      points,
      address: hasAddress ? { line1: cells.address_line1 || null, line2: cells.address_line2 || null, city: cells.city || null, country } : null,
    });
  }
  return { rows, problems };
}

// The tag the app's category text ends with — "(Male)", "(Female)", "(Kids)" — from however a shop writes it.
function genderTag(raw: string): string | null | undefined {
  const g = raw.trim().toLowerCase();
  if (g === "" || ["unisex", "all", "any", "none", "-", "n/a"].includes(g)) return null;
  if (["m", "male", "men", "mens", "man", "gents", "boy", "boys"].includes(g)) return "Male";
  if (["f", "female", "women", "womens", "woman", "ladies", "lady", "girl", "girls"].includes(g)) return "Female";
  if (["kids", "kid", "child", "children", "childrens"].includes(g)) return "Kids";
  return undefined; // not understood
}

const PRODUCT_TYPES = ["OG", "FO", "OR", "OP", "IM"];
const TYPE_WORDS: Record<string, string> = { original: "OG", "factory outlet": "FO", outlet: "FO", overrun: "OR", "own production": "OP", own: "OP", import: "IM", imported: "IM" };

function checkProducts(t: Table) {
  const problems = [...t.problems];
  const groups = new Map<string, ProductGroup>();
  const existing = new Set((db.prepare(`SELECT product_title, brand FROM products`).all() as { product_title: string; brand: string | null }[]).map((p) => `${p.product_title.trim().toLowerCase()}|${(p.brand ?? "").trim().toLowerCase()}`));
  let units = 0;
  const seenVariant = new Map<string, number>();

  for (const { row, cells } of t.records) {
    const before = problems.length;
    if (!cells.product) problems.push({ row, message: "The product name is empty." });
    const quantity = number(cells.quantity);
    if (quantity === null || quantity < 0 || !Number.isInteger(quantity)) problems.push({ row, message: `Quantity "${cells.quantity}" must be a whole number, 0 or more.` });
    const cost = number(cells.cost_price);
    if (cost === null || cost < 0) problems.push({ row, message: `Cost price "${cells.cost_price}" must be a number, 0 or more.` });
    const price = number(cells.selling_price);
    if (price === null || price < 0) problems.push({ row, message: `Selling price "${cells.selling_price}" must be a number, 0 or more.` });
    let type = "OG";
    if (cells.type) {
      type = TYPE_WORDS[cells.type.toLowerCase()] ?? cells.type.toUpperCase();
      if (!PRODUCT_TYPES.includes(type)) problems.push({ row, message: `Type "${cells.type}" isn't one of OG, FO, OR, OP, IM.` });
    }
    const tag = genderTag(cells.gender);
    if (tag === undefined) problems.push({ row, message: `"${cells.gender}" isn't understood in the For column — use Men, Women, Kids, or leave it empty.` });
    if (problems.length > before) continue;

    const key = `${cells.product.toLowerCase()}|${cells.brand.toLowerCase()}`;
    if (existing.has(key)) {
      problems.push({ row, message: `"${cells.product}"${cells.brand ? ` (${cells.brand})` : ""} is already one of your products — add more of it from Purchases instead.` });
      continue;
    }
    const supplier = cells.supplier || OPENING_SUPPLIER;
    let group = groups.get(key);
    if (!group) {
      const categoryText = cells.category ? `${cells.category}${cells.sub_category ? ` / ${cells.sub_category}` : ""}${tag ? ` (${tag})` : ""}` : null;
      group = { title: cells.product, brand: cells.brand || null, category: categoryText, categoryName: cells.category || null, subCategoryName: cells.category && cells.sub_category ? cells.sub_category : null, type, supplier, lines: [] };
      groups.set(key, group);
    } else {
      if (group.supplier.toLowerCase() !== supplier.toLowerCase()) {
        problems.push({ row, message: `"${cells.product}" has two different suppliers in this file (${group.supplier} and ${supplier}). Give them different product names or use one supplier.` });
        continue;
      }
      if (group.type !== type) {
        problems.push({ row, message: `"${cells.product}" appears with two different types (${group.type} and ${type}). A type belongs to the whole product.` });
        continue;
      }
    }
    const size = normalizeSize(cells.size);
    const color = normalizeColor(cells.color);
    const variantKey = `${key}|${size ?? ""}|${color ?? ""}`;
    if (seenVariant.has(variantKey)) {
      problems.push({ row, message: `"${cells.product}" ${[size, color].filter(Boolean).join(" ")} is already on row ${seenVariant.get(variantKey)} — put each size and colour on one line.`.replace("  ", " ") });
      continue;
    }
    seenVariant.set(variantKey, row);
    units += quantity!;
    group.lines.push({ row, size, color, quantity: quantity!, cost: cost!, price: price! });
  }
  if (units > MAX_UNITS) problems.push({ row: 0, message: `That's ${units.toLocaleString()} pieces — more than ${MAX_UNITS.toLocaleString()} in one go. Split the file.` });
  return { groups: [...groups.values()], problems, units };
}

// ---- what the shop sees before anything is imported ------------------------------------------------------------------------------------
export interface ImportPreview {
  kind: ImportKind;
  ok: boolean; // nothing wrong: it can be imported as it is
  problems: ImportProblem[];
  lines: number; // lines in the file
  summary: string[]; // plain sentences: what importing would do
  sample: string[][]; // the first few lines, as they'll be read (a header row first)
}

function money(n: number) {
  return `${cur()}${Math.round(n).toLocaleString()}`;
}

export function previewImport(kind: ImportKind, csv: string): ImportPreview {
  const table = readTable(kind, csv);
  if (kind === "suppliers") {
    const r = checkSuppliers(table);
    return {
      kind, ok: r.problems.length === 0, problems: r.problems, lines: table.records.length,
      summary: [`${r.rows.length} supplier${r.rows.length === 1 ? "" : "s"} will be added.`],
      sample: [["Name", "Phone", "City", "Notes"], ...r.rows.slice(0, 5).map((s) => [s.name, s.phone ?? "", s.city ?? "", s.notes ?? ""])],
    };
  }
  if (kind === "customers") {
    const r = checkCustomers(table);
    const withPoints = r.rows.filter((c) => c.points > 0).length;
    return {
      kind, ok: r.problems.length === 0, problems: r.problems, lines: table.records.length,
      summary: [`${r.rows.length} customer${r.rows.length === 1 ? "" : "s"} will be added.`, ...(withPoints ? [`${withPoints} start with loyalty points.`] : [])],
      sample: [["Name", "Phone", "Gender", "Points", "City"], ...r.rows.slice(0, 5).map((c) => [c.name, c.phone ?? "", c.gender, String(c.points), c.address?.city ?? ""])],
    };
  }
  const r = checkProducts(table);
  const existingSuppliers = new Set((db.prepare(`SELECT name FROM suppliers`).all() as { name: string }[]).map((s) => s.name.trim().toLowerCase()));
  const newSuppliers = [...new Set(r.groups.map((g) => g.supplier))].filter((s) => !existingSuppliers.has(s.toLowerCase()));
  const worth = r.groups.reduce((a, g) => a + g.lines.reduce((b, l) => b + l.quantity * l.cost, 0), 0);
  const retail = r.groups.reduce((a, g) => a + g.lines.reduce((b, l) => b + l.quantity * l.price, 0), 0);
  return {
    kind, ok: r.problems.length === 0, problems: r.problems, lines: table.records.length,
    summary: [
      `${r.groups.length} product${r.groups.length === 1 ? "" : "s"} and ${r.units.toLocaleString()} piece${r.units === 1 ? "" : "s"} of stock will be added.`,
      `Stock at cost ${money(worth)}; worth ${money(retail)} at selling prices.`,
      ...(newSuppliers.length ? [`${newSuppliers.length} new supplier${newSuppliers.length === 1 ? "" : "s"} will be created: ${newSuppliers.slice(0, 6).join(", ")}${newSuppliers.length > 6 ? "…" : ""}.`] : []),
      "The stock is recorded as already paid for, so nothing shows as owed to your suppliers and your cash book is not touched.",
    ],
    sample: [["Product", "Size", "Colour", "Qty", "Cost", "Price", "Supplier"], ...r.groups.flatMap((g) => g.lines.map((l) => [g.title, l.size ?? "", l.color ?? "", String(l.quantity), String(l.cost), String(l.price), g.supplier])).slice(0, 6)],
  };
}

// ---- doing it ------------------------------------------------------------------------------------------------------------------------
export interface ImportResult {
  kind: ImportKind;
  added: Record<string, number>;
  safety_copy: string | null;
}

// A copy of the database just before an import, so a mistaken import can be undone (the newest five are kept).
async function safetyCopy(): Promise<string | null> {
  try {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const file = path.join(DATA_DIR, `before-import-${stamp}.db`);
    await db.backup(file);
    const old = fs.readdirSync(DATA_DIR).filter((f) => /^before-import-\d+\.db$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 5))) fs.unlinkSync(path.join(DATA_DIR, f));
    return file;
  } catch {
    return null; // a failed copy shouldn't block the import; the daily backup still exists
  }
}

// The customer code source: the highest running number is found once, then counted up (the code itself is made exactly as nextCustomerCode
// does — see lib/codes.ts — but without re-reading every customer for each one).
function customerCodeSource() {
  const now = new Date();
  const shopYear = now.getFullYear() - getOpenedYear() + 1;
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  let next = 1;
  for (const { customer_code } of db.prepare(`SELECT customer_code FROM customers WHERE customer_code LIKE 'C%'`).all() as { customer_code: string }[]) {
    const m = customer_code.match(/^C\d{3}(\d{4})[MFU]$/);
    if (m && Number(m[1]) + 1 > next) next = Number(m[1]) + 1;
  }
  const letter = { male: "M", female: "F", unspecified: "U" } as const;
  return (gender: keyof typeof letter) => `C${shopYear}${mm}${String(next++).padStart(4, "0")}${letter[gender]}`;
}

export async function runImport(kind: ImportKind, csv: string): Promise<ImportResult> {
  const table = readTable(kind, csv);
  const checked = kind === "suppliers" ? checkSuppliers(table) : kind === "customers" ? checkCustomers(table) : checkProducts(table);
  if (checked.problems.length > 0) throw new ApiError(422, "The file has problems — nothing was imported.", "import_problems", { problems: checked.problems.slice(0, 200), more: Math.max(0, checked.problems.length - 200) });

  const safety = await safetyCopy();
  const added: Record<string, number> = {};

  db.transaction(() => {
    if (kind === "suppliers") {
      const { rows } = checked as ReturnType<typeof checkSuppliers>;
      const insert = db.prepare(`INSERT INTO suppliers (supplier_code, name, phone, city, notes) VALUES (?, ?, ?, ?, ?)`);
      for (const s of rows) insert.run(generateSupplierCode(s.name, s.phone), s.name, s.phone, s.city, s.notes);
      added.suppliers = rows.length;
    } else if (kind === "customers") {
      const { rows } = checked as ReturnType<typeof checkCustomers>;
      const code = customerCodeSource();
      const insert = db.prepare(`INSERT INTO customers (customer_code, name, phone, phone2, bonus_points, gender) VALUES (?, ?, ?, ?, ?, ?)`);
      const insertAddress = db.prepare(`INSERT INTO customer_addresses (customer_id, address_line1, address_line2, city, country, is_default) VALUES (?, ?, ?, ?, ?, 1)`);
      for (const c of rows) {
        const id = Number(insert.run(code(c.gender), c.name, c.phone, c.phone2, c.points, c.gender).lastInsertRowid);
        if (c.address) insertAddress.run(id, c.address.line1, c.address.line2, c.address.city, c.address.country);
      }
      added.customers = rows.length;
    } else {
      const { groups } = checked as ReturnType<typeof checkProducts>;
      const supplierIds = new Map<string, number>(); // lower-case name → id
      for (const s of db.prepare(`SELECT id, name FROM suppliers`).all() as { id: number; name: string }[]) supplierIds.set(s.name.trim().toLowerCase(), s.id);
      const insertSupplier = db.prepare(`INSERT INTO suppliers (supplier_code, name, phone, city, notes) VALUES (?, ?, NULL, NULL, ?)`);
      let newSuppliers = 0;
      const supplierFor = (name: string) => {
        const key = name.toLowerCase();
        let id = supplierIds.get(key);
        if (id === undefined) {
          id = Number(insertSupplier.run(generateSupplierCode(name, null), name, name === OPENING_SUPPLIER ? "Stock that was already on the shelves when the shop started using Kash" : "Created by the stock import").lastInsertRowid);
          supplierIds.set(key, id);
          newSuppliers++;
        }
        return id;
      };

      const insertProduct = db.prepare(
        `INSERT INTO products (product_title, brand, category, cost_price, selling_price, supplier_id, is_public, allow_returns, product_type) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)`
      );
      const insertPurchase = db.prepare(
        `INSERT INTO purchases (purchase_code, supplier_id, total_cost, amount_paid, payment_status, fulfillment_status, description) VALUES (?, ?, ?, ?, 'paid', 'fulfilled', ?)`
      );
      const insertItem = db.prepare(`INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost, size, color) VALUES (?, ?, ?, ?, ?, ?)`);
      const insertUnit = db.prepare(
        `INSERT INTO inventory (product_id, size, color, sku, barcode, cost_price, selling_price, purchase_item_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available')`
      );

      // one paid "opening stock" purchase per supplier, holding that supplier's products
      const bySupplier = new Map<number, ProductGroup[]>();
      for (const g of groups) {
        const id = supplierFor(g.supplier);
        if (!bySupplier.has(id)) bySupplier.set(id, []);
        bySupplier.get(id)!.push(g);
      }
      // the categories used join the app's own category list (the one Add Product offers), so they can be picked later too
      const addCategory = db.prepare(`INSERT OR IGNORE INTO categories (name) VALUES (?)`);
      const categoryId = db.prepare(`SELECT id FROM categories WHERE name = ?`);
      const addSub = db.prepare(`INSERT OR IGNORE INTO sub_categories (category_id, name) VALUES (?, ?)`);
      for (const g of groups) {
        if (!g.categoryName) continue;
        addCategory.run(g.categoryName);
        if (g.subCategoryName) addSub.run((categoryId.get(g.categoryName) as { id: number }).id, g.subCategoryName);
      }

      let products = 0;
      let units = 0;
      let purchases = 0;
      for (const [supplierId, supplierGroups] of bySupplier) {
        const total = supplierGroups.reduce((a, g) => a + g.lines.reduce((b, l) => b + l.quantity * l.cost, 0), 0);
        const purchaseId = Number(insertPurchase.run(nextPurchaseCode(), supplierId, total, total, "Opening stock (imported from a spreadsheet)").lastInsertRowid);
        purchases++;
        for (const g of supplierGroups) {
          const first = g.lines[0];
          const productId = Number(insertProduct.run(g.title, g.brand, g.category, first.cost, first.price, supplierId, g.type).lastInsertRowid);
          products++;
          for (const line of g.lines) {
            if (line.quantity === 0) continue;
            const itemId = Number(insertItem.run(purchaseId, productId, line.quantity, line.cost, line.size, line.color).lastInsertRowid);
            const barcodes = nextBarcodeBatch(line.quantity);
            for (let i = 0; i < line.quantity; i++) {
              insertUnit.run(productId, line.size, line.color, freeSku(productId), barcodes[i], line.cost, line.price, itemId);
              units++;
            }
          }
        }
        // a supplier whose products all had 0 pieces leaves an empty purchase behind: take it out again
        if (supplierGroups.every((g) => g.lines.every((l) => l.quantity === 0))) {
          db.prepare(`DELETE FROM purchases WHERE id = ?`).run(purchaseId);
          purchases--;
        }
      }
      added.products = products;
      added.pieces = units;
      added.purchases = purchases;
      if (newSuppliers) added.suppliers = newSuppliers;
    }
  })();

  return { kind, added, safety_copy: safety ? path.basename(safety) : null };
}

// ---- opening balances ----------------------------------------------------------------------------------------------------------------------
// The money a shop already has when it starts: cash in the till and in the bank. Recorded as ordinary cash book income called
// "opening_balance", so the Cash Book and the dashboard start from a real number.
export function recordOpeningBalances(cash: number, bank: number): { recorded: number } {
  if (cash < 0 || bank < 0 || cash + bank === 0) throw new ApiError(400, "Enter the cash and/or bank balance the shop starts with (zero or more, not both zero).");
  const already = db.prepare(`SELECT COUNT(*) AS n FROM cash_book WHERE category = 'opening_balance'`).get() as { n: number };
  if (already.n > 0) throw new ApiError(409, "An opening balance has already been recorded. Change it in the Cash Book instead.");
  const insert = db.prepare(`INSERT INTO cash_book (transaction_code, type, category, payment_method, amount, notes) VALUES (?, 'income', 'opening_balance', ?, ?, ?)`);
  let recorded = 0;
  db.transaction(() => {
    if (cash > 0) { insert.run(nextTransactionCode(), "cash", cash, "Opening cash balance"); recorded++; }
    if (bank > 0) { insert.run(nextTransactionCode(), "bank_transfer", bank, "Opening bank balance"); recorded++; }
  })();
  return { recorded };
}
