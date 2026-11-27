import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { approveIfNeeded, arrivalApprovalReasons, actorOf, requireAdminOrApproval } from "../lib/approval";
import { logAudit } from "../lib/auditLog";
import { advanceAvailable, eligibleExchangeItems, exchangeById, exchangeItems } from "../lib/exchanges";
import { refundStoreCredit } from "../lib/storeCreditRefund";
import { approveReturnRequest } from "./returns";
import { addPickupCharge } from "./courierReconciliation";
import { oneTimeAccountInput, resolvePayoutAccount } from "../lib/bankDetails";
import { cur } from "../lib/shopSettings";

export const exchangesRouter = Router();

exchangesRouter.use(requireAuth);

// GET /api/exchanges/eligible?customer_id= — the delivered items of that
// customer's online orders that an exchange can start from.
exchangesRouter.get(
  "/eligible",
  asyncHandler(async (req, res) => {
    const customerId = Number(req.query.customer_id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw new ApiError(400, "customer_id is required");
    res.json(eligibleExchangeItems(customerId));
  })
);

// GET /api/exchanges?status=open|closed|all — exchanges by delivery with the replacement order, its customer and whether it has been
// delivered: open = still waiting for the old items to come back, closed = settled (received / not returned) or cancelled. Shown
// next to the returns by delivery as items on their way back to the shop.
exchangesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const status = req.query.status === "closed" ? "closed" : req.query.status === "all" ? "all" : "open";
    const where = status === "open" ? "WHERE ox.status = 'awaiting_pickup'" : status === "closed" ? "WHERE ox.status <> 'awaiting_pickup'" : "";
    const rows = db
      .prepare(
        `SELECT ox.*, ns.invoice AS new_invoice, c.name AS customer_name, d.delivery_status,
                COALESCE(dp.name, d.delivery_partner) AS partner_name
         FROM online_exchanges ox
         JOIN sales ns ON ns.id = ox.new_sale_id
         LEFT JOIN customers c ON c.id = ns.customer_id
         LEFT JOIN deliveries d ON d.sale_id = ns.id
         LEFT JOIN delivery_partners dp ON dp.code = d.delivery_partner
         ${where}
         ORDER BY ox.id DESC`
      )
      .all() as any[];
    res.json(rows.map((r) => ({ ...r, items: exchangeItems(r.id) })));
  })
);

// POST /api/exchanges/:id/advance-credit — give the customer, now, the store credit that the old items will give when they arrive: the part of
// their value that is more than what is still owed on the replacement order (for instance when a replacement item was returned in the
// meantime). It is the shop's call to trust that the items were sent, so it is an admin's (or an admin's password at the till). When the old
// items are received later, this amount is taken off the credit they give, so it is never given twice.
exchangesRouter.post(
  "/:id/advance-credit",
  requireAdminOrApproval("Giving store credit before the old items arrive"),
  asyncHandler(async (req, res) => {
    const exchange = exchangeById(req.params.id) as any;
    if (!exchange) throw new ApiError(404, "Exchange not found");
    if (exchange.status !== "awaiting_pickup") throw new ApiError(409, `This exchange is already ${exchange.status.replace(/_/g, " ")}.`);
    const sale = db.prepare(`SELECT id, invoice, customer_id, is_voided FROM sales WHERE id = ?`).get(exchange.new_sale_id) as any;
    if (!sale || sale.is_voided) throw new ApiError(409, "The replacement invoice was voided.");
    if (!sale.customer_id) throw new ApiError(400, "This sale has no customer to give store credit to.");
    const amount = advanceAvailable(exchange);
    if (amount <= 0.009) {
      throw new ApiError(409, "There's nothing to give yet: what is still owed on the replacement order is at least the value of the old items.");
    }
    db.transaction(() => {
      db.prepare(`INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes) VALUES (?, ?, 'manual_adjustment', NULL, ?)`).run(
        sale.customer_id,
        amount,
        `Advance on exchange ${sale.invoice} — the old items are still with the courier; this is taken off when they arrive`
      );
      db.prepare(`UPDATE online_exchanges SET advance_credit = advance_credit + ? WHERE id = ?`).run(amount, exchange.id);
    })();
    logAudit(
      actorOf(req),
      "store_credit_grant",
      "customer",
      sale.customer_id,
      `${cur()}${amount.toLocaleString()} store credit given in advance on exchange ${sale.invoice} — the old items haven't arrived yet`
    );
    res.json(exchangeById(exchange.id));
  })
);

const receiveInput = z.object({
  // What happened to each old item still waiting: it came back clean, it came back
  // damaged, or it wasn't handed back. Items not listed stay waiting.
  items: z
    .array(z.object({ sale_item_id: z.number().int().positive(), outcome: z.enum(["clean", "damaged", "not_returned"]) }))
    .min(1),
  // When the replacement costs less than the old items that came back, what to do
  // with the difference: leave it as store credit (the default) or pay it out.
  leftover: z
    .object({
      mode: z.enum(["credit", "refund"]),
      method: z.enum(["cash", "bank_transfer"]).optional(),
      // For a bank transfer: a saved account of the customer, or details used for this refund only.
      bank_account_id: z.number().int().positive().optional(),
      one_time_account: oneTimeAccountInput.optional(),
    })
    .optional(),
  note: z.string().optional(),
});

// PUT /api/exchanges/:id/receive — the courier brought old items back with the
// replacement delivery and they've been checked (or some weren't handed back). Each
// item that came back is a normal return of it (store-credit exchange: back on the
// shelf or to damaged, loyalty points reversed, its value granted as credit); that
// credit is put straight onto the replacement order. Whatever is left over after the
// replacement is covered stays as store credit, or is refunded if asked. An item not
// handed back leaves its part owed on the replacement. Once every old item has been
// dealt with, the courier's pickup charge is booked against them.
exchangesRouter.put(
  "/:id/receive",
  asyncHandler(async (req, res) => {
    const data = receiveInput.parse(req.body);
    // Everything came back in good order: anyone at the shop can book it in. A damaged or missing item changes what is owed, and paying
    // the difference out (instead of leaving it as store credit) is money leaving, so those need an admin — or an admin's password at the till.
    approveIfNeeded(
      req,
      res,
      [...arrivalApprovalReasons(data.items.map((o) => o.outcome)), ...(data.leftover?.mode === "refund" ? ["paying out the difference"] : [])],
      "Receiving the old items of an exchange"
    );
    const exchange = exchangeById(req.params.id) as any;
    if (!exchange) throw new ApiError(404, "Exchange not found");
    if (exchange.status !== "awaiting_pickup") throw new ApiError(409, `This exchange is already ${exchange.status.replace(/_/g, " ")}.`);

    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(exchange.new_sale_id) as any;
    if (!sale || sale.is_voided) throw new ApiError(409, "The replacement invoice was voided — there's nothing to apply the items' value to.");
    const delivery = db.prepare(`SELECT * FROM deliveries WHERE sale_id = ?`).get(sale.id) as any;
    if (!delivery || delivery.delivery_status !== "delivered") {
      throw new ApiError(409, "The replacement hasn't been delivered yet — the old items are collected when it is.");
    }

    // Every listed item must be one of this exchange's, still waiting, once.
    const waiting = new Map<number, any>(exchange.items.filter((i: any) => i.status === "awaiting").map((i: any) => [i.old_sale_item_id, i]));
    const seen = new Set<number>();
    for (const o of data.items) {
      if (!waiting.has(o.sale_item_id) || seen.has(o.sale_item_id)) {
        throw new ApiError(409, "One of those items isn't waiting on this exchange.");
      }
      seen.add(o.sale_item_id);
    }
    if (data.leftover?.mode === "refund" && !data.leftover.method) throw new ApiError(400, "Choose cash or bank transfer for the refund.");
    // A bank transfer says where it went (checked up front, so nothing is half-done if it isn't there).
    const leftoverAccount =
      data.leftover?.mode === "refund" && data.leftover.method === "bank_transfer"
        ? resolvePayoutAccount({ owner: "customer", ownerId: sale.customer_id, bank_account_id: data.leftover.bank_account_id, one_time_account: data.leftover.one_time_account })
        : null;

    let leftoverCredit = 0;
    const run = db.transaction(() => {
      for (const o of data.items) {
        const item = waiting.get(o.sale_item_id);
        if (o.outcome === "not_returned") {
          db.prepare(`UPDATE online_exchange_items SET status = 'not_returned' WHERE id = ?`).run(item.id);
          continue;
        }
        const request = db
          .prepare(
            `INSERT INTO return_requests (sale_item_id, quantity, condition, resolution, credit_expiry_days, reason, requested_by, is_admin_override)
             VALUES (?, 1, ?, 'store_credit_exchange', 45, ?, ?, 0)`
          )
          .run(item.old_sale_item_id, o.outcome, `Online exchange — replacement invoice ${sale.invoice}`, actorOf(req).id);
        // An exchange spends the old item's whole value on the replacement straight away, so it keeps giving the full value as credit.
        const approved = approveReturnRequest(request.lastInsertRowid as number, actorOf(req), {
          decision_reason: "Collected by the courier with the replacement delivery",
        }, { keepFullCredit: true }) as any;

        // This item's value is now store credit — its part goes onto the replacement.
        const current = db.prepare(`SELECT amount_paid, total FROM sales WHERE id = ?`).get(sale.id) as { amount_paid: number; total: number };
        const applied = Math.min(item.applied_share, Math.max(0, current.total - current.amount_paid));
        if (applied > 0) {
          db.prepare(
            `INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes)
             VALUES (?, ?, 'redemption', ?, ?)`
          ).run(sale.customer_id, -applied, sale.id, `Applied to invoice ${sale.invoice} — exchange for ${item.old_invoice}`);
          const newPaid = current.amount_paid + applied;
          const status = newPaid >= current.total ? "paid" : newPaid > 0 ? "partial" : "unpaid";
          db.prepare(`UPDATE sales SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(newPaid, status, sale.id);
        }
        leftoverCredit += item.credit_amount - applied;
        db.prepare(`UPDATE online_exchange_items SET status = 'received', item_condition = ?, return_id = ? WHERE id = ?`).run(
          o.outcome,
          approved.return_id ?? null,
          item.id
        );
      }

      // Credit already given in advance (before the old items arrived) is taken off what they give now, so it is never given twice.
      const advance = (db.prepare(`SELECT advance_credit FROM online_exchanges WHERE id = ?`).get(exchange.id) as { advance_credit: number }).advance_credit;
      if (advance > 0.009 && leftoverCredit > 0.009) {
        const offset = Math.round(Math.min(advance, leftoverCredit) * 100) / 100;
        db.prepare(`INSERT INTO store_credit_transactions (customer_id, amount, reason, reference_id, notes) VALUES (?, ?, 'manual_adjustment', NULL, ?)`).run(
          sale.customer_id,
          -offset,
          `Advance already given on exchange ${sale.invoice} — taken off now that the old items have arrived`
        );
        db.prepare(`UPDATE online_exchanges SET advance_credit = advance_credit - ? WHERE id = ?`).run(offset, exchange.id);
        leftoverCredit -= offset;
      }

      // The difference, if the replacement cost less: paid out when asked, else it
      // simply stays as the customer's store credit.
      if (data.leftover?.mode === "refund" && leftoverCredit > 0.009) {
        refundStoreCredit({
          customerId: sale.customer_id,
          amount: leftoverCredit,
          method: data.leftover.method!,
          account: leftoverAccount,
          note: `exchange for ${sale.invoice} — replacement cost less than the old item${exchange.items.length > 1 ? "s" : ""}`,
        });
      }

      // Everything dealt with? Close the exchange and book the courier's charge once.
      const items = exchangeItems(exchange.id);
      if (!items.some((i) => i.status === "awaiting")) {
        const anyReceived = items.some((i) => i.status === "received");
        const first = items.find((i) => i.status === "received");
        db.prepare(
          `UPDATE online_exchanges
           SET status = ?, item_condition = ?, return_id = ?, note = COALESCE(?, note), closed_at = shop_now()
           WHERE id = ?`
        ).run(anyReceived ? "received" : "not_returned", first?.item_condition ?? null, first?.return_id ?? null, data.note ?? null, exchange.id);
        if (!exchange.pickup_booked) {
          // The courier is charged only when it collected the old items; sent back by another service, that service is paid outside
          // the system and the customer's share was already collected with the new order.
          if (!exchange.return_service) addPickupCharge(delivery, exchange.pickup_charge);
          db.prepare(`UPDATE online_exchanges SET pickup_booked = 1 WHERE id = ?`).run(exchange.id);
        }
      }
    });
    run();

    const came = data.items.filter((o) => o.outcome !== "not_returned").length;
    const missing = data.items.length - came;
    logAudit(
      actorOf(req),
      missing === data.items.length ? "exchange_not_returned" : "exchange_received",
      "sale",
      sale.id,
      `${sale.invoice}: ${came} old item${came === 1 ? "" : "s"} collected${missing ? `, ${missing} not handed back` : ""}${
        leftoverCredit > 0.009 ? `; ${cur()}${Math.round(leftoverCredit).toLocaleString()} left over ${data.leftover?.mode === "refund" ? "refunded" : "kept as store credit"}` : ""
      }${data.note ? ` — ${data.note}` : ""}`
    );
    res.json(exchangeById(exchange.id));
  })
);
