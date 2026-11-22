import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { requireAdminOrApproval } from "../lib/approval";
import { logAudit } from "../lib/auditLog";
import { HELD_SQL } from "../lib/stockHolds";
import { comboKey, ensureCurrentRecount, expectedByCombo, recountCandidates, RecountRow, thisWeekStart } from "../lib/stockRecounts";

export const stockRecountsRouter = Router();
stockRecountsRouter.use(requireAuth);

const COUNTED = `('matched', 'needs_review', 'resolved')`;

function getRow(id: unknown): RecountRow {
  const row = db.prepare(`SELECT * FROM stock_recounts WHERE id = ?`).get(Number(id)) as RecountRow | undefined;
  if (!row) throw new ApiError(404, "Recount not found");
  return row;
}

// Only this week's recount can be worked on; an earlier week is closed.
function requireThisWeek(row: RecountRow) {
  if (row.week_start !== thisWeekStart()) throw new ApiError(409, "That week has passed — it can't be changed now.");
}

const productTitle = (id: number) => (db.prepare(`SELECT product_title FROM products WHERE id = ?`).get(id) as { product_title: string }).product_title;

// One recount with everything the page shows. While it is still open the system's numbers are NOT sent (only which sizes and colours
// to count), so the count is a count and not a confirmation.
function detail(row: RecountRow, isAdmin: boolean) {
  const product = db
    .prepare(`SELECT id, product_title, brand, category, product_type, image_path FROM products WHERE id = ?`)
    .get(row.product_id);
  const lines = (
    db
      .prepare(
        `SELECT size, color, expected, counted, resolution, resolved_reason, resolved_note, written_off, written_off_value
         FROM stock_recount_lines WHERE recount_id = ? ORDER BY color, size`
      )
      .all(row.id) as any[]
  ).map((l) => {
    const out = { ...l, difference: l.counted - l.expected };
    if (!isAdmin) delete out.written_off_value;
    return out;
  });
  const combos =
    row.status === "open"
      ? db.prepare(`SELECT COALESCE(size, '') AS size, COALESCE(color, '') AS color FROM inventory WHERE product_id = ? GROUP BY 1, 2`).all(row.product_id)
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
    }),
    { expected: 0, counted: 0, short: 0, extra: 0 }
  );
  const { passed: _passed, ...rest } = row;
  return { ...rest, product, combos, lines, totals, last: last ?? null, is_current: row.week_start === thisWeekStart() };
}

// GET /api/stock-recounts/summary — for the dashboard: this week's recount (picked on first ask), and recounts waiting for a decision.
stockRecountsRouter.get(
  "/summary",
  asyncHandler(async (_req, res) => {
    const current = ensureCurrentRecount();
    const open_cases = (db.prepare(`SELECT COUNT(*) AS n FROM stock_recounts WHERE status = 'needs_review'`).get() as { n: number }).n;
    const last = db.prepare(`SELECT MAX(week_start) AS d FROM stock_recounts WHERE status IN ${COUNTED}`).get() as { d: string | null };
    res.json({
      current: current ? { id: current.id, week_start: current.week_start, status: current.status, product_title: productTitle(current.product_id) } : null,
      open_cases,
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
                COALESCE(l.written_off, 0) AS written_off, COALESCE(l.written_off_value, 0) AS written_off_value
         FROM stock_recounts r
         JOIN products p ON p.id = r.product_id
         LEFT JOIN (
           SELECT recount_id, SUM(expected) AS expected, SUM(counted) AS counted,
                  SUM(CASE WHEN counted < expected THEN expected - counted ELSE 0 END) AS short,
                  SUM(CASE WHEN counted > expected THEN counted - expected ELSE 0 END) AS extra,
                  SUM(written_off) AS written_off, SUM(written_off_value) AS written_off_value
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

// POST /api/stock-recounts/:id/count — the count: what was found on the shelf for each size and colour (a size/colour that is left out was
// found none of). The system's numbers are read now and kept with it; a difference leaves the recount waiting for the owner's decision.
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
    const keys = new Set<string>([...expected.keys(), ...counted.keys()]);
    let short = 0;
    let extra = 0;
    let totalExpected = 0;
    let totalCounted = 0;
    const tx = db.transaction(() => {
      const insert = db.prepare(`INSERT INTO stock_recount_lines (recount_id, size, color, expected, counted) VALUES (?, ?, ?, ?, ?)`);
      for (const key of keys) {
        const [size, color] = key.split("\u0000");
        const e = expected.get(key) ?? 0;
        const c = counted.get(key)?.n ?? 0;
        totalExpected += e;
        totalCounted += c;
        if (e === 0 && c === 0) continue;
        insert.run(row.id, size, color, e, c);
        if (c < e) short += e - c;
        if (c > e) extra += c - e;
      }
      db.prepare(
        `UPDATE stock_recounts SET status = ?, counted_by = ?, counted_at = datetime('now', '+330 minutes') WHERE id = ?`
      ).run(short === 0 && extra === 0 ? "matched" : "needs_review", req.user!.id, row.id);
    });
    tx();

    logAudit(
      req.user!,
      "stock_recount_done",
      "stock_recount",
      row.id,
      `Weekly recount of ${productTitle(row.product_id)}: ${totalCounted} counted, ${totalExpected} in the system — ${
        short === 0 && extra === 0 ? "all matched" : [short ? `${short} short` : "", extra ? `${extra} extra` : ""].filter(Boolean).join(", ")
      }`
    );
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

// POST /api/stock-recounts/:id/recount — count it again (a miscount, or a sale made while counting): clears the count, as long as nothing in it
// has been decided yet.
stockRecountsRouter.post(
  "/:id/recount",
  asyncHandler(async (req, res) => {
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "needs_review") throw new ApiError(409, "Only a recount with a difference can be counted again.");
    const decided = (db.prepare(`SELECT COUNT(*) AS n FROM stock_recount_lines WHERE recount_id = ? AND resolution IS NOT NULL`).get(row.id) as { n: number }).n;
    if (decided > 0) throw new ApiError(409, "Part of this has already been decided, so it can't be counted again.");
    db.transaction(() => {
      db.prepare(`DELETE FROM stock_recount_lines WHERE recount_id = ?`).run(row.id);
      db.prepare(`UPDATE stock_recounts SET status = 'open', attempts = attempts + 1, counted_by = NULL, counted_at = NULL WHERE id = ?`).run(row.id);
    })();
    logAudit(req.user!, "stock_recount_changed", "stock_recount", row.id, `Weekly recount of ${productTitle(row.product_id)}: counting it again`);
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

const resolveInput = z.object({
  lines: z
    .array(
      z.object({
        size: z.string().max(40).default(""),
        color: z.string().max(60).default(""),
        action: z.enum(["write_off", "noted"]),
        reason: z.enum(["Lost", "Stolen", "Other"]).optional(),
        note: z.string().max(300).optional(),
      })
    )
    .min(1)
    .max(500),
});

const STATUS_BY_REASON = { Lost: "lost", Stolen: "stolen", Other: "removed" } as const;

// POST /api/stock-recounts/:id/resolve — decide what happened to each difference. A short size/colour is either written off (that many
// pieces leave the stock as Lost / Stolen / Other — the oldest pieces first, and never one held for a customer) or just noted, leaving the
// stock as it is. Extra pieces can only be noted: they have no barcode yet, so they are added through Restock. An admin's decision.
stockRecountsRouter.post(
  "/:id/resolve",
  requireAdminOrApproval("Writing off stock after a recount"),
  asyncHandler(async (req, res) => {
    const data = resolveInput.parse(req.body);
    const row = getRow(req.params.id);
    requireThisWeek(row);
    if (row.status !== "needs_review") throw new ApiError(409, "There is nothing waiting to be decided on this one.");
    const title = productTitle(row.product_id);

    const written: string[] = [];
    const tx = db.transaction(() => {
      for (const l of data.lines) {
        const line = db
          .prepare(`SELECT * FROM stock_recount_lines WHERE recount_id = ? AND size = ? AND color = ?`)
          .get(row.id, l.size.trim(), l.color.trim()) as { id: number; expected: number; counted: number; resolution: string | null } | undefined;
        if (!line) throw new ApiError(400, `${[l.size, l.color].filter(Boolean).join(" / ") || "That size and colour"} wasn't part of this count.`);
        const diff = line.counted - line.expected;
        if (diff === 0) throw new ApiError(400, "That size and colour matched — there is nothing to decide.");
        if (line.resolution) throw new ApiError(409, "That one has already been decided.");

        if (l.action === "noted") {
          db.prepare(`UPDATE stock_recount_lines SET resolution = 'noted', resolved_note = ? WHERE id = ?`).run(l.note ?? null, line.id);
          continue;
        }
        if (diff > 0) throw new ApiError(400, "Extra pieces can't be written off — note them, then add them through Restock.");
        if (!l.reason) throw new ApiError(400, "Say what happened: Lost, Stolen or Other.");
        const shortfall = -diff;
        const units = db
          .prepare(
            `SELECT id, sku, COALESCE(cost_price, (SELECT cost_price FROM products WHERE id = inventory.product_id), 0) AS cost
             FROM inventory
             WHERE product_id = ? AND COALESCE(size, '') = ? AND COALESCE(color, '') = ? AND status = 'available'
             ORDER BY (CASE WHEN ${HELD_SQL} THEN 1 ELSE 0 END), id
             LIMIT ?`
          )
          .all(row.product_id, l.size.trim(), l.color.trim(), shortfall) as { id: number; sku: string; cost: number }[];
        if (units.length < shortfall) {
          throw new ApiError(409, "The stock has changed since you counted — count it again.");
        }
        const note = `Weekly recount ${row.week_start}${l.note ? ` — ${l.note}` : ""}`;
        const update = db.prepare(`UPDATE inventory SET status = ?, removal_reason = ?, removal_note = ? WHERE id = ?`);
        for (const u of units) update.run(STATUS_BY_REASON[l.reason], l.reason, note, u.id);
        const value = units.reduce((s, u) => s + u.cost, 0);
        db.prepare(
          `UPDATE stock_recount_lines SET resolution = 'written_off', resolved_reason = ?, resolved_note = ?, written_off = ?, written_off_value = ? WHERE id = ?`
        ).run(l.reason, l.note ?? null, units.length, value, line.id);
        written.push(`${units.length} × ${[l.size, l.color].filter(Boolean).join(" ") || title} as ${l.reason} (${units.map((u) => u.sku).join(", ")})`);
      }
      const left = (db
        .prepare(`SELECT COUNT(*) AS n FROM stock_recount_lines WHERE recount_id = ? AND counted <> expected AND resolution IS NULL`)
        .get(row.id) as { n: number }).n;
      if (left === 0) db.prepare(`UPDATE stock_recounts SET status = 'resolved', resolved_at = datetime('now', '+330 minutes') WHERE id = ?`).run(row.id);
    });
    tx();

    logAudit(
      req.user!,
      "stock_recount_resolved",
      "stock_recount",
      row.id,
      `Weekly recount of ${title}: ${written.length ? `written off ${written.join("; ")}` : "differences noted, stock left as it is"}`
    );
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);

const skipInput = z.object({ reason: z.string().trim().min(1, "Say why you're skipping this week.").max(200) });

// POST /api/stock-recounts/:id/skip — not this week. It stays in the history, with the reason.
stockRecountsRouter.post(
  "/:id/skip",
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
    db.prepare(`UPDATE stock_recounts SET product_id = ?, picked_why = ?, passed = ?, status = 'open', skip_reason = NULL WHERE id = ?`).run(
      next.id,
      next.why,
      JSON.stringify([...new Set([...passed, row.product_id])]),
      row.id
    );
    logAudit(
      req.user!,
      "stock_recount_changed",
      "stock_recount",
      row.id,
      `Weekly recount: ${productTitle(row.product_id)} swapped for ${productTitle(next.id)}`
    );
    res.json(detail(getRow(row.id), req.user!.role === "admin"));
  })
);
