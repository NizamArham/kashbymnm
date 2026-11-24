import { db } from "../db/connection";

// How a piece is entered into stock: its barcode, size and colour — the same rules the normal restock (Purchases / Add Product) uses, so a
// piece that comes into stock any other way (a held piece that is kept, a not-in-stock piece the customer gave back) is indistinguishable
// from one that arrived the usual way.

// Barcodes are generated server-side, continuing from the highest existing barcode in the whole system (barcodes are globally unique, not
// per-product) — so there is never a race between client-generated codes and what the database actually has.
const BARCODE_PREFIX = "890";

export function nextBarcodeBatch(count: number): string[] {
  const row = db
    .prepare(`SELECT barcode FROM inventory WHERE barcode LIKE ? ORDER BY barcode DESC LIMIT 1`)
    .get(`${BARCODE_PREFIX}%`) as { barcode: string } | undefined;

  let nextNum = 100_000_000; // same starting range as the previous client-side generator
  if (row?.barcode) {
    const numericPart = row.barcode.slice(BARCODE_PREFIX.length);
    const parsed = parseInt(numericPart, 10);
    if (!isNaN(parsed)) nextNum = parsed + 1;
  }

  return Array.from({ length: count }, (_, i) => `${BARCODE_PREFIX}${String(nextNum + i).padStart(10, "0")}`);
}

// Sizes are normalized to uppercase before storage so "m" and "M" are always treated as the exact same size — otherwise they'd silently
// split into two different inventory groups.
export function normalizeSize(size: string | null | undefined): string | null {
  if (!size) return null;
  const trimmed = size.trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

export function normalizeColor(color: string | null | undefined): string | null {
  if (!color) return null;
  // Title-case the color for consistency (Black, not black/BLACK) without being as strict as uppercasing, since color names read better this way.
  const trimmed = color.trim();
  if (!trimmed) return null;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
}

// A SKU for a piece joining a product: the product's next free number, e.g. SKU-0012-004. (A product's count of pieces can fall behind its
// highest number if a piece was moved out or deleted, so a taken code is skipped rather than risk a duplicate.)
export function freeSku(productId: number): string {
  const count = (db.prepare(`SELECT COUNT(*) AS cnt FROM inventory WHERE product_id = ?`).get(productId) as { cnt: number }).cnt;
  let n = count + 1;
  for (;;) {
    const sku = `SKU-${String(productId).padStart(4, "0")}-${String(n).padStart(3, "0")}`;
    if (!db.prepare(`SELECT 1 FROM inventory WHERE sku = ?`).get(sku)) return sku;
    n += 1;
  }
}
