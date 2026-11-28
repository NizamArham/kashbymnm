import { db } from "../db/connection";

// A cheque we write can be for a supplier (their balance goes down) or "other" — a donation, say: no supplier, just a note saying where
// it went. Databases made before that need `cheques_issued` rebuilt once, because SQLite can't drop NOT NULL from supplier_id in place.
// The same step tidies a short-lived earlier shape (a "donation" purpose and a recipient name), folding that name into the note. Everything is
// copied across in one transaction and the row count is checked before it is kept; nothing else points at this table, so no other record
// is touched. Safe to run again: once the table has its final shape it does nothing.
function allowChequesWithoutSupplier() {
  const cols = db.prepare(`PRAGMA table_info(cheques_issued)`).all() as { name: string; notnull: number }[];
  if (cols.length === 0) return;
  const supplierRequired = cols.some((c) => c.name === "supplier_id" && c.notnull === 1);
  const hasPurpose = cols.some((c) => c.name === "purpose");
  const hasRecipient = cols.some((c) => c.name === "recipient_name");
  if (!supplierRequired && hasPurpose && !hasRecipient) return;

  // What goes into the new purpose and notes columns, from whichever shape the table has now.
  const purposeSql = hasPurpose ? `CASE WHEN purpose = 'supplier' THEN 'supplier' ELSE 'other' END` : `'supplier'`;
  const notesSql = hasRecipient
    ? `CASE WHEN COALESCE(purpose, 'supplier') <> 'supplier' AND recipient_name IS NOT NULL THEN recipient_name || COALESCE(' — ' || notes, '') ELSE notes END`
    : `notes`;

  const rebuild = db.transaction(() => {
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM cheques_issued`).get() as { n: number }).n;
    const seq = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'cheques_issued'`).get() as { seq: number } | undefined;

    db.exec(`
      CREATE TABLE cheques_issued_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cheque_number TEXT NOT NULL,
        bank_name TEXT NOT NULL,
        amount REAL NOT NULL,
        cheque_date TEXT NOT NULL,
        date_issued TEXT NOT NULL DEFAULT (shop_now()),
        supplier_id INTEGER REFERENCES suppliers(id),
        supplier_payment_id INTEGER REFERENCES supplier_payments(id),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','cleared','bounced')),
        cleared_at TEXT,
        bounced_at TEXT,
        bounced_reason TEXT,
        notes TEXT,
        is_crossed INTEGER NOT NULL DEFAULT 1,
        branch TEXT,
        payee_name TEXT,
        purpose TEXT NOT NULL DEFAULT 'supplier' CHECK (purpose IN ('supplier','other')),
        CHECK (purpose <> 'supplier' OR supplier_id IS NOT NULL)
      );
      INSERT INTO cheques_issued_new
        (id, cheque_number, bank_name, amount, cheque_date, date_issued, supplier_id, supplier_payment_id, status,
         cleared_at, bounced_at, bounced_reason, notes, is_crossed, branch, payee_name, purpose)
      SELECT id, cheque_number, bank_name, amount, cheque_date, date_issued, supplier_id, supplier_payment_id, status,
             cleared_at, bounced_at, bounced_reason, ${notesSql}, is_crossed, branch, payee_name, ${purposeSql}
      FROM cheques_issued;
    `);

    const after = (db.prepare(`SELECT COUNT(*) AS n FROM cheques_issued_new`).get() as { n: number }).n;
    if (after !== before) throw new Error(`Rebuilding cheques_issued copied ${after} of ${before} rows — nothing was changed`);

    db.exec(`
      DROP TABLE cheques_issued;
      ALTER TABLE cheques_issued_new RENAME TO cheques_issued;
      CREATE INDEX IF NOT EXISTS idx_cheques_issued_supplier ON cheques_issued(supplier_id);
      CREATE INDEX IF NOT EXISTS idx_cheques_issued_status ON cheques_issued(status);
    `);
    // A new cheque must never reuse the id of one that was once written and later deleted.
    if (seq) db.prepare(`UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'cheques_issued'`).run(seq.seq);
  });
  rebuild();
}

allowChequesWithoutSupplier();

export type ChequePurpose = "supplier" | "other";

// Every list of written cheques reads through this. An "other" cheque has no supplier, so it is a LEFT JOIN and supplier_name is null.
export const ISSUED_SELECT = `
  SELECT cheques_issued.*, suppliers.name AS supplier_name
  FROM cheques_issued
  LEFT JOIN suppliers ON suppliers.id = cheques_issued.supplier_id
`;
