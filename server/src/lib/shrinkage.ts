import { db } from "../db/connection";

// SHRINKAGE: stock that left the shelf without a sale — stolen, lost, damaged, given away, used by staff, or taken out for another reason.
// A piece's reason is kept on the piece itself (inventory.removal_reason), but until now not WHEN it was taken out, so a monthly report
// couldn't be made. `removed_at` is that moment. A trigger stamps it whenever a piece moves from stock/sold into one of the taken-out
// statuses — wherever in the app that happens (a manual removal, a recount write-off, a damaged return) — and clears it if the piece
// goes back into stock. Pieces taken out before this existed get their date from the Audit Log where it has one, otherwise none.
//
// Additive lazy migration, like the other modules that grew the schema.
{
  const cols = db.prepare(`PRAGMA table_info(inventory)`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "removed_at")) {
    db.exec(`ALTER TABLE inventory ADD COLUMN removed_at TEXT`);
    // Pieces already taken out: the date the Audit Log recorded for their removal, if it did.
    db.exec(
      `UPDATE inventory
       SET removed_at = (SELECT MAX(a.created_at) FROM audit_log a WHERE a.action = 'inventory_remove' AND a.entity_type = 'inventory' AND a.entity_id = inventory.id)
       WHERE status IN ('damaged', 'lost', 'stolen', 'gifted', 'removed') AND removed_at IS NULL`
    );
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_inventory_removed_at
    AFTER UPDATE OF status ON inventory
    WHEN NEW.status IN ('damaged', 'lost', 'stolen', 'gifted', 'removed') AND OLD.status IN ('available', 'sold')
    BEGIN
      UPDATE inventory SET removed_at = datetime('now', '+330 minutes') WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_inventory_back_in_stock
    AFTER UPDATE OF status ON inventory
    WHEN NEW.status = 'available' AND OLD.status IN ('damaged', 'lost', 'stolen', 'gifted', 'removed')
    BEGIN
      UPDATE inventory SET removed_at = NULL WHERE id = NEW.id;
    END;
  `);
}

// What counts as shrinkage: a piece taken out for one of these reasons. (A piece returned to a supplier, or a borrowed piece that was
// never ours, is not a loss, so it has no place here.)
export const SHRINK_REASONS = ["Stolen", "Lost", "Damaged", "Other", "Gifted", "Staff Use"] as const;
export type ShrinkReason = (typeof SHRINK_REASONS)[number];
