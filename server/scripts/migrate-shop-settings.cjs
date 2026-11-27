// Moves two things that used to be built into the program into the shop's own settings, so the program can be installed for other shops:
//
//   1. the shop's LOGO (it was embedded in client/src/lib/logoAsset.ts) → app_settings "logo"
//   2. the shop's WEBSITE (the waybill footer used "www.mnmclothing.lk" whenever Settings had none) → business_info.website, if it is blank
//
// Additive: nothing is deleted or overwritten (a logo or a website already set is left as it is). Run it ONCE on the live database before the
// program stops carrying the logo itself; running it again changes nothing.
//
//   node migrate-shop-settings.cjs            preview only
//   node migrate-shop-settings.cjs --apply    back up, change, verify
// Pass --db <file> to work on a copy.

const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const dbArg = args.indexOf("--db");
const DB_FILE = dbArg >= 0 ? args[dbArg + 1] : path.join(__dirname, "..", "data", "mm-clothing.db");
const LOGO_FILE = path.join(__dirname, "..", "..", "client", "src", "lib", "logoAsset.ts");
const WEBSITE = "www.mnmclothing.lk";
const ACTOR = "Claude (on the owner's instruction)";

const source = fs.readFileSync(LOGO_FILE, "utf8");
const dataUrl = source.match(/NAME_LOGO_PNG_BASE64\s*=\s*"(data:image\/png;base64,[A-Za-z0-9+/=]+)"/)?.[1];
const ratio = source.match(/NAME_LOGO_ASPECT_RATIO\s*=\s*([0-9]+)\s*\/\s*([0-9]+)/);
if (!dataUrl || !ratio) {
  console.error("Couldn't read the logo from " + LOGO_FILE);
  process.exit(1);
}
const aspect = Number(ratio[1]) / Number(ratio[2]);

const db = new Database(DB_FILE);
db.exec(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

const hasLogo = db.prepare(`SELECT 1 FROM app_settings WHERE key = 'logo'`).get();
const info = db.prepare(`SELECT id, business_name, website FROM business_info WHERE id = 1`).get();
const needWebsite = info && !(info.website && info.website.trim());

console.log(`Database: ${DB_FILE}`);
console.log(`Logo in the program: ${Math.round(dataUrl.length / 1024)} KB, ratio ${aspect.toFixed(3)}`);
console.log(`1. Logo in settings:      ${hasLogo ? "already there — left as it is" : "missing — will be added"}`);
console.log(`2. Website in Business Info: ${!info ? "no business info row — nothing to do" : needWebsite ? `blank — will be set to ${WEBSITE}` : `already "${info.website}" — left as it is`}`);

if (!APPLY) {
  console.log("\nPreview only — nothing was changed. Run with --apply to do it.");
  process.exit(0);
}
if (hasLogo && !needWebsite) {
  console.log("\nNothing to do.");
  process.exit(0);
}

(async () => {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const backup = `${DB_FILE}.bak-preShopSettings-${stamp}`;
  await db.backup(backup);
  console.log(`\nBackup saved: ${backup}`);

  const before = {
    sales: db.prepare(`SELECT COUNT(*) c FROM sales`).get().c,
    settings: db.prepare(`SELECT COUNT(*) c FROM app_settings`).get().c,
  };
  db.transaction(() => {
    if (!hasLogo) db.prepare(`INSERT INTO app_settings (key, value) VALUES ('logo', ?)`).run(JSON.stringify({ data_url: dataUrl, aspect }));
    if (needWebsite) db.prepare(`UPDATE business_info SET website = ? WHERE id = 1 AND (website IS NULL OR trim(website) = '')`).run(WEBSITE);
    db.prepare(`INSERT INTO audit_log (staff_id, staff_name, action, entity_type, entity_id, description) VALUES (NULL, ?, 'shop_settings_change', 'settings', NULL, ?)`).run(
      ACTOR,
      `Moved the shop's logo${needWebsite ? " and website" : ""} from the program into Settings`
    );
    const logo = db.prepare(`SELECT value FROM app_settings WHERE key = 'logo'`).get();
    if (!logo || JSON.parse(logo.value).data_url !== dataUrl) throw new Error("The logo wasn't saved correctly — rolled back.");
    if (db.prepare(`SELECT COUNT(*) c FROM sales`).get().c !== before.sales) throw new Error("Sales changed — rolled back.");
    if (db.prepare(`SELECT COUNT(*) c FROM app_settings`).get().c !== before.settings + (hasLogo ? 0 : 1)) throw new Error("Unexpected settings count — rolled back.");
  })();

  console.log("Done. Integrity check:", db.prepare(`PRAGMA integrity_check`).get().integrity_check);
  console.log("If anything looks wrong, restore the backup above.");
})().catch((e) => {
  console.error("Stopped: " + e.message);
  process.exitCode = 1;
});
