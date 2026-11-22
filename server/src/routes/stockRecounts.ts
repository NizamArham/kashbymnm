import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { requireAdminOrApproval } from "../lib/approval";
import { logAudit } from "../lib/auditLog";
import { HELD_SQL } from "../lib/stockHolds";
import {
  comboKey,
  ensureCurrentRecount,
  expectedByCombo,
  LineRow,
  lineDifference,
  lineRemaining,
  lookingFor,
  lookingForCombo,
  markFound,
  recountCandidates,
  RecountRow,
  settleRecount,
  thisWeekStart,
} from "../lib/stockRecounts";

export const stockRecountsRouter = Router();
stockRecountsRouter.use(requireAuth);

const COUNTED = `('matched', 'needs_review', 'looking', 'resolved')`;

function getRow(id: unknown): RecountRow {
  const row = db.prepare(`SELECT * FROM stock_recounts WHERE id = ?`).get(Number(id)) as RecountRow | undefined;
  if (!row) throw new ApiError(404, "Recount not found");
  return row;
}

// Counting, skipping and changing the product belong to this week only; an earlier week is closed. (Deciding what happened to a
// difference, and finding a missing piece, can happen any time.)
function requireThisWeek(row: RecountRow) {
  if (row.week_start !== thisWeekStart()) throw new ApiError(409, "That week has passed — it can't be changed now.");
}

const productTitle = (id: number) => (db.prepare(`SELECT product_title FROM products WHERE id = ?`).get(id) as { product_title: string }).product_title;
const labelOf = (size: string, color: string) => [color, size].filter(Boolean).join(" ") || "—";

// One recount with everything the page shows. While it is still open the system's numbers are NOT sent (only which sizes and colours
// to count, and what is already being looked for), so the count is a count and not a confirmation.
function detail(row: RecountRow, isAdmin: boolean) {
  if (row.status === "open") {
    // The count starts when the grid is first opened (again after 6 hours): a sale made after this can explain an "extra" piece.
    db.prepare(
      `UPDATE stock_recounts SET count_started_at = datetime('now', '+330 minutes')
       WHERE id = ? AND (count_started_at IS NULL OR count_started_at < datetime('now', '+330 minutes', '-6 hours'))`
    ).run(row.id);
  }
  const product = db
    .prepare(`SELECT id, product_title, brand, category, product_type, image_path FROM products WHERE id = ?`)
    .get(row.product_id);
  const lines = (
    db
      .prepare(`SELECT * FROM stock_recount_lines WHERE recount_id = ? ORDER BY color, size`)
      .all(row.id) as LineRow[]
  ).map((l) => ({
    id: l.id,
    size: l.size,
    color: l.color,
    expected: l.expected,
    counted: l.counted,
    known_missing: l.known_missing,
    difference: lineDifference(l),
    resolution: l.resolution,
    resolved_reason: l.resolved_reason,
    resolved_note: l.resolved_note,
    written_off: l.written_off,
    found: l.found,
    remaining: lineRemaining(l),
    ...(isAdmin ? { written_off_value: l.written_off_value } : {}),
  }));
  const combos =
    row.status === "open"
      ? db.prepare(`SELECT COALESCE(size, '') AS size, COALESCE(color, '') AS color FROM inventory WHERE product_id = ? GROUP BY 1, 2`).all(row.product_id)
      : [];
  // Pieces of this product already on the "still looking" list, to keep in mind while counting.
  const available = row.status === "open" ? expectedByCombo(row.product_id) : new Map<string, number>();
  const looking_for =
    row.status === "open"
      ? lookingFor(row.product_id, row.id)
          .map((x) => ({
            size: x.line.size,
            color: x.line.color,
            // a piece the system has since sold or taken out is not something to look for any more
            remaining: Math.min(lineRemaining(x.line), available.get(comboKey(x.line.size, x.line.color)) ?? 0),
            since: x.counted_at,
          }))
          .filter((x) => x.remaining > 0)
      : [];
  const last = db
    .prepare(`SELECT week_start, status FROM stock_recounts WHERE product_id = ? AND id <> ? AND status IN ${COUNTED} ORDER BY week_start DESC LIMIT 1`)
    .get(row.product_id, row.id);
  const totals = lines.reduce(
    (t, l) => ({
      expected: t.expected + l.expected,
      counted: t.counted + l.counted,
      short: t.short + Math.max(0, -l.difference),
      extra: t.extra + Math.max(0, l.difference),
      looking: t.looking + l.remaining,
      known_missing: t.known_missing + l.known_missing,
    }),
    { expected: 0, counted: 0, short: 0, extra: 0, looking: 0, known_missing: 0 }
  );
  const { passed: _passed, count_started_at: _started, ...rest } = row;
  return { ...rest, product, combos, looking_for, lines, totals, last: last ?? null, is_current: row.week_start === thisWeekStart() };
}

// GET /api/stock-recounts/summary — for the dashboard: this week's recount (picked on first ask), recounts waiting for a decision, and
// how many pieces are still being looked for.
stockRecountsRouter.get(
  "/summary",
  asyncHandler(async (_req, res) => {
    const current = ensureCurrentRecount();
    const open_cases = (db.prepare(`SELECT COUNT(*) AS n FROM stock_recounts WHERE status = 'needs_review'`).get() as { n: number }).n;
    const lookingLines = db.prepare(`SELECT * FROM stock_recount_lines WHERE resolution = 'looking'`).all() as LineRow[];
    const last = db.prepare(`SELECT MAX(week_start) AS d FROM stock_recounts WHERE status IN ${COUNTED}`).get() as { d: string | null };
    res.json({
      current: current ? { id: current.id, week_start: current.week_start, status: current.status, product_title: productTitle(current.product_id) } : null,
      open_cases,
      looking: lookingLines.reduce((s, l) => s + lineRemaining(l), 0),
      last_done: last.d,
    });
  })
);

// GET /api/stock-recounts/current — this week's recount in full.
stockRecountsRouter.get(
  "/current",
  asyncHandler(async (req, res) => {
    const row = ensureCurrentRecount();
    res.json(row ? detail(row, req.user!.role === "admin") : null);
  })
);

// GET /api/stock-recounts/missing — every piece still being looked for, oldest first.
stockRecountsRouter.get(
  "/missing",
  asyncHandler(async (_req, res) => {
    const rows = db
      .prepare(
        `SELECT l.*, r.week_start, r.counted_at, r.product_id, p.product_title
         FROM stock_recount_lines l
         JOIN stock_recounts r ON r.id = l.recount_id
         JOIN products p ON p.id = r.product_id
         WHERE l.resolution = 'looking'
         ORDER BY r.week_start, l.id`
      )
      .all() as (LineRow & { week_start: string; counted_at: string | null; product_id: number; product_title: string })[];
    const availableOf = (productId: number, size: string, color: string) =>
      (db
        .prepare(`SELECT COUNT(*) AS n FROM inventory WHERE product_id = ? AND COALESCE(size, '') = ? AND COALESCE(color, '') = ? AND status = 'available'`)
        .get(productId, size, color) as { n: number }).n;
    res.json(
      rows
        .map((l) => ({
          line_id: l.id,
          recount_id: l.recount_id,
          product_id: l.product_id,
          product_title: l.product_title,
          size: l.size,
          color: l.color,
          remaining: lineRemaining(l),
          found: l.found,
          since: l.counted_at ?? l.week_start,
          // how many of that size/colour the system has now: fewer than "remaining" means the rest was sold or taken out since
          available: availableOf(l.product_id, l.size, l.color),
        }))
        .filter((l) => l.remaining > 0)
    );
  })
);

// GET /api/stock-recounts/products — products that have stock, best to recount first (to pick a different one by hand).
stockRecountsRouter.get(
  "/products",
  asyncHandler(async (_req, res) => {
    res.json(recountCandidates().map((c) => ({ id: c.product_id, title: c.title, pieces: c.pieces, last_done: c.last_done })));
  })
);

// GET /api/stock-recounts — the history, newest first.
stockRecountsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const isAdmin = req.user!.role === "admin";
    const rows = db
      .prepare(
        `SELECT r.id, r.week_start, r.status, r.counted_at, r.skip_reason, r.attempts, p.product_title,
                COALESCE(l.expected, 0) AS expected, COALESCE(l.counted, 0) AS counted,
                COALESCE(l.short, 0) AS short, COALESCE(l.extra, 0) AS extra,
                COALESCE(l.written_off, 0) AS written_off, COALESCE(l.written_off_value, 0) AS written_off_value,
                COALESCE(l.found, 0) AS found, COALESCE(l.looking, 0) AS looking
         FROM stock_recounts r
         JOIN products p ON p.id = r.product_id
         LEFT JOIN (
           SELECT recount_id, SUM(expected) AS expected, SUM(counted) AS counted,
                  SUM(CASE WHEN counted - expected + known_missing < 0 THEN expected - known_missing - counted ELSE 0 END) AS short,
                  SUM(CASE WHEN counted - expected + known_missing > 0 THEN counted - expected + known_missing ELSE 0 END) AS extra,
                  SUM(written_off) AS written_off, SUM(written_off_value) AS written_off_value, SUM(found) AS found,
                  SUM(CASE WHEN resolution = 'looking' THEN MAX(0, expected - known_missing - counted - found - written_off) ELSE 0 END) AS looking
           FROM stock_recount_lines GROUP BY recount_id
         ) l ON l.recount_id = r.id
         ORDER BY r.week_start DESC LIMIT 100`
      )
      .all() as any[];
    res.json(isAdmin ? rows : rows.map(({ written_off_value, ...r }) => r));
  })
);

// GET /api/stock-recounts/:id
stockRecountsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    res.json(detail(getRow(req.params.id), req.user!.role === "admin"));
  })
);

const countInput = z.object({
  lines: z
    .array(
      z.object({
        size: z.string().max(40).default(""),
        color: z.string().max(60).default(""),
        counted: z.number().int().min(0).max(100000),
      })
    )
    .max(500),
});

// Pieces of this product sold since the count started (sold now, in a sale that still stands), by size/colour.
function soldSince(productId: number, since: string | null) {
  const out = new Map<string, { n: number; invoices: Set<string> }>();
  if (!since) return out;
  const rows = db
    .prepare(
      `SELECT COALESCE(i.size, '') AS size, COALESCE(i.color, '') AS color, s.invoice
       FROM sale_items si
       JOIN sales s ON s.id = si.sale_id
       JOIN inventory i ON i.id = si.inventory_id
       WHERE i.product_id = ? AND i.status = 'sold' AND s.is_voided = 0 AND s.status <> 'quotation' AND s.date > ?`
    )
    .all(productId, since) as { size: string; color: string; invoice: string }[];
  for (const r of rows) {
    const k = comboKey(r.size, r.color);
    const cur = out.get(k) ?? { n: 0, invoices: new Set<string>() };
    cur.n += 1;
    cur.invoices.add(r.invoice);
    out.set(k, cur);
  }
  return out;
}

// POST /api/stock-recounts/:id/count — the count: what was found on the shelf for each size and colour (a size/colour that is left out was
// found none of). The system's numbers are read now and kept with it. Three things make it fair:
//   · pieces already on the "still looking" list are not a new difference — and if more turn up than the system lacks, they are marked found;
//   · a piece sold while counting can make one look extra — that is allowed for (up to what was actually sold);
//   · anything else short or extra leaves the recount waiting for the owner's decision.
stockRecountsRouter.post(
  "/:id/count",
  asyncHandler(async (req, res) => {
    const data = countInput.parse(req.body);
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "open") throw new ApiError(409, "This one has already been counted.");

    // A size or colour typed by hand matches the one already on the product whatever its capital letters.
    const known = db
      .prepare(`SELECT DISTINCT COALESCE(size, '') AS size, COALESCE(color, '') AS color FROM inventory WHERE product_id = ?`)
      .all(row.product_id) as { size: string; color: string }[];
    const sizes = new Map(known.map((k) => [k.size.toLowerCase(), k.size]));
    const colors = new Map(known.map((k) => [k.color.toLowerCase(), k.color]));
    const counted = new Map<string, { size: string; color: string; n: number }>();
    for (const l of data.lines) {
      const size = l.size.trim();
      const color = l.color.trim();
      const s = sizes.get(size.toLowerCase()) ?? size;
      const c = colors.get(color.toLowerCase()) ?? color;
      const key = comboKey(s, c);
      const prev = counted.get(key);
      counted.set(key, { size: s, color: c, n: (prev?.n ?? 0) + l.counted });
    }

    const expected = expectedByCombo(row.product_id);
    const sold = soldSince(row.product_id, row.count_started_at);
    const missingKeys = lookingFor(row.product_id, row.id).map((m) => comboKey(m.line.size, m.line.color));
    const keys = new Set<string>([...expected.keys(), ...counted.keys(), ...missingKeys]);

    let totalExpected = 0;
    let totalCounted = 0;
    let differences = 0;
    let short = 0;
    let extra = 0;
    let forgivenTotal = 0;
    const forgivenInvoices = new Set<string>();
    const foundLabels: string[] = [];
    let droppedTotal = 0;
    const tx = db.transaction(() => {
      const insert = db.prepare(`INSERT INTO stock_recount_lines (recount_id, size, color, expected, counted, known_missing) VALUES (?, ?, ?, ?, ?, ?)`);
      for (const key of keys) {
        const [size, color] = key.split("\u0000");
        const e = expected.get(key) ?? 0;
        const c = counted.get(key)?.n ?? 0;
        let entries = lookingForCombo(row.product_id, size, color, row.id);
        let k0 = entries.reduce((s, m) => s + lineRemaining(m.line), 0);
        // pieces on the list that the system no longer has (sold or taken out since) are not there to look for any more
        if (k0 > e) {
          let drop = k0 - e;
          for (const m of entries) {
            if (drop <= 0) break;
            drop -= markFound(m.line, drop, "Not in the system any more when it was recounted (sold or taken out since)");
          }
          droppedTotal += k0 - e;
          entries = lookingForCombo(row.product_id, size, color, row.id);
          k0 = entries.reduce((s, m) => s + lineRemaining(m.line), 0);
        }
        let surplus = c - (e - k0); // beyond what the system has once the pieces being looked for are set aside

        // more turned up than the system lacks: the missing pieces are back
        let foundNow = 0;
        if (surplus > 0 && k0 > 0) {
          let toFind = Math.min(k0, surplus);
          for (const m of entries) {
            if (toFind <= 0) break;
            const took = markFound(m.line, toFind);
            toFind -= took;
            foundNow += took;
          }
          surplus -= foundNow;
        }
        const k1 = k0 - foundNow;
        if (foundNow > 0) foundLabels.push(`${foundNow} × ${labelOf(size, color)}`);

        // a sale made while counting can explain an extra piece
        let forgive = 0;
        if (surplus > 0) {
          const s = sold.get(key);
          forgive = Math.min(surplus, s?.n ?? 0);
          if (forgive > 0) s!.invoices.forEach((i) => forgivenInvoices.add(i));
          surplus -= forgive;
          forgivenTotal += forgive;
        }

        totalExpected += e + forgive;
        totalCounted += c;
        if (e + forgive === 0 && c === 0 && k1 === 0) continue;
        insert.run(row.id, size, color, e + forgive, c, k1);
        if (surplus < 0) {
          short += -surplus;
          differences++;
        } else if (surplus > 0) {
          extra += surplus;
          differences++;
        }
      }
      const notes = [
        forgivenTotal > 0 ? `${forgivenTotal} piece${forgivenTotal === 1 ? "" : "s"} sold while you were counting (${[...forgivenInvoices].join(", ")}) — counted as there` : "",
        foundLabels.length > 0 ? `Found what you were looking for: ${foundLabels.join(", ")}` : "",
        droppedTotal > 0 ? `${droppedTotal} missing piece${droppedTotal === 1 ? "" : "s"} you were looking for ${droppedTotal === 1 ? "was" : "were"} sold or taken out since, so ${droppedTotal === 1 ? "it comes" : "they come"} off your list` : "",
      ].filter(Boolean);
      db.prepare(
        `UPDATE stock_recounts SET status = ?, counted_by = ?, counted_at = datetime('now', '+330 minutes'), note = ? WHERE id = ?`
      ).run(differences === 0 ? "matched" : "needs_review", req.user!.id, notes.length ? notes.join(". ") : null, row.id);
      if (differences === 0) settleRecount(row.id);
    });
    tx();

    logAudit(
      req.user!,
      "stock_recount_done",
      "stock_recount",
      row.id,
      `Weekly recount of ${productTitle(row.product_id)}: ${totalCounted} counted, ${totalExpected} in the system — ${
        differences === 0 ? "all matched" : [short ? `${short} short` : "", extra ? `${extra} extra` : ""].filter(Boolean).join(", ")
      }${foundLabels.length ? `; found ${foundLabels.join(", ")} that were being looked for` : ""}`
    );
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

// POST /api/stock-recounts/:id/recount — count it again (a miscount, a piece put back on the right shelf, or a sale made while counting):
// clears the count, as long as nothing in it has been decided yet.
stockRecountsRouter.post(
  "/:id/recount",
  requireAdminOrApproval("Counting a stock recount again"),
  asyncHandler(async (req, res) => {
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "needs_review") throw new ApiError(409, "Only a recount with a difference can be counted again.");
    const decided = (db.prepare(`SELECT COUNT(*) AS n FROM stock_recount_lines WHERE recount_id = ? AND resolution IS NOT NULL`).get(row.id) as { n: number }).n;
    if (decided > 0) throw new ApiError(409, "Part of this has already been decided, so it can't be counted again.");
    db.transaction(() => {
      db.prepare(`DELETE FROM stock_recount_lines WHERE recount_id = ?`).run(row.id);
      db.prepare(
        `UPDATE stock_recounts SET status = 'open', attempts = attempts + 1, counted_by = NULL, counted_at = NULL, count_started_at = NULL, note = NULL WHERE id = ?`
      ).run(row.id);
    })();
    logAudit(req.user!, "stock_recount_changed", "stock_recount", row.id, `Weekly recount of ${productTitle(row.product_id)}: counting it again`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

const REASONS = ["Lost", "Stolen", "Other"] as const;
const STATUS_BY_REASON = { Lost: "lost", Stolen: "stolen", Other: "removed" } as const;

// Take `qty` pieces of a size/colour out of the stock: the oldest first, and never one held for a customer unless nothing else is left.
function writeOffUnits(productId: number, size: string, color: string, qty: number, reason: (typeof REASONS)[number], note: string) {
  const units = db
    .prepare(
      `SELECT id, sku, COALESCE(cost_price, (SELECT cost_price FROM products WHERE id = inventory.product_id), 0) AS cost
       FROM inventory
       WHERE product_id = ? AND COALESCE(size, '') = ? AND COALESCE(color, '') = ? AND status = 'available'
       ORDER BY (CASE WHEN ${HELD_SQL} THEN 1 ELSE 0 END), id
       LIMIT ?`
    )
    .all(productId, size, color, qty) as { id: number; sku: string; cost: number }[];
  if (units.length < qty) throw new ApiError(409, "The stock has changed since you counted — count it again.");
  const update = db.prepare(`UPDATE inventory SET status = ?, removal_reason = ?, removal_note = ? WHERE id = ?`);
  for (const u of units) update.run(STATUS_BY_REASON[reason], reason, note, u.id);
  return { count: units.length, value: units.reduce((s, u) => s + u.cost, 0), skus: units.map((u) => u.sku) };
}

const resolveInput = z.object({
  lines: z
    .array(
      z.object({
        size: z.string().max(40).default(""),
        color: z.string().max(60).default(""),
        // looking: it is somewhere in the shop, keep it on the list · write_off: it is gone · noted: an extra piece, nothing to change
        action: z.enum(["looking", "write_off", "noted"]),
        reason: z.enum(REASONS).optional(),
        note: z.string().max(300).optional(),
      })
    )
    .min(1)
    .max(500),
});

// POST /api/stock-recounts/:id/resolve — decide what happened to each difference. A short size/colour is either still being looked for
// (nothing changes — it is on the list until found) or written off (that many pieces leave the stock as Lost / Stolen / Other, the oldest
// first). Extra pieces can only be noted: they have no barcode yet, so they are added through Restock.
stockRecountsRouter.post(
  "/:id/resolve",
  requireAdminOrApproval("Deciding a stock recount difference"),
  asyncHandler(async (req, res) => {
    const data = resolveInput.parse(req.body);
    const row = getRow(req.params.id);
    if (row.status !== "needs_review") throw new ApiError(409, "There is nothing waiting to be decided on this one.");
    const title = productTitle(row.product_id);

    const done: string[] = [];
    const tx = db.transaction(() => {
      for (const l of data.lines) {
        const size = l.size.trim();
        const color = l.color.trim();
        const line = db.prepare(`SELECT * FROM stock_recount_lines WHERE recount_id = ? AND size = ? AND color = ?`).get(row.id, size, color) as LineRow | undefined;
        if (!line) throw new ApiError(400, `${labelOf(size, color)} wasn't part of this count.`);
        const diff = lineDifference(line);
        if (diff === 0) throw new ApiError(400, "That size and colour matched — there is nothing to decide.");
        if (line.resolution) throw new ApiError(409, "That one has already been decided.");

        if (diff > 0) {
          if (l.action !== "noted") throw new ApiError(400, "Extra pieces can only be noted. Add them through Restock.");
          db.prepare(`UPDATE stock_recount_lines SET resolution = 'noted', resolved_note = ? WHERE id = ?`).run(l.note ?? null, line.id);
          done.push(`${diff} extra ${labelOf(size, color)} noted`);
          continue;
        }
        const shortfall = -diff;
        if (l.action === "noted") throw new ApiError(400, "A short piece is either still being looked for or written off.");
        if (l.action === "looking") {
          db.prepare(`UPDATE stock_recount_lines SET resolution = 'looking', resolved_note = ? WHERE id = ?`).run(l.note ?? null, line.id);
          done.push(`still looking for ${shortfall} × ${labelOf(size, color)}`);
          continue;
        }
        if (!l.reason) throw new ApiError(400, "Say what happened: Lost, Stolen or Other.");
        const out = writeOffUnits(row.product_id, size, color, shortfall, l.reason, `Weekly recount ${row.week_start}${l.note ? ` — ${l.note}` : ""}`);
        db.prepare(
          `UPDATE stock_recount_lines SET resolution = 'written_off', resolved_reason = ?, resolved_note = ?, written_off = ?, written_off_value = ? WHERE id = ?`
        ).run(l.reason, l.note ?? null, out.count, out.value, line.id);
        done.push(`written off ${out.count} × ${labelOf(size, color)} as ${l.reason} (${out.skus.join(", ")})`);
      }
      settleRecount(row.id);
    });
    tx();

    logAudit(req.user!, "stock_recount_resolved", "stock_recount", row.id, `Weekly recount of ${title}: ${done.join("; ")}`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

function getLine(id: unknown): LineRow & { product_id: number; week_start: string } {
  const line = db
    .prepare(
      `SELECT l.*, r.product_id, r.week_start FROM stock_recount_lines l JOIN stock_recounts r ON r.id = l.recount_id WHERE l.id = ?`
    )
    .get(Number(id)) as (LineRow & { product_id: number; week_start: string }) | undefined;
  if (!line) throw new ApiError(404, "That piece isn't on the list.");
  if (line.resolution !== "looking" || lineRemaining(line) <= 0) throw new ApiError(409, "That piece is no longer on the still-looking list.");
  return line;
}

const qtyInput = z.object({ quantity: z.number().int().positive().max(100000).optional() });

// POST /api/stock-recounts/lines/:lineId/found — a piece that was being looked for turned up. Nothing in the stock changes: the system
// never lost it. `quantity` when only some of them were found.
stockRecountsRouter.post(
  "/lines/:lineId/found",
  requireAdminOrApproval("Marking a missing piece as found"),
  asyncHandler(async (req, res) => {
    const data = qtyInput.parse(req.body ?? {});
    const line = getLine(req.params.lineId);
    const qty = Math.min(data.quantity ?? lineRemaining(line), lineRemaining(line));
    markFound(line, qty);
    logAudit(
      req.user!,
      "stock_recount_found",
      "stock_recount",
      line.recount_id,
      `Found ${qty} × ${labelOf(line.size, line.color)} of ${productTitle(line.product_id)} — it was missing in the recount of ${line.week_start}`
    );
    res.json({ ok: true });
  })
);

const writeOffInput = z.object({ reason: z.enum(REASONS), quantity: z.number().int().positive().max(100000).optional(), note: z.string().max(300).optional() });

// POST /api/stock-recounts/lines/:lineId/write-off — gave up looking: those pieces leave the stock as Lost / Stolen / Other. An admin's decision.
stockRecountsRouter.post(
  "/lines/:lineId/write-off",
  requireAdminOrApproval("Writing off a missing piece"),
  asyncHandler(async (req, res) => {
    const data = writeOffInput.parse(req.body);
    const line = getLine(req.params.lineId);
    const qty = Math.min(data.quantity ?? lineRemaining(line), lineRemaining(line));
    const tx = db.transaction(() => {
      const out = writeOffUnits(line.product_id, line.size, line.color, qty, data.reason, `Weekly recount ${line.week_start}, never found${data.note ? ` — ${data.note}` : ""}`);
      const left = lineRemaining(line) - qty;
      db.prepare(
        `UPDATE stock_recount_lines SET written_off = written_off + ?, written_off_value = written_off_value + ?, resolved_reason = ?,
           resolution = CASE WHEN ? = 0 THEN 'written_off' ELSE 'looking' END WHERE id = ?`
      ).run(out.count, out.value, data.reason, left, line.id);
      settleRecount(line.recount_id);
      return out;
    });
    const out = tx();
    logAudit(
      req.user!,
      "stock_recount_resolved",
      "stock_recount",
      line.recount_id,
      `Gave up looking for ${out.count} × ${labelOf(line.size, line.color)} of ${productTitle(line.product_id)} — written off as ${data.reason} (${out.skus.join(", ")})`
    );
    res.json({ ok: true });
  })
);

// POST /api/stock-recounts/lines/:lineId/put-back — a piece that was written off turned up after all: it goes back into the stock (the
// same pieces the recount took out), and the line says it was found. An admin's decision.
stockRecountsRouter.post(
  "/lines/:lineId/put-back",
  requireAdminOrApproval("Putting a written-off piece back in stock"),
  asyncHandler(async (req, res) => {
    const data = qtyInput.parse(req.body ?? {});
    const line = db
      .prepare(`SELECT l.*, r.product_id, r.week_start FROM stock_recount_lines l JOIN stock_recounts r ON r.id = l.recount_id WHERE l.id = ?`)
      .get(Number(req.params.lineId)) as (LineRow & { product_id: number; week_start: string }) | undefined;
    if (!line) throw new ApiError(404, "That line isn't part of a recount.");
    if (line.written_off <= 0) throw new ApiError(409, "Nothing was written off on that line.");
    const qty = Math.min(data.quantity ?? line.written_off, line.written_off);
    const units = db
      .prepare(
        `SELECT id, sku, COALESCE(cost_price, (SELECT cost_price FROM products WHERE id = inventory.product_id), 0) AS cost
         FROM inventory
         WHERE product_id = ? AND COALESCE(size, '') = ? AND COALESCE(color, '') = ? AND status IN ('lost', 'stolen', 'removed') AND removal_note LIKE ?
         ORDER BY id DESC LIMIT ?`
      )
      .all(line.product_id, line.size, line.color, `Weekly recount ${line.week_start}%`, qty) as { id: number; sku: string; cost: number }[];
    if (units.length < qty) throw new ApiError(409, "Those pieces can't be found any more to put back.");
    db.transaction(() => {
      const back = db.prepare(`UPDATE inventory SET status = 'available', removal_reason = NULL, removal_note = NULL WHERE id = ?`);
      for (const u of units) back.run(u.id);
      const value = units.reduce((s, u) => s + u.cost, 0);
      db.prepare(
        `UPDATE stock_recount_lines SET written_off = written_off - ?, written_off_value = MAX(0, written_off_value - ?), found = found + ?,
           found_at = datetime('now', '+330 minutes'),
           resolution = CASE WHEN written_off - ? = 0 AND resolution = 'written_off' THEN 'found' ELSE resolution END
         WHERE id = ?`
      ).run(qty, value, qty, qty, line.id);
      settleRecount(line.recount_id);
    })();
    logAudit(
      req.user!,
      "inventory_restore",
      "stock_recount",
      line.recount_id,
      `Put back ${qty} × ${labelOf(line.size, line.color)} of ${productTitle(line.product_id)} into stock — it turned up after being written off in the recount of ${line.week_start} (${units.map((u) => u.sku).join(", ")})`
    );
    res.json({ ok: true });
  })
);

const skipInput = z.object({ reason: z.string().trim().min(1, "Say why you're skipping this week.").max(200) });

// POST /api/stock-recounts/:id/skip — not this week. It stays in the history, with the reason.
stockRecountsRouter.post(
  "/:id/skip",
  requireAdminOrApproval("Skipping the weekly recount"),
  asyncHandler(async (req, res) => {
    const data = skipInput.parse(req.body);
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "open") throw new ApiError(409, "Only a recount that hasn't been counted can be skipped.");
    db.prepare(`UPDATE stock_recounts SET status = 'skipped', skip_reason = ? WHERE id = ?`).run(data.reason, row.id);
    logAudit(req.user!, "stock_recount_skipped", "stock_recount", row.id, `Skipped this week's recount of ${productTitle(row.product_id)} — ${data.reason}`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

// POST /api/stock-recounts/:id/reopen — a skipped week, after all.
stockRecountsRouter.post(
  "/:id/reopen",
  requireAdminOrApproval("Reopening a skipped recount"),
  asyncHandler(async (req, res) => {
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "skipped") throw new ApiError(409, "That week wasn't skipped.");
    db.prepare(`UPDATE stock_recounts SET status = 'open', skip_reason = NULL WHERE id = ?`).run(row.id);
    logAudit(req.user!, "stock_recount_changed", "stock_recount", row.id, `Weekly recount of ${productTitle(row.product_id)}: skipped week reopened`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

const changeInput = z.object({ product_id: z.number().int().positive().optional() });

// POST /api/stock-recounts/:id/change-product — recount a different product this week: the one named, or else the next best one. Only
// before anything has been counted.
stockRecountsRouter.post(
  "/:id/change-product",
  requireAdminOrApproval("Changing which product is recounted"),
  asyncHandler(async (req, res) => {
    const data = changeInput.parse(req.body ?? {});
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "open" && row.status !== "skipped") throw new ApiError(409, "It has already been counted, so the product can't be changed.");
    const passed = JSON.parse(row.passed || "[]") as number[];
    let next: { id: number; why: string };
    if (data.product_id) {
      const hasStock = db.prepare(`SELECT 1 FROM inventory WHERE product_id = ? AND status = 'available' LIMIT 1`).get(data.product_id);
      if (!hasStock) throw new ApiError(400, "That product has nothing in stock to count.");
      next = { id: data.product_id, why: "You chose it" };
    } else {
      const c = recountCandidates([...passed, row.product_id])[0];
      if (!c) throw new ApiError(409, "No other product has stock to recount.");
      next = { id: c.product_id, why: c.why };
    }
    if (next.id === row.product_id) return res.json(detail(row, req.user!.role === "admin"));
    db.prepare(
      `UPDATE stock_recounts SET product_id = ?, picked_why = ?, passed = ?, status = 'open', skip_reason = NULL, count_started_at = NULL WHERE id = ?`
    ).run(next.id, next.why, JSON.stringify([...new Set([...passed, row.product_id])]), row.id);
    logAudit(req.user!, "stock_recount_changed", "stock_recount", row.id, `Weekly recount: ${productTitle(row.product_id)} swapped for ${productTitle(next.id)}`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);
