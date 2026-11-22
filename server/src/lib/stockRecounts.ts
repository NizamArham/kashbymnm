import { db } from "../db/connection";

// THE WEEKLY RECOUNT: once a week one product is counted on the shelf, piece by piece, for every size and colour, and what was counted is
// compared with what the system says is in stock. The person counting is not shown the system's numbers first (so they count, not confirm).
// A difference changes nothing by itself — stock is only written off when an admin decides what happened (lost / stolen / other), or the
// difference is just noted and the stock left as it is.
//
// One row per week (stock_recounts.week_start = that week's Monday, shop time). The status:
//   open          picked, waiting to be counted
//   matched       counted, and every size/colour agrees with the system
//   needs_review  counted, and something is short or extra — waiting for the owner's decision
//   resolved      every difference has been decided
//   skipped       the owner chose not to do it this week (with a reason)
//   missed        the week passed and it was never counted
//
// Additive lazy migration, like the other modules that grew the schema.
db.exec(`
  CREATE TABLE IF NOT EXISTS stock_recounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_start TEXT NOT NULL UNIQUE,
    product_id INTEGER NOT NULL REFERENCES products(id),
    picked_why TEXT NOT NULL DEFAULT '',
    -- products that were passed over for this week (JSON list of ids), so "pick another" doesn't flip between two
    passed TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'matched', 'needs_review', 'resolved', 'skipped', 'missed')),
    attempts INTEGER NOT NULL DEFAULT 1,
    counted_by INTEGER REFERENCES users(id),
    counted_at TEXT,
    resolved_at TEXT,
    skip_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+330 minutes'))
  );
  CREATE INDEX IF NOT EXISTS idx_stock_recounts_product ON stock_recounts(product_id);
  CREATE TABLE IF NOT EXISTS stock_recount_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recount_id INTEGER NOT NULL REFERENCES stock_recounts(id) ON DELETE CASCADE,
    size TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    -- what the system said was in stock at the moment of counting, and what was counted
    expected INTEGER NOT NULL,
    counted INTEGER NOT NULL,
    -- what was decided about a difference: written off as lost / stolen / other, or just noted (stock left as it is)
    resolution TEXT CHECK (resolution IN ('written_off', 'noted')),
    resolved_reason TEXT,
    resolved_note TEXT,
    written_off INTEGER NOT NULL DEFAULT 0,
    written_off_value REAL NOT NULL DEFAULT 0,
    UNIQUE (recount_id, size, color)
  );
`);

// The Monday of this week, shop time (Sri Lanka). A week runs Monday to Sunday.
export function thisWeekStart(): string {
  return (db.prepare(`SELECT date('now', '+330 minutes', 'weekday 0', '-6 days') AS d`).get() as { d: string }).d;
}

const COUNTED = `('matched', 'needs_review', 'resolved')`;

export interface Candidate {
  product_id: number;
  title: string;
  pieces: number;
  last_done: string | null;
  why: string;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

// Products that have something on the shelf, best to recount first:
//   1. one whose last recount found a difference, eight or more weeks ago — checked again;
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
      const hadDifference = r.last_status === "needs_review" || r.last_status === "resolved";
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
  status: "open" | "matched" | "needs_review" | "resolved" | "skipped" | "missed";
  attempts: number;
  counted_by: number | null;
  counted_at: string | null;
  resolved_at: string | null;
  skip_reason: string | null;
  created_at: string;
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
// request is still physically here, so it counts).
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
