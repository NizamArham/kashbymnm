import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { DATA_DIR } from "../lib/paths";
import { shopNowText, shopTodayText, utcStampToShop } from "../lib/shopTime";

// Single SQLite file — this IS the database. No server, no hosting, no cost.
// Lives at server/data/mm-clothing.db (or in DATA_DIR, when an installed copy sets one — see lib/paths.ts). Back it up by copying this one file.
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const DB_PATH = path.join(DATA_DIR, "mm-clothing.db");

export const db = new Database(DB_PATH);
db.pragma("foreign_keys = ON");
db.pragma("journal_mode = WAL"); // better concurrent read/write behavior

// The shop's clock, for SQL (see lib/shopTime.ts): the time stamps written everywhere ("created at", "today") are the SHOP's wall-clock time.
// A database that uses these in a column's DEFAULT can only be written to by a program that has registered them, which every part of this
// system does by opening the database here.
db.function("shop_now", () => shopNowText());
db.function("shop_today", () => shopTodayText());
db.function("shop_local", (utc: unknown) => utcStampToShop(typeof utc === "string" ? utc : null));

export default db;
