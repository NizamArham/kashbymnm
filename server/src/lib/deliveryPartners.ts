import { db } from "../db/connection";
import { homeCountryKey } from "./shopSettings";

// `rider_direct` marks an on-demand order where the customer settles the
// ride with the rider themselves, so there is no fare for us to record or
// charge. It is its own flag (not another delivery_paid_by value) because
// that column's CHECK list can't be widened on a live table without
// rebuilding it. Added here, once, for databases created before it existed.
{
  const cols = db.prepare(`PRAGMA table_info(deliveries)`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "rider_direct")) {
    db.exec(`ALTER TABLE deliveries ADD COLUMN rider_direct INTEGER NOT NULL DEFAULT 0`);
  }
}

// A parcel going abroad has no Sri Lankan tariff to price it by — its courier charge is unknown until the courier quotes it, so
// checkout leaves it unpriced and the order carries `charge_pending` until it is entered (PUT /api/deliveries/:id/charge). Added
// here, once, for databases created before it existed.
{
  const cols = db.prepare(`PRAGMA table_info(deliveries)`).all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "charge_pending")) {
    db.exec(`ALTER TABLE deliveries ADD COLUMN charge_pending INTEGER NOT NULL DEFAULT 0`);
  }
}

// A courier that can't collect cash at the door (Sri Lanka Post EMS...) has collects_cod = 0: its parcels never carry a COD and it isn't part
// of courier settlement. charge_advance is what the customer has paid toward the delivery of such a parcel before the exact fare is known.
// Added here, once, for databases created before they existed.
{
  const partnerCols = db.prepare(`PRAGMA table_info(delivery_partners)`).all() as { name: string }[];
  if (partnerCols.length > 0 && !partnerCols.some((c) => c.name === "collects_cod")) {
    db.exec(`ALTER TABLE delivery_partners ADD COLUMN collects_cod INTEGER NOT NULL DEFAULT 1`);
  }
  const deliveryCols = db.prepare(`PRAGMA table_info(deliveries)`).all() as { name: string }[];
  if (deliveryCols.length > 0 && !deliveryCols.some((c) => c.name === "charge_advance")) {
    db.exec(`ALTER TABLE deliveries ADD COLUMN charge_advance REAL NOT NULL DEFAULT 0`);
  }
}

// An address with a country that isn't the shop's own is an overseas one (no country means a home address).
export function isOverseasCountry(country: string | null | undefined): boolean {
  const name = (country ?? "").trim();
  return !!name && name.toLowerCase().replace(/[^a-z]/g, "") !== homeCountryKey();
}

export interface DeliveryPartnerRow {
  code: string;
  name: string;
  kind: "courier" | "on_demand";
  waybill_code: string;
  tracking_url_template: string | null;
  base_fee: number;
  extra_kg_fee: number;
  collects_cod?: number;
  is_active: number;
  sort_order: number;
}

// Does this partner collect cash at the door and settle it with us? An on-demand rider hands the cash straight over, and a courier flagged
// collects_cod = 0 (EMS) never has any — neither is part of courier settlement.
export function holdsCod(partner: Pick<DeliveryPartnerRow, "kind" | "collects_cod"> | undefined | null): boolean {
  return !!partner && partner.kind !== "on_demand" && partner.collects_cod !== 0;
}

export function getPartner(code: string | null | undefined): DeliveryPartnerRow | undefined {
  if (!code) return undefined;
  return db.prepare(`SELECT * FROM delivery_partners WHERE code = ?`).get(code) as DeliveryPartnerRow | undefined;
}

// A courier's tariff: base_fee for the first kg, extra_kg_fee for each
// additional kg (rounded up — couriers bill by whole kg increments).
// The defaults are what every partner used before tariffs became
// per-partner, so an unknown/legacy partner behaves exactly as before.
export function tariffFor(
  partner: Pick<DeliveryPartnerRow, "base_fee" | "extra_kg_fee"> | undefined,
  weightKg: number | null | undefined
): number {
  const base = partner?.base_fee ?? 450;
  const extra = partner?.extra_kg_fee ?? 100;
  if (!weightKg || weightKg <= 0) return base;
  return base + Math.max(0, Math.ceil(weightKg - 1)) * extra;
}

// What a courier charges the customer for delivery by weight (the
// partner's own tariff), 0 if it's free or no weight is known.
export function calculateDeliveryFee(
  weightKg: number | undefined,
  isFree: boolean,
  partner?: Pick<DeliveryPartnerRow, "base_fee" | "extra_kg_fee">
): number {
  if (isFree || !weightKg || weightKg <= 0) return 0;
  return tariffFor(partner, weightKg);
}

// What delivering an online order costs the customer, worked out once —
// the payment math needs to know the fee (a customer who prepays the
// order AND its delivery isn't overpaying), and the delivery record
// itself needs the same figures. Shared by checkout and by re-assigning
// an order to a different partner, so both price it identically.
// Ordinary courier: fee from its weight tariff, waived if free.
// On-demand (Uber, PickMe...): the typed-in fare is charged to the
// customer unless the shop is bearing it ('shop' = free delivery).
// 'rider_direct' = the customer pays the rider themselves: nothing for
// us to charge or record.
// The fare may be left out when the ride isn't booked yet (billing or
// credit first, Flash later). Until it's entered the order is "awaiting
// fare" — nothing is charged for delivery and it can't be packed.
// A courier parcel going ABROAD isn't priced from the tariff at all (that is a
// Sri Lankan price): nothing is charged for delivery at checkout and the order is
// flagged "awaiting charge" until the charge is entered by hand. It can still be
// packed meanwhile. 'Free delivery' stays free.
export type OnDemandPaidBy = "customer" | "shop" | "rider_direct";

export function planDelivery(
  data: {
    package_weight_kg?: number;
    is_free_delivery: boolean;
    delivery_fare?: number;
    delivery_paid_by?: OnDemandPaidBy;
  },
  partner: DeliveryPartnerRow | undefined,
  opts: { abroad?: boolean } = {}
) {
  const isOnDemand = partner?.kind === "on_demand";
  const awaitingCharge = !!opts.abroad && !isOnDemand && !data.is_free_delivery;
  const choice: OnDemandPaidBy = data.delivery_paid_by ?? "customer";
  const riderDirect = isOnDemand && choice === "rider_direct";
  const knownFare = data.delivery_fare && data.delivery_fare > 0 ? data.delivery_fare : null;
  const paidBy = isOnDemand ? (riderDirect ? "customer" : choice) : null;
  const actualFare = isOnDemand && !riderDirect ? knownFare : null;
  const isFree = isOnDemand ? paidBy === "shop" : data.is_free_delivery;
  const fee = isOnDemand
    ? paidBy === "shop"
      ? 0
      : actualFare ?? 0
    : awaitingCharge
    ? 0
    : calculateDeliveryFee(data.package_weight_kg, data.is_free_delivery, partner);
  return {
    isOnDemand,
    paidBy,
    riderDirect,
    actualFare,
    awaitingFare: isOnDemand && !riderDirect && actualFare === null,
    awaitingCharge,
    isFree,
    fee,
  };
}
