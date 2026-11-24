import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { requireAdminOrApproval, actorOf } from "../lib/approval";
import { logAudit } from "../lib/auditLog";
import { nextPurchaseCode, nextTransactionCode } from "../lib/codes";
import { freeSku, nextBarcodeBatch, normalizeColor, normalizeSize } from "../lib/stockEntry";
import { HeldPiece } from "../lib/heldPieces";

// Pieces sold at the till that were not in stock (borrowed, or not yet entered). Each one is a
// placeholder unit linked to a pending purchase line; this router lists the ones still open at
// end of day and settles them: paid to the supplier, or returned to them.
export const manualItemsRouter = Router();
manualItemsRouter.use(requireAuth);

// Suppliers for the till's picker. The full suppliers page stays admin-only; this gives staff just the names.
manualItemsRouter.get(
  "/suppliers",
  asyncHandler(async (_req, res) => {
    res.json(db.prepare(`SELECT id, name FROM suppliers ORDER BY name`).all());
  })
);

// Every not-in-stock piece not yet settled, newest first.
manualItemsRouter.get(
  "/open",
  asyncHandler(async (_req, res) => {
    const rows = db
      .prepare(
        `SELECT i.id, i.sku, i.size, i.color, i.status, i.cost_price, i.selling_price,
                p.id AS product_id, p.is_public AS product_public, p.product_title, pl.id AS line_id, pu.id AS purchase_id, pu.purchase_code,
                pu.supplier_id, s.name AS supplier_name,
                sa.id AS sale_id, sa.invoice, sa.date AS sale_date
         FROM inventory i
         JOIN pending_purchase_lines pl ON pl.id = i.manual_pending_line_id
         JOIN purchases pu ON pu.id = pl.purchase_id
         JOIN suppliers s ON s.id = pu.supplier_id
         JOIN products p ON p.id = i.product_id
         LEFT JOIN sale_items si ON si.inventory_id = i.id
         LEFT JOIN sales sa ON sa.id = si.sale_id
         WHERE i.manual_resolution IS NULL
         ORDER BY i.id DESC`
      )
      .all();
    res.json(rows);
  })
);

const settleInput = z.object({
  resolution: z.enum(["paid", "returned"]),
  payment_method: z.enum(["cash", "card"]).default("cash"),
  note: z.string().trim().max(300).optional(),
});

const settleManyInput = settleInput.extend({
  ids: z.array(z.number().int().positive()).min(1).max(200),
});

interface OpenUnit {
  id: number;
  sku: string;
  status: string;
  cost_price: number | null;
  manual_resolution: string | null;
  line_id: number;
  purchase_id: number;
  supplier_id: number;
  supplier_name: string;
  total_cost: number;
  amount_paid: number;
}

// Settles open pieces — one or many, from any number of suppliers' purchases — in a single transaction, so a batch is all or
// nothing. "paid": we pay the supplier each piece's cost; the pieces of one purchase go in one supplier payment (and one cash-book
// line) so that purchase reads paid in the ledger. "returned": each piece goes back to the supplier and its purchase line is
// reduced by one. Neither changes the customer's sale, so a piece the customer didn't keep is refunded or voided from Sale History
// as usual.
function settleUnits(ids: number[], data: z.infer<typeof settleInput>, actor: ReturnType<typeof actorOf>) {
  const unique = [...new Set(ids)];
  const units = unique.map((id) => {
    const unit = db
      .prepare(
        `SELECT i.id, i.sku, i.status, i.cost_price, i.manual_resolution, pl.id AS line_id, pl.purchase_id,
                pu.supplier_id, s.name AS supplier_name, pu.total_cost, pu.amount_paid
         FROM inventory i
         JOIN pending_purchase_lines pl ON pl.id = i.manual_pending_line_id
         JOIN purchases pu ON pu.id = pl.purchase_id
         JOIN suppliers s ON s.id = pu.supplier_id
         WHERE i.id = ?`
      )
      .get(id) as OpenUnit | undefined;
    if (!unit) throw new ApiError(404, "That item wasn't found");
    if (unit.manual_resolution) throw new ApiError(409, `${unit.sku} is already settled as ${unit.manual_resolution}`);
    // A supplier return only makes sense once the piece is back with us: a customer return (status
    // 'removed') or one that was never sold. A piece the customer still holds ('sold') can't go back.
    if (data.resolution === "returned" && unit.status !== "removed") {
      throw new ApiError(409, `${unit.sku} is still with the customer — only a piece we have back can be returned to the supplier`);
    }
    return unit;
  });

  let total = 0;
  db.transaction(() => {
    if (data.resolution === "paid") {
      const byPurchase = new Map<number, OpenUnit[]>();
      for (const u of units) byPurchase.set(u.purchase_id, [...(byPurchase.get(u.purchase_id) ?? []), u]);

      for (const [purchaseId, group] of byPurchase) {
        const first = group[0];
        const amount = group.reduce((sum, u) => sum + (u.cost_price ?? 0), 0);
        const skus = group.map((u) => u.sku).join(", ");
        total += amount;

        const payment = db
          .prepare(
            `INSERT INTO supplier_payments (supplier_id, purchase_id, amount, method, is_partial, notes)
             VALUES (?, ?, ?, ?, 0, ?)`
          )
          .run(first.supplier_id, purchaseId, amount, data.payment_method, `Not in stock ${skus}${data.note ? ` — ${data.note}` : ""}`);

        db.prepare(
          `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
           VALUES (?, 'expense', 'supplier_payment', ?, ?, ?, ?)`
        ).run(
          nextTransactionCode(),
          data.payment_method,
          payment.lastInsertRowid,
          amount,
          `Not in stock ${skus} paid to ${first.supplier_name}`
        );

        const paidSoFar = first.amount_paid + amount;
        const status = paidSoFar >= first.total_cost && first.total_cost > 0 ? "paid" : paidSoFar > 0 ? "partial" : "unpaid";
        db.prepare(`UPDATE purchases SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(paidSoFar, status, purchaseId);

        for (const u of group) db.prepare(`UPDATE inventory SET manual_resolution = 'paid' WHERE id = ?`).run(u.id);
      }
    } else {
      for (const u of units) {
        db.prepare(
          `UPDATE inventory SET status = 'removed', removal_reason = 'Returned to supplier', removal_note = ?, manual_resolution = 'returned' WHERE id = ?`
        ).run(data.note ?? null, u.id);

        // The purchase owes one piece less now.
        db.prepare(`UPDATE pending_purchase_lines SET quantity = MAX(0, quantity - 1) WHERE id = ?`).run(u.line_id);
        const newTotal = db
          .prepare(`SELECT COALESCE(SUM(quantity * unit_cost), 0) AS total FROM pending_purchase_lines WHERE purchase_id = ?`)
          .get(u.purchase_id) as { total: number };
        const current = db.prepare(`SELECT amount_paid FROM purchases WHERE id = ?`).get(u.purchase_id) as { amount_paid: number };
        const status =
          current.amount_paid >= newTotal.total && newTotal.total > 0 ? "paid" : current.amount_paid > 0 ? "partial" : "unpaid";
        db.prepare(`UPDATE purchases SET total_cost = ?, payment_status = ? WHERE id = ?`).run(newTotal.total, status, u.purchase_id);
        total += u.cost_price ?? 0;
      }
    }
  })();

  const suppliers = [...new Set(units.map((u) => u.supplier_name))].join(", ");
  const pieces = `${units.length} piece${units.length === 1 ? "" : "s"}`;
  logAudit(
    actor,
    "borrowed_item_settled",
    "inventory",
    units[0].id,
    `${pieces} (${units.map((u) => u.sku).join(", ")}) ${data.resolution === "paid" ? `paid to ${suppliers}, Rs. ${total.toLocaleString()}` : `returned to ${suppliers}`}${
      data.note ? ` (${data.note})` : ""
    }`
  );

  return { count: units.length, total };
}

// Settle one open piece.
manualItemsRouter.post(
  "/:id/settle",
  requireAdminOrApproval("Settling a piece that was not in stock"),
  asyncHandler(async (req, res) => {
    const data = settleInput.parse(req.body);
    const result = settleUnits([Number(req.params.id)], data, actorOf(req));
    res.json({ ok: true, resolution: data.resolution, ...result });
  })
);

// Settle several at once — "pay Krishan for everything he lent today". One admin password covers the lot.
manualItemsRouter.post(
  "/settle-many",
  requireAdminOrApproval("Settling pieces that were not in stock"),
  asyncHandler(async (req, res) => {
    const data = settleManyInput.parse(req.body);
    const result = settleUnits(data.ids, data, actorOf(req));
    res.json({ ok: true, resolution: data.resolution, ...result });
  })
);

// ---------------------------------------------------------------------------------------------------------------------------------
// Products the shop already has, for the "is this a product you already have?" pickers: with the sizes and colours it has been stocked in,
// so a piece can be entered under the right product instead of starting a copy of it.
manualItemsRouter.get(
  "/products",
  asyncHandler(async (_req, res) => {
    const products = db
      .prepare(`SELECT id, product_title AS title, category, cost_price, selling_price, supplier_id FROM products WHERE is_public = 1 ORDER BY product_title`)
      .all() as { id: number; title: string; category: string | null; cost_price: number; selling_price: number; supplier_id: number | null }[];
    const variants = db
      .prepare(`SELECT product_id, size, color FROM inventory WHERE size IS NOT NULL OR color IS NOT NULL GROUP BY product_id, size, color`)
      .all() as { product_id: number; size: string | null; color: string | null }[];
    const sizes = new Map<number, Set<string>>();
    const colors = new Map<number, Set<string>>();
    for (const v of variants) {
      if (v.size) sizes.set(v.product_id, (sizes.get(v.product_id) ?? new Set()).add(v.size));
      if (v.color) colors.set(v.product_id, (colors.get(v.product_id) ?? new Set()).add(v.color));
    }
    res.json(products.map((p) => ({ ...p, sizes: [...(sizes.get(p.id) ?? [])], colors: [...(colors.get(p.id) ?? [])] })));
  })
);

// ---------------------------------------------------------------------------------------------------------------------------------
// HELD PIECES — borrowed, not sold. See lib/heldPieces.ts.

const heldInput = z.object({
  supplier_id: z.number().int().positive(),
  product_id: z.number().int().positive().optional(),
  product_title: z.string().trim().min(1, "Enter the item's name").max(200),
  color: z.string().trim().max(60).optional(),
  size: z.string().trim().max(30).optional(),
  quantity: z.number().int().min(1).max(50).default(1),
  cost_price: z.number().nonnegative(),
  selling_price: z.number().nonnegative().default(0),
  note: z.string().trim().max(300).optional(),
});

// Every piece still held, oldest first.
manualItemsRouter.get(
  "/held",
  asyncHandler(async (_req, res) => {
    res.json(
      db
        .prepare(
          `SELECT h.*, s.name AS supplier_name FROM held_pieces h JOIN suppliers s ON s.id = h.supplier_id
           WHERE h.status = 'held' ORDER BY h.id`
        )
        .all()
    );
  })
);

// POST /api/manual-items/held — hold a piece (or several identical ones). Nothing else is recorded: no stock, no purchase, no product.
manualItemsRouter.post(
  "/held",
  asyncHandler(async (req, res) => {
    const data = heldInput.parse(req.body);
    if (!db.prepare(`SELECT 1 FROM suppliers WHERE id = ?`).get(data.supplier_id)) throw new ApiError(400, "Pick the supplier this piece is from");
    let title = data.product_title;
    if (data.product_id) {
      const p = db.prepare(`SELECT product_title FROM products WHERE id = ?`).get(data.product_id) as { product_title: string } | undefined;
      if (!p) throw new ApiError(400, "That product no longer exists");
      title = p.product_title;
    }
    const supplier = db.prepare(`SELECT name FROM suppliers WHERE id = ?`).get(data.supplier_id) as { name: string };
    const ids: number[] = [];
    db.transaction(() => {
      for (let i = 0; i < data.quantity; i++) {
        ids.push(
          Number(
            db
              .prepare(
                `INSERT INTO held_pieces (supplier_id, product_id, product_title, color, size, cost_price, selling_price, note, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(data.supplier_id, data.product_id ?? null, title, data.color || null, data.size || null, data.cost_price, data.selling_price, data.note ?? null, req.user!.id)
              .lastInsertRowid
          )
        );
      }
    })();
    logAudit(
      req.user!,
      "held_piece_added",
      "held_piece",
      ids[0],
      `Holding ${data.quantity} × ${[title, data.color, data.size].filter(Boolean).join(" / ")} from ${supplier.name} (not sold, not in stock)`
    );
    res.status(201).json({ ok: true, ids });
  })
);

const heldIdsInput = z.object({ ids: z.array(z.number().int().positive()).min(1).max(200), note: z.string().trim().max(300).optional() });

function loadHeld(ids: number[]): HeldPiece[] {
  const unique = [...new Set(ids)];
  return unique.map((id) => {
    const h = db.prepare(`SELECT * FROM held_pieces WHERE id = ?`).get(id) as HeldPiece | undefined;
    if (!h) throw new ApiError(404, "That held piece wasn't found");
    if (h.status !== "held") throw new ApiError(409, `${h.product_title} is no longer held (it was ${h.status}).`);
    return h;
  });
}

// POST /api/manual-items/held/return — the pieces went back to the supplier. Nothing was ever recorded in stock or owed, so this only closes them.
manualItemsRouter.post(
  "/held/return",
  requireAdminOrApproval("Returning a held piece to its supplier"),
  asyncHandler(async (req, res) => {
    const data = heldIdsInput.parse(req.body);
    const rows = loadHeld(data.ids);
    db.transaction(() => {
      for (const h of rows) db.prepare(`UPDATE held_pieces SET status = 'returned', note = COALESCE(?, note), resolved_at = datetime('now', '+330 minutes') WHERE id = ?`).run(data.note ?? null, h.id);
    })();
    const suppliers = [...new Set(rows.map((h) => (db.prepare(`SELECT name FROM suppliers WHERE id = ?`).get(h.supplier_id) as { name: string }).name))].join(", ");
    logAudit(actorOf(req), "held_piece_returned", "held_piece", rows[0].id, `${rows.length} held piece${rows.length === 1 ? "" : "s"} (${rows.map((h) => h.product_title).filter((t, i, a) => a.indexOf(t) === i).join(", ")}) returned to ${suppliers}`);
    res.json({ ok: true, count: rows.length });
  })
);

// POST /api/manual-items/held/cancel — entered by mistake.
manualItemsRouter.post(
  "/held/cancel",
  requireAdminOrApproval("Removing a held piece"),
  asyncHandler(async (req, res) => {
    const data = heldIdsInput.parse(req.body);
    const rows = loadHeld(data.ids);
    db.transaction(() => {
      for (const h of rows) db.prepare(`UPDATE held_pieces SET status = 'cancelled', resolved_at = datetime('now', '+330 minutes') WHERE id = ?`).run(h.id);
    })();
    logAudit(actorOf(req), "held_piece_cancelled", "held_piece", rows[0].id, `${rows.length} held piece${rows.length === 1 ? "" : "s"} (${rows[0].product_title}) removed from the held list`);
    res.json({ ok: true, count: rows.length });
  })
);

const keepHeldInput = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
  // An existing product to put them under; left out, a new product is made from the name they were held under.
  product_id: z.number().int().positive().optional(),
  selling_price: z.number().nonnegative().optional(),
});

// POST /api/manual-items/held/keep — the shop keeps the held pieces: they become ordinary stock (with barcodes), and the supplier is owed
// their cost, as an unpaid purchase that needs no sorting. The product is the one chosen, or else a new one.
manualItemsRouter.post(
  "/held/keep",
  requireAdminOrApproval("Adding a held piece to stock"),
  asyncHandler(async (req, res) => {
    const data = keepHeldInput.parse(req.body);
    const rows = loadHeld(data.ids);
    const supplierId = rows[0].supplier_id;
    if (rows.some((h) => h.supplier_id !== supplierId)) throw new ApiError(400, "Keep pieces from one supplier at a time.");
    if (data.product_id && !db.prepare(`SELECT 1 FROM products WHERE id = ?`).get(data.product_id)) throw new ApiError(400, "That product no longer exists");
    const supplier = db.prepare(`SELECT name FROM suppliers WHERE id = ?`).get(supplierId) as { name: string };

    let productId = 0;
    let purchaseCode = "";
    db.transaction(() => {
      const first = rows[0];
      const price = data.selling_price ?? first.selling_price;
      productId =
        data.product_id ??
        Number(
          db
            .prepare(`INSERT INTO products (product_title, cost_price, selling_price, supplier_id, is_public) VALUES (?, ?, ?, ?, 1)`)
            .run(first.product_title, first.cost_price, price, supplierId).lastInsertRowid
        );
      const total = rows.reduce((sum, h) => sum + h.cost_price, 0);
      purchaseCode = nextPurchaseCode();
      const purchaseId = Number(
        db
          .prepare(
            `INSERT INTO purchases (purchase_code, supplier_id, total_cost, amount_paid, payment_status, fulfillment_status, description)
             VALUES (?, ?, ?, 0, 'unpaid', 'fulfilled', ?)`
          )
          .run(purchaseCode, supplierId, total, `Kept from held pieces — ${first.product_title}`).lastInsertRowid
      );
      // one purchase line per size/colour/cost, one piece of stock per held piece
      const groups = new Map<string, HeldPiece[]>();
      for (const h of rows) {
        const key = [normalizeSize(h.size) ?? "", normalizeColor(h.color) ?? "", h.cost_price].join("|");
        groups.set(key, [...(groups.get(key) ?? []), h]);
      }
      const barcodes = nextBarcodeBatch(rows.length);
      let b = 0;
      for (const group of groups.values()) {
        const g = group[0];
        const size = normalizeSize(g.size);
        const color = normalizeColor(g.color);
        const itemId = Number(
          db
            .prepare(`INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost, size, color) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(purchaseId, productId, group.length, g.cost_price, size, color).lastInsertRowid
        );
        for (const h of group) {
          const unitId = Number(
            db
              .prepare(
                `INSERT INTO inventory (product_id, size, color, sku, barcode, cost_price, selling_price, purchase_item_id, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available')`
              )
              .run(productId, size, color, freeSku(productId), barcodes[b++], h.cost_price, data.selling_price ?? (h.selling_price || price), itemId).lastInsertRowid
          );
          db.prepare(`UPDATE held_pieces SET status = 'kept', inventory_id = ?, resolved_at = datetime('now', '+330 minutes') WHERE id = ?`).run(unitId, h.id);
        }
      }
    })();
    const title = (db.prepare(`SELECT product_title FROM products WHERE id = ?`).get(productId) as { product_title: string }).product_title;
    logAudit(
      actorOf(req),
      "held_piece_kept",
      "held_piece",
      rows[0].id,
      `${rows.length} held piece${rows.length === 1 ? "" : "s"} from ${supplier.name} kept in stock under ${title} — owed to the supplier on ${purchaseCode}`
    );
    res.json({ ok: true, count: rows.length, product_id: productId, purchase_code: purchaseCode });
  })
);

// ---------------------------------------------------------------------------------------------------------------------------------
// KEEP a not-in-stock piece the customer gave back: instead of sending it to the supplier, the shop keeps it. The piece (already a row in
// the inventory, left out of stock since the customer returned it) becomes ordinary stock again — under the product chosen, or under its own
// product made a normal one — with a barcode, and its supplier cost stays owed on the purchase it came from, now as a real purchase line.

const keepInput = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
  product_id: z.number().int().positive().optional(),
  selling_price: z.number().nonnegative().optional(),
});

manualItemsRouter.post(
  "/keep",
  requireAdminOrApproval("Keeping a returned piece in stock"),
  asyncHandler(async (req, res) => {
    const data = keepInput.parse(req.body);
    const ids = [...new Set(data.ids)];
    const units = ids.map((id) => {
      const u = db
        .prepare(
          `SELECT i.id, i.sku, i.status, i.product_id, i.size, i.color, i.cost_price, i.manual_resolution, i.manual_pending_line_id,
                  pl.purchase_id, pl.id AS line_id, pu.supplier_id, s.name AS supplier_name
           FROM inventory i
           JOIN pending_purchase_lines pl ON pl.id = i.manual_pending_line_id
           JOIN purchases pu ON pu.id = pl.purchase_id
           JOIN suppliers s ON s.id = pu.supplier_id
           WHERE i.id = ?`
        )
        .get(id) as
        | { id: number; sku: string; status: string; product_id: number; size: string | null; color: string | null; cost_price: number | null; manual_resolution: string | null; purchase_id: number; line_id: number; supplier_id: number; supplier_name: string }
        | undefined;
      if (!u) throw new ApiError(404, "That item wasn't found");
      if (u.manual_resolution) throw new ApiError(409, `${u.sku} is already settled as ${u.manual_resolution}`);
      if (u.status !== "removed") throw new ApiError(409, `${u.sku} is still with the customer — only a piece that came back can be kept.`);
      return u;
    });
    if (data.product_id && !db.prepare(`SELECT 1 FROM products WHERE id = ?`).get(data.product_id)) throw new ApiError(400, "That product no longer exists");

    const target = data.product_id ?? units[0].product_id;
    const barcodes = nextBarcodeBatch(units.length);
    db.transaction(() => {
      // the product they are kept under is an ordinary, visible product from now on
      db.prepare(`UPDATE products SET is_public = 1 WHERE id = ?`).run(target);
      // one purchase line per purchase / size / colour / cost, so the supplier's record shows what became stock
      const items = new Map<string, number>();
      units.forEach((u, idx) => {
        const key = [u.purchase_id, u.size ?? "", u.color ?? "", u.cost_price ?? 0].join("|");
        let itemId = items.get(key);
        if (itemId === undefined) {
          const qty = units.filter((x) => [x.purchase_id, x.size ?? "", x.color ?? "", x.cost_price ?? 0].join("|") === key).length;
          itemId = Number(
            db
              .prepare(`INSERT INTO purchase_items (purchase_id, product_id, quantity, unit_cost, size, color) VALUES (?, ?, ?, ?, ?, ?)`)
              .run(u.purchase_id, target, qty, u.cost_price ?? 0, normalizeSize(u.size), normalizeColor(u.color)).lastInsertRowid
          );
          items.set(key, itemId);
        }
        // moved under the chosen product (or consolidated under the first piece's), with a SKU that fits it
        const sku = u.product_id === target ? u.sku : freeSku(target);
        db.prepare(
          `UPDATE inventory SET product_id = ?, sku = ?, barcode = ?, size = ?, color = ?, status = 'available', manual_pending_line_id = NULL,
             manual_resolution = NULL, purchase_item_id = ?, selling_price = COALESCE(?, selling_price) WHERE id = ?`
        ).run(target, sku, barcodes[idx], normalizeSize(u.size), normalizeColor(u.color), itemId, data.selling_price ?? null, u.id);
        db.prepare(
          `UPDATE pending_purchase_lines SET fulfilled_quantity = fulfilled_quantity + 1,
             is_fulfilled = CASE WHEN fulfilled_quantity + 1 >= quantity THEN 1 ELSE 0 END, fulfilled_purchase_item_id = ? WHERE id = ?`
        ).run(itemId, u.line_id);
      });
    })();

    const title = (db.prepare(`SELECT product_title FROM products WHERE id = ?`).get(target) as { product_title: string }).product_title;
    const suppliers = [...new Set(units.map((u) => u.supplier_name))].join(", ");
    logAudit(
      actorOf(req),
      "borrowed_item_kept",
      "inventory",
      units[0].id,
      `${units.length} piece${units.length === 1 ? "" : "s"} (${units.map((u) => u.sku).join(", ")}) that came back from a customer kept in stock under ${title} — still owed to ${suppliers}`
    );
    res.json({ ok: true, count: units.length, product_id: target });
  })
);
