import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { nextTransactionCode } from "../lib/codes";
import { requireAuth, requireRole } from "../lib/auth";
import { toPayByPurchase } from "../lib/supplierOwing";
import { cur } from "../lib/shopSettings";

export const supplierPaymentsRouter = Router();

// Financial data — admin only.
supplierPaymentsRouter.use(requireAuth, requireRole("admin"));

const paymentInput = z.object({
  supplier_id: z.number().int().positive(),
  purchase_id: z.number().int().positive().optional(),
  // Pay these bills in one payment (oldest first among them), leaving the supplier's other bills as they are. Takes the place of
  // purchase_id; the payment can't be more than what the bills still need.
  purchase_ids: z.array(z.number().int().positive()).max(100).optional(),
  amount: z.number().positive(),
  method: z.string().optional(),
  // Only meaningful when method is 'bank_transfer' — which of the
  // supplier's on-file accounts the money is actually going to.
  bank_account_id: z.number().int().positive().optional(),
  // Or account details used for THIS payment only — typed in at the till and not saved to the supplier. They only go into the payment's
  // note (the same "— Bank 0123…" text a saved account would give), so the payment still says where the money went.
  one_time_account: z
    .object({
      bank_name: z.string().trim().min(1, "Enter the bank"),
      account_number: z.string().trim().min(1, "Enter the account number"),
      account_name: z.string().trim().optional(),
      branch: z.string().trim().optional(),
    })
    .optional(),
  is_partial: z.boolean().optional(),
  notes: z.string().optional(),
});

// GET /api/supplier-payments — optionally filter by ?supplier_id=,
// ?start=, ?end= (date range), paginated via ?page= and ?pageSize=.
// Default page size is small (5) for the everyday "just the recent
// ones" view; a date range typically comes with a larger page size
// (e.g. 50) from the frontend, since picking a range is already a
// deliberate, bounded query rather than "show me everything ever."
supplierPaymentsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const conditions: string[] = [];
    const params: any[] = [];

    if (req.query.supplier_id) {
      conditions.push("supplier_payments.supplier_id = ?");
      params.push(req.query.supplier_id);
    }
    if (req.query.start) {
      conditions.push("supplier_payments.payment_date >= ?");
      params.push(req.query.start);
    }
    if (req.query.end) {
      conditions.push("supplier_payments.payment_date <= ?");
      params.push(`${req.query.end} 23:59:59`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize ?? "5"), 10) || 5));
    const offset = (page - 1) * pageSize;

    const totalRow = db
      .prepare(`SELECT COUNT(*) as count FROM supplier_payments ${where}`)
      .get(...params) as { count: number };

    const rows = db
      .prepare(
        `SELECT supplier_payments.*, suppliers.name as supplier_name
         FROM supplier_payments
         JOIN suppliers ON suppliers.id = supplier_payments.supplier_id
         ${where}
         ORDER BY supplier_payments.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, pageSize, offset);

    res.json({ rows, total: totalRow.count, page, pageSize });
  })
);

// POST /api/supplier-payments — record a standalone payment
supplierPaymentsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const data = paymentInput.parse(req.body);

    const supplier = db.prepare(`SELECT id FROM suppliers WHERE id = ?`).get(data.supplier_id);
    if (!supplier) throw new ApiError(400, "Referenced supplier does not exist");

    let accountNote = "";
    if (data.method === "bank_transfer") {
      if (data.one_time_account && !data.bank_account_id) {
        accountNote = ` — ${data.one_time_account.bank_name} ${data.one_time_account.account_number}`;
      } else {
        if (!data.bank_account_id) {
          throw new ApiError(400, "Pick the account to send it to.");
        }
        const account = db
          .prepare(`SELECT * FROM supplier_bank_accounts WHERE id = ? AND supplier_id = ?`)
          .get(data.bank_account_id, data.supplier_id) as any;
        if (!account) throw new ApiError(400, "That bank account isn't on file for this supplier");
        accountNote = ` — ${account.bank_name} ${account.account_number}`;
      }
    }

    // A payment aimed at several bills is split between them, oldest first, each taking what it still needs — the same figure the
    // payment dialog shows ("still to pay"). Anything over what they need is refused rather than left floating.
    const chosen = [...new Set(data.purchase_ids ?? [])];
    if (chosen.length > 0) {
      const toPay = toPayByPurchase(data.supplier_id);
      const bills = db
        .prepare(
          `SELECT id, purchase_code, purchase_date, total_cost, amount_paid FROM purchases
           WHERE supplier_id = ? AND id IN (${chosen.map(() => "?").join(",")})
           ORDER BY purchase_date, id`
        )
        .all(data.supplier_id, ...chosen) as { id: number; purchase_code: string; purchase_date: string; total_cost: number; amount_paid: number }[];
      if (bills.length !== chosen.length) throw new ApiError(400, "One of those bills isn't this supplier's");
      const settled = bills.find((b) => (toPay.get(b.id) ?? 0) <= 0.009);
      if (settled) throw new ApiError(409, `${settled.purchase_code} has nothing left to pay — close this and choose again.`);

      let remaining = data.amount;
      const slices: { bill: (typeof bills)[number]; amount: number; partial: boolean }[] = [];
      for (const b of bills) {
        if (remaining <= 0.009) break;
        const owed = toPay.get(b.id) ?? 0;
        const amount = Math.min(owed, remaining);
        slices.push({ bill: b, amount, partial: amount + 0.009 < Math.max(0, b.total_cost - b.amount_paid) });
        remaining -= amount;
      }
      if (remaining > 0.009) {
        const needed = Math.round((data.amount - remaining) * 100) / 100;
        throw new ApiError(409, `That's ${cur()}${Math.round(remaining).toLocaleString()} more than the ${cur()}${needed.toLocaleString()} still to pay on the bills you picked.`);
      }

      const id = db.transaction(() => {
        const created: number[] = [];
        for (const sl of slices) {
          const r = db
            .prepare(
              `INSERT INTO supplier_payments (supplier_id, purchase_id, amount, method, is_partial, notes)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(data.supplier_id, sl.bill.id, sl.amount, data.method ?? null, sl.partial ? 1 : 0, `${data.notes ?? ""}${accountNote}`.trim() || null);
          created.push(Number(r.lastInsertRowid));

          const totalPaid = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total FROM supplier_payments WHERE purchase_id = ?`).get(sl.bill.id) as { total: number };
          const status = totalPaid.total >= sl.bill.total_cost && sl.bill.total_cost > 0 ? "paid" : totalPaid.total > 0 ? "partial" : "unpaid";
          db.prepare(`UPDATE purchases SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(totalPaid.total, status, sl.bill.id);
        }
        // One cash-book line for the money that actually left — it is one transfer or one handful of cash, whatever bills it covered.
        db.prepare(
          `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
           VALUES (?, 'expense', 'supplier_payment', ?, ?, ?, ?)`
        ).run(
          nextTransactionCode(),
          data.method ?? null,
          created[0],
          data.amount,
          `${data.notes ?? "Supplier payment"} — ${slices.map((x) => x.bill.purchase_code).join(", ")}${accountNote}`
        );
        return created;
      })();

      const first = db.prepare(`SELECT * FROM supplier_payments WHERE id = ?`).get(id[0]);
      res.status(201).json({ ...(first as object), payments: id.length });
      return;
    }

    const runTransaction = db.transaction(() => {
      const result = db
        .prepare(
          `INSERT INTO supplier_payments (supplier_id, purchase_id, amount, method, is_partial, notes)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          data.supplier_id,
          data.purchase_id ?? null,
          data.amount,
          data.method ?? null,
          data.is_partial ? 1 : 0,
          `${data.notes ?? ""}${accountNote}`.trim() || null
        );

      db.prepare(
        `INSERT INTO cash_book (transaction_code, type, category, payment_method, reference_id, amount, notes)
         VALUES (?, 'expense', 'supplier_payment', ?, ?, ?, ?)`
      ).run(nextTransactionCode(), data.method ?? null, result.lastInsertRowid, data.amount, `${data.notes ?? "Supplier payment"}${accountNote}`);

      // If tied to a specific purchase, keep that purchase's payment_status current.
      if (data.purchase_id) {
        const purchase = db
          .prepare(`SELECT * FROM purchases WHERE id = ?`)
          .get(data.purchase_id) as any;
        if (purchase) {
          const totalPaid = db
            .prepare(`SELECT COALESCE(SUM(amount), 0) as total FROM supplier_payments WHERE purchase_id = ?`)
            .get(data.purchase_id) as { total: number };

          let status: "paid" | "partial" | "unpaid" = "unpaid";
          if (totalPaid.total >= purchase.total_cost && purchase.total_cost > 0) status = "paid";
          else if (totalPaid.total > 0) status = "partial";

          db.prepare(`UPDATE purchases SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(
            totalPaid.total,
            status,
            data.purchase_id
          );
        }
      }

      return result.lastInsertRowid;
    });

    const id = runTransaction();
    const created = db.prepare(`SELECT * FROM supplier_payments WHERE id = ?`).get(id);
    res.status(201).json(created);
  })
);

// GET /api/supplier-payments/summary — the "Supplier Summary" report,
// computed live rather than stored (purchases total vs payments total
// vs available credit per supplier). Credit comes from damaged-goods
// returns the supplier agreed to cover as a future discount rather than
// an immediate cash refund — it reduces what's actually still owed, the
// same as a payment would.
supplierPaymentsRouter.get(
  "/summary",
  asyncHandler(async (_req, res) => {
    const rows = db
      .prepare(
        `SELECT
           suppliers.id, suppliers.supplier_code, suppliers.name,
           COALESCE((SELECT SUM(total_cost) FROM purchases WHERE supplier_id = suppliers.id), 0) as total_purchased,
           COALESCE((SELECT SUM(amount_paid) FROM purchases WHERE supplier_id = suppliers.id), 0) as total_paid,
           COALESCE((SELECT SUM(amount) FROM supplier_credit_transactions WHERE supplier_id = suppliers.id), 0) as credit_balance,
           COALESCE((SELECT SUM(total_cost) FROM purchases WHERE supplier_id = suppliers.id), 0) -
           COALESCE((SELECT SUM(amount_paid) FROM purchases WHERE supplier_id = suppliers.id), 0) -
           COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = suppliers.id AND purchase_id IS NULL), 0) -
           COALESCE((SELECT SUM(amount) FROM supplier_credit_transactions WHERE supplier_id = suppliers.id), 0) as balance_owed
         FROM suppliers
         ORDER BY suppliers.name ASC`
      )
      .all();
    res.json(rows);
  })
);

// GET /api/supplier-payments/ledger/:supplierId — a single supplier's
// full running ledger: every purchase (increases what's owed), every
// payment (reduces it), and every credit from a return (also reduces
// it) — merged into one chronological timeline with a running balance
// computed as we go, so it reads like a real statement: "owed 8750, paid
// 5000 -> 3750 owed, credited 3000 -> 750 owed."
supplierPaymentsRouter.get(
  "/ledger/:supplierId",
  asyncHandler(async (req, res) => {
    const supplier = db.prepare(`SELECT * FROM suppliers WHERE id = ?`).get(req.params.supplierId);
    if (!supplier) throw new ApiError(404, "Supplier not found");

    const purchases = db
      .prepare(`SELECT id, purchase_code, purchase_date, total_cost, amount_paid FROM purchases WHERE supplier_id = ? ORDER BY purchase_date`)
      .all(req.params.supplierId) as any[];
    // For each purchase, how much of its amount_paid is ALREADY
    // reflected in a separate supplier_payments row tied to it — since
    // amount_paid is kept as a running SUM of exactly those rows
    // whenever a payment is linked to a purchase (see the payment
    // recording endpoint above). Only the REMAINDER — money that was
    // set directly on the purchase with no linked payment row at all,
    // e.g. opening stock's amount_paid = total_cost at import — should
    // be netted into the purchase's own ledger entry. Otherwise a
    // linked payment would be counted twice: once folded into the
    // purchase, and again as its own line further down.
    const linkedPaymentTotals = db
      .prepare(
        `SELECT purchase_id, COALESCE(SUM(amount), 0) as total FROM supplier_payments
         WHERE purchase_id IN (SELECT id FROM purchases WHERE supplier_id = ?)
         GROUP BY purchase_id`
      )
      .all(req.params.supplierId) as { purchase_id: number; total: number }[];
    const linkedPaymentByPurchase = new Map(linkedPaymentTotals.map((row) => [row.purchase_id, row.total]));
    // notes carries the account a bank transfer went to ("— HNB 081020323065"); transaction_code is the cash book's ID for the money that
    // left (none for older payments made before every payment had one).
    const payments = db
      .prepare(
        `SELECT id, payment_date, amount, method, purchase_id, notes,
                (SELECT transaction_code FROM cash_book WHERE category = 'supplier_payment' AND reference_id = supplier_payments.id ORDER BY id LIMIT 1) AS transaction_code
         FROM supplier_payments WHERE supplier_id = ? ORDER BY payment_date`
      )
      .all(req.params.supplierId) as any[];

    // For each cheque payment, trace it back to the real cheque — either
    // the shop's own (cheques_issued, written directly to this supplier)
    // or a customer's cheque the shop later handed over instead of
    // depositing (cheque_transfers -> cheque_receipts -> customers).
    // Both FKs already exist for this; nothing needed a schema change.
    function findChequeForPayment(supplierPaymentId: number) {
      const issued = db
        .prepare(
          `SELECT cheque_number, bank_name, amount, cheque_date, date_issued, status, branch, is_crossed, payee_name,
                  CASE status WHEN 'cleared' THEN cleared_at WHEN 'bounced' THEN bounced_at END AS settled_at
           FROM cheques_issued WHERE supplier_payment_id = ?`
        )
        .get(supplierPaymentId) as
        | {
            cheque_number: string;
            bank_name: string;
            amount: number;
            cheque_date: string;
            date_issued: string;
            status: string;
            branch: string | null;
            is_crossed: number;
            payee_name: string | null;
            settled_at: string | null;
          }
        | undefined;
      if (issued) return { source: "issued" as const, ...issued };

      const transferred = db
        .prepare(
          `SELECT cheque_receipts.cheque_number, cheque_receipts.bank_name, cheque_receipts.amount,
                  cheque_receipts.cheque_date, cheque_receipts.status, cheque_receipts.date_received,
                  cheque_receipts.branch, cheque_receipts.is_crossed, cheque_receipts.payee_name, cheque_receipts.account_holder_name,
                  CASE cheque_receipts.status WHEN 'cleared' THEN cheque_receipts.cleared_at WHEN 'bounced' THEN cheque_receipts.bounced_at END AS settled_at,
                  customers.name as from_customer_name, customers.customer_code as from_customer_code,
                  cheque_transfers.date_given as transfer_date
           FROM cheque_transfers
           JOIN cheque_receipts ON cheque_receipts.id = cheque_transfers.cheque_receipt_id
           JOIN customers ON customers.id = cheque_receipts.customer_id
           WHERE cheque_transfers.supplier_payment_id = ?`
        )
        .get(supplierPaymentId) as
        | {
            cheque_number: string;
            bank_name: string;
            amount: number;
            cheque_date: string;
            status: string;
            date_received: string;
            branch: string | null;
            is_crossed: number;
            payee_name: string | null;
            account_holder_name: string | null;
            settled_at: string | null;
            from_customer_name: string;
            from_customer_code: string;
            transfer_date: string;
          }
        | undefined;
      if (transferred) return { source: "transferred" as const, ...transferred };

      return null;
    }
    const credits = db
      .prepare(
        `SELECT id, created_at, amount, reason, notes FROM supplier_credit_transactions WHERE supplier_id = ? ORDER BY created_at`
      )
      .all(req.params.supplierId) as any[];
    // Shown purely as a record of what happened — never double-counted
    // toward the balance, since a cash_refund never touches what's
    // owed (it's a straight cash-in-hand transaction, recorded only in
    // the cash book) and a supplier_credit resolution is already
    // reflected above via its own supplier_credit_transactions row.
    const returns = db
      .prepare(
        `SELECT id, created_at, total_amount, resolution, reason FROM purchase_returns WHERE supplier_id = ? ORDER BY created_at`
      )
      .all(req.params.supplierId) as any[];

    // Merge all three into one timeline, each entry tagged with its type
    // and the amount's effect on balance (+owed for a purchase, -owed
    // for a payment; a credit's effect is its own signed amount, since
    // a grant reduces what's owed and a spend-down against a purchase
    // increases it back — mirroring the exact real balance formula used
    // everywhere else (purchases - payments - credit_transactions), so
    // this ledger's running balance always reconciles with it.
    type ChequeInfo = {
      source: "issued" | "transferred";
      cheque_number: string;
      bank_name: string;
      amount: number;
      cheque_date: string;
      // When we gave an issued cheque to the supplier (not the date written on it).
      date_issued?: string;
      status: string;
      date_received?: string;
      from_customer_name?: string;
      from_customer_code?: string;
      transfer_date?: string;
      branch: string | null;
      is_crossed: number;
      payee_name: string | null;
      // Whose bank account a customer's cheque is drawn on (null = the customer's own name).
      account_holder_name?: string | null;
      // When the bank cleared or bounced it (null while it is still pending).
      settled_at: string | null;
    };
    type LedgerEntry = {
      date: string;
      type: "purchase" | "payment" | "credit" | "return";
      label: string;
      amount: number;
      effect: number;
      id?: number;
      cheque?: ChequeInfo;
      // So the statement can link a purchase's code to what was bought, and a payment's transaction ID to its details.
      purchase_id?: number;
      purchase_code?: string;
      transaction_code?: string;
    };
    const entries: LedgerEntry[] = [
      ...purchases.map((p) => {
        // Only the portion of amount_paid NOT already covered by a
        // linked supplier_payments row belongs on the purchase's own
        // line — that linked portion gets its own entry further down
        // (in the payments list) and must not be counted here too.
        const linkedAlready = linkedPaymentByPurchase.get(p.id) ?? 0;
        const unlinkedPaid = Math.max(0, (p.amount_paid || 0) - linkedAlready);
        const netOwed = p.total_cost - unlinkedPaid;
        const wasPrepaid = unlinkedPaid > 0;
        return {
          date: p.purchase_date,
          type: "purchase" as const,
          label: `Purchase ${p.purchase_code}${
            wasPrepaid ? (netOwed <= 0 ? " (paid in full at purchase)" : ` (${cur()}${unlinkedPaid.toLocaleString()} paid at purchase)`) : ""
          }`,
          amount: Math.abs(netOwed),
          effect: netOwed,
          purchase_id: p.id,
          purchase_code: p.purchase_code,
        };
      }),
      ...payments.map((p) => {
        const cheque = p.method === "cheque" ? findChequeForPayment(p.id) : null;
        return {
          date: p.payment_date,
          type: "payment" as const,
          // "Payment (bank transfer) — HNB 081020323065 · TXN-0119": how it was paid, which account it went to, and its transaction ID.
          label: `Payment${p.method ? ` (${String(p.method).replace(/_/g, " ")})` : ""}${cheque ? ` — #${cheque.cheque_number}` : ""}${
            p.method === "bank_transfer" && p.notes ? ` — ${String(p.notes).replace(/^\s*—\s*/, "")}` : ""
          }${p.transaction_code ? ` · ${p.transaction_code}` : ""}`,
          amount: p.amount,
          effect: -p.amount,
          id: p.id,
          cheque: cheque ?? undefined,
          transaction_code: p.transaction_code ?? undefined,
        };
      }),
      ...credits.map((c) => ({
        date: c.created_at,
        type: "credit" as const,
        label:
          c.amount > 0
            ? c.notes || "Credit from return"
            : `Credit applied${c.notes ? ` — ${c.notes}` : ""}`,
        amount: Math.abs(c.amount),
        effect: -c.amount,
      })),
      ...returns.map((r) => ({
        date: r.created_at,
        type: "return" as const,
        label: `Return (${r.resolution === "cash_refund" ? "cash refund" : "credited"})${r.reason ? ` — ${r.reason}` : ""}`,
        amount: r.total_amount,
        // Zero effect — never double-counted. A cash_refund is settled
        // straight to the cash book, outside the supplier balance
        // entirely; a supplier_credit resolution already appears as
        // its own "credit" entry above.
        effect: 0,
      })),
    ].sort((a, b) => a.date.localeCompare(b.date));

    let runningBalance = 0;
    const withBalance = entries.map((entry) => {
      runningBalance += entry.effect;
      return { ...entry, running_balance: runningBalance };
    });

    res.json({ supplier, entries: withBalance, final_balance: runningBalance });
  })
);
