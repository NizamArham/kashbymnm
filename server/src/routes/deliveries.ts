import { Router } from "express";
import { z } from "zod";
import { db } from "../db/connection";
import { ApiError, asyncHandler } from "../lib/errors";
import { requireAuth } from "../lib/auth";
import { requireAdminOrApproval, approveIfNeeded, actorOf } from "../lib/approval";
import { applyReturnCharge } from "./courierReconciliation";
import { citypakCreateOrder } from "../lib/citypak";
import { fardarCreateParcel, fardarCityName, postalCodeOf } from "../lib/fardar";
import { syncCitypak } from "../lib/courierSync";
import { getPartner, planDelivery, isOverseasCountry, holdsCod, OnDemandPaidBy } from "../lib/deliveryPartners";
import { logAudit } from "../lib/auditLog";
import { cancelExchangeForSale, exchangeForSale, recentExchangesBySale, restockSaleUnits } from "../lib/exchanges";
import { liveCod } from "../lib/deliveryCod";
import { cur, homeCountryKey, shopName } from "../lib/shopSettings";

export const deliveriesRouter = Router();

// A delivery is international when its address has a country that isn't the shop's own (an address with no country is a home one).
// The country is letters only (see homeCountryKey), so it is safe to write into the query; it is read each time, so changing the shop's
// country in Settings applies at once.
const internationalSql = () => `(customer_addresses.country IS NOT NULL AND TRIM(customer_addresses.country) <> ''
  AND LOWER(REPLACE(TRIM(customer_addresses.country), ' ', '')) <> '${homeCountryKey()}')`;

// The shipping pipeline is for the cashier too: see the orders, pack and print the waybill, dispatch, check
// whether a parcel was delivered. What it costs and what the courier is owed (couriers, settlements, charges)
// lives in other, admin-only places. Inside the pipeline, the few steps that change money — switching courier,
// setting a fare, marking a parcel returned (the courier's return charge), creating a record by hand, or undoing a
// delivery that would take a payment back off an order — need an admin's password typed at the till.
deliveriesRouter.use(requireAuth);

const deliveryInput = z.object({
  sale_id: z.number().int().positive(),
  address_id: z.number().int().positive().optional(),
  courier_name: z.string().optional(),
  tracking_number: z.string().optional(),
  delivery_fee: z.number().nonnegative().default(0),
  notes: z.string().optional(),
});

function nextWaybillNumber(): string {
  const row = db
    .prepare(`SELECT waybill_number FROM deliveries WHERE waybill_number LIKE 'WB-%' ORDER BY id DESC LIMIT 1`)
    .get() as { waybill_number: string } | undefined;
  let nextNum = 1;
  if (row?.waybill_number) {
    const num = parseInt(row.waybill_number.split("-")[1], 10);
    if (!isNaN(num)) nextNum = num + 1;
  }
  return `WB-${String(nextNum).padStart(5, "0")}`;
}

// A dispatched parcel the courier couldn't deliver (nobody home, refused, unreachable) is on its way back: still 'dispatched' as far as
// the order goes, but marked here so it moves to "on the way back" until it reaches the shop and is put to Returned. Additive lazy
// migration — delivery_status has a fixed list of values that can't be widened on a live table.
if (!(db.prepare(`PRAGMA table_info(deliveries)`).all() as { name: string }[]).some((c) => c.name === "coming_back_at")) {
  db.exec(`ALTER TABLE deliveries ADD COLUMN coming_back_at TEXT`);
}

// GET /api/deliveries — optionally filter by ?status=
deliveriesRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const where = req.query.status ? "WHERE deliveries.delivery_status = ?" : "";
    const params = req.query.status ? [req.query.status] : [];

    const rows = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.date as sale_date, sales.total as sale_total,
                sales.amount_paid as sale_amount_paid, sales.customer_id as customer_id,
                customers.name as customer_name, customers.phone as customer_phone,
                customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city,
                customer_addresses.country, ${internationalSql()} AS is_international
         FROM deliveries
         JOIN sales ON sales.id = deliveries.sale_id
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         ${where}
         ORDER BY deliveries.id DESC`
      )
      .all(...params) as any[];
    // Exchanges ride along so a delivery that's also collecting an old item says so.
    const bySale = recentExchangesBySale();
    // An order paid since it was made no longer collects that money on delivery (see lib/deliveryCod).
    res.json(rows.map((r) => ({ ...r, cod_amount: liveCod(r, { total: r.sale_total, amount_paid: r.sale_amount_paid }), exchange: bySale.get(r.sale_id) ?? null })));
  })
);

// GET /api/deliveries/coming-back — the dispatched parcels that couldn't be delivered and are on their way back to the shop (an exchange's
// replacement parcel is one too).
deliveriesRouter.get(
  "/coming-back",
  asyncHandler(async (_req, res) => {
    const rows = db
      .prepare(
        `SELECT d.id, d.sale_id, d.coming_back_at, d.cod_amount, d.waybill_number, d.tracking_number,
                s.invoice, s.total AS sale_total, c.name AS customer_name,
                COALESCE(dp.name, d.delivery_partner) AS partner_name
         FROM deliveries d
         JOIN sales s ON s.id = d.sale_id
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN delivery_partners dp ON dp.code = d.delivery_partner
         WHERE d.coming_back_at IS NOT NULL AND d.delivery_status = 'dispatched'
         ORDER BY d.coming_back_at DESC`
      )
      .all() as any[];
    const itemsOf = db.prepare(
      `SELECT COALESCE(p.product_title, si.product_snapshot) AS title, i.size, i.color, si.unit_price
       FROM sale_items si LEFT JOIN inventory i ON i.id = si.inventory_id LEFT JOIN products p ON p.id = i.product_id
       WHERE si.sale_id = ?`
    );
    res.json(rows.map((r) => ({ ...r, items: itemsOf.all(r.sale_id), exchange: exchangeForSale(r.sale_id) })));
  })
);

// PUT /api/deliveries/:id/coming-back — the courier couldn't deliver it (or the customer refused): it's on its way back. No money or
// stock moves yet; that happens when it reaches the shop and is put to Returned (PUT /:id/return).
deliveriesRouter.put(
  "/:id/coming-back",
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT d.*, s.invoice FROM deliveries d JOIN sales s ON s.id = d.sale_id WHERE d.id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (existing.delivery_status !== "dispatched") throw new ApiError(409, "Only a dispatched parcel can be on its way back.");
    if (existing.coming_back_at) throw new ApiError(409, "This parcel is already marked as on its way back.");
    db.prepare(`UPDATE deliveries SET coming_back_at = shop_now() WHERE id = ?`).run(existing.id);
    logAudit(actorOf(req), "delivery_coming_back", "sale", existing.sale_id, `${existing.invoice}: couldn't be delivered — on its way back to the shop`);
    res.json(db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(existing.id));
  })
);

// PUT /api/deliveries/:id/coming-back/undo — the courier will try again after all.
deliveriesRouter.put(
  "/:id/coming-back/undo",
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT d.*, s.invoice FROM deliveries d JOIN sales s ON s.id = d.sale_id WHERE d.id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (!existing.coming_back_at) throw new ApiError(409, "This parcel isn't marked as on its way back.");
    db.prepare(`UPDATE deliveries SET coming_back_at = NULL WHERE id = ?`).run(existing.id);
    logAudit(actorOf(req), "delivery_coming_back_undo", "sale", existing.sale_id, `${existing.invoice}: back to dispatched — the courier will try again`);
    res.json(db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(existing.id));
  })
);

// GET /api/deliveries/:id — includes sale items, needed for the waybill
deliveriesRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const row = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.date as sale_date, sales.total as sale_total,
                sales.amount_paid as sale_amount_paid, sales.customer_id as customer_id,
                customers.name as customer_name, customers.phone as customer_phone,
                customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city,
                customer_addresses.country, ${internationalSql()} AS is_international
         FROM deliveries
         JOIN sales ON sales.id = deliveries.sale_id
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!row) throw new ApiError(404, "Delivery not found");

    const items = db
      .prepare(
        `SELECT sale_items.*, COALESCE(products.product_title, sale_items.product_snapshot) as product_title,
                products.brand, inventory.sku, inventory.size, inventory.color
         FROM sale_items
         LEFT JOIN inventory ON inventory.id = sale_items.inventory_id
         LEFT JOIN products ON products.id = inventory.product_id
         WHERE sale_items.sale_id = ?`
      )
      .all(row.sale_id);

    res.json({ ...row, cod_amount: liveCod(row, { total: row.sale_total, amount_paid: row.sale_amount_paid }), items, exchange: exchangeForSale(row.sale_id) });
  })
);

// POST /api/deliveries — create a delivery record for a sale
deliveriesRouter.post(
  "/",
  requireAdminOrApproval("Creating a delivery record"),
  asyncHandler(async (req, res) => {
    const data = deliveryInput.parse(req.body);

    const sale = db.prepare(`SELECT id FROM sales WHERE id = ?`).get(data.sale_id);
    if (!sale) throw new ApiError(400, "Referenced sale does not exist");

    if (data.address_id) {
      const address = db
        .prepare(`SELECT id FROM customer_addresses WHERE id = ?`)
        .get(data.address_id);
      if (!address) throw new ApiError(400, "Referenced address does not exist");
    }

    const result = db
      .prepare(
        `INSERT INTO deliveries (sale_id, address_id, courier_name, tracking_number, delivery_fee, notes)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.sale_id,
        data.address_id ?? null,
        data.courier_name ?? null,
        data.tracking_number ?? null,
        data.delivery_fee,
        data.notes ?? null
      );

    const created = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(result.lastInsertRowid);
    res.status(201).json(created);
  })
);

// PUT /api/deliveries/:id/address — switches this order to a different one
// of the customer's saved addresses. Needed because the address on a
// delivery is fixed at order time (whichever one was picked at checkout),
// so a customer with 2+ saved addresses — or one whose attached address
// turns out to be missing/incomplete — otherwise has no way to be
// corrected here before confirming.
deliveriesRouter.put(
  "/:id/address",
  asyncHandler(async (req, res) => {
    const { address_id } = z.object({ address_id: z.number().int().positive() }).parse(req.body);

    const delivery = db
      .prepare(`SELECT deliveries.id, sales.customer_id FROM deliveries JOIN sales ON sales.id = deliveries.sale_id WHERE deliveries.id = ?`)
      .get(req.params.id) as { id: number; customer_id: number | null } | undefined;
    if (!delivery) throw new ApiError(404, "Delivery not found");

    const address = db.prepare(`SELECT id FROM customer_addresses WHERE id = ? AND customer_id = ?`).get(address_id, delivery.customer_id);
    if (!address) throw new ApiError(400, "That address doesn't belong to this order's customer");

    db.prepare(`UPDATE deliveries SET address_id = ? WHERE id = ?`).run(address_id, req.params.id);
    const updated = db
      .prepare(
        `SELECT deliveries.*, customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city,
                customer_addresses.country, ${internationalSql()} AS is_international
         FROM deliveries
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id);
    res.json(updated);
  })
);

// POST /api/deliveries/:id/citypak-order — creates the shipment on
// CityPak's side via their API (rather than staff creating it manually
// on CityPak's own portal and pasting the tracking number back here).
// Only valid for orders already assigned to CityPak as the delivery
// partner; the returned tracking number is handed back to the client to
// feed into the normal /pack flow exactly as a manually-typed one would.
deliveriesRouter.post(
  "/:id/citypak-order",
  asyncHandler(async (req, res) => {
    const delivery = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.customer_id, sales.total as sale_total, sales.amount_paid as sale_amount_paid,
                customers.name as customer_name, customers.phone as customer_phone,
                customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city,
                customer_addresses.country, ${internationalSql()} AS is_international
         FROM deliveries
         JOIN sales ON sales.id = deliveries.sale_id
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!delivery) throw new ApiError(404, "Delivery not found");
    if (delivery.delivery_partner !== "CPAK") {
      throw new ApiError(400, "This order isn't assigned to CityPak as its delivery partner");
    }
    if (delivery.is_international) {
      throw new ApiError(400, `CityPak delivers within Sri Lanka only — this order is going to ${delivery.country}. Use an international courier and type its tracking number.`);
    }
    if (!delivery.address_line1 || !delivery.city) {
      throw new ApiError(400, "This order has no delivery address on file");
    }
    if (!delivery.customer_phone) {
      throw new ApiError(400, "This order's customer has no phone number on file");
    }

    const business = db.prepare(`SELECT * FROM business_info LIMIT 1`).get() as any;
    if (!business?.address_line1 || !business?.city || !business?.phone) {
      throw new ApiError(400, "Add your business address, city, and phone in General Settings before creating CityPak shipments");
    }

    const weightKg = delivery.package_weight_kg && delivery.package_weight_kg > 0 ? delivery.package_weight_kg : 0.5;

    const result = await citypakCreateOrder({
      reference: delivery.invoice,
      from_name: business.business_name || (shopName() || "Your shop"),
      from_address_line_1: business.address_line1,
      from_address_line_2: business.address_line2 || undefined,
      from_address_line_4: business.city,
      from_contact_name: business.business_name || (shopName() || "Your shop"),
      from_contact_1: business.phone,
      to_name: delivery.customer_name || "Customer",
      to_address_line_1: delivery.address_line1,
      to_address_line_2: delivery.address_line2 || undefined,
      to_address_line_4: delivery.city,
      to_contact_name: delivery.customer_name || "Customer",
      to_contact_1: delivery.customer_phone,
      // An exchange tells the courier, in words, to bring the old items back (CityPak
      // has no exchange flag of its own — the description is what its rider sees).
      description: `${exchangeForSale(delivery.sale_id)?.status === "awaiting_pickup" ? "EXCHANGE - collect the return package. " : ""}Order ${delivery.invoice}`.slice(0, 128),
      weight_g: Math.round(weightKg * 1000),
      cash_on_delivery_amount: liveCod(delivery, { total: delivery.sale_total, amount_paid: delivery.sale_amount_paid }) || 0,
      number_of_pieces: 1,
    });

    db.prepare(`UPDATE deliveries SET citypak_order_id = ? WHERE id = ?`).run(result.order_id, req.params.id);

    res.json({ tracking_number: result.tracking_number, order_id: result.order_id });
  })
);

// Sri Lankan mobile/landline numbers are stored however they were typed
// (often without the leading 0, e.g. 775441297) — Fardar wants the usual
// 10-digit form, so numbers are tidied to that before they're sent.
function toLocalPhone(raw: string | null | undefined): string {
  const digits = (raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("94") && digits.length === 11) return `0${digits.slice(2)}`;
  if (digits.length === 9) return `0${digits}`;
  return digits;
}

// POST /api/deliveries/:id/fardar-order — creates the parcel on Fardar's
// side via their API and hands back the waybill number to use as this
// order's tracking number (the same role as /citypak-order). Our own
// waybill label is still what gets printed. The tracking number is saved
// on the delivery straight away: Fardar has no way for this system to
// cancel a parcel, so a second click (or reopening the window) must not
// quietly book a duplicate.
deliveriesRouter.post(
  "/:id/fardar-order",
  asyncHandler(async (req, res) => {
    const delivery = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.total as sale_total, sales.amount_paid as sale_amount_paid,
                customers.name as customer_name, customers.phone as customer_phone, customers.phone2 as customer_phone2,
                customer_addresses.address_line1, customer_addresses.address_line2, customer_addresses.city,
                customer_addresses.country, ${internationalSql()} AS is_international
         FROM deliveries
         JOIN sales ON sales.id = deliveries.sale_id
         LEFT JOIN customers ON customers.id = sales.customer_id
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!delivery) throw new ApiError(404, "Delivery not found");
    if (delivery.delivery_partner !== "FDR") {
      throw new ApiError(400, "This order isn't assigned to Fardar as its delivery partner");
    }
    if (delivery.is_international) {
      throw new ApiError(400, `Fardar delivers within Sri Lanka only — this order is going to ${delivery.country}. Use an international courier and type its tracking number.`);
    }
    if (delivery.tracking_number && delivery.tracking_number !== delivery.invoice) {
      throw new ApiError(
        409,
        `This order already has a Fardar waybill (${delivery.tracking_number}) — use that rather than booking a second parcel.`
      );
    }
    if (!delivery.address_line1 || !delivery.city) {
      throw new ApiError(400, "This order has no delivery address on file");
    }
    const phone1 = toLocalPhone(delivery.customer_phone);
    if (!phone1) throw new ApiError(400, "This order's customer has no phone number on file");

    // One entry per product, quantities added up — the same grouping the
    // bill and the waybill label use.
    const itemRows = db
      .prepare(
        `SELECT COALESCE(products.product_title, sale_items.product_snapshot, 'Item') AS title, SUM(sale_items.quantity) AS qty
         FROM sale_items
         LEFT JOIN inventory ON inventory.id = sale_items.inventory_id
         LEFT JOIN products ON products.id = inventory.product_id
         WHERE sale_items.sale_id = ?
         GROUP BY title`
      )
      .all(delivery.sale_id) as { title: string; qty: number }[];
    // An exchange order is booked with Fardar as an exchange: the rider delivers the new
    // items and collects the old ones on the same visit. (Their API takes an exchange flag.)
    const isExchange = exchangeForSale(delivery.sale_id)?.status === "awaiting_pickup";
    const itemsText = itemRows.map((r) => `${r.title} x${r.qty}`).join(", ") || `Order ${delivery.invoice}`;
    const description = (isExchange ? `EXCHANGE - ${itemsText}` : itemsText).slice(0, 150);

    const phone2 = toLocalPhone(delivery.customer_phone2);
    const booking = await fardarCreateParcel({
      order_id: delivery.invoice,
      parcel_weight: delivery.package_weight_kg && delivery.package_weight_kg > 0 ? delivery.package_weight_kg : 0.5,
      parcel_description: description,
      recipient_name: delivery.customer_name || "Customer",
      recipient_contact_1: phone1,
      recipient_contact_2: phone2 && phone2 !== phone1 ? phone2 : undefined,
      // The postal code rides on the end of the address, since Fardar's city
      // field must be the plain place name.
      recipient_address: [delivery.address_line1, delivery.address_line2, postalCodeOf(String(delivery.city))].filter(Boolean).join(", "),
      recipient_city: fardarCityName(String(delivery.city)),
      // What the courier collects on delivery (0 when it's prepaid).
      amount: liveCod(delivery, { total: delivery.sale_total, amount_paid: delivery.sale_amount_paid }) || 0,
      exchange: isExchange,
    });

    db.prepare(`UPDATE deliveries SET tracking_number = ? WHERE id = ?`).run(booking.waybill, delivery.id);
    // `notice` says what Fardar wouldn't take, so the pack screen can tell the person — the parcel itself is booked either way.
    res.json({
      tracking_number: booking.waybill,
      ...(booking.droppedSecondPhone ? { notice: `Fardar didn't accept the customer's second phone number, so the parcel was booked with ${phone1} only.` } : {}),
    });
  })
);

// POST /api/deliveries/sync-couriers — ask CityPak right now where the
// open parcels are, instead of waiting for the automatic check. (Fardar
// has no lookup — it sends its updates to /api/webhooks/fardar itself.)
deliveriesRouter.post(
  "/sync-couriers",
  asyncHandler(async (_req, res) => {
    if (!process.env.CITYPAK_API_TOKEN) {
      throw new ApiError(400, "CityPak isn't configured — add CITYPAK_BASE_URL and CITYPAK_API_TOKEN to server/.env, then restart the server.");
    }
    res.json(await syncCitypak());
  })
);

// Re-prices an on-demand order from a fare / who-pays choice, the same way
// checkout does. A credit order only ever collects the fee on delivery; an
// ordinary one owes whatever was unpaid, adjusted by how the delivery
// charge changed. Shared by "change partner" and "set the fare later".
function repriceOnDemand(
  d: any,
  partner: ReturnType<typeof getPartner>,
  choice: { delivery_fare?: number; delivery_paid_by?: OnDemandPaidBy }
) {
  const plan = planDelivery({ is_free_delivery: false, ...choice }, partner);
  if (d.fee_paid > plan.fee) {
    throw new ApiError(
      409,
      `The customer already paid ${cur()}${d.fee_paid.toLocaleString()} for delivery, which is more than the ${cur()}${plan.fee.toLocaleString()} this would charge — choose "Customer pays" with a fare of at least that.`
    );
  }
  const cod = d.sale_payment_method === "credit" ? plan.fee : Math.max(0, d.cod_amount - d.delivery_fee + plan.fee);
  return { plan, cod };
}

const onDemandPaidBy = z.enum(["customer", "shop", "rider_direct"]);

// PUT /api/deliveries/:id/partner — switch which delivery partner an
// order ships with, any time before the courier actually has it
// (pending or packed — once dispatched, COD and settlement are already
// tied to that courier).
// - Another courier: only the partner changes. The delivery charge the
//   customer was quoted (and any COD) is left exactly as agreed — the
//   courier's own cost is worked out from ITS tariff at settlement.
// - Uber / PickMe-style on-demand: priced the same way POS does it —
//   the fare is typed in (or left for later), plus who pays (customer /
//   free / we pay now / customer pays the rider).
// The previous courier's tracking number and waybill no longer mean
// anything, so they're cleared (a packed order goes back to pending to
// get a fresh waybill) and the old details are kept in the notes.
deliveriesRouter.put(
  "/:id/partner",
  requireAdminOrApproval("Switching a parcel's courier"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        delivery_partner: z.string().min(1),
        delivery_fare: z.number().nonnegative().optional(),
        delivery_paid_by: onDemandPaidBy.optional(),
      })
      .parse(req.body);

    const d = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.is_voided, sales.payment_method AS sale_payment_method,
                sales.total AS sale_total, sales.amount_paid AS sale_amount_paid
         FROM deliveries JOIN sales ON sales.id = deliveries.sale_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!d) throw new ApiError(404, "Delivery not found");
    if (d.is_voided) throw new ApiError(409, "This order's sale was voided — there's nothing to reassign.");
    if (d.delivery_status !== "pending" && d.delivery_status !== "packed") {
      throw new ApiError(409, `This order is already ${d.delivery_status} — the courier has it, so its partner can't be changed anymore.`);
    }

    const partner = getPartner(data.delivery_partner);
    if (!partner || !partner.is_active) throw new ApiError(400, "That delivery partner isn't available — pick another one.");
    if (partner.code === d.delivery_partner) throw new ApiError(400, `This order is already assigned to ${partner.name}.`);
    const oldPartner = getPartner(d.delivery_partner);

    let fee: number = d.delivery_fee;
    // What the new courier collects at the door. A courier that takes no COD (EMS) never carries one; coming back from one, the
    // unpaid part of the order (which it could not collect) becomes COD again, plus the delivery fee.
    const oldNoCod = oldPartner?.kind === "courier" && !holdsCod(oldPartner);
    const newNoCod = partner.kind === "courier" && !holdsCod(partner);
    const unpaid = Math.max(0, (d.sale_total ?? 0) - (d.sale_amount_paid ?? 0));
    const codBefore: number = oldNoCod ? (d.sale_payment_method === "credit" ? d.delivery_fee : unpaid + d.delivery_fee) : d.cod_amount;
    let cod: number = newNoCod ? 0 : codBefore;
    let isFree: number = d.is_free_delivery;
    let paidBy: string | null = null;
    // An exact fare typed in for one courier (an overseas parcel) goes with the parcel to another courier; a ride-app fare does not.
    let actualFare: number | null = partner.kind === "courier" && oldPartner?.kind === "courier" ? d.actual_fare : null;
    let riderDirect = 0;

    if (partner.kind === "on_demand") {
      const priced = repriceOnDemand({ ...d, cod_amount: codBefore }, partner, data);
      cod = priced.cod;
      fee = priced.plan.fee;
      isFree = priced.plan.isFree ? 1 : 0;
      paidBy = priced.plan.paidBy;
      actualFare = priced.plan.actualFare;
      riderDirect = priced.plan.riderDirect ? 1 : 0;
    }

    const trackingBefore: string | null = d.tracking_number && d.tracking_number !== d.invoice ? d.tracking_number : null;
    const note = `Reassigned from ${oldPartner?.name ?? d.delivery_partner ?? "no partner"}${
      trackingBefore ? ` (tracking ${trackingBefore})` : ""
    } to ${partner.name}`;

    db.prepare(
      `UPDATE deliveries
       SET delivery_partner = ?, delivery_fee = ?, cod_amount = ?, is_free_delivery = ?,
           delivery_paid_by = ?, actual_fare = ?, rider_direct = ?,
           charge_pending = CASE WHEN ? THEN 0 ELSE charge_pending END,
           tracking_number = ?, citypak_order_id = NULL,
           delivery_status = 'pending', waybill_number = NULL, packed_at = NULL,
           notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || char(10) || ? END
       WHERE id = ?`
    ).run(
      partner.code,
      fee,
      cod,
      isFree,
      paidBy,
      actualFare,
      riderDirect,
      // an on-demand app is priced by its fare instead, so a "charge to add" no longer applies
      partner.kind === "on_demand" ? 1 : 0,
      // an on-demand app has no tracking numbers, so the invoice number
      // stands in; a courier gets its own once the waybill is generated
      partner.kind === "on_demand" ? d.invoice : null,
      note,
      note,
      d.id
    );

    logAudit(actorOf(req), "delivery_partner_change", "delivery", d.id, `${d.invoice}: ${note}`);
    res.json(db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(d.id));
  })
);

// PUT /api/deliveries/:id/fare — set (or correct) the fare of an on-demand
// order once it's known: billed or credited first, Flash booked later. It
// re-prices exactly like checkout would have — the customer is charged the
// fare unless "we pay" — and the order stops being "awaiting fare", so it
// can be packed. Also the way to switch to "customer pays the rider" when
// it turns out there's no fare for us to record. Allowed until the order is
// delivered (the rider's fare is often confirmed after pick-up).
deliveriesRouter.put(
  "/:id/fare",
  requireAdminOrApproval("Setting a delivery fare"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        delivery_fare: z.number().nonnegative().optional(),
        delivery_paid_by: onDemandPaidBy.optional(),
      })
      .parse(req.body);

    const d = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.is_voided, sales.payment_method AS sale_payment_method
         FROM deliveries JOIN sales ON sales.id = deliveries.sale_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!d) throw new ApiError(404, "Delivery not found");
    if (d.is_voided) throw new ApiError(409, "This order's sale was voided — there's nothing to price.");
    if (!["pending", "packed", "dispatched"].includes(d.delivery_status)) {
      throw new ApiError(409, `This order is already ${d.delivery_status} — its fare can't be changed anymore.`);
    }
    const partner = getPartner(d.delivery_partner);
    if (partner?.kind !== "on_demand") {
      throw new ApiError(400, "Only Uber / PickMe-style orders have a fare — a courier's charge comes from its tariff.");
    }

    const choice: OnDemandPaidBy = data.delivery_paid_by ?? (d.rider_direct ? "rider_direct" : d.delivery_paid_by ?? "customer");
    if (choice !== "rider_direct" && !(data.delivery_fare && data.delivery_fare > 0)) {
      throw new ApiError(400, `Enter the delivery fare for ${partner.name}.`);
    }
    const { plan, cod } = repriceOnDemand(d, partner, { delivery_fare: data.delivery_fare, delivery_paid_by: choice });

    db.prepare(
      `UPDATE deliveries
       SET delivery_fee = ?, cod_amount = ?, is_free_delivery = ?, delivery_paid_by = ?, actual_fare = ?, rider_direct = ?
       WHERE id = ?`
    ).run(plan.fee, cod, plan.isFree ? 1 : 0, plan.paidBy, plan.actualFare, plan.riderDirect ? 1 : 0, d.id);

    const what = plan.riderDirect
      ? "customer pays the rider directly"
      : `fare ${cur()}${plan.actualFare!.toLocaleString()}, ${plan.paidBy === "shop" ? "we pay (free delivery)" : "charged to the customer"}`;
    logAudit(actorOf(req), "delivery_fare_set", "delivery", d.id, `${d.invoice} (${partner.name}): ${what}`);
    res.json(db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(d.id));
  })
);

// PUT /api/deliveries/:id/charge — set (or correct) the delivery charge of a parcel going ABROAD. Checkout doesn't price those (a
// Sri Lankan tariff means nothing overseas): the order is made with no delivery charge and flagged `charge_pending`, and the
// courier's real fare is typed in here once it's known — it can be packed meanwhile. 'customer' charges the customer the fare;
// 'shop' = free delivery, we pay it (the fare is then optional, kept as our cost). Allowed until the order is delivered (the exact
// fare often comes after the parcel is booked).
// Where the courier collects the money (it takes COD), the charge is added to what is collected at the door. A courier that takes
// no COD (EMS) collects nothing: the customer settles the charge with us directly, so COD stays 0 and `charge_advance` records what
// they have already paid us toward it, to set the exact fare against.
deliveriesRouter.put(
  "/:id/charge",
  requireAdminOrApproval("Setting a delivery charge"),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        delivery_charge: z.number().nonnegative().optional(),
        paid_by: z.enum(["customer", "shop"]),
        charge_advance: z.number().nonnegative().optional(),
      })
      .parse(req.body);

    const d = db
      .prepare(
        `SELECT deliveries.*, sales.invoice, sales.is_voided, sales.payment_method AS sale_payment_method, customer_addresses.country AS address_country
         FROM deliveries JOIN sales ON sales.id = deliveries.sale_id
         LEFT JOIN customer_addresses ON customer_addresses.id = deliveries.address_id
         WHERE deliveries.id = ?`
      )
      .get(req.params.id) as any;
    if (!d) throw new ApiError(404, "Delivery not found");
    if (d.is_voided) throw new ApiError(409, "This order's sale was voided — there's nothing to price.");
    if (!["pending", "packed", "dispatched"].includes(d.delivery_status)) {
      throw new ApiError(409, `This order is already ${d.delivery_status} — its delivery charge can't be changed anymore.`);
    }
    const partner = getPartner(d.delivery_partner);
    if (partner?.kind === "on_demand") {
      throw new ApiError(400, "Uber / PickMe-style orders have a fare — use Add fare for those.");
    }
    if (!d.charge_pending && !isOverseasCountry(d.address_country)) {
      throw new ApiError(400, "Only a parcel going abroad has its delivery charge added by hand — a local courier's charge comes from its tariff.");
    }
    if (data.paid_by === "customer" && !(data.delivery_charge && data.delivery_charge > 0)) {
      throw new ApiError(400, "Enter the delivery charge.");
    }

    const noCod = !holdsCod(partner);
    const fee = data.paid_by === "customer" ? data.delivery_charge! : 0;
    const fare = data.delivery_charge && data.delivery_charge > 0 ? data.delivery_charge : null;
    if (d.fee_paid > fee) {
      throw new ApiError(
        409,
        `The customer already paid ${cur()}${d.fee_paid.toLocaleString()} for delivery, which is more than the ${cur()}${fee.toLocaleString()} this would charge — enter at least that.`
      );
    }
    // A credit order only ever collects the delivery charge on delivery; an ordinary one owes whatever was unpaid, adjusted by how the
    // delivery charge changed — the same rule checkout and "set the fare later" use. A courier that takes no COD collects nothing.
    const cod = noCod ? 0 : d.sale_payment_method === "credit" ? fee : Math.max(0, d.cod_amount - d.delivery_fee + fee);
    // What the customer has already paid toward it (only tracked where the charge isn't collected by the courier).
    const advance = noCod ? data.charge_advance ?? d.charge_advance ?? 0 : 0;

    db.prepare(
      `UPDATE deliveries SET delivery_fee = ?, cod_amount = ?, is_free_delivery = ?, actual_fare = ?, charge_advance = ?, charge_pending = 0 WHERE id = ?`
    ).run(fee, cod, data.paid_by === "shop" ? 1 : 0, fare, advance, d.id);

    const owed = fee - advance;
    logAudit(
      actorOf(req),
      "delivery_charge_set",
      "delivery",
      d.id,
      `${d.invoice} (${partner?.name ?? d.delivery_partner ?? "no partner"}${d.address_country ? `, to ${String(d.address_country).trim()}` : ""}): ${
        data.paid_by === "shop"
          ? `free for the customer — we pay${fare ? ` (fare ${cur()}${fare.toLocaleString()})` : ""}`
          : `delivery charge ${cur()}${fee.toLocaleString()}${noCod ? "" : " added to the customer's bill"}`
      }${
        noCod
          ? `; customer has paid ${cur()}${advance.toLocaleString()} toward it — ${
              owed > 0 ? `${cur()}${owed.toLocaleString()} still owed` : owed < 0 ? `${cur()}${(-owed).toLocaleString()} left over` : "settled"
            }`
          : ""
      }`
    );
    res.json(db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(d.id));
  })
);

// PUT /api/deliveries/:id/pack — Pending -> Packed, generates the waybill
// number. This is the "Generate Waybill" action from the Pending tab.
// The address is reviewable (and switchable, to another of the
// customer's saved ones) right there in the same modal before packing,
// so there's no separate "confirm address" gate to pass first.
deliveriesRouter.put(
  "/:id/pack",
  asyncHandler(async (req, res) => {
    const data = z.object({ courier_name: z.string().optional(), tracking_number: z.string().optional() }).parse(req.body);
    const existing = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (existing.delivery_status !== "pending") {
      throw new ApiError(409, `This order is already ${existing.delivery_status} — only pending orders can be packed.`);
    }

    // An on-demand order billed before its ride was booked has no fare yet
    // — it waits here, on hold, until the fare is entered (or switched to
    // "customer pays the rider").
    const onDemand = getPartner(existing.delivery_partner)?.kind === "on_demand";
    if (onDemand && !existing.rider_direct && existing.actual_fare == null) {
      throw new ApiError(409, "This order is on hold — the delivery fare isn't entered yet. Add the fare first, then pack it.");
    }

    const waybill_number = nextWaybillNumber();
    db.prepare(
      `UPDATE deliveries
       SET delivery_status = 'packed', waybill_number = ?, packed_at = shop_now(),
           address_confirmed = 1, address_confirmed_at = shop_now(),
           courier_name = COALESCE(?, courier_name), tracking_number = COALESCE(?, tracking_number)
       WHERE id = ?`
    ).run(waybill_number, data.courier_name ?? null, data.tracking_number ?? null, req.params.id);

    const updated = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/deliveries/:id/dispatch — Packed -> Dispatched
deliveriesRouter.put(
  "/:id/dispatch",
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (existing.delivery_status !== "packed") {
      throw new ApiError(409, "Only packed orders (with a waybill) can be dispatched.");
    }

    // The courier takes the parcel with whatever it's meant to collect right now — an order the customer has
    // since paid goes out as paid — and that is the figure settlement works from from here on.
    const sale = db.prepare(`SELECT total, amount_paid FROM sales WHERE id = ?`).get(existing.sale_id) as { total: number; amount_paid: number };
    db.prepare(
      `UPDATE deliveries SET delivery_status = 'dispatched', cod_amount = ?, dispatched_at = shop_now() WHERE id = ?`
    ).run(liveCod(existing, sale), req.params.id);
    const updated = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/deliveries/:id/deliver — Dispatched -> Delivered
deliveriesRouter.put(
  "/:id/deliver",
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (existing.delivery_status !== "dispatched") {
      throw new ApiError(409, "Only dispatched orders can be marked delivered.");
    }
    // A parcel that went abroad without its delivery charge can't be priced after it's delivered, so it has to be added first.
    if (existing.charge_pending) {
      throw new ApiError(409, "This parcel went abroad and its delivery charge isn't added yet — add the charge first, then mark it delivered.");
    }

    db.prepare(`UPDATE deliveries SET delivery_status = 'delivered', delivery_date = shop_now() WHERE id = ?`).run(req.params.id);
    const updated = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

// PUT /api/deliveries/:id/undeliver — Delivered -> Dispatched, for a parcel marked
// delivered by mistake (the courier still has it, or it's been rescheduled). Marking it
// delivered counted its COD as collected and let a courier settlement mark the order paid,
// so putting it back also takes that payment back off the order — otherwise the customer
// would look settled for money that was never collected.
deliveriesRouter.put(
  "/:id/undeliver",
  asyncHandler(async (req, res) => {
    const existing = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (existing.delivery_status !== "delivered") {
      throw new ApiError(409, "Only a parcel marked delivered can be put back to dispatched.");
    }
    const sale = db.prepare(`SELECT * FROM sales WHERE id = ?`).get(existing.sale_id) as any;
    if (!sale) throw new ApiError(404, "Sale not found");

    // Once something has come back from this order, it has really been delivered.
    const returned = db
      .prepare(`SELECT 1 FROM returns r JOIN sale_items si ON si.id = r.sale_item_id WHERE si.sale_id = ? LIMIT 1`)
      .get(sale.id);
    if (returned) throw new ApiError(409, "Items from this order have already been returned, so it can't be put back to dispatched.");
    const exchange = exchangeForSale(sale.id) as any;
    if (exchange && exchange.status !== "awaiting_pickup") {
      throw new ApiError(409, "The old items of this exchange have already been dealt with, so it can't be put back to dispatched.");
    }

    // A courier settlement recorded after the delivery marks the order paid for the COD that was
    // collected on it — that's the part to take back. (Prepaid and credit orders collect no COD
    // for the order itself, so nothing was ever paid that way.)
    let takenBack = 0;
    const partner = existing.delivery_partner
      ? (db.prepare(`SELECT kind FROM delivery_partners WHERE code = ?`).get(existing.delivery_partner) as { kind: string } | undefined)
      : undefined;
    const courierHoldsCod = !!existing.delivery_partner && partner?.kind !== "on_demand";
    if (courierHoldsCod && sale.sale_type === "online" && sale.payment_method !== "credit" && sale.amount_paid > 0 && existing.delivery_date) {
      const recon = db.prepare(`SELECT cod_amount FROM courier_reconciliations WHERE delivery_id = ?`).get(existing.id) as { cod_amount: number } | undefined;
      const towardSale = Math.max(0, (recon?.cod_amount ?? existing.cod_amount) - existing.delivery_fee - (existing.pickup_collected ?? 0));
      const settledAfter = db
        .prepare(`SELECT 1 FROM courier_settlements WHERE courier_partner = ? AND received_date >= date(?) LIMIT 1`)
        .get(existing.delivery_partner, existing.delivery_date);
      if (towardSale > 0 && settledAfter) takenBack = Math.min(sale.amount_paid, towardSale);
    }

    // Putting a parcel back is plain pipeline work — unless it would take a payment back off the order.
    approveIfNeeded(
      req,
      res,
      takenBack > 0 ? [`it takes ${cur()}${takenBack.toLocaleString()} back off an order a courier settlement had counted as paid`] : [],
      "Putting this parcel back"
    );

    db.transaction(() => {
      db.prepare(`UPDATE deliveries SET delivery_status = 'dispatched', delivery_date = NULL WHERE id = ?`).run(existing.id);
      if (takenBack > 0) {
        const newPaid = sale.amount_paid - takenBack;
        const status = newPaid >= sale.total && sale.total > 0 ? "paid" : newPaid > 0 ? "partial" : "unpaid";
        db.prepare(`UPDATE sales SET amount_paid = ?, payment_status = ? WHERE id = ?`).run(newPaid, status, sale.id);
      }
    })();

    logAudit(
      actorOf(req),
      "delivery_undelivered",
      "sale",
      sale.id,
      `${sale.invoice}: put back to dispatched (it had been marked delivered)${
        takenBack > 0 ? `; ${cur()}${takenBack.toLocaleString()} taken back off the order, which a courier settlement had counted as paid` : ""
      }`
    );
    res.json({ delivery: db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(existing.id), taken_back: takenBack });
  })
);

// PUT /api/deliveries/:id/return — reachable from packed or dispatched;
// a separate terminal state rather than a step in the forward pipeline.
deliveriesRouter.put(
  "/:id/return",
  requireAdminOrApproval("Marking a parcel returned"),
  asyncHandler(async (req, res) => {
    const data = z.object({ notes: z.string().optional() }).parse(req.body);
    const existing = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id) as any;
    if (!existing) throw new ApiError(404, "Delivery not found");
    if (!["packed", "dispatched"].includes(existing.delivery_status)) {
      throw new ApiError(409, "Only packed or dispatched orders can be marked returned.");
    }

    // The customer refused the parcel, so the whole thing goes back — the
    // exchange never happened: their old item stays with them, the replacement's
    // pieces are back on the shelf, and the courier's return trip (below) is ours
    // in full.
    let restocked = 0;
    db.transaction(() => {
      db.prepare(`UPDATE deliveries SET delivery_status = 'returned', notes = COALESCE(?, notes) WHERE id = ?`).run(
        data.notes ?? null,
        req.params.id
      );
      if (cancelExchangeForSale(existing.sale_id, "Parcel returned — the customer refused it")) {
        restocked = restockSaleUnits(existing.sale_id);
      }
    })();
    if (restocked > 0) {
      const sale = db.prepare(`SELECT invoice FROM sales WHERE id = ?`).get(existing.sale_id) as { invoice: string };
      logAudit(
        actorOf(req),
        "exchange_cancelled",
        "sale",
        existing.sale_id,
        `${sale.invoice}: replacement parcel came back — exchange cancelled, ${restocked} piece${restocked === 1 ? "" : "s"} back in stock`
      );
    }

    // Only a delivery the courier actually had (dispatched) incurs a
    // return-trip fee — one that never left "packed" was never picked up,
    // so there's no return leg for the courier to charge for.
    if (existing.delivery_status === "dispatched") {
      applyReturnCharge(existing);
    }

    const updated = db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(req.params.id);
    res.json(updated);
  })
);

