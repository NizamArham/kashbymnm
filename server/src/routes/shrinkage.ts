import { Router } from "express";
import { db } from "../db/connection";
import { asyncHandler } from "../lib/errors";
import { requireAuth, requireRole } from "../lib/auth";
import { SHRINK_REASONS } from "../lib/shrinkage";
import { LineRow, lineRemaining } from "../lib/stockRecounts";

export const shrinkageRouter = Router();
// Costs and losses are the owner's business.
shrinkageRouter.use(requireAuth, requireRole("admin"));

const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const COUNTED = `('matched', 'needs_review', 'looking', 'resolved')`;

interface Unit {
  id: number;
  sku: string;
  size: string;
  color: string;
  reason: string;
  note: string | null;
  removed_at: string | null;
  product_id: number;
  product_title: string;
  category: string | null;
  cost: number;
}

const add = (m: Map<string, { pieces: number; value: number }>, key: string, cost: number) => {
  const cur = m.get(key) ?? { pieces: 0, value: 0 };
  cur.pieces += 1;
  cur.value += cost;
  m.set(key, cur);
};

// GET /api/shrinkage?from=YYYY-MM-DD&to=YYYY-MM-DD — what left the shelf without a sale, by reason, product and category, over a period
// (all time when no dates are given), with the last six months as a trend, the pieces still being looked for, and how much of the stock
// has been counted on the shelf. Costs are at what each piece cost.
shrinkageRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const from = isDay(req.query.from) ? req.query.from : null;
    const to = isDay(req.query.to) ? req.query.to : null;

    const base = `FROM inventory i JOIN products p ON p.id = i.product_id
                  WHERE i.status IN ('damaged', 'lost', 'stolen', 'gifted', 'removed')
                    AND i.removal_reason IN (${SHRINK_REASONS.map(() => "?").join(", ")})`;
    const cols = `i.id, i.sku, COALESCE(i.size, '') AS size, COALESCE(i.color, '') AS color, i.removal_reason AS reason, i.removal_note AS note,
                  i.removed_at, p.id AS product_id, p.product_title, p.category, COALESCE(i.cost_price, p.cost_price, 0) AS cost`;
    const range = [from ? `AND date(i.removed_at) >= ?` : "", to ? `AND date(i.removed_at) <= ?` : ""].join(" ");
    const units = db
      .prepare(`SELECT ${cols} ${base} ${range} ORDER BY i.removed_at IS NULL, i.removed_at DESC, i.id DESC`)
      .all(...SHRINK_REASONS, ...(from ? [from] : []), ...(to ? [to] : [])) as Unit[];

    const byReason = new Map<string, { pieces: number; value: number }>();
    const byProduct = new Map<number, { title: string; pieces: number; value: number; reasons: Record<string, number> }>();
    const byCategory = new Map<string, { pieces: number; value: number }>();
    let value = 0;
    let undated = 0;
    for (const u of units) {
      value += u.cost;
      add(byReason, u.reason, u.cost);
      add(byCategory, u.category ?? "No category", u.cost);
      const p = byProduct.get(u.product_id) ?? { title: u.product_title, pieces: 0, value: 0, reasons: {} };
      p.pieces += 1;
      p.value += u.cost;
      p.reasons[u.reason] = (p.reasons[u.reason] ?? 0) + 1;
      byProduct.set(u.product_id, p);
      if (!u.removed_at) undated += 1;
    }

    // The last six months (this one included), whatever period is picked above.
    const months = db
      .prepare(
        `WITH RECURSIVE m(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM m WHERE n < 5)
         SELECT strftime('%Y-%m', date('now', '+330 minutes', 'start of month', '-' || (5 - n) || ' months')) AS month FROM m`
      )
      .all() as { month: string }[];
    const monthRows = db
      .prepare(
        `SELECT substr(i.removed_at, 1, 7) AS month, COUNT(*) AS pieces, SUM(COALESCE(i.cost_price, p.cost_price, 0)) AS value ${base} AND i.removed_at IS NOT NULL
         GROUP BY 1`
      )
      .all(...SHRINK_REASONS) as { month: string; pieces: number; value: number }[];
    const by_month = months.map(({ month }) => ({ month, pieces: monthRows.find((r) => r.month === month)?.pieces ?? 0, value: monthRows.find((r) => r.month === month)?.value ?? 0 }));

    // Pieces still being looked for (as of now): not gone yet, but not on the shelf either.
    const lookingLines = db
      .prepare(
        `SELECT l.*, r.week_start, r.counted_at, r.product_id, p.product_title,
                COALESCE((SELECT AVG(COALESCE(i.cost_price, p.cost_price, 0)) FROM inventory i
                          WHERE i.product_id = r.product_id AND COALESCE(i.size, '') = l.size AND COALESCE(i.color, '') = l.color AND i.status = 'available'),
                         p.cost_price, 0) AS unit_cost
         FROM stock_recount_lines l JOIN stock_recounts r ON r.id = l.recount_id JOIN products p ON p.id = r.product_id
         WHERE l.resolution = 'looking' ORDER BY r.week_start`
      )
      .all() as (LineRow & { week_start: string; counted_at: string | null; product_title: string; unit_cost: number })[];
    const lookingItems = lookingLines
      .map((l) => ({ product_title: l.product_title, size: l.size, color: l.color, remaining: lineRemaining(l), since: l.counted_at ?? l.week_start, value: lineRemaining(l) * l.unit_cost }))
      .filter((l) => l.remaining > 0);

    // How much of the stock has been counted on the shelf.
    const recountRange = [from ? `AND week_start >= ?` : "", to ? `AND week_start <= ?` : ""].join(" ");
    const statuses = db
      .prepare(`SELECT status, COUNT(*) AS n FROM stock_recounts WHERE 1 = 1 ${recountRange} GROUP BY status`)
      .all(...(from ? [from] : []), ...(to ? [to] : [])) as { status: string; n: number }[];
    const n = (...names: string[]) => statuses.filter((s) => names.includes(s.status)).reduce((t, s) => t + s.n, 0);
    const everCounted = (db.prepare(`SELECT COUNT(DISTINCT product_id) AS n FROM stock_recounts WHERE status IN ${COUNTED}`).get() as { n: number }).n;
    const inStock = (db.prepare(`SELECT COUNT(DISTINCT product_id) AS n FROM inventory WHERE status = 'available'`).get() as { n: number }).n;

    res.json({
      period: { from, to },
      totals: { pieces: units.length, value, undated },
      by_reason: SHRINK_REASONS.map((r) => ({ reason: r, ...(byReason.get(r) ?? { pieces: 0, value: 0 }) })).filter((r) => r.pieces > 0),
      by_product: [...byProduct.entries()]
        .map(([product_id, p]) => ({ product_id, ...p }))
        .sort((a, b) => b.pieces - a.pieces || b.value - a.value),
      by_category: [...byCategory.entries()].map(([category, c]) => ({ category, ...c })).sort((a, b) => b.pieces - a.pieces || b.value - a.value),
      by_month,
      looking: { pieces: lookingItems.reduce((s, l) => s + l.remaining, 0), value: lookingItems.reduce((s, l) => s + l.value, 0), items: lookingItems },
      coverage: {
        recounts_done: n("matched", "needs_review", "looking", "resolved"),
        matched: n("matched"),
        with_difference: n("needs_review", "looking", "resolved"),
        not_done: n("skipped", "missed"),
        products_counted_ever: everCounted,
        products_in_stock: inStock,
      },
      units_total: units.length,
      units: units.slice(0, 300).map((u) => ({
        id: u.id,
        sku: u.sku,
        removed_at: u.removed_at,
        product_title: u.product_title,
        size: u.size,
        color: u.color,
        reason: u.reason,
        note: u.note,
        value: u.cost,
        from_recount: !!u.note?.startsWith("Weekly recount"),
      })),
    });
  })
);
