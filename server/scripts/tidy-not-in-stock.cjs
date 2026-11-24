// Tidies the records left by the OLD way of selling "Item not in stock" (before 2026-11-24), so they match the new way:
//
//  1. The purchases that only record what is owed for pieces already sold (description "Not in stock at sale — <invoice>", no real stock
//     items) are marked fulfilled, so they stop showing in Awaiting Sorting and in the Add Product list. What is owed to the supplier does
//     not change (total, paid and payment status are untouched).
//  2. The hidden placeholder products the old way made — one per sale, so the same item sits there several times — are merged: pieces of
//     the same name go under ONE product (an ordinary product with the same name if there is one, else the oldest), the product becomes an
//     ordinary visible one, and the emptied copies are deleted. Each piece keeps its own record, SKU and sale; only which product it is
//     filed under changes.
//
//   node tidy-not-in-stock.cjs          preview only (nothing is changed)
//   node tidy-not-in-stock.cjs --apply  preview, ask, back up, change
// Pass --db <file> to run on a copy. YES=1 skips the question (for a rehearsal on a copy).

const path = require("path");
const readline = require("readline");
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const dbArg = args.indexOf("--db");
const DB_FILE = dbArg >= 0 ? args[dbArg + 1] : path.join(__dirname, "..", "data", "mm-clothing.db");
const ACTOR = "Claude (on the owner's instruction)";

const money = (n) => "Rs. " + Math.round(n).toLocaleString("en-US");
const ask = (q) =>
  process.env.YES === "1"
    ? Promise.resolve("yes")
    : new Promise((res) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(q, (a) => {
          rl.close();
          res(a.trim().toLowerCase());
        });
      });

const db = new Database(DB_FILE);
db.pragma("foreign_keys = ON");

// 1. purchases that only hold pieces already sold
function purchasesToClear() {
  const rows = db
    .prepare(
      `SELECT pu.id, pu.purchase_code, s.name AS supplier, pu.total_cost, pu.amount_paid, pu.payment_status, pu.description
       FROM purchases pu JOIN suppliers s ON s.id = pu.supplier_id
       WHERE pu.fulfillment_status = 'pending' AND pu.description LIKE 'Not in stock at sale%'
         AND NOT EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.purchase_id = pu.id)
         AND EXISTS (SELECT 1 FROM pending_purchase_lines l WHERE l.purchase_id = pu.id)
         AND NOT EXISTS (
           SELECT 1 FROM pending_purchase_lines l
           WHERE l.purchase_id = pu.id AND NOT EXISTS (SELECT 1 FROM inventory i WHERE i.manual_pending_line_id = l.id)
         )
       ORDER BY pu.id`
    )
    .all();
  return rows;
}

// 2. the hidden placeholder products, grouped by name
function mergePlan() {
  const hidden = db.prepare(`SELECT id, product_title FROM products WHERE is_public = 0 ORDER BY id`).all();
  const groups = new Map();
  for (const p of hidden) {
    const key = p.product_title.trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.entries()].map(([key, list]) => {
    const real = db.prepare(`SELECT id, product_title FROM products WHERE is_public = 1 AND lower(trim(product_title)) = ? ORDER BY id LIMIT 1`).get(key);
    const survivor = real ?? list[0];
    const copies = real ? list : list.slice(1);
    const pieces = (id) => db.prepare(`SELECT COUNT(*) c FROM inventory WHERE product_id = ?`).get(id).c;
    return { title: list[0].product_title, survivor, survivorIsReal: !!real, copies, pieces: list.map((p) => pieces(p.id)).reduce((a, b) => a + b, 0), makeVisible: !real };
  });
}

// every table that points at a product — an emptied copy is only deleted when nothing points at it any more
function referencesTo(productId) {
  let total = 0;
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all();
  for (const t of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all()) {
      if (fk.table === "products") total += db.prepare(`SELECT COUNT(*) c FROM "${t.name}" WHERE "${fk.from}" = ?`).get(productId).c;
    }
  }
  return total;
}

async function main() {
  const purchases = purchasesToClear();
  const plan = mergePlan();

  console.log("\n1. Purchases to take out of Awaiting Sorting (only record what is owed for pieces already sold):");
  if (purchases.length === 0) console.log("   none");
  for (const p of purchases) console.log(`   ${p.purchase_code}  ${p.supplier}  owed ${money(p.total_cost - p.amount_paid)}  (${p.description})`);
  const owedBefore = db.prepare(`SELECT COALESCE(SUM(total_cost), 0) t, COALESCE(SUM(amount_paid), 0) p FROM purchases`).get();

  console.log("\n2. Placeholder products (made one per sale by the old way):");
  if (plan.length === 0) console.log("   none");
  for (const g of plan) {
    console.log(`   "${g.title}": ${g.pieces} piece(s) in ${g.copies.length + (g.survivorIsReal ? 0 : 1)} product row(s) → all under one ${g.survivorIsReal ? "existing ordinary product" : "product (made an ordinary one)"} (id ${g.survivor.id}); ${g.copies.length} emptied copy(ies) deleted`);
  }

  if (!APPLY) {
    console.log("\nPreview only — nothing was changed. Run with --apply to do it.");
    return;
  }
  if (purchases.length === 0 && plan.every((g) => g.copies.length === 0 && !g.makeVisible)) {
    console.log("\nNothing to tidy.");
    return;
  }
  if ((await ask("\nType yes to back up and tidy: ")) !== "yes") {
    console.log("Cancelled. Nothing changed.");
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const backupFile = `${DB_FILE}.bak-preTidyNotInStock-${stamp}`;
  await db.backup(backupFile);
  console.log("Backup saved: " + backupFile);

  const before = {
    pieces: db.prepare(`SELECT COUNT(*) c FROM inventory`).get().c,
    saleItems: db.prepare(`SELECT COUNT(*) c FROM sale_items`).get().c,
    sold: db.prepare(`SELECT COUNT(*) c FROM inventory WHERE status = 'sold'`).get().c,
  };
  const log = db.prepare(`INSERT INTO audit_log (staff_id, staff_name, action, entity_type, entity_id, description) VALUES (NULL, ?, ?, ?, ?, ?)`);

  db.transaction(() => {
    for (const p of purchases) {
      const r = db.prepare(`UPDATE purchases SET fulfillment_status = 'fulfilled' WHERE id = ? AND fulfillment_status = 'pending'`).run(p.id);
      if (r.changes !== 1) throw new Error(`Purchase ${p.purchase_code} changed while running — nothing was done.`);
    }
    if (purchases.length > 0)
      log.run(ACTOR, "borrowed_item_settled", "purchase", purchases[0].id, `Took ${purchases.length} not-in-stock purchases (${purchases.map((p) => p.purchase_code).join(", ")}) out of Awaiting Sorting — they only record what is owed for pieces already sold`);

    for (const g of plan) {
      for (const copy of g.copies) {
        db.prepare(`UPDATE inventory SET product_id = ? WHERE product_id = ?`).run(g.survivor.id, copy.id);
      }
      if (g.makeVisible) db.prepare(`UPDATE products SET is_public = 1 WHERE id = ?`).run(g.survivor.id);
      for (const copy of g.copies) {
        if (copy.id === g.survivor.id) continue;
        const left = referencesTo(copy.id);
        if (left > 0) {
          console.log(`   (kept "${copy.product_title}" id ${copy.id}: ${left} record(s) still point at it)`);
          continue;
        }
        db.prepare(`DELETE FROM products WHERE id = ?`).run(copy.id);
        log.run(ACTOR, "product_delete", "product", copy.id, `Deleted the empty duplicate "${copy.product_title}" (id ${copy.id}) — its piece now sits under product id ${g.survivor.id}`);
      }
    }

    // nothing was lost: every piece, every sale line, every sold piece is still there; what is owed is exactly as before
    const after = {
      pieces: db.prepare(`SELECT COUNT(*) c FROM inventory`).get().c,
      saleItems: db.prepare(`SELECT COUNT(*) c FROM sale_items`).get().c,
      sold: db.prepare(`SELECT COUNT(*) c FROM inventory WHERE status = 'sold'`).get().c,
    };
    const owedAfter = db.prepare(`SELECT COALESCE(SUM(total_cost), 0) t, COALESCE(SUM(amount_paid), 0) p FROM purchases`).get();
    if (after.pieces !== before.pieces || after.saleItems !== before.saleItems || after.sold !== before.sold) throw new Error("Piece or sale counts changed — rolled back.");
    if (owedAfter.t !== owedBefore.t || owedAfter.p !== owedBefore.p) throw new Error("What is owed changed — rolled back.");
    if (db.prepare(`PRAGMA foreign_key_check`).all().length > 0) throw new Error("A link would be left broken — rolled back.");
  })();

  console.log("Done. Integrity check:", db.prepare(`PRAGMA integrity_check`).get().integrity_check);
  console.log("If anything looks wrong, restore the backup above.");
}

main().catch((e) => {
  console.error("Stopped: " + e.message);
  process.exitCode = 1;
});
