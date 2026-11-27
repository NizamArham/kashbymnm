import { db } from "../db/connection";

// COUNTRY PACKS — things that only make sense in one country and are therefore installed by setup, not built into every shop:
// the delivery partners (couriers and ride apps) that operate there. Anything a shop needs that isn't in a pack, an admin adds themselves
// (Shipments → Delivery partners).
//
// Sri Lanka: the couriers and ride apps the system was first built around. Fardar and CityPak also have live integrations (booking and
// tracking from inside the system); those switch on when the courier's API key is put in the settings file.

function installSriLankaCouriers(prefix: string) {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO delivery_partners (code, name, kind, waybill_code, tracking_url_template, sort_order) VALUES (?, ?, ?, ?, ?, ?)`
  );
  const rows: [string, string, "courier" | "on_demand", string | null][] = [
    ["CPAK", "CityPak", "courier", "https://track.citypak.lk/track?tracking_number={tracking}"],
    ["D2D", "Dropp", "courier", null],
    ["DEX", "DEX (Daraz Express)", "courier", "https://www.dex.com.pk/tracking?references={tracking}"],
    ["FDR", "Fardar", "courier", null],
    ["UBER", "Uber", "on_demand", null],
    ["PMF", "PickMe Flash", "on_demand", null],
  ];
  rows.forEach(([code, name, kind, tracking], i) => insert.run(code, name, kind, `${prefix} X ${code}`, tracking, i + 1));
}

const PACKS: Record<string, (prefix: string) => void> = {
  "sri lanka": installSriLankaCouriers,
};

// Installs the pack for this country, if there is one. Returns true if something was installed.
export function installCountryPack(country: string, waybillPrefix: string): boolean {
  const pack = PACKS[country.trim().toLowerCase()];
  if (!pack) return false;
  pack(waybillPrefix);
  return true;
}
