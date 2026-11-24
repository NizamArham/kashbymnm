import { db } from "../db/connection";

// HELD PIECES: a piece borrowed from a supplier that has not been sold. Nothing is recorded in stock, no purchase is made and no product
// is created — it is only a line on the Not in stock page, so it is not forgotten. It ends one of three ways:
//   sold      it was sold at the till (the till offers the held pieces); the sale records it as a normal not-in-stock sale
//   returned  it went back to the supplier
//   kept      the shop decided to keep it: it becomes a normal piece of stock (and the supplier is owed its cost)
// (or `cancelled`, when it was entered by mistake).
//
// Additive lazy migration, like the other modules that grew the schema.
db.exec(`
  CREATE TABLE IF NOT EXISTS held_pieces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    -- an existing product, when it is one; otherwise just the name it was entered with
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    product_title TEXT NOT NULL,
    color TEXT,
    size TEXT,
    cost_price REAL NOT NULL DEFAULT 0,
    selling_price REAL NOT NULL DEFAULT 0,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'sold', 'returned', 'kept', 'cancelled')),
    -- the sale it was sold in / the piece of stock it became
    sale_id INTEGER REFERENCES sales(id),
    inventory_id INTEGER REFERENCES inventory(id),
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+330 minutes')),
    resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_held_pieces_status ON held_pieces(status);
`);

export interface HeldPiece {
  id: number;
  supplier_id: number;
  product_id: number | null;
  product_title: string;
  color: string | null;
  size: string | null;
  cost_price: number;
  selling_price: number;
  note: string | null;
  status: "held" | "sold" | "returned" | "kept" | "cancelled";
  sale_id: number | null;
  inventory_id: number | null;
  created_by: number | null;
  created_at: string;
  resolved_at: string | null;
}
