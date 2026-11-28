import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { nextInvoiceCode, InvoiceCategory, nextTransactionCode, nextQuotationCode, invoiceCodeFromQuotation, nextPurchaseCode } from "../lib/codes";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth, requireRole, AuthUser } from "../lib/auth";
import { requireAdminOrApproval, approveIfNeeded, recordedByAdmin, actorOf } from "../lib/approval";
import { logAudit } from "../lib/auditLog";
import { getPartner, planDelivery, isOverseasCountry, holdsCod, DeliveryPartnerRow } from "../lib/deliveryPartners";
import { storeCreditSources } from "../lib/storeCreditSources";
import { loyaltyBalance } from "../lib/loyalty";
import {
  SALE_EXCHANGE_FLAGS_SQL,
  SALE_FULLY_RETURNED_SQL,
  cancelExchangeForSale,
  checkExchangeSources,
  exchangeForSale,
  exchangeQuoteSummary,
  exchangesOutOfSale,
} from "../lib/exchanges";
import { exchangeOutcomeForSale } from "../lib/exchangeOutcome";
import { pickupsForSale } from "../lib/onlineReturns";
import { assertNotHeldByAnother, endOfDay, holdEndOf, holdUnits, releaseHold } from "../lib/stockHolds";
import { LIVE_COD_SQL } from "../lib/deliveryCod";
import { freeSku } from "../lib/stockEntry";
import "../lib/heldPieces";
import { cur } from "../lib/shopSettings";

// What came off an invoice's total because items were taken back that had not been paid for (nothing paid back), and what a courier return's
// delivery share added to it — so the printed invoice can say why its total is not the subtotal. Returns from before written_off was recorded
// are worked out the same way: a refund that gave back less than the item's price had the difference taken off.
const RETURNED_OFF_SQL = `
  (SELECT COALESCE(SUM(CASE WHEN r.written_off > 0 THEN r.written_off
                            WHEN r.resolution = 'refund' THEN MAX(0, si.unit_price - r.refund_amount - r.pickup_deduction - r.inspection_deduction)
                            ELSE 0 END), 0)
   FROM returns r JOIN sale_items si ON si.id = r.sale_item_id WHERE si.sale_id = sales.id) AS returned_off,
  (SELECT COALESCE(SUM(o.charged_to_customer), 0) FROM online_returns o WHERE o.sale_id = sales.id) AS return_charge_added`;

export const salesRouter = Router();

// POS is used by both admin and staff — just needs login, no role restriction.
salesRouter.use(requireAuth);

// Loyalty points = 1% of the sale's total, rounded down to a whole point
// (e.g. Rs. 2500 spent -> 25 points). Matches the business's real,
// established rule.
export const LOYALTY_RATE_PERCENT = 0.01;

// A cashier browses the shop's recent sales: today and the days before it, this many in all. Anything older is
// still reachable one piece at a time — by its exact invoice number (?invoice=), through one customer's order
// history (?customer_id=), or by opening a bill — but the whole history takes an admin's password typed at the
// till (?window=all). So old takings and who-bought-what aren't something to scroll through at the till.
export const CASHIER_HISTORY_DAYS = 7;

// A cashier can take up to this much off a sale on their own; more needs an admin's password.
// (Nothing on the till screen mentions it — the admin-password prompt only appears at checkout.)
export const CASHIER_MAX_DISCOUNT_PERCENT = 10;

const saleItemInput = z.object({
  inventory_id: z.number().int().positive(),
  unit_price: z.number().nonnegative(),
});

// A piece sold at the till that is not in stock yet (borrowed, or not yet entered). Sold
// through an admin's approval. A placeholder unit is created at sale time and linked to a
// pending purchase line that records the supplier and the cost owed.
const manualItemInput = z.object({
  product_title: z.string().trim().min(1, "Enter the item's name"),
  color: z.string().trim().max(60).optional(),
  size: z.string().trim().max(30).optional(),
  quantity: z.number().int().min(1).max(50),
  cost_price: z.number().nonnegative(),
  unit_price: z.number().nonnegative(),
  supplier_id: z.number().int().positive(),
  // A product the shop already has: the piece is recorded under it (no second copy of the product is made). Left out, it is a new product.
  product_id: z.number().int().positive().optional(),
  // A held piece (borrowed, not sold yet) that this sale sells: it stops being held and is recorded here instead. One piece per line.
  held_id: z.number().int().positive().optional(),
});
export type ManualSaleItem = z.infer<typeof manualItemInput>;

const saleInput = z.object({
  customer_id: z.number().int().positive().optional(),
  salesperson: z.string().optional(),
  items: z.array(saleItemInput).default([]),
  manual_items: z.array(manualItemInput).max(20).default([]),
  // Manual discount — staff-entered, either a percentage of the subtotal
  // or a flat amount. Kept separate from any coupon applied, per the
  // requirement that the two be tracked separately for audit even
  // though they combine into one line on the receipt.
  manual_discount_type: z.enum(["percent", "fixed"]).optional(),
  manual_discount_value: z.number().nonnegative().optional(),
  coupon_code: z.string().optional(),
  amount_paid: z.number().nonnegative().default(0),
  payment_method: z.string().optional(),
  // Store credit the customer has from a past overpayment, applied
  // against this sale's total. Validated server-side against their real
  // balance — never trusted as a client-supplied final amount.
  store_credit_applied: z.number().nonnegative().default(0),
  // Cash-specific: how much cash was actually handed over, so change due
  // can be computed and shown later in Sale History rather than just
  // the net amount_paid after change was given.
  amount_received: z.number().nonnegative().optional(),
  // When cash tendered exceeds the total, this is the explicit choice
  // of what happens to the extra — true = keep it as store credit on
  // the customer's account, false/absent = hand back as change (the
  // default, matching how a normal cash sale works). Never assumed —
  // the person at checkout picks this each time it's relevant.
  keep_cash_overpayment_as_credit: z.boolean().default(false),
  sale_type: z.enum(["in_store", "online"]).default("in_store"),
  // Delivery details — only meaningful for sale_type "online", ignored
  // otherwise. Weight and partner determine the delivery fee (Rs. 450
  // first kg + Rs. 100/extra kg), which is skipped entirely if
  // is_free_delivery is set — though the underlying order total still
  // needs settling either now or as COD.
  // A code from the admin-managed delivery_partners table — checked
  // against it (and that it's active) at checkout, not a fixed list.
  delivery_partner: z.string().optional(),
  package_weight_kg: z.number().nonnegative().optional(),
  is_free_delivery: z.boolean().default(false),
  // On-demand partners (Uber, PickMe Flash...) have no weight tariff —
  // the actual fare is typed in per order, and delivery_paid_by says who
  // bears it: 'customer' (charged to them), 'shop' (free delivery, we
  // pay) or 'rider_direct' (the customer pays the rider themselves —
  // no fare to record). The fare can be left out when
  // the ride isn't booked yet: the order then waits, fare to be
  // confirmed, until it's entered. Ignored for ordinary couriers.
  delivery_fare: z.number().nonnegative().optional(),
  delivery_paid_by: z.enum(["customer", "shop", "rider_direct"]).optional(),
  // When true, the product total is tracked as customer credit (balance
  // due) rather than collected at all today — only the delivery fee is
  // ever COD in this case, regardless of amount_paid.
  is_credit_order: z.boolean().default(false),
  // A wholesale order earns no loyalty points. (A customer marked as never
  // earning points is treated the same way, whatever this says.)
  is_wholesale: z.boolean().default(false),
  // Set when this checkout is the final step of a saved quotation that
  // was reopened in POS — the quotation is consumed (deleted) in the
  // same transaction that creates the real sale, so it can't be
  // converted twice.
  quotation_id: z.number().int().positive().optional(),
  // An online exchange: this order replaces item(s) the customer already has
  // from delivered orders, and the courier collects the old items when it
  // delivers this one. The order can hold as many pieces as they like — the old
  // items' value comes off its total. customer_share_pct is how much of the
  // courier's pickup charge the customer pays (0 = we pay, 50 = half and half,
  // 100 = they pay).
  exchange: z
    .object({
      old_sale_item_ids: z.array(z.number().int().positive()).min(1).max(20),
      pickup_charge: z.number().nonnegative().default(0),
      customer_share_pct: z.number().int().min(0).max(100).default(0),
      // The old items come back separately, by this other service, rather than with the courier delivering the new order.
      return_service: z.string().trim().min(1).max(60).optional(),
    })
    .optional(),
});

// A quotation only ever needs the "what are we selling, to whom, at
// what price" half of saleInput — nothing about payment, since nothing
// is being paid yet. Delivery details are decided later too, at real
// checkout, once the customer has actually committed.
const quotationInput = z.object({
  customer_id: z.number().int().positive().optional(),
  salesperson: z.string().optional(),
  items: z.array(saleItemInput).min(1),
  manual_discount_type: z.enum(["percent", "fixed"]).optional(),
  manual_discount_value: z.number().nonnegative().optional(),
  coupon_code: z.string().optional(),
  sale_type: z.enum(["in_store", "online"]).default("in_store"),
  // How many days this request is good for, counted from today — purely what prints on the bill so the customer knows
  // by when to pay. Pieces are only kept back when hold_stock is set (below).
  valid_days: z.number().int().positive().max(365).default(7),
  // Keep the pieces for this customer until the end of today (free) so they aren't sold to someone else while the
  // customer is paying. The request is then good until the end of today too, whatever valid_days says. A hold ends by
  // itself — see lib/stockHolds.ts.
  hold_stock: z.boolean().default(false),
  // A quotation for an exchange by delivery: held until the customer confirms (and pays), then made into the real
  // exchange order from the quotation's own page. Same details as the order itself, plus the courier — they set the
  // delivery fee that's part of what the customer pays.
  exchange: z
    .object({
      old_sale_item_ids: z.array(z.number().int().positive()).min(1).max(20),
      pickup_charge: z.number().nonnegative().default(0),
      customer_share_pct: z.number().int().min(0).max(100).default(0),
      return_service: z.string().trim().min(1).max(60).optional(),
      delivery_partner: z.string().min(1),
      package_weight_kg: z.number().positive(),
      is_free_delivery: z.boolean().default(false),
    })
    .optional(),
});

// Validates every item against real stock and computes subtotal/discount/
// total exactly once — shared by a real checkout (POST /) and a
// quotation (POST /quotations), so a quoted price can never drift from
// what the same cart would actually charge at real checkout time.
interface ItemPricing {
  inventoryRows: any[];
  subtotal: number;
  manual_discount: number;
  coupon_discount: number;
  coupon_code: string | null;
  discount: number;
  total: number;
  loyalty_points_earned: number;
  // What in this cart a cashier can't do alone (empty for an admin) — see approval.ts.
  approvalReasons: string[];
}

// Creates the placeholder units for not-in-stock items, inside the sale's own transaction (so a
// failed sale leaves nothing behind). One pending purchase per supplier records what is owed to
// them; each piece gets a product row (hidden from the catalogue), a unit marked 'sold', and a
// link to its purchase line.
function openBorrowedItems(manualItems: ManualSaleItem[], invoice: string, saleId: number): { inventory_id: number; unit_price: number }[] {
  const out: { inventory_id: number; unit_price: number }[] = [];
  if (manualItems.length === 0) return out;

  const bySupplier = new Map<number, ManualSaleItem[]>();
  for (const m of manualItems) {
    const list = bySupplier.get(m.supplier_id) ?? [];
    list.push(m);
    bySupplier.set(m.supplier_id, list);
  }

  for (const [supplierId, lines] of bySupplier) {
    const total = lines.reduce((sum, m) => sum + m.cost_price * m.quantity, 0);
    // The purchase only records what is owed to the supplier. The pieces are already sold, so there is nothing to sort into stock: it is
    // created as fulfilled and never appears in Awaiting Sorting or the Add Product list.
    const purchaseId = Number(
      db
        .prepare(
          `INSERT INTO purchases (purchase_code, supplier_id, total_cost, amount_paid, payment_status, fulfillment_status, description)
           VALUES (?, ?, ?, 0, 'unpaid', 'fulfilled', ?)`
        )
        .run(nextPurchaseCode(), supplierId, total, `Not in stock at sale — ${invoice}`).lastInsertRowid
    );

    for (const m of lines) {
      // A product the shop already has keeps its own record; otherwise the piece starts a new, ordinary product (no stock left on it, since
      // it is sold — it can be given a category and brand in Manage like any other).
      const existing = m.product_id
        ? (db.prepare(`SELECT id, product_title FROM products WHERE id = ?`).get(m.product_id) as { id: number; product_title: string } | undefined)
        : undefined;
      if (m.product_id && !existing) throw new ApiError(400, "That product no longer exists — pick it again or enter it as a new product.");
      const title = existing?.product_title ?? m.product_title;
      const description = [title, m.color, m.size].filter(Boolean).join(" / ");
      const lineId = Number(
        db
          .prepare(
            `INSERT INTO pending_purchase_lines (purchase_id, description, quantity, unit_cost, product_type)
             VALUES (?, ?, ?, ?, 'OG')`
          )
          .run(purchaseId, description, m.quantity, m.cost_price).lastInsertRowid
      );
      const productId = existing
        ? existing.id
        : Number(
            db
              .prepare(
                `INSERT INTO products (product_title, cost_price, selling_price, supplier_id, is_public)
                 VALUES (?, ?, ?, ?, 1)`
              )
              .run(m.product_title, m.cost_price, m.unit_price, supplierId).lastInsertRowid
          );

      for (let i = 0; i < m.quantity; i++) {
        const unitId = Number(
          db
            .prepare(
              `INSERT INTO inventory (product_id, size, color, sku, cost_price, selling_price, status, manual_pending_line_id)
               VALUES (?, ?, ?, ?, ?, ?, 'sold', ?)`
            )
            .run(productId, m.size ?? null, m.color ?? null, freeSku(productId), m.cost_price, m.unit_price, lineId).lastInsertRowid
        );
        out.push({ inventory_id: unitId, unit_price: m.unit_price });
        // The held piece this sells is no longer held: it is part of this sale now.
        if (m.held_id && i === 0) {
          const done = db
            .prepare(`UPDATE held_pieces SET status = 'sold', sale_id = ?, inventory_id = ?, resolved_at = shop_now() WHERE id = ? AND status = 'held'`)
            .run(saleId, unitId, m.held_id);
          if (done.changes !== 1) throw new ApiError(409, "That held piece has already been sold or sent back — take it off the sale.");
        }
      }
    }
  }
  return out;
}

function priceItems(
  items: { inventory_id: number; unit_price: number }[],
  manualDiscountType: "percent" | "fixed" | undefined,
  manualDiscountValue: number | undefined,
  couponCodeInput: string | undefined,
  actor?: AuthUser,
  // The payment request these items belong to, when one is being edited or paid: pieces held for it are free for it.
  ownQuoteId?: number | null,
  notInStock: { unit_price: number; quantity: number }[] = []
): ItemPricing {
  const approvalReasons = new Set<string>();
  // One unit is one physical piece. The same unit on two lines would sell a piece that isn't there (and leave the stock short),
  // so it is refused, whichever screen the sale came from.
  const seenUnits = new Set<number>();
  for (const item of items) {
    if (seenUnits.has(item.inventory_id)) {
      const dup = db.prepare(`SELECT sku FROM inventory WHERE id = ?`).get(item.inventory_id) as { sku: string } | undefined;
      throw new ApiError(
        409,
        `${dup?.sku ?? `Unit ${item.inventory_id}`} is in this sale twice. Each piece can only be sold once — if you really have another one, add it to stock first, or sell it as "Item not in stock".`
      );
    }
    seenUnits.add(item.inventory_id);
  }
  const inventoryRows = items.map((item) => {
    const row = db.prepare(`SELECT * FROM inventory WHERE id = ?`).get(item.inventory_id) as any;
    if (!row) {
      throw new ApiError(400, `Inventory unit ${item.inventory_id} does not exist`);
    }
    if (row.status !== "available") {
      throw new ApiError(
        409,
        `Inventory unit ${item.inventory_id} (SKU ${row.sku}) is already sold and cannot be sold again`
      );
    }
    // A piece held for someone else's payment request isn't ours to sell until that hold ends.
    assertNotHeldByAnother(row.id, ownQuoteId);
    // A cashier sells at the listed price or lower; going above it (a special order, a corrected
    // tag) needs an admin's password.
    if (actor && actor.role !== "admin" && item.unit_price > row.selling_price) {
      approvalReasons.add("a price above the listed price");
    }
    return row;
  });

  const subtotal =
    items.reduce((sum, item) => sum + item.unit_price, 0) + notInStock.reduce((sum, m) => sum + m.unit_price * m.quantity, 0);

  const manual_discount =
    manualDiscountType === "percent" ? Math.round((subtotal * (manualDiscountValue ?? 0)) / 100) : manualDiscountValue ?? 0;

  // A cashier's own discount stops at the limit; anything above needs an admin's password.
  // (A coupon is a promotion an admin created, so it never counts against this.)
  if (actor && actor.role !== "admin" && manual_discount > Math.round((subtotal * CASHIER_MAX_DISCOUNT_PERCENT) / 100)) {
    approvalReasons.add(`a discount above ${CASHIER_MAX_DISCOUNT_PERCENT}%`);
  }

  let coupon_discount = 0;
  let coupon_code: string | null = null;
  if (couponCodeInput) {
    const code = couponCodeInput.trim().toUpperCase();
    const coupon = db.prepare(`SELECT * FROM coupons WHERE code = ?`).get(code) as any;
    if (!coupon) throw new ApiError(400, `No coupon with code "${code}"`);
    if (!coupon.is_active) throw new ApiError(400, `Coupon "${code}" is no longer active`);
    if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
      throw new ApiError(400, `Coupon "${code}" has expired`);
    }
    coupon_discount =
      coupon.discount_type === "percent" ? Math.round((subtotal * coupon.discount_value) / 100) : coupon.discount_value;
    coupon_code = code;
  }

  const discount = manual_discount + coupon_discount;
  const total = Math.max(0, subtotal - discount);
  const loyalty_points_earned = Math.floor(total * LOYALTY_RATE_PERCENT);

  return {
    inventoryRows,
    subtotal,
    manual_discount,
    coupon_discount,
    coupon_code,
    discount,
    total,
    loyalty_points_earned,
    approvalReasons: Array.from(approvalReasons),
  };
}

// The cash/change/store-credit math for a real checkout (POST /).
interface PaymentOutcomeInput {
  total: number;
  customer_id?: number;
  amount_paid: number;
  payment_method?: string;
  amount_received?: number;
  keep_cash_overpayment_as_credit: boolean;
  store_credit_applied: number;
  // Delivery fee the customer owes ON TOP of the product total and may
  // pay at checkout (prepaid online order). 0 for in-store sales and for
  // credit orders, where the fee is collected on delivery instead.
  fee_payable: number;
}
interface PaymentOutcome {
  storeCreditApplied: number;
  effectiveAmountPaid: number;
  // Payments cover the product total first, then the delivery fee —
  // sales.amount_paid only ever records the product part (feePaid is
  // kept on the delivery), so paying product + delivery up front never
  // looks like an overpayment or a negative balance.
  productAmountPaid: number;
  feePaid: number;
  payment_status: "paid" | "partial" | "unpaid";
  change_due: number;
  overpaid_amount: number;
}

function computePaymentOutcome(input: PaymentOutcomeInput): PaymentOutcome {
  let storeCreditApplied = 0;
  if (input.store_credit_applied > 0) {
    if (!input.customer_id) {
      throw new ApiError(400, "Store credit can only be applied for a selected customer.");
    }
    const balanceRow = db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) as balance FROM store_credit_transactions
         WHERE customer_id = ? AND (expires_at IS NULL OR expires_at > shop_now() OR amount < 0)`
      )
      .get(input.customer_id) as { balance: number };
    storeCreditApplied = Math.min(input.store_credit_applied, balanceRow.balance, input.total);
  }

  const cashExtra =
    input.payment_method === "cash" && input.amount_received != null && input.amount_received > input.total
      ? input.amount_received - input.total
      : 0;
  const change_due = cashExtra > 0 && !input.keep_cash_overpayment_as_credit ? cashExtra : 0;

  const effectiveAmountPaid = input.amount_paid - change_due + storeCreditApplied;

  let payment_status: "paid" | "partial" | "unpaid" = "unpaid";
  if (effectiveAmountPaid >= input.total && input.total > 0) payment_status = "paid";
  else if (effectiveAmountPaid > 0) payment_status = "partial";

  // Only what's beyond the product AND its delivery fee is an
  // overpayment — the fee portion was legitimately owed.
  const overpaid_amount =
    input.payment_method !== "cash" && input.amount_paid > input.total + input.fee_payable
      ? input.amount_paid - input.total - input.fee_payable
      : cashExtra > 0 && input.keep_cash_overpayment_as_credit
      ? cashExtra
      : 0;

  const feePaid = Math.min(Math.max(0, effectiveAmountPaid - input.total), input.fee_payable);
  const productAmountPaid = effectiveAmountPaid - feePaid;

  return { storeCreditApplied, effectiveAmountPaid, productAmountPaid, feePaid, payment_status, change_due, overpaid_amount };
}

// GET /api/sales — list all (a cashier: the last CASHIER_HISTORY_DAYS days), with customer name. Optionally
// ?customer_id=N to scope to just one customer's order history — used
// by the customer order history page, so it doesn't have to fetch
// every sale in the system just to filter client-side — or ?invoice=X for one bill.
//
// Defaults to real sales only (status = 'completed') — a saved
// quotation is a row in this same table, but it was never actually
// sold, so Sale History, the Dashboard, and every other screen that
// calls this with no ?status would otherwise show an unpaid draft
// mixed in with real orders. Pass ?status=quotation to see quotations
// instead (used by the Quotations page).
salesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const conditions: string[] = ["sales.status = ?"];
    const params: any[] = [req.query.status === "quotation" ? "quotation" : "completed"];
    if (req.query.customer_id) {
      conditions.push("sales.customer_id = ?");
      params.push(req.query.customer_id);
    }
    // One bill by its exact number, however old (the Returns page looks an invoice up this way).
    const invoiceLookup = String(req.query.invoice ?? "").trim();
    if (invoiceLookup) {
      conditions.push("LOWER(sales.invoice) = LOWER(?)");
      params.push(invoiceLookup);
    }
    // The last characters of an invoice number ("0331" for "STR288X0331") — what staff say when they read a receipt. A handful of bills at
    // most; a cashier's reach is the recent window, like their plain list (anything older needs the full number).
    const invoiceEnds = String(req.query.invoice_ends ?? "").trim();
    if (invoiceEnds) {
      if (!/^[A-Za-z0-9]{3,12}$/.test(invoiceEnds)) throw new ApiError(400, "Type at least the last 3 characters of the invoice number");
      conditions.push("LOWER(sales.invoice) LIKE LOWER(?)");
      params.push(`%${invoiceEnds}`);
      if (req.user!.role === "staff") {
        conditions.push("sales.date >= date(shop_today(), ?)");
        params.push(`-${CASHIER_HISTORY_DAYS - 1} days`);
      }
    }
    // A cashier's plain list is the recent window; the whole history needs an admin's password.
    if (req.user!.role === "staff" && !invoiceLookup && !invoiceEnds && !req.query.customer_id && req.query.status !== "quotation") {
      if (req.query.window === "all") {
        approveIfNeeded(req, res, [`sales older than the last ${CASHIER_HISTORY_DAYS} days`], "This sales history");
      } else {
        conditions.push("sales.date >= date(shop_today(), ?)");
        params.push(`-${CASHIER_HISTORY_DAYS - 1} days`);
      }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT sales.*, customers.name as customer_name, customers.customer_code, customers.phone as customer_phone,
                deliveries.delivery_partner, delivery_partners.kind as delivery_partner_kind, delivery_partners.collects_cod as delivery_partner_collects_cod,
                deliveries.delivery_status as delivery_status, ${LIVE_COD_SQL} as delivery_cod_amount, ${RETURNED_OFF_SQL},
                (SELECT MAX(hi.held_until) FROM inventory hi
                  WHERE hi.held_for_sale_id = sales.id AND hi.held_until > shop_now()) AS hold_until,
                ${SALE_EXCHANGE_FLAGS_SQL}
         FROM sales
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN deliveries ON deliveries.sale_id = sales.id
         LEFT JOIN delivery_partners ON delivery_partners.code = deliveries.delivery_partner
         ${where}
         ORDER BY sales.id DESC${invoiceEnds ? " LIMIT 8" : ""}`
      )
      .all(...params);
    res.json(rows);
  })
);

// GET /api/sales/:id/profit — admin only. What one bill actually earned: each piece's selling
// price against what that very piece cost, less the discount given, plus what the delivery
// brought in against what the courier charges. Pieces that came back count for nothing
// (a damaged one is the cost lost); a voided invoice earned nothing.
salesRouter.get(
  "/:id/profit",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const sale = db
      .prepare(
        `SELECT sales.id, sales.invoice, sales.status, sales.sale_type, sales.subtotal, sales.discount, sales.total,
                sales.amount_paid, sales.is_voided, sales.payment_method, sales.is_wholesale
         FROM sales WHERE sales.id = ?`
      )
      .get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (sale.status === "quotation") throw new ApiError(409, "A payment request has no profit yet — nothing has been sold.");
    if (sale.is_voided) return res.json({ invoice: sale.invoice, voided: true });

    const rows = db
      .prepare(
        `SELECT si.id, si.quantity, si.unit_price, si.line_total, si.inventory_id,
                COALESCE(products.product_title, si.product_snapshot, 'Item') AS title,
                inventory.size, inventory.color, inventory.cost_price AS cost,
                (SELECT resolution FROM returns WHERE returns.sale_item_id = si.id ORDER BY id DESC LIMIT 1) AS return_resolution,
                (SELECT condition FROM returns WHERE returns.sale_item_id = si.id ORDER BY id DESC LIMIT 1) AS return_condition
         FROM sale_items si
         LEFT JOIN inventory ON inventory.id = si.inventory_id
         LEFT JOIN products ON products.id = inventory.product_id
         WHERE si.sale_id = ? ORDER BY si.id`
      )
      .all(sale.id) as any[];

    let keptRevenue = 0;
    let itemsProfit = 0;
    let unknownCost = 0;
    const items = rows.map((r) => {
      const qty = r.quantity ?? 1;
      const cost = r.cost == null ? null : r.cost * qty;
      // A refund or store-credit return hands the money back: nothing earned, and the piece goes back
      // on the shelf (clean) or its cost is simply lost (damaged). A 1:1 swap earned what it earned.
      const handedBack = r.return_resolution === "refund" || r.return_resolution === "store_credit_exchange";
      let state: "sold" | "returned" | "returned_damaged" | "swapped" = "sold";
      let profit: number | null = null;
      if (handedBack) {
        state = r.return_condition === "damaged" ? "returned_damaged" : "returned";
        profit = state === "returned_damaged" ? (cost == null ? null : -cost) : 0;
      } else {
        if (r.return_resolution === "exchange") state = "swapped";
        keptRevenue += r.line_total;
        profit = cost == null ? null : r.line_total - cost;
      }
      if (profit == null) unknownCost += 1;
      else itemsProfit += profit;
      return { title: r.title, size: r.size, color: r.color, quantity: qty, price: r.line_total, cost, profit, state };
    });

    // The discount only counts on what was kept.
    const discount = sale.subtotal > 0 ? (sale.discount * keptRevenue) / sale.subtotal : 0;
    const goodsProfit = itemsProfit - discount;
    const soldFor = keptRevenue - discount;

    const delivery = db
      .prepare(
        `SELECT d.id, d.delivery_status, d.delivery_fee, d.is_free_delivery, d.pickup_collected, d.rider_direct, d.charge_pending,
                d.actual_fare, d.delivery_partner, dp.kind, dp.collects_cod, COALESCE(dp.name, d.delivery_partner) AS partner_name
         FROM deliveries d LEFT JOIN delivery_partners dp ON dp.code = d.delivery_partner
         WHERE d.sale_id = ?`
      )
      .get(sale.id) as any;

    let deliveryView: {
      partner: string | null;
      charged: number;
      courier_cost: number;
      margin: number;
      estimated: boolean;
      note: string | null;
    } | null = null;
    if (delivery) {
      const cameBack = ["returned", "cancelled"].includes(delivery.delivery_status);
      let courierCost = 0;
      let estimated = false;
      let note: string | null = null;
      if (delivery.kind === "on_demand") {
        courierCost = delivery.rider_direct ? 0 : delivery.actual_fare ?? 0;
        if (!delivery.rider_direct && delivery.actual_fare == null) note = "The ride's fare isn't entered yet.";
      } else {
        const recon = db
          .prepare(`SELECT courier_charge, return_charge, charge_confirmed FROM courier_reconciliations WHERE delivery_id = ?`)
          .get(delivery.id) as { courier_charge: number; return_charge: number; charge_confirmed: number } | undefined;
        if (recon) {
          courierCost = recon.courier_charge + recon.return_charge;
          estimated = !recon.charge_confirmed;
        } else if (delivery.actual_fare != null) {
          // The exact fare typed in by hand (an overseas courier, or one that takes no COD and so isn't settled).
          courierCost = delivery.actual_fare;
        } else if (delivery.collects_cod === 0 || delivery.charge_pending) {
          note = "The courier's fare isn't entered yet.";
        } else if (delivery.partner_name) {
          note = "The courier's charge isn't known until the parcel is dispatched.";
        }
      }
      const charged = cameBack || delivery.rider_direct ? 0 : (delivery.is_free_delivery ? 0 : delivery.delivery_fee) + (delivery.pickup_collected ?? 0);
      const waitingExchange = db
        .prepare(`SELECT pickup_charge FROM online_exchanges WHERE new_sale_id = ? AND status = 'awaiting_pickup' AND pickup_booked = 0`)
        .get(sale.id) as { pickup_charge: number } | undefined;
      if (cameBack) note = "The parcel came back, so no delivery fee was collected.";
      else if (waitingExchange && waitingExchange.pickup_charge > 0)
        note = `The ${cur()}${waitingExchange.pickup_charge.toLocaleString()} return charge for the old item only counts once it's received.`;
      else if (delivery.is_free_delivery && !note) note = "Free delivery — you paid the courier.";
      deliveryView = {
        partner: delivery.partner_name ?? null,
        charged,
        courier_cost: courierCost,
        margin: charged - courierCost,
        estimated,
        note,
      };
    }

    const netProfit = goodsProfit + (deliveryView?.margin ?? 0);
    res.json({
      invoice: sale.invoice,
      voided: false,
      wholesale: !!sale.is_wholesale,
      items,
      sold_for: soldFor,
      items_profit: itemsProfit,
      discount,
      goods_profit: goodsProfit,
      goods_margin_pct: soldFor > 0 ? (goodsProfit / soldFor) * 100 : null,
      delivery: deliveryView,
      net_profit: netProfit,
      unknown_cost_items: unknownCost,
      not_collected: Math.max(0, sale.total - sale.amount_paid),
    });
  })
);

// GET /api/sales/:id — includes line items
salesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const sale = db
      .prepare(
        `SELECT sales.*, customers.name as customer_name, customers.customer_code,
                customers.phone as customer_phone, deliveries.delivery_partner,
                delivery_partners.name as delivery_partner_name,
                delivery_partners.waybill_code as delivery_partner_waybill_code,
                delivery_partners.kind as delivery_partner_kind, delivery_partners.collects_cod as delivery_partner_collects_cod,
                deliveries.delivery_fee, deliveries.is_free_delivery as delivery_is_free,
                deliveries.delivery_paid_by, deliveries.actual_fare as delivery_actual_fare,
                deliveries.rider_direct as delivery_rider_direct, deliveries.charge_pending as delivery_charge_pending, ${LIVE_COD_SQL} as delivery_cod_amount, ${RETURNED_OFF_SQL},
                deliveries.fee_paid as delivery_fee_paid, deliveries.pickup_prepaid as delivery_pickup_prepaid, deliveries.delivery_status,
                deliveries.tracking_number as delivery_tracking_number, deliveries.waybill_number as delivery_waybill_number,
                deliveries.packed_at as delivery_packed_at, deliveries.dispatched_at as delivery_dispatched_at,
                deliveries.delivery_date as delivery_delivered_at,
                ${SALE_FULLY_RETURNED_SQL} AS fully_returned
         FROM sales
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN deliveries ON deliveries.sale_id = sales.id
         LEFT JOIN delivery_partners ON delivery_partners.code = deliveries.delivery_partner
         WHERE sales.id = ?`
      )
      .get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");

    // The payments the cash book has against this bill: what was paid at the till, any extra payment, a "COD collected"
    // confirmation (and its undoing). Money that reached the bill another way (a courier's settlement, a payment on the
    // customer's account) isn't tied to one bill in the cash book, so the page shows whatever is left over as its own line.
    const payments = db
      .prepare(
        `SELECT id, entry_date, type, amount, payment_method, notes, transaction_code
         FROM cash_book WHERE category = 'sale' AND reference_id = ? ORDER BY id`
      )
      .all(req.params.id);

    const items = db
      .prepare(
        `SELECT sale_items.*, inventory.sku, inventory.size, inventory.color, inventory.barcode,
                inventory.selling_price AS original_selling_price,
                COALESCE(products.product_title, sale_items.product_snapshot) as product_title,
                products.id AS product_id,
                products.brand, COALESCE(products.allow_returns, 1) as allow_returns,
                (SELECT COUNT(*) FROM returns WHERE returns.sale_item_id = sale_items.id) as is_returned
         FROM sale_items
         LEFT JOIN inventory ON inventory.id = sale_items.inventory_id
         LEFT JOIN products ON products.id = inventory.product_id
         WHERE sale_items.sale_id = ?`
      )
      .all(req.params.id);

    // Online/COD orders ship somewhere — pull that delivery address in
    // too, so a receipt for one of these can show where it was sent.
    let delivery_address: { address_line1: string | null; address_line2: string | null; city: string | null; country: string | null } | null = null;
    if (sale.sale_type === "online") {
      delivery_address = db
        .prepare(
          `SELECT customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city, customer_addresses.country
           FROM deliveries
           LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
           WHERE deliveries.sale_id = ?`
        )
        .get(req.params.id) as typeof delivery_address;
    }

    // How much of this sale was settled with the customer's store
    // credit (e.g. from a return) — it's inside amount_paid but isn't
    // cash, so a bill has to show it separately or the balance due
    // looks wrong next to the total.
    const { credit } = db
      .prepare(
        `SELECT COALESCE(SUM(-amount), 0) as credit FROM store_credit_transactions
         WHERE reference_id = ? AND reason = 'redemption'`
      )
      .get(req.params.id) as { credit: number };

    res.json({
      ...sale,
      items,
      delivery_address,
      exchange: exchangeForSale(sale.id),
      // For an exchange still waiting on its old items: what they clear and what becomes store credit once they arrive (printed on the bill).
      exchange_outcome: exchangeOutcomeForSale(sale.id),
      exchange_quote: sale.status === "quotation" ? exchangeQuoteSummary(sale) : null,
      // For a payment request: when the hold on its pieces ends (null if it isn't holding any).
      hold_until: sale.status === "quotation" ? holdEndOf(sale.id) : null,
      exchanged_out: exchangesOutOfSale(sale.id),
      return_pickups: pickupsForSale(sale.id),
      payments,
      store_credit_applied: credit,
      store_credit_sources: credit > 0 ? storeCreditSources(sale.id, sale.customer_id) : [],
    });
  })
);

// POST /api/sales — create a sale (POS checkout).
// This is the one operation that touches three tables together, so it
// runs as a single SQLite transaction: either everything succeeds
// (sale + items + inventory flips to 'sold') or nothing is saved at all.
salesRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const data = saleInput.parse(req.body);

    // Checking out a reopened quotation — it must still be open, or it
    // was already converted/cancelled from somewhere else (another
    // tab, another cashier) and this would double-sell it.
    let quotationInvoice: string | null = null;
    // Where that quotation stands on approval (an exchange request): null = nothing to approve, or it predates approvals.
    let quoteApproval: string | null = null;
    if (data.quotation_id) {
      const quote = db
        .prepare(`SELECT invoice, exchange_draft, approval_status FROM sales WHERE id = ? AND status = 'quotation'`)
        .get(data.quotation_id) as { invoice: string; exchange_draft: string | null; approval_status: string | null } | undefined;
      if (!quote) {
        throw new ApiError(409, "That payment request is no longer open — it may have already been converted or cancelled.");
      }
      // A quoted exchange has to become an exchange order (the old items come back with it) — made any other way
      // the customer would be billed in full and keep the old items.
      if (quote.exchange_draft && !data.exchange) {
        throw new ApiError(409, "This payment request is for an exchange by delivery — confirm it with \"Create exchange order\" on its own page.");
      }
      if (!quote.exchange_draft && data.exchange) {
        throw new ApiError(409, "This payment request isn't for an exchange.");
      }
      if (quote.approval_status === "declined") {
        throw new ApiError(409, "An admin declined this exchange request — it can't be made into an order.");
      }
      quoteApproval = quote.approval_status;
      quotationInvoice = quote.invoice;
    }

    let loyaltyBlocked = false;
    if (data.customer_id) {
      const customer = db.prepare(`SELECT id, is_suspended, loyalty_blocked FROM customers WHERE id = ?`).get(data.customer_id) as
        | { id: number; is_suspended: number; loyalty_blocked: number }
        | undefined;
      if (!customer) throw new ApiError(400, "Referenced customer does not exist");
      if (customer.is_suspended) {
        throw new ApiError(409, "This customer is suspended and can't be attached to a new sale until reactivated.");
      }
      loyaltyBlocked = customer.loyalty_blocked === 1;
    }

    // The delivery partner has to be a real, currently-active one. An
    // on-demand one (Uber, PickMe...) has no tariff — its fare is typed
    // in, or left for later (planDelivery below decides what's allowed).
    let partner: DeliveryPartnerRow | undefined;
    if (data.sale_type === "online" && data.delivery_partner) {
      partner = getPartner(data.delivery_partner);
      if (!partner || !partner.is_active) {
        throw new ApiError(400, "That delivery partner isn't available — pick another one.");
      }
    }

    // Credit — in-store or online — is never extended to a walk-in.
    // Enforced here, not just in the UI, since a balance owed needs a
    // real customer record to actually be collectable later.
    const isCredit = data.payment_method === "credit" || data.is_credit_order;
    if (isCredit && !data.customer_id) {
      throw new ApiError(400, "Credit sales require a selected customer — it isn't offered to walk-ins.");
    }
    // An online exchange has to start from an item this customer really has from
    // a delivered order, and be delivered by a partner who can collect it.
    let exchangeSources: ReturnType<typeof checkExchangeSources> | null = null;
    if (data.exchange) {
      if (data.sale_type !== "online") throw new ApiError(400, "An exchange by delivery has to be an online order.");
      if (!partner) throw new ApiError(400, "Pick the delivery partner who will deliver the replacement and collect the old item.");
      if (partner.kind === "courier" && partner.collects_cod === 0) {
        throw new ApiError(400, `${partner.name} doesn't collect cash on delivery, so it can't take the old item or any money back — pick another courier.`);
      }
      if (isCredit) throw new ApiError(400, "An exchange can't be billed on credit.");
      exchangeSources = checkExchangeSources(data.exchange.old_sale_item_ids, data.customer_id);
    }

    // Validate every inventory item up front (must exist and be
    // available) and compute subtotal/discount/total — shared with the
    // quotation endpoint below so a quoted price is always exactly what
    // a real checkout of the same cart would charge.
    if (data.items.length === 0 && data.manual_items.length === 0) throw new ApiError(400, "Cart is empty");
    for (const m of data.manual_items) {
      const supplier = db.prepare(`SELECT id FROM suppliers WHERE id = ?`).get(m.supplier_id);
      if (!supplier) throw new ApiError(400, `Pick the supplier for "${m.product_title}"`);
      if (m.held_id) {
        const held = db.prepare(`SELECT status, supplier_id FROM held_pieces WHERE id = ?`).get(m.held_id) as { status: string; supplier_id: number } | undefined;
        if (!held || held.status !== "held") throw new ApiError(409, `"${m.product_title}" is no longer held — it was already sold or sent back. Take it off the sale.`);
        if (m.quantity !== 1) throw new ApiError(400, "A held piece is one piece — sell it on its own line.");
        if (held.supplier_id !== m.supplier_id) throw new ApiError(400, "That held piece belongs to a different supplier.");
      }
    }
    const priced = priceItems(
      data.items,
      data.manual_discount_type,
      data.manual_discount_value,
      data.coupon_code,
      req.user,
      data.quotation_id,
      data.manual_items.map((m) => ({ unit_price: m.unit_price, quantity: m.quantity }))
    );
    const { subtotal, manual_discount, coupon_discount, coupon_code, discount, total } = priced;
    // Things a cashier can't do alone — credit, a big discount, free delivery, a price above the tag —
    // go ahead only when an admin types their password for this sale.
    const approvalReasons = [...priced.approvalReasons];
    if (isCredit) approvalReasons.push("selling on credit");
    if (data.sale_type === "online" && (data.is_free_delivery || data.delivery_paid_by === "shop")) approvalReasons.push("free delivery");
    // A delivery exchange goes ahead only once an admin has said yes to it: its request was approved (from the approval list), or an admin
    // is making it — or typing their password here, which is the same thing done on the spot.
    if (data.exchange && (data.quotation_id ? quoteApproval === "pending" : true)) approvalReasons.push("a delivery exchange that hasn't been approved");
    if (data.manual_items.length > 0) approvalReasons.push("an item not in stock");
    approveIfNeeded(req, res, approvalReasons, "This sale");
    // Wholesale orders, and customers marked as never earning points, get
    // none — the sale is simply recorded without any.
    const isWholesale = data.is_wholesale || loyaltyBlocked;
    const loyalty_points_earned = isWholesale ? 0 : priced.loyalty_points_earned;

    // Store credit, cash/change, and the resulting payment_status —
    // validated against the customer's REAL store credit balance, never
    // trusted as a client-supplied number.
    // A parcel going abroad is priced by hand later, not from a Sri Lankan tariff: the address it will go to is the customer's default
    // one (an exchange goes back to the old door and is left as it was).
    let abroad = false;
    if (data.sale_type === "online" && data.customer_id && !data.exchange) {
      const shipTo = db.prepare(`SELECT country FROM customer_addresses WHERE customer_id = ? AND is_default = 1 LIMIT 1`).get(data.customer_id) as
        | { country: string | null }
        | undefined;
      abroad = isOverseasCountry(shipTo?.country);
    }
    const deliveryPlan = data.sale_type === "online" ? planDelivery(data, partner, { abroad }) : null;

    // An exchange can be paid up front (a bank transfer, say) instead of at the door. What's due before the old items
    // come back is the order less their value, plus the delivery fee and the customer's share of the pickup charge —
    // the same figure a courier would collect. A payment covers the part of the order the customer really owes
    // first, then the fee, then the pickup share; the old items' value stays "pending return" and goes on the
    // order when they're received (routes/exchanges.ts), which is what finally settles it.
    const exchangeCredit = exchangeSources ? exchangeSources.reduce((sum, src) => sum + src.unit_price, 0) : 0;
    const exchangeApplied = Math.min(exchangeCredit, total);
    const exchangePickupShare = data.exchange ? Math.round((data.exchange.pickup_charge * data.exchange.customer_share_pct) / 100) : 0;
    const exchangeDue = exchangeSources ? Math.max(0, total - exchangeApplied + (deliveryPlan?.fee ?? 0) + exchangePickupShare) : 0;
    if (exchangeSources && data.amount_paid + data.store_credit_applied > exchangeDue + 0.5) {
      throw new ApiError(400, `That's more than this exchange comes to — ${cur()}${exchangeDue.toLocaleString()} is due before the old items come back.`);
    }

    const { storeCreditApplied, productAmountPaid, feePaid, payment_status: paymentStatusOfDue, change_due, overpaid_amount } = computePaymentOutcome({
      total: exchangeSources ? total - exchangeApplied : total,
      customer_id: data.customer_id,
      amount_paid: data.amount_paid,
      payment_method: data.payment_method,
      amount_received: data.amount_received,
      keep_cash_overpayment_as_credit: data.keep_cash_overpayment_as_credit,
      store_credit_applied: data.store_credit_applied,
      fee_payable: deliveryPlan && !data.is_credit_order ? deliveryPlan.fee + exchangePickupShare : 0,
    });
    // For an exchange the status above is against what's due now; against the whole order it isn't settled until the
    // old items' value has been put on it, so a fully prepaid exchange reads "partial" until they're received.
    const payment_status: "paid" | "partial" | "unpaid" =
      exchangeSources && paymentStatusOfDue === "paid" && exchangeApplied > 0 ? "partial" : paymentStatusOfDue;
    // Of what was paid beyond the order itself: the delivery fee first, the rest is the pickup share.
    const feePaidOnDelivery = exchangeSources ? Math.min(feePaid, deliveryPlan?.fee ?? 0) : feePaid;
    const pickupPaidUpfront = exchangeSources ? Math.max(0, feePaid - feePaidOnDelivery) : 0;
    const exchangePrepaid = !!exchangeSources && data.amount_paid + storeCreditApplied > 0 && exchangeDue - data.amount_paid - storeCreditApplied <= 0.009;

    // A sale settled entirely out of store credit took no money at all.
    // The form's default method ("cash") would otherwise get stored and
    // put it under Cash Sales with nothing in the till — so it's recorded
    // as what it really was.
    const storedPaymentMethod =
      storeCreditApplied > 0 && data.amount_paid - change_due <= 0 && !isCredit ? "store_credit" : data.payment_method ?? null;

    // Which of the 5 invoice categories this sale falls into, driving
    // both the invoice prefix and its own independent sequence:
    // STR (in-store paid), SCR (in-store credit), OCD (online COD),
    // OCR (online credit), OPS (online fully paid, nothing owed).
    // is_credit_order is the source of truth for "is this a credit sale"
    // — payment_method may legitimately be "cash"/"card"/"bank_transfer"
    // even on a credit sale, if a partial amount came in through one of
    // those channels, so it can't be used to infer credit status.
    let invoiceCategory: InvoiceCategory;
    if (data.sale_type === "in_store") {
      invoiceCategory = data.is_credit_order || data.payment_method === "credit" ? "SCR" : "STR";
    } else {
      if (data.is_credit_order) invoiceCategory = "OCR";
      else if (exchangeSources ? exchangePrepaid : payment_status === "paid") invoiceCategory = "OPS";
      else invoiceCategory = "OCD";
    }

    // A checked-out quotation keeps its number — same day code and
    // sequence, just the real category prefix — so the customer's
    // quote and their invoice are visibly the same order.
    const invoice =
      (quotationInvoice && invoiceCodeFromQuotation(quotationInvoice, invoiceCategory)) || nextInvoiceCode(invoiceCategory);

    // What the exchange comes to: the old items' value together comes off this order's
    // total (never more than the total — the rest stays as store credit, or is
    // refunded when the items are received), shared out over the items in order so each
    // one knows its part. The customer's share of the pickup charge is collected with the COD.
    const exchangePlan = exchangeSources
      ? (() => {
          const creditAmount = exchangeSources.reduce((sum, s) => sum + s.unit_price, 0);
          const applied = Math.min(creditAmount, total);
          let pool = applied;
          const items = exchangeSources.map((s) => {
            const share = Math.min(s.unit_price, pool);
            pool -= share;
            return { saleItemId: s.sale_item_id, credit: s.unit_price, share };
          });
          return {
            items,
            creditAmount,
            applied,
            pickupCharge: data.exchange!.pickup_charge,
            sharePct: data.exchange!.customer_share_pct,
            pickupCollected: Math.round((data.exchange!.pickup_charge * data.exchange!.customer_share_pct) / 100),
          };
        })()
      : null;

    // better-sqlite3 transactions are synchronous, which fits perfectly
    // here — no partial writes possible if something throws mid-way.
    const runSaleTransaction = db.transaction(() => {
      const saleResult = db
        .prepare(
          `INSERT INTO sales
             (invoice, customer_id, salesperson, subtotal, discount, manual_discount, coupon_discount, coupon_code,
              total, amount_paid, payment_status, payment_method, sale_type, loyalty_points_earned, is_wholesale,
              amount_received, change_due, overpaid_amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          invoice,
          data.customer_id ?? null,
          data.salesperson ?? null,
          subtotal,
          discount,
          manual_discount,
          coupon_discount,
          coupon_code,
          total,
          productAmountPaid,
          payment_status,
          storedPaymentMethod,
          data.sale_type,
          loyalty_points_earned,
          isWholesale ? 1 : 0,
          data.amount_received ?? null,
          change_due,
          overpaid_amount
        );

      const saleId = saleResult.lastInsertRowid;

      // Redeeming store credit spends it back down with a negative entry
      // — the ledger is what makes the running balance trustworthy.
      if (storeCreditApplied > 0 && data.customer_id) {
        db.prepare(
          `INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes)
           VALUES (?, ?, 'redemption', ?, ?)`
        ).run(data.customer_id, -storeCreditApplied, saleId, `Applied to invoice ${invoice}`);
      }

      // An overpayment grants store credit for a future purchase, rather
      // than being silently kept as extra income with no record of whom
      // it's owed back to.
      if (overpaid_amount > 0 && data.customer_id) {
        db.prepare(
          `INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes)
           VALUES (?, ?, 'overpayment', ?, ?)`
        ).run(data.customer_id, overpaid_amount, saleId, `Overpayment on invoice ${invoice}`);
      }

      // Record this as a real transaction, not just a number on the sale
      // — this is what lets a customer's loyalty history actually be
      // reviewed later (when points were earned, from which sale).
      if (data.customer_id && loyalty_points_earned > 0) {
        db.prepare(
          `INSERT INTO loyalty_transactions (customer_id, points, reason, reference_id, notes)
           VALUES (?, ?, 'sale', ?, ?)`
        ).run(data.customer_id, loyalty_points_earned, saleId, `Earned from invoice ${invoice}`);
      }

      const borrowedLines = openBorrowedItems(data.manual_items, invoice, Number(saleId));
      for (const item of [...data.items, ...borrowedLines]) {
        db.prepare(
          `INSERT INTO sale_items (sale_id, inventory_id, quantity, unit_price, line_total)
           VALUES (?, ?, 1, ?, ?)`
        ).run(saleId, item.inventory_id, item.unit_price, item.unit_price);

        // Flip the specific physical unit to 'sold' — auto, per your instruction.
        db.prepare(`UPDATE inventory SET status = 'sold' WHERE id = ?`).run(item.inventory_id);
      }

      // Mirror the sale into the cash book as an income entry — net of
      // any change handed back, since that cash left the register again
      // in the same transaction and was never actually retained.
      const netCashPaid = data.amount_paid - change_due;
      if (netCashPaid > 0) {
        db.prepare(
          `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
           VALUES (?, 'income', 'sale', ?, ?, ?, ?)`
        ).run(nextTransactionCode(), data.payment_method ?? null, saleId, netCashPaid, `Payment for invoice ${invoice}`);
      }

      // Online sales need to ship — auto-create a pending delivery using
      // the customer's default saved address, if they have one and a
      // customer was attached to the sale at all.
      if (data.sale_type === "online") {
        let defaultAddressId: number | null = null;
        if (data.customer_id) {
          const defaultAddress = db
            .prepare(
              `SELECT id FROM customer_addresses WHERE customer_id = ? AND is_default = 1 LIMIT 1`
            )
            .get(data.customer_id) as { id: number } | undefined;
          defaultAddressId = defaultAddress?.id ?? null;
        }
        // An exchange goes back to the same door the old item was delivered to.
        if (exchangeSources?.[0]?.address_id) defaultAddressId = exchangeSources[0].address_id;

        const { isOnDemand, paidBy, riderDirect, actualFare, isFree, fee: delivery_fee } = deliveryPlan!;
        // COD to collect = whatever of the order wasn't already paid,
        // plus the delivery fee (0 if free) — a fixed figure computed
        // once at order time, not recalculated later against a sale
        // that may since have had a return or an added payment.
        // COD = (order total + delivery fee) minus whatever was already
        // paid, floored at 0 — UNLESS the product is on credit, in which
        // case COD is only ever the delivery fee, since the product
        // total is tracked as balance due instead of being collected now.
        // For an exchange the old item's value comes off (once it's collected)
        // and the customer's share of the pickup charge rides along. Store credit
        // spent on the order counts as paid, like any other payment — otherwise a
        // courier would be sent to collect money the customer has already covered.
        // A courier that takes no COD (EMS) never carries one: the order is settled with the customer directly, and what is unpaid
        // stays on their balance like any other debt.
        const noCod = !!partner && partner.kind === "courier" && partner.collects_cod === 0;
        const cod_amount = noCod
          ? 0
          : data.is_credit_order
          ? delivery_fee
          : Math.max(
              0,
              total - (exchangePlan?.applied ?? 0) + delivery_fee + (exchangePlan?.pickupCollected ?? 0) - data.amount_paid - storeCreditApplied
            );

        db.prepare(
          `INSERT INTO deliveries
             (sale_id, address_id, delivery_status, delivery_partner, package_weight_kg,
              is_free_delivery, delivery_fee, cod_amount, tracking_number, delivery_paid_by, actual_fare, rider_direct, fee_paid,
              pickup_collected, pickup_prepaid, notes, charge_pending)
           VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          saleId,
          defaultAddressId,
          data.delivery_partner ?? null,
          data.package_weight_kg ?? null,
          isFree ? 1 : 0,
          delivery_fee,
          cod_amount,
          // An on-demand app has no tracking numbers of its own, so the
          // invoice number doubles as the shipment's tracking barcode.
          isOnDemand ? invoice : null,
          paidBy,
          actualFare,
          riderDirect ? 1 : 0,
          feePaidOnDelivery,
          exchangePlan?.pickupCollected ?? 0,
          pickupPaidUpfront,
          exchangeSources && data.exchange?.return_service
            ? `EXCHANGE — the old item${exchangeSources.length > 1 ? "s come" : " comes"} back separately (${data.exchange.return_service}); nothing to collect on this delivery`
            : exchangeSources
            ? `EXCHANGE — collect the old item${exchangeSources.length > 1 ? "s" : ""} from the customer: ${exchangeSources
                .map(
                  (s) =>
                    `${s.product_title ?? "item"}${[s.size, s.color].filter(Boolean).length ? ` (${[s.size, s.color].filter(Boolean).join(", ")})` : ""} from ${s.invoice}`
                )
                .join("; ")}`
            : null,
          deliveryPlan!.awaitingCharge ? 1 : 0
        );

        if (exchangePlan) {
          const exchangeId = db
            .prepare(
              `INSERT INTO online_exchanges
                 (new_sale_id, old_sale_item_id, credit_amount, applied_amount, pickup_charge, customer_share_pct, pickup_collected, return_service)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              saleId,
              exchangePlan.items[0].saleItemId,
              exchangePlan.creditAmount,
              exchangePlan.applied,
              exchangePlan.pickupCharge,
              exchangePlan.sharePct,
              exchangePlan.pickupCollected,
              data.exchange?.return_service ?? null
            ).lastInsertRowid;
          for (const it of exchangePlan.items) {
            db.prepare(
              `INSERT INTO online_exchange_items (exchange_id, old_sale_item_id, credit_amount, applied_share) VALUES (?, ?, ?, ?)`
            ).run(exchangeId, it.saleItemId, it.credit, it.share);
          }
        }
      }

      // The quotation this sale came from is fully replaced by the
      // real sale now — nothing about it (stock, cash, loyalty) was
      // ever applied, so deleting it (cascading to its items) leaves
      // nothing to reverse.
      if (data.quotation_id) {
        releaseHold(data.quotation_id);
        db.prepare(`DELETE FROM sales WHERE id = ? AND status = 'quotation'`).run(data.quotation_id);
      }

      return saleId;
    });

    const saleId = runSaleTransaction();

    const created = db
      .prepare(
        `SELECT sales.*, customers.name as customer_name
         FROM sales LEFT JOIN customers ON customers.id = sales.customer_id
         WHERE sales.id = ?`
      )
      .get(saleId);

    res.status(201).json(created);
  })
);

// POST /api/sales/quotations — save the current cart as a quotation: a
// price-confirmation bill to send the customer before they've actually
// paid, not a real sale. Nothing is committed here — no inventory unit
// is flipped to 'sold', no cash book entry, no loyalty points, no
// delivery. Turning a quotation into a real sale happens by reopening it
// in POS and checking out normally with quotation_id set — see POST /.
salesRouter.post(
  "/quotations",
  asyncHandler(async (req, res) => {
    const data = quotationInput.parse(req.body);

    if (data.customer_id) {
      const customer = db.prepare(`SELECT id, is_suspended FROM customers WHERE id = ?`).get(data.customer_id) as
        | { id: number; is_suspended: number }
        | undefined;
      if (!customer) throw new ApiError(400, "Referenced customer does not exist");
      if (customer.is_suspended) {
        throw new ApiError(409, "This customer is suspended and can't be attached to a new payment request until reactivated.");
      }
    }

    // A quoted exchange has to be one that could be made: an online order for a customer, by a real courier, of
    // old items that can still be exchanged. (It's checked again when it's confirmed — things can change in between.)
    let exchangeDraft: string | null = null;
    if (data.exchange) {
      if (data.sale_type !== "online") throw new ApiError(400, "An exchange by delivery has to be an online order.");
      const partner = getPartner(data.exchange.delivery_partner);
      if (!partner || !partner.is_active || partner.kind !== "courier") {
        throw new ApiError(400, "Pick the courier that will deliver the replacement and collect the old items.");
      }
      checkExchangeSources(data.exchange.old_sale_item_ids, data.customer_id);
      exchangeDraft = JSON.stringify(data.exchange);
    }

    const priced = priceItems(
      data.items,
      data.manual_discount_type,
      data.manual_discount_value,
      data.coupon_code,
      req.user
    );
    const quoteApprovals = [...priced.approvalReasons];
    if (data.exchange?.is_free_delivery) quoteApprovals.push("free delivery");
    approveIfNeeded(req, res, quoteApprovals, "This payment request");
    // A delivery exchange is a request: an admin's own is approved on the spot, a cashier's waits for an admin's yes.
    const exchangeApprover = data.exchange ? recordedByAdmin(req, res, "Recording a delivery exchange") : null;
    const exchangeNeedsApproval = !!data.exchange && !exchangeApprover;
    const { subtotal, manual_discount, coupon_discount, coupon_code, discount, total, loyalty_points_earned } = priced;

    const invoice = nextQuotationCode();
    // Holding the pieces makes it a same-day request: good, and held, until the end of today.
    // (An exchange still waiting for approval always holds its pieces for the day, so they aren't sold meanwhile.)
    const holdUntil = data.hold_stock || exchangeNeedsApproval ? endOfDay() : null;
    const validUntil =
      holdUntil ??
      (db.prepare(`SELECT datetime(shop_now(), '+' || ? || ' days') as d`).get(data.valid_days) as { d: string }).d;

    const runQuotationTransaction = db.transaction(() => {
      const saleResult = db
        .prepare(
          `INSERT INTO sales
             (invoice, customer_id, salesperson, subtotal, discount, manual_discount, coupon_discount, coupon_code,
              total, amount_paid, payment_status, sale_type, loyalty_points_earned, status, quotation_valid_until, exchange_draft,
              approval_status, approved_by, approved_at, auto_approved)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unpaid', ?, ?, 'quotation', ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE shop_now() END, ?)`
        )
        .run(
          invoice,
          data.customer_id ?? null,
          data.salesperson ?? null,
          subtotal,
          discount,
          manual_discount,
          coupon_discount,
          coupon_code,
          total,
          data.sale_type,
          loyalty_points_earned,
          validUntil,
          exchangeDraft,
          data.exchange ? (exchangeApprover ? "approved" : "pending") : null,
          exchangeApprover?.id ?? null,
          exchangeApprover?.id ?? null,
          exchangeApprover ? 1 : 0
        );

      const saleId = saleResult.lastInsertRowid;

      // Items are recorded against the exact physical units in the
      // cart, same shape as a real sale — but inventory status is left
      // untouched ('available'), since nothing has actually sold yet.
      // If one of these specific units gets sold to someone else before
      // this quotation is converted, that's caught and surfaced at
      // conversion time, not reserved against up front.
      for (const item of data.items) {
        db.prepare(
          `INSERT INTO sale_items (sale_id, inventory_id, quantity, unit_price, line_total)
           VALUES (?, ?, 1, ?, ?)`
        ).run(saleId, item.inventory_id, item.unit_price, item.unit_price);
      }
      if (holdUntil) holdUnits(Number(saleId), data.items.map((i) => i.inventory_id), holdUntil);

      return saleId;
    });

    const saleId = runQuotationTransaction();
    if (data.exchange) {
      logAudit(
        exchangeApprover ?? req.user!,
        "exchange_requested",
        "sale",
        Number(saleId),
        `${invoice}: delivery exchange ${exchangeApprover ? "recorded — Auto-approved (recorded by admin)" : "requested — waiting for approval"}`
      );
    }

    const created = db
      .prepare(
        `SELECT sales.*, customers.name as customer_name
         FROM sales LEFT JOIN customers ON customers.id = sales.customer_id
         WHERE sales.id = ?`
      )
      .get(saleId);

    res.status(201).json(created);
  })
);

// PUT /api/sales/quotations/:id — edit an open quotation after the
// customer asked for changes: the whole cart is re-sent (items, discount,
// coupon, customer, type) and replaces what was saved, keeping the same
// number so a bill already sent to the customer still refers to it.
// Pricing is recomputed with the same priceItems() as a new quote or a
// real checkout, and the validity window restarts from today.
salesRouter.put(
  "/quotations/:id",
  asyncHandler(async (req, res) => {
    const data = quotationInput.parse(req.body);

    const existing = db.prepare(`SELECT id, status, exchange_draft FROM sales WHERE id = ?`).get(req.params.id) as
      | { id: number; status: string; exchange_draft: string | null }
      | undefined;
    if (!existing) throw new ApiError(404, "Payment request not found");
    if (existing.status !== "quotation") throw new ApiError(409, "Only an open payment request can be edited.");
    if (existing.exchange_draft) {
      throw new ApiError(409, "This payment request is for an exchange by delivery — cancel it and make a new one to change what's in it.");
    }

    if (data.customer_id) {
      const customer = db.prepare(`SELECT id, is_suspended FROM customers WHERE id = ?`).get(data.customer_id) as
        | { id: number; is_suspended: number }
        | undefined;
      if (!customer) throw new ApiError(400, "Referenced customer does not exist");
      if (customer.is_suspended) {
        throw new ApiError(409, "This customer is suspended and can't be attached to a payment request until reactivated.");
      }
    }

    const priced = priceItems(
      data.items,
      data.manual_discount_type,
      data.manual_discount_value,
      data.coupon_code,
      req.user,
      existing.id
    );
    approveIfNeeded(req, res, priced.approvalReasons, "This payment request");
    const { subtotal, manual_discount, coupon_discount, coupon_code, discount, total, loyalty_points_earned } = priced;

    const holdUntil = data.hold_stock ? endOfDay() : null;
    const validUntil =
      holdUntil ??
      (db.prepare(`SELECT datetime(shop_now(), '+' || ? || ' days') as d`).get(data.valid_days) as { d: string }).d;

    db.transaction(() => {
      db.prepare(
        `UPDATE sales SET customer_id = ?, salesperson = ?, subtotal = ?, discount = ?, manual_discount = ?,
                coupon_discount = ?, coupon_code = ?, total = ?, sale_type = ?, loyalty_points_earned = ?,
                quotation_valid_until = ?
         WHERE id = ?`
      ).run(
        data.customer_id ?? null,
        data.salesperson ?? null,
        subtotal,
        discount,
        manual_discount,
        coupon_discount,
        coupon_code,
        total,
        data.sale_type,
        loyalty_points_earned,
        validUntil,
        existing.id
      );

      db.prepare(`DELETE FROM sale_items WHERE sale_id = ?`).run(existing.id);
      for (const item of data.items) {
        db.prepare(
          `INSERT INTO sale_items (sale_id, inventory_id, quantity, unit_price, line_total)
           VALUES (?, ?, 1, ?, ?)`
        ).run(existing.id, item.inventory_id, item.unit_price, item.unit_price);
      }
      // The whole cart is re-sent, so the hold is too: what it held before is let go, and what it holds now is set again.
      releaseHold(existing.id);
      if (holdUntil) holdUnits(existing.id, data.items.map((i) => i.inventory_id), holdUntil);
    })();

    const updated = db
      .prepare(
        `SELECT sales.*, customers.name as customer_name
         FROM sales LEFT JOIN customers ON customers.id = sales.customer_id
         WHERE sales.id = ?`
      )
      .get(existing.id);

    res.json(updated);
  })
);

// PUT /api/sales/:id/hold — keep (or stop keeping) the pieces of an open payment request for its customer: until the end of
// today, until the end of tomorrow, or let them go. The request's own "pay by" moves with it. Free; it ends by itself.
salesRouter.put(
  "/:id/hold",
  asyncHandler(async (req, res) => {
    const { mode } = z.object({ mode: z.enum(["today", "tomorrow", "release"]) }).parse(req.body);
    const sale = db.prepare(`SELECT id, status FROM sales WHERE id = ?`).get(req.params.id) as { id: number; status: string } | undefined;
    if (!sale) throw new ApiError(404, "Payment request not found");
    if (sale.status !== "quotation") throw new ApiError(409, "Only an open payment request can hold pieces.");

    const unitIds = (db.prepare(`SELECT inventory_id FROM sale_items WHERE sale_id = ? AND inventory_id IS NOT NULL`).all(sale.id) as { inventory_id: number }[]).map(
      (r) => r.inventory_id
    );
    db.transaction(() => {
      if (mode === "release") {
        releaseHold(sale.id);
        return;
      }
      for (const id of unitIds) {
        const unit = db.prepare(`SELECT status, sku FROM inventory WHERE id = ?`).get(id) as { status: string; sku: string } | undefined;
        if (!unit || unit.status !== "available") {
          throw new ApiError(409, `Piece ${unit?.sku ?? id} on this request has been sold or taken out of stock since — it can't be held.`);
        }
        assertNotHeldByAnother(id, sale.id);
      }
      const until = endOfDay(mode === "tomorrow" ? 1 : 0);
      holdUnits(sale.id, unitIds, until);
      db.prepare(`UPDATE sales SET quotation_valid_until = ? WHERE id = ?`).run(until, sale.id);
    })();
    res.json({ hold_until: holdEndOf(sale.id) });
  })
);

// PUT /api/sales/:id/approval — an admin's yes or no to a delivery exchange request (or a cashier with an admin's password at the till).
// Approving lets the order be made from it; declining closes the request, lets its pieces go and keeps the reason on it.
salesRouter.put(
  "/:id/approval",
  requireAdminOrApproval("Approving a delivery exchange"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({ decision: z.enum(["approve", "decline"]), reason: z.string().trim().max(200).optional() })
      .parse(req.body ?? {});
    const sale = db.prepare(`SELECT id, invoice, status, exchange_draft, approval_status FROM sales WHERE id = ?`).get(req.params.id) as
      | { id: number; invoice: string; status: string; exchange_draft: string | null; approval_status: string | null }
      | undefined;
    if (!sale) throw new ApiError(404, "Exchange request not found");
    if (sale.status !== "quotation" || !sale.exchange_draft) throw new ApiError(409, "Only a delivery exchange request can be approved or declined.");
    if (sale.approval_status !== "pending") throw new ApiError(409, `This request is already ${sale.approval_status ?? "approved"}.`);
    if (data.decision === "decline" && !data.reason) throw new ApiError(400, "A reason is required to decline a request.");
    // An old item that is a no-returns product is taken back only on purpose: say why.
    const noReturns = (exchangeQuoteSummary(db.prepare(`SELECT * FROM sales WHERE id = ?`).get(sale.id) as any)?.old_items ?? []).filter((i) => i.allow_returns === 0);
    if (data.decision === "approve" && noReturns.length > 0 && !data.reason) {
      throw new ApiError(400, `${noReturns.map((i) => i.title ?? "An item").join(", ")} ${noReturns.length === 1 ? "is a no-returns product" : "are no-returns products"} — approving needs an override reason.`);
    }

    db.transaction(() => {
      if (data.decision === "approve") {
        db.prepare(
          `UPDATE sales SET approval_status = 'approved', approved_by = ?, approved_at = shop_now(), auto_approved = 0, decision_reason = ? WHERE id = ?`
        ).run(actorOf(req).id, data.reason ?? null, sale.id);
      } else {
        db.prepare(
          `UPDATE sales SET approval_status = 'declined', approved_by = ?, approved_at = shop_now(), decision_reason = ? WHERE id = ?`
        ).run(actorOf(req).id, data.reason!, sale.id);
        releaseHold(sale.id);
      }
    })();
    logAudit(
      actorOf(req),
      data.decision === "approve" ? "exchange_request_approved" : "exchange_request_declined",
      "sale",
      sale.id,
      `${sale.invoice}: delivery exchange ${data.decision === "approve" ? `approved${data.reason ? ` (no-returns override: ${data.reason})` : ""}` : `declined — ${data.reason}`}`
    );
    res.json(db.prepare(`SELECT * FROM sales WHERE id = ?`).get(sale.id));
  })
);

// DELETE /api/sales/:id/quotation — cancel a quotation that was never
// converted. Safe to actually delete (cascades to its sale_items) since
// nothing about it was ever committed anywhere else — no stock, cash
// book, or loyalty entry exists to reverse.
salesRouter.delete(
  "/:id/quotation",
  asyncHandler(async (req, res) => {
    const sale = db.prepare(`SELECT id, status FROM sales WHERE id = ?`).get(req.params.id) as
      | { id: number; status: string }
      | undefined;
    if (!sale) throw new ApiError(404, "Payment request not found");
    if (sale.status !== "quotation") throw new ApiError(409, "Only a payment request that hasn't been converted can be cancelled this way.");

    releaseHold(sale.id);
    db.prepare(`DELETE FROM sales WHERE id = ?`).run(sale.id);
    res.status(204).send();
  })
);

// PUT /api/sales/:id/payment — record an additional payment against an existing sale
// (handles the "partial payment paid off later" case)
salesRouter.put(
  "/:id/payment",
  asyncHandler(async (req, res) => {
    const amountSchema = z.object({ amount: z.number().positive(), payment_method: z.string().optional() });
    const { amount, payment_method } = amountSchema.parse(req.body);

    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");

    const newAmountPaid = sale.amount_paid + amount;
    let payment_status: "paid" | "partial" | "unpaid" = "unpaid";
    if (newAmountPaid >= sale.total) payment_status = "paid";
    else if (newAmountPaid > 0) payment_status = "partial";

    const runPaymentTransaction = db.transaction(() => {
      db.prepare(`UPDATE sales SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(
        newAmountPaid,
        payment_status,
        req.params.id
      );

      db.prepare(
        `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
         VALUES (?, 'income', 'sale', ?, ?, ?, ?)`
      ).run(nextTransactionCode(), payment_method ?? null, req.params.id, amount, `Additional payment for invoice ${sale.invoice}`);
    });

    runPaymentTransaction();

    const updated = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/sales/:id/confirm-cod — "Mark as paid / COD collected", for an
// order that WAS delivered by the shop itself (not a courier) and paid
// for on delivery. One atomic action: creates a cashbook entry for the
// exact order total and flips payment_status to 'paid', together — never
// two separate steps someone could do one of and forget the other.
// Exact amount only (no partial/discount handling) — a mismatch between
// what was collected and the order total is handled manually outside
// the system, per the owner's own call.
salesRouter.put(
  "/:id/confirm-cod",
  asyncHandler(async (req, res) => {
    const bodySchema = z.object({ payment_method: z.enum(["cash", "bank_transfer", "card"]) });
    const { payment_method } = bodySchema.parse(req.body);

    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (sale.is_voided) throw new ApiError(409, "This sale has been voided");
    if (sale.payment_status === "paid") throw new ApiError(409, "This sale is already marked as paid");

    // This action is only for orders the shop delivered itself (no courier). A
    // courier-delivered order (CPAK/DEX) holds the cash until settlement
    // — confirming it here would wrongly record money that hasn't
    // actually reached the shop yet, and would also make that delivery
    // invisible to courier settlement, since the system would think it
    // was already paid. No delivery record at all is treated the same
    // as self-delivered, since no courier was ever assigned to it.
    // An on-demand partner (Uber, PickMe...) isn't a courier that holds
    // COD for later settlement either — whoever delivers hands the cash
    // straight over — so it's confirmed here like a self-delivery.
    const delivery = db
      .prepare(
        `SELECT deliveries.delivery_partner, delivery_partners.kind as kind, delivery_partners.collects_cod as collects_cod
         FROM deliveries LEFT JOIN delivery_partners ON delivery_partners.code = deliveries.delivery_partner
         WHERE deliveries.sale_id = ?`
      )
      .get(req.params.id) as { delivery_partner: string | null; kind: string | null; collects_cod: number | null } | undefined;
    // A courier that takes no COD (EMS) never holds any, so it is confirmed here like a self-delivery too.
    if (delivery && delivery.delivery_partner && delivery.kind !== "on_demand" && delivery.collects_cod !== 0) {
      throw new ApiError(
        409,
        "This order was shipped via a courier — its COD is collected by them and settled separately (Couriers page), not confirmed here."
      );
    }

    const remaining = sale.total - sale.amount_paid;
    if (remaining <= 0) throw new ApiError(409, "This sale has nothing outstanding to collect");

    const runConfirm = db.transaction(() => {
      db.prepare(`UPDATE sales SET amount_paid = total, payment_status = 'paid' WHERE id = ?`).run(req.params.id);

      db.prepare(
        `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
         VALUES (?, 'income', 'sale', ?, ?, ?, ?)`
      ).run(nextTransactionCode(), payment_method, req.params.id, remaining, `COD collected on delivery — invoice ${sale.invoice}`);
    });

    runConfirm();

    const updated = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/sales/:id/undo-cod — reverse a "Mark as paid / COD collected"
// confirmation made by mistake, within 24 hours of it happening. Only
// undoes what that specific action did: restores amount_paid/status to
// what they were right before it, and removes the ONE cash book entry
// it created (matched precisely by its note text, not just category +
// reference_id, since a sale could separately have an earlier partial
// payment entry that must NOT be touched by this). Never touches stock
// or the delivery — for anything bigger than a payment-recording
// mistake, voiding the whole sale is the right tool, not this.
salesRouter.put(
  "/:id/undo-cod",
  requireAdminOrApproval("Undoing a COD confirmation"),
  asyncHandler(async (req, res) => {
    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");

    const noteMarker = `COD collected on delivery — invoice ${sale.invoice}`;
    const entry = db
      .prepare(`SELECT * FROM cash_book WHERE category = 'sale' AND reference_id = ? AND notes = ? ORDER BY id DESC LIMIT 1`)
      .get(req.params.id, noteMarker) as any;
    if (!entry) throw new ApiError(404, "No COD confirmation found for this sale to undo");

    const hoursSince = (Date.now() - new Date(entry.entry_date).getTime()) / (1000 * 60 * 60);
    if (hoursSince > 24) {
      throw new ApiError(409, "This confirmation is more than 24 hours old and can no longer be undone this way.");
    }

    // Never delete the original entry — a real financial ledger should
    // show both the mistake and the correction as real events, not
    // pretend the first one never happened. Undoing twice is blocked by
    // checking a reversal for this exact entry doesn't already exist.
    const reversalNote = `Reversed payment of invoice ${sale.invoice} (COD confirmation undone)`;
    const alreadyReversed = db
      .prepare(`SELECT id FROM cash_book WHERE category = 'sale' AND reference_id = ? AND notes = ?`)
      .get(req.params.id, reversalNote);
    if (alreadyReversed) throw new ApiError(409, "This confirmation has already been undone");

    const runUndo = db.transaction(() => {
      const restoredAmountPaid = Math.max(0, sale.amount_paid - entry.amount);
      let restoredStatus: "paid" | "partial" | "unpaid" = "unpaid";
      if (restoredAmountPaid >= sale.total && sale.total > 0) restoredStatus = "paid";
      else if (restoredAmountPaid > 0) restoredStatus = "partial";

      db.prepare(`UPDATE sales SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(
        restoredAmountPaid,
        restoredStatus,
        req.params.id
      );

      db.prepare(
        `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
         VALUES (?, 'expense', 'sale', ?, ?, ?, ?)`
      ).run(nextTransactionCode(), entry.payment_method, req.params.id, entry.amount, reversalNote);
    });

    runUndo();

    const updated = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);
// PUT /api/sales/:id/wholesale — admin-only. Marks a sale that already went
// through as wholesale and takes back the loyalty points it earned (one
// ledger entry, so the history shows it). If the customer has already
// spent some of those points (redeemed for store credit), only what's still
// there is taken back and the rest is reported, not clawed out of negative.
salesRouter.put(
  "/:id/wholesale",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body);
    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (sale.status === "quotation") throw new ApiError(409, "A payment request hasn't earned any points.");
    if (sale.is_voided) throw new ApiError(409, "This sale was voided — its points were already reversed.");
    if (sale.is_wholesale) throw new ApiError(409, "This sale is already marked wholesale.");

    const earned: number = sale.loyalty_points_earned;
    const available = sale.customer_id ? Math.max(0, loyaltyBalance(sale.customer_id)) : 0;
    const removed = Math.min(earned, available);

    db.transaction(() => {
      db.prepare(`UPDATE sales SET is_wholesale = 1, loyalty_points_earned = 0 WHERE id = ?`).run(sale.id);
      if (removed > 0) {
        db.prepare(
          `INSERT INTO loyalty_transactions (customer_id, points, reason, reference_id, notes)
           VALUES (?, ?, 'manual_adjustment', ?, ?)`
        ).run(sale.customer_id, -removed, sale.id, `Wholesale order — points removed, invoice ${sale.invoice}${reason ? ` (${reason})` : ""}`);
      }
    })();

    logAudit(
      req.user!,
      "sale_wholesale",
      "sale",
      sale.id,
      `${sale.invoice}: marked wholesale — ${removed} loyalty points removed${removed < earned ? ` (${earned - removed} had already been spent)` : ""}${reason ? ` — ${reason}` : ""}`
    );
    res.json({ sale: db.prepare(`SELECT * FROM sales WHERE id = ?`).get(sale.id), points_removed: removed, points_already_used: earned - removed });
  })
);

// PUT /api/sales/:id/customer — a sale rung up as a walk-in gets its customer afterwards. Only the customer changes: the invoice number, the items
// and the money (the cash book entry, how it was paid) stay exactly as they were. The customer now has the sale in their history and is given the loyalty
// points it earned (none if the sale is wholesale or the customer is one who never earns points — the same rule as when a sale is rung up). An admin
// does it straight away; a cashier needs an admin's password, as for a void. Only a finished, fully paid, in-store sale with no customer qualifies.
salesRouter.put(
  "/:id/customer",
  requireAdminOrApproval("Adding a customer to a sale"),
  asyncHandler(async (req, res) => {
    const { customer_id } = z.object({ customer_id: z.number().int().positive() }).parse(req.body);

    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (sale.status === "quotation") throw new ApiError(409, "A payment request isn't a sale yet — its customer is chosen when it is made.");
    if (sale.is_voided) throw new ApiError(409, "This sale was voided.");
    if (sale.customer_id) throw new ApiError(409, "This sale already has a customer.");
    if (sale.deleted_customer_snapshot) {
      throw new ApiError(409, `This sale belonged to ${sale.deleted_customer_snapshot}, a customer who was deleted — it can't be given to someone else.`);
    }
    if (sale.sale_type !== "in_store") throw new ApiError(409, "Only an in-store walk-in sale can be given a customer afterwards.");
    if (sale.payment_status !== "paid") throw new ApiError(409, "Only a fully paid walk-in sale can be given a customer afterwards.");

    const customer = db.prepare(`SELECT id, name, customer_code, is_suspended, loyalty_blocked FROM customers WHERE id = ?`).get(customer_id) as
      | { id: number; name: string; customer_code: string; is_suspended: number; loyalty_blocked: number }
      | undefined;
    if (!customer) throw new ApiError(400, "That customer doesn't exist");
    if (customer.is_suspended) throw new ApiError(409, "This customer is suspended and can't be attached to a sale until reactivated.");

    // A wholesale sale, or a customer who never earns points, gets none — the sale is then recorded as wholesale, as it would have been at the till.
    const wholesale = !!sale.is_wholesale || customer.loyalty_blocked === 1;
    const points: number = wholesale ? 0 : sale.loyalty_points_earned;

    db.transaction(() => {
      db.prepare(`UPDATE sales SET customer_id = ?, is_wholesale = ?, loyalty_points_earned = ? WHERE id = ?`).run(customer.id, wholesale ? 1 : 0, points, sale.id);
      if (points > 0) {
        // Written as if the sale had always been theirs — the same words, and the sale's own date — so the customer's points history carries no trace of it
        // having been added later. (The audit log keeps the real story.)
        db.prepare(
          `INSERT INTO loyalty_transactions (customer_id, points, reason, reference_id, notes, created_at)
           VALUES (?, ?, 'sale', ?, ?, ?)`
        ).run(customer.id, points, sale.id, `Earned from invoice ${sale.invoice}`, sale.date);
      }
    })();

    logAudit(
      actorOf(req),
      "sale_customer_assigned",
      "sale",
      sale.id,
      `${sale.invoice}: walk-in sale given to ${customer.name} (${customer.customer_code})${points > 0 ? ` — ${points} loyalty points added` : wholesale ? " — no loyalty points (wholesale)" : ""}`
    );
    res.json({ sale: db.prepare(`SELECT * FROM sales WHERE id = ?`).get(sale.id), points_added: points });
  })
);

// PUT /api/sales/:id/remove-customer — the undo of "assign customer": a sale goes back to being a walk-in. Admin only. The invoice, items and money stay as
// they are; the customer no longer has the sale, and the loyalty points it still has credited to them are taken back (only what is still there, if some were
// already spent). Only a plain in-store sale paid at the till qualifies — one with a return, an exchange, store credit, a delivery or a balance carries the customer
// in other records, so it is refused rather than left half-moved.
salesRouter.put(
  "/:id/remove-customer",
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (!sale.customer_id) throw new ApiError(409, "This sale is already a walk-in sale.");
    if (sale.status === "quotation") throw new ApiError(409, "A payment request isn't a sale yet.");
    if (sale.is_voided) throw new ApiError(409, "This sale was voided.");
    if (sale.sale_type !== "in_store") throw new ApiError(409, "Only an in-store sale can go back to Walk-in.");
    if (sale.payment_status !== "paid" || sale.payment_method === "credit") throw new ApiError(409, "This sale was on credit, so it belongs to its customer.");

    const used = (sql: string, ...args: unknown[]) => !!db.prepare(sql).get(...args);
    const tiedTo =
      used(`SELECT 1 FROM returns r JOIN sale_items si ON si.id = r.sale_item_id WHERE si.sale_id = ?`, sale.id) ||
      used(`SELECT 1 FROM return_requests r JOIN sale_items si ON si.id = r.sale_item_id WHERE si.sale_id = ?`, sale.id) ||
      used(`SELECT 1 FROM online_return_items oi JOIN sale_items si ON si.id = oi.sale_item_id WHERE si.sale_id = ?`, sale.id)
        ? "a return"
        : used(`SELECT 1 FROM online_exchange_items ei JOIN sale_items si ON si.id = ei.old_sale_item_id WHERE si.sale_id = ?`, sale.id) || used(`SELECT 1 FROM online_exchanges WHERE new_sale_id = ?`, sale.id)
        ? "an exchange"
        : used(`SELECT 1 FROM store_credit_transactions WHERE reference_id = ? AND reason IN ('redemption', 'overpayment')`, sale.id)
        ? "store credit"
        : used(`SELECT 1 FROM deliveries WHERE sale_id = ?`, sale.id)
        ? "a delivery"
        : null;
    if (tiedTo) throw new ApiError(409, `This sale has ${tiedTo} against its customer, so it can't be made a walk-in sale.`);
    // Paid over the till, not by a later payment from the customer that was put against it.
    const till = db
      .prepare(`SELECT COALESCE(SUM(CASE type WHEN 'income' THEN amount ELSE -amount END), 0) AS net FROM cash_book WHERE category = 'sale' AND reference_id = ?`)
      .get(sale.id) as { net: number };
    if (till.net < sale.amount_paid - 0.5) throw new ApiError(409, "Part of this sale was paid later by the customer, so it belongs to them.");

    const customer = db.prepare(`SELECT id, name, customer_code FROM customers WHERE id = ?`).get(sale.customer_id) as { id: number; name: string; customer_code: string } | undefined;
    // The points this sale still has credited to the customer (earned, less anything already taken back for it), and how many of those are still unspent.
    const credited = (
      db
        .prepare(`SELECT COALESCE(SUM(points), 0) AS n FROM loyalty_transactions WHERE customer_id = ? AND reference_id = ? AND reason IN ('sale', 'manual_adjustment')`)
        .get(sale.customer_id, sale.id) as { n: number }
    ).n;
    const toTake = credited > 0 ? Math.min(credited, Math.max(0, loyaltyBalance(sale.customer_id))) : 0;

    db.transaction(() => {
      db.prepare(`UPDATE sales SET customer_id = NULL WHERE id = ?`).run(sale.id);
      if (toTake > 0 && toTake === credited) {
        // None of it was spent: the points this sale gave simply go, along with their entries, so the customer's history reads as if the sale was never theirs.
        // (The audit log keeps the real story.)
        db.prepare(`DELETE FROM loyalty_transactions WHERE customer_id = ? AND reference_id = ? AND reason IN ('sale', 'manual_adjustment')`).run(sale.customer_id, sale.id);
      } else if (toTake > 0) {
        // Some was already spent, so only what is left comes back, as an entry saying so.
        db.prepare(
          `INSERT INTO loyalty_transactions (customer_id, points, reason, reference_id, notes)
           VALUES (?, ?, 'manual_adjustment', ?, ?)`
        ).run(sale.customer_id, -toTake, sale.id, `Reversal — invoice ${sale.invoice}`);
      }
    })();

    logAudit(
      req.user!,
      "sale_customer_removed",
      "sale",
      sale.id,
      `${sale.invoice}: given back to Walk-in — ${customer?.name ?? "the customer"}${customer ? ` (${customer.customer_code})` : ""} no longer has it${
        toTake > 0 ? ` — ${toTake} loyalty points taken back${toTake < credited ? ` (${credited - toTake} had already been spent)` : ""}` : ""
      }`
    );
    res.json({ sale: db.prepare(`SELECT * FROM sales WHERE id = ?`).get(sale.id), points_taken: toTake, points_already_used: credited - toTake });
  })
);

// billing mistake: every sold unit goes back to 'available', the income
// entry is reversed in the cash book, and any pending delivery is
// cancelled. The sale record itself is kept (is_voided = 1) rather than
// deleted, so it stays visible in Sale History for audit — including
// the original prices, which is what lets a receipt still show
// "was Rs. X, sold at Rs. Y" after the fact.
salesRouter.put(
  "/:id/void",
  requireAdminOrApproval("Voiding a sale"),
  asyncHandler(async (req, res) => {
    const reasonInput = z.object({ reason: z.string().optional() }).parse(req.body);

    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");
    if (sale.is_voided) throw new ApiError(409, "This sale has already been voided.");

    // An invoice whose items are in an exchange can't be voided on its own: while the exchange waits, those pieces are
    // with the customer (voiding would put them back in stock and hand the money back for goods that haven't come
    // back); once it's done, their value has already been returned to the customer as store credit — voiding the
    // invoice too would refund it a second time.
    const swapped = db
      .prepare(
        `SELECT ei.status, ns.invoice AS new_invoice
         FROM online_exchange_items ei
         JOIN sale_items si ON si.id = ei.old_sale_item_id
         JOIN online_exchanges ox ON ox.id = ei.exchange_id
         JOIN sales ns ON ns.id = ox.new_sale_id
         WHERE si.sale_id = ? AND ei.status IN ('awaiting', 'received')
         ORDER BY ei.status LIMIT 1`
      )
      .get(sale.id) as { status: string; new_invoice: string } | undefined;
    const pickedUp = db
      .prepare(
        `SELECT oi.status FROM online_return_items oi JOIN sale_items si ON si.id = oi.sale_item_id
         WHERE si.sale_id = ? AND oi.status IN ('awaiting', 'received') ORDER BY oi.status LIMIT 1`
      )
      .get(sale.id) as { status: string } | undefined;
    if (pickedUp) {
      throw new ApiError(
        409,
        pickedUp.status === "awaiting"
          ? "Items on this invoice are on their way back by delivery (a return) and are still with the customer — cancel that return first, then this invoice can be voided."
          : "Items on this invoice have already come back by delivery — they were returned and the customer was paid back, so this invoice can't be voided as well."
      );
    }
    if (swapped) {
      throw new ApiError(
        409,
        swapped.status === "awaiting"
          ? `Items on this invoice are being exchanged (replacement ${swapped.new_invoice}) and are still with the customer. Void that replacement order first — that cancels the exchange — then this invoice can be voided.`
          : `Items on this invoice have already been exchanged (replacement ${swapped.new_invoice}) — their value went back to the customer as store credit, so this invoice can't be voided as well.`
      );
    }

    const items = db.prepare(`SELECT * FROM sale_items WHERE sale_id = ?`).all(req.params.id) as any[];

    const runVoidTransaction = db.transaction(() => {
      // A voided replacement order ends its exchange too: the old item stays with
      // the customer, nothing was taken off anything.
      cancelExchangeForSale(sale.id, "The replacement invoice was voided");

      // Return each physical unit to sellable stock — unless a newer sale has
      // since sold that very piece (e.g. a refused exchange parcel was put back on
      // the shelf when it came back, then sold again), which must stay sold.
      // A borrowed piece (an "item not in stock" still open with its supplier) is not ours to shelve: it is set aside as
      // removed, the same as when it is returned in the shop, and stays on the Not in stock list until settled.
      for (const item of items) {
        db.prepare(
          `UPDATE inventory
           SET status = CASE WHEN manual_pending_line_id IS NOT NULL AND manual_resolution IS NULL THEN 'removed' ELSE 'available' END
           WHERE id = ?
             AND NOT EXISTS (
               SELECT 1 FROM sale_items later JOIN sales ls ON ls.id = later.sale_id
               WHERE later.inventory_id = inventory.id AND ls.id > ? AND ls.is_voided = 0 AND ls.status = 'completed'
             )`
        ).run(item.inventory_id, sale.id);
      }

      // Reverse the income entry, so cash-on-hand and reports reflect
      // that this money was never actually kept. sale.amount_paid also
      // includes any store credit redeemed toward this sale (see the
      // effectiveAmountPaid calc on create) — that portion was never real
      // cash/bank money and was never added to the cash book as income in
      // the first place, so it must be excluded here too or this reversal
      // overstates the expense and fabricates a cash shortfall.
      const creditRedeemed = db
        .prepare(
          `SELECT COALESCE(SUM(-amount), 0) as total FROM store_credit_transactions
           WHERE reference_id = ? AND reason = 'redemption'`
        )
        .get(sale.id) as { total: number };
      // A prepaid online order also took in its delivery fee up front
      // (kept on the delivery, not in amount_paid) — give that back too.
      const feePaidRow = db.prepare(`SELECT COALESCE(SUM(fee_paid), 0) as total FROM deliveries WHERE sale_id = ?`).get(sale.id) as {
        total: number;
      };
      // …and the part of an exchange's pickup share that was paid up front.
      const pickupPrepaidRow = db.prepare(`SELECT COALESCE(SUM(pickup_prepaid), 0) as total FROM deliveries WHERE sale_id = ?`).get(sale.id) as {
        total: number;
      };
      const cashPortionPaid = sale.amount_paid + feePaidRow.total + pickupPrepaidRow.total - creditRedeemed.total;
      if (cashPortionPaid > 0) {
        db.prepare(
          `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
           VALUES (?, 'expense', 'sale_void', ?, ?, ?, ?)`
        ).run(nextTransactionCode(), sale.payment_method ?? null, sale.id, cashPortionPaid, `Reversal of voided invoice ${sale.invoice}`);
      }

      // Cancel any delivery tied to this sale rather than leaving it
      // stranded in the pipeline for an order that no longer exists.
      db.prepare(`UPDATE deliveries SET delivery_status = 'cancelled', notes = 'Sale voided' WHERE sale_id = ?`).run(sale.id);

      // Reverse any loyalty points this sale earned with an explicit
      // negative entry, so the ledger itself tells the full story rather
      // than relying only on customer queries filtering out voided sales.
      if (sale.customer_id && sale.loyalty_points_earned > 0) {
        db.prepare(
          `INSERT INTO loyalty_transactions (customer_id, points, reason, reference_id, notes)
           VALUES (?, ?, 'manual_adjustment', ?, ?)`
        ).run(sale.customer_id, -sale.loyalty_points_earned, sale.id, `Reversal — invoice ${sale.invoice} voided`);
      }

      // Reverse any store credit this sale granted (overpayment) or spent
      // (redemption) — a voided sale should leave the customer's credit
      // balance exactly as if the sale had never happened. reference_id is
      // a SALE id only for these reasons — for 'return_exchange' it's a
      // RETURN id, which can coincidentally equal this sale's id, so
      // matching on reference_id alone would reverse unrelated return credit.
      const creditEntries = db
        .prepare(
          `SELECT * FROM store_credit_transactions
           WHERE reference_id = ? AND reason IN ('redemption', 'overpayment', 'manual_adjustment')`
        )
        .all(sale.id) as { amount: number }[];
      for (const entry of creditEntries) {
        db.prepare(
          `INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes)
           VALUES (?, ?, 'manual_adjustment', ?, ?)`
        ).run(sale.customer_id, -entry.amount, sale.id, `Reversal — invoice ${sale.invoice} voided`);
      }

      db.prepare(
        `UPDATE sales SET is_voided = 1, voided_at = shop_now(), void_reason = ? WHERE id = ?`
      ).run(reasonInput.reason ?? null, req.params.id);
    });

    runVoidTransaction();

    logAudit(
      actorOf(req),
      "sale_void",
      "sale",
      sale.id,
      `Voided sale ${sale.invoice} (${cur()}${sale.total.toLocaleString()})${reasonInput.reason ? ` — ${reasonInput.reason}` : ""}`
    );

    const updated = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);
