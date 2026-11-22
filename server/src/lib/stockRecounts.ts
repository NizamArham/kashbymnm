import { db } from "../db/connection";

// THE WEEKLY RECOUNT: once a week one product is counted on the shelf, piece by piece, for every size and colour, and what was counted is
// compared with what the system says is in stock. The person counting is not shown the system's numbers first (so they count, not confirm).
// A difference changes nothing by itself. Most of the time a short piece is simply somewhere else in the shop, so the owner can say "I'll
// look for it": the piece stays on a "still looking for" list until it is found (nothing to correct — the system never lost it) or, after
// a while, written off as lost / stolen / other. Only a write-off changes the stock.
//
// One row per week (stock_recounts.week_start = that week's Monday, shop time). The status:
//   open          picked, waiting to be counted
//   matched       counted, and every size/colour agrees with the system
//   needs_review  counted, and something is short or extra that hasn't been decided yet
//   looking       everything is decided, but some short pieces are still being looked for
//   resolved      every difference has been settled (found, written off, or noted)
//   skipped       the owner chose not to do it this week (with a reason)
//   missed        the week passed and it was never counted
//
// A line of a count (one size/colour): expected = what the system had, counted = what was found, known_missing = pieces already on the
// "still looking" list from an earlier recount (they are not a new difference). The NEW difference is counted − expected + known_missing.
//
// Additive lazy migration, like the other modules that grew the schema. The first version of these tables lacked the "looking" states, so
// they are rebuilt (rows kept) when an older shape is found.
const tables = (sfx: string) => `
  CREATE TABLE IF NOT EXISTS stock_recounts${sfx} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_start TEXT NOT NULL UNIQUE,
    product_id INTEGER NOT NULL REFERENCES products(id),
    picked_why TEXT NOT NULL DEFAULT '',
    -- products that were passed over for this week (JSON list of ids), so "pick another" doesn't flip between two
    passed TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'matched', 'needs_review', 'looking', 'resolved', 'skipped', 'missed')),
    attempts INTEGER NOT NULL DEFAULT 1,
    counted_by INTEGER REFERENCES users(id),
    counted_at TEXT,
    resolved_at TEXT,
    skip_reason TEXT,
    -- when the count started (the grid was opened): a sale made after this can explain an "extra" piece
    count_started_at TEXT,
    -- things worth saying about this count ("1 sold while you were counting", "found 1 you were looking for")
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+330 minutes'))
  );
  CREATE TABLE IF NOT EXISTS stock_recount_lines${sfx} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recount_id INTEGER NOT NULL REFERENCES stock_recounts${sfx}(id) ON DELETE CASCADE,
    size TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    -- what the system said was in stock at the moment of counting, and what was counted
    expected INTEGER NOT NULL,
    counted INTEGER NOT NULL,
    -- pieces already being looked for from an earlier recount, so they are not a new difference
    known_missing INTEGER NOT NULL DEFAULT 0,
    -- what was decided about a difference: written off as lost / stolen / other, still being looked for, found again, or just noted
    resolution TEXT CHECK (resolution IN ('written_off', 'noted', 'looking', 'found')),
    resolved_reason TEXT,
    resolved_note TEXT,
    written_off INTEGER NOT NULL DEFAULT 0,
    written_off_value REAL NOT NULL DEFAULT 0,
    -- short pieces that turned up afterwards (nothing in the stock changes: the system never lost them)
    found INTEGER NOT NULL DEFAULT 0,
    found_at TEXT,
    UNIQUE (recount_id, size, color)
  );
`;
const sqlOf = (name: string) => (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(name) as { sql: string } | undefined)?.sql ?? "";
{
  const existing = sqlOf("stock_recounts");
  if (!existing) {
    db.exec(tables(""));
  } else if (!existing.includes("'looking'")) {
    db.pragma("foreign_keys = OFF");
    try {
      db.transaction(() => {
        db.exec(tables("_v2"));
        db.exec(`INSERT INTO stock_recounts_v2 (id, week_start, product_id, picked_why, passed, status, attempts, counted_by, counted_at, resolved_at, skip_reason, created_at)
                 SELECT id, week_start, product_id, picked_why, passed, status, attempts, counted_by, counted_at, resolved_at, skip_reason, created_at FROM stock_recounts`);
        db.exec(`INSERT INTO stock_recount_lines_v2 (id, recount_id, size, color, expected, counted, resolution, resolved_reason, resolved_note, written_off, written_off_value)
                 SELECT id, recount_id, size, color, expected, counted, resolution, resolved_reason, resolved_note, written_off, written_off_value FROM stock_recount_lines`);
        db.exec(`DROP TABLE stock_recount_lines`);
        db.exec(`DROP TABLE stock_recounts`);
        db.exec(`ALTER TABLE stock_recounts_v2 RENAME TO stock_recounts`);
        db.exec(`ALTER TABLE stock_recount_lines_v2 RENAME TO stock_recount_lines`);
      })();
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_recounts_product ON stock_recounts(product_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_recount_lines_recount ON stock_recount_lines(recount_id)`);
}

// The Monday of this week, shop time (Sri Lanka). A week runs Monday to Sunday.
export function thisWeekStart(): string {
  return (db.prepare(`SELECT date('now', '+330 minutes', 'weekday 0', '-6 days') AS d`).get() as { d: string }).d;
}

const COUNTED = `('matched', 'needs_review', 'looking', 'resolved')`;

export interface Candidate {
  product_id: number;
  title: string;
  pieces: number;
  last_done: string | null;
  why: string;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

// Products that have something on the shelf, best to recount first:
//   1. one whose last recount found a difference, eight or more weeks ago — checked again (is the missing piece back?);
//   2. one that has never been recounted — the biggest stock (at cost) first, because that is where a loss costs the most;
//   3. then whichever was recounted longest ago.
// `exclude` leaves out products already passed over this week.
export function recountCandidates(exclude: number[] = []): Candidate[] {
  const rows = db
    .prepare(
      `SELECT p.id AS product_id, p.product_title AS title, COUNT(*) AS pieces,
              SUM(COALESCE(i.cost_price, p.cost_price, 0)) AS value,
              (SELECT r.week_start FROM stock_recounts r WHERE r.product_id = p.id AND r.status IN ${COUNTED} ORDER BY r.week_start DESC LIMIT 1) AS last_done,
              (SELECT r.status FROM stock_recounts r WHERE r.product_id = p.id AND r.status IN ${COUNTED} ORDER BY r.week_start DESC LIMIT 1) AS last_status
       FROM inventory i
       JOIN products p ON p.id = i.product_id
       WHERE i.status = 'available'
       GROUP BY p.id`
    )
    .all() as { product_id: number; title: string; pieces: number; value: number; last_done: string | null; last_status: string | null }[];
  const now = Date.now();
  const ranked = rows
    .filter((r) => !exclude.includes(r.product_id))
    .map((r) => {
      const weeksAgo = r.last_done ? (now - new Date(r.last_done + "T00:00:00Z").getTime()) / WEEK_MS : null;
      const hadDifference = r.last_status !== null && r.last_status !== "matched";
      let tier = 2;
      let why = `Longest since its last recount (${r.last_done})`;
      if (r.last_done === null) {
        tier = 1;
        why = "Never recounted — biggest stock first";
      } else if (hadDifference && weeksAgo !== null && weeksAgo >= 8) {
        tier = 0;
        why = "It had a difference last time — checking it again";
      }
      return { ...r, tier, why };
    });
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1) return b.value - a.value;
    if (a.last_done !== b.last_done) return (a.last_done ?? "") < (b.last_done ?? "") ? -1 : 1;
    return b.value - a.value;
  });
  return ranked.map(({ product_id, title, pieces, last_done, why }) => ({ product_id, title, pieces, last_done, why }));
}

export interface RecountRow {
  id: number;
  week_start: string;
  product_id: number;
  picked_why: string;
  passed: string;
  status: "open" | "matched" | "needs_review" | "looking" | "resolved" | "skipped" | "missed";
  attempts: number;
  counted_by: number | null;
  counted_at: string | null;
  resolved_at: string | null;
  skip_reason: string | null;
  count_started_at: string | null;
  note: string | null;
  created_at: string;
}

export interface LineRow {
  id: number;
  recount_id: number;
  size: string;
  color: string;
  expected: number;
  counted: number;
  known_missing: number;
  resolution: "written_off" | "noted" | "looking" | "found" | null;
  resolved_reason: string | null;
  resolved_note: string | null;
  written_off: number;
  written_off_value: number;
  found: number;
  found_at: string | null;
}

// What still needs a decision on a line: counted − expected + known_missing (negative = short, positive = extra).
export const lineDifference = (l: Pick<LineRow, "expected" | "counted" | "known_missing">) => l.counted - l.expected + l.known_missing;

// Short pieces on a line that are still being looked for (not found, not written off).
export function lineRemaining(l: LineRow): number {
  if (l.resolution !== "looking") return 0;
  return Math.max(0, -lineDifference(l) - l.found - l.written_off);
}

// This week's recount, picked the first time anyone asks for it. A recount of an earlier week that was never counted is closed as
// "missed" at that moment, so the history shows the weeks that were skipped by forgetting. Null when nothing is in stock to recount.
export function ensureCurrentRecount(): RecountRow | null {
  const week = thisWeekStart();
  const existing = db.prepare(`SELECT * FROM stock_recounts WHERE week_start = ?`).get(week) as RecountRow | undefined;
  if (existing) return existing;
  const pick = recountCandidates()[0];
  const tx = db.transaction(() => {
    db.prepare(`UPDATE stock_recounts SET status = 'missed' WHERE status = 'open' AND week_start < ?`).run(week);
    if (!pick) return null;
    const id = db.prepare(`INSERT INTO stock_recounts (week_start, product_id, picked_why) VALUES (?, ?, ?)`).run(week, pick.product_id, pick.why)
      .lastInsertRowid;
    return db.prepare(`SELECT * FROM stock_recounts WHERE id = ?`).get(id) as RecountRow;
  });
  return tx();
}

// What the system says is on the shelf for a product, by size and colour: pieces that are 'available' (a piece held for a payment
// request is still physically here, so it counts). The same pieces the Stock page shows as "in stock".
export function expectedByCombo(productId: number): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT COALESCE(size, '') AS size, COALESCE(color, '') AS color, COUNT(*) AS n
       FROM inventory WHERE product_id = ? AND status = 'available' GROUP BY 1, 2`
    )
    .all(productId) as { size: string; color: string; n: number }[];
  return new Map(rows.map((r) => [comboKey(r.size, r.color), r.n]));
}

export const comboKey = (size: string, color: string) => `${size}\u0000${color}`;

// Short pieces of a product that are still being looked for, by size/colour, oldest first (so a piece that turns up settles the oldest
// entry). `exceptRecount` leaves out the recount being worked on.
export function lookingFor(productId: number, exceptRecount = 0): { line: LineRow; week_start: string; counted_at: string | null }[] {
  const rows = db
    .prepare(
      `SELECT l.*, r.week_start, r.counted_at
       FROM stock_recount_lines l JOIN stock_recounts r ON r.id = l.recount_id
       WHERE r.product_id = ? AND r.id <> ? AND l.resolution = 'looking'
       ORDER BY r.week_start, l.id`
    )
    .all(productId, exceptRecount) as (LineRow & { week_start: string; counted_at: string | null })[];
  return rows
    .map(({ week_start, counted_at, ...line }) => ({ line: line as LineRow, week_start, counted_at }))
    .filter((x) => lineRemaining(x.line) > 0);
}

// Work out a recount's status from its lines, after anything about them changed.
export function settleRecount(id: number) {
  const row = db.prepare(`SELECT status FROM stock_recounts WHERE id = ?`).get(id) as { status: RecountRow["status"] } | undefined;
  if (!row || !["matched", "needs_review", "looking", "resolved"].includes(row.status)) return;
  const lines = db.prepare(`SELECT * FROM stock_recount_lines WHERE recount_id = ?`).all(id) as LineRow[];
  const different = lines.filter((l) => lineDifference(l) !== 0);
  let status: RecountRow["status"];
  if (different.some((l) => !l.resolution)) status = "needs_review";
  else if (lines.some((l) => lineRemaining(l) > 0)) status = "looking";
  else status = different.length > 0 ? "resolved" : "matched";
  db.prepare(
    `UPDATE stock_recounts SET status = ?, resolved_at = CASE WHEN ? = 'resolved' THEN COALESCE(resolved_at, datetime('now', '+330 minutes')) ELSE NULL END WHERE id = ?`
  ).run(status, status, id);
}

// Mark `qty` pieces of a "looking" line as found, finishing the line when nothing is left to look for. `note` says why when it wasn't
// a real find (the system no longer has the piece).
export function markFound(line: LineRow, qty: number, note?: string) {
  const remaining = lineRemaining(line);
  const take = Math.min(qty, remaining);
  const left = remaining - take;
  db.prepare(
    `UPDATE stock_recount_lines SET found = found + ?, found_at = datetime('now', '+330 minutes'),
       resolved_note = COALESCE(?, resolved_note),
       resolution = CASE WHEN ? = 0 THEN (CASE WHEN written_off > 0 THEN 'written_off' ELSE 'found' END) ELSE 'looking' END
     WHERE id = ?`
  ).run(take, note ?? null, left, line.id);
  settleRecount(line.recount_id);
  return take;
}

// The still-looking entries for one size/colour of a product, read fresh (oldest first).
export function lookingForCombo(productId: number, size: string, color: string, exceptRecount = 0) {
  return lookingFor(productId, exceptRecount).filter((x) => x.line.size === size && x.line.color === color);
}
