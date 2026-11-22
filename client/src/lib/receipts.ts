import jsPDF from "jspdf";
import { Sale, SaleItem, BusinessInfo } from "./types";
import { NAME_LOGO_PNG_BASE64, NAME_LOGO_ASPECT_RATIO } from "./logoAsset";
import { barcodePng } from "./waybillLabelPdf";
import { waybillShopCode } from "./delivery";
import { api } from "./api";
import { whatsappNumber } from "./phone";
import { previewPdf } from "./pdfPreview";
import { billedTotal, hasReturnAdjustment } from "./billedTotal";
import { addressText } from "./address";

// ---------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------

export interface GroupedSaleItem {
  ids: number[];
  sku?: string;
  barcode?: string | null;
  product_id?: number | null;
  product_title?: string;
  size?: string | null;
  color?: string | null;
  unit_price: number;
  original_selling_price?: number;
  quantity: number;
  line_total: number;
  is_returned: boolean;
  // Wholesale bills only: how many different size/colour lines were folded into this row.
  merged_lines?: number;
}

// Same product + color + size, sold at the same price with the same
// discount and return status, printed/displayed as one row with a
// combined quantity — never one row per physical unit. The underlying
// sale_items stay one row per inventory_id (one per physical
// unit/batch) untouched everywhere else, since that's what returns and
// stock restocking key off; this only reshapes what a receipt, invoice,
// or item table shows. Anything that differs (price, discount, whether
// it's been returned) is kept on its own line rather than merged, so a
// partial return or a mid-sale price change never gets silently hidden.
//
// A wholesale bill is counted in pieces, not sizes: with `wholesale` set, every size
// and colour of a product is folded into ONE row ("GP-Double Cotton Ladies Easy
// Shorts-FO × 25"). The size/colour of each piece is still stored with the sale and
// shown on the invoice page's breakdown — it just isn't printed on the bill.
export function groupSaleItemsForDisplay(items: SaleItem[], options: { wholesale?: boolean } = {}): GroupedSaleItem[] {
  const groups = new Map<string, GroupedSaleItem>();
  const order: string[] = [];
  const variants = new Map<string, Set<string>>();
  for (const item of items) {
    const returned = !!item.is_returned;
    // A wholesale bill is at the agreed price, so it never mentions the list price: the original price is left out of the
    // grouping and of the rows (no struck-through price, no "Inline Discount" total).
    const key = options.wholesale
      ? [item.product_id ?? item.product_title ?? "", item.unit_price, returned].join("::")
      : [item.product_id ?? item.product_title ?? "", item.color ?? "", item.size ?? "", item.unit_price, item.original_selling_price ?? "", returned].join("::");
    const existing = groups.get(key);
    if (options.wholesale) {
      const seen = variants.get(key) ?? new Set<string>();
      seen.add(`${item.size ?? ""}|${item.color ?? ""}`);
      variants.set(key, seen);
    }
    if (existing) {
      existing.quantity += item.quantity;
      existing.line_total += item.line_total;
      existing.ids.push(item.id);
      if (options.wholesale) existing.merged_lines = variants.get(key)!.size;
    } else {
      groups.set(key, {
        ids: [item.id],
        sku: options.wholesale ? undefined : item.sku,
        barcode: options.wholesale ? undefined : item.barcode,
        product_id: item.product_id,
        product_title: item.product_title,
        size: options.wholesale ? null : item.size,
        color: options.wholesale ? null : item.color,
        merged_lines: options.wholesale ? 1 : undefined,
        unit_price: item.unit_price,
        original_selling_price: options.wholesale ? undefined : item.original_selling_price,
        quantity: item.quantity,
        line_total: item.line_total,
        is_returned: returned,
      });
      order.push(key);
    }
  }
  return order.map((k) => groups.get(k)!);
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function money(n: number): string {
  return `Rs. ${n.toLocaleString()}`;
}

// The A4 invoice states its currency once, in a footnote, rather than
// repeating "Rs." on every line — so most amounts print as plain
// numbers, and only a real "total" figure (the grand total, and the
// amount owed on a credit bill) carries an explicit LKR marker, since
// those are the numbers most likely to be read on their own.
export function amountOnly(n: number): string {
  return `${n.toLocaleString()}/-`;
}

export function amountLKR(n: number): string {
  return `LKR ${n.toLocaleString()}/-`;
}

// The shop's own account — shown on the invoice only when there's an
// actual credit balance to pay off, so a customer with an unpaid
// credit bill knows exactly where to send it without having to ask.
// These are only the FALLBACK values, used when General Settings
// hasn't been filled in yet — the real source of truth is the
// business_info record (see downloadA4Pdf), so editing the bank
// details there actually changes what prints here.
const SHOP_ACCOUNT_NAME = "M&M Clothing";
const SHOP_ACCOUNT_NUMBER = "028010029170";
const SHOP_BANK_NAME = "Hatton National Bank";

// The shop's bank details for anything a customer pays into — from General
// Settings, falling back to the defaults above if they were never filled in.
export function shopBankDetails(info: BusinessInfo | null | undefined) {
  return {
    accountName: info?.bank_account_name || SHOP_ACCOUNT_NAME,
    accountNumber: info?.bank_account_no || SHOP_ACCOUNT_NUMBER,
    bankName: info?.bank_name || SHOP_BANK_NAME,
  };
}

// "bank_transfer" -> "Bank Transfer", "cash" -> "Cash", etc. — used
// anywhere a stored payment_method value is shown to a person, since the
// raw snake_case value is only meant for the database, not a receipt.
function formatPaymentMethod(method: string | null | undefined): string {
  if (!method) return "—";
  return method
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

// "unpaid" -> "Unpaid", etc. — same reasoning as formatPaymentMethod:
// payment_status is a raw database value, not something to print as-is
// on a document a customer actually sees.
function formatStatus(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

// How a bill's total was actually settled, for the Store Credit / Paid /
// Balance Due lines. Store credit (e.g. from a return) counts toward
// amount_paid but isn't cash, so without breaking it out the bill shows
// the full total and the customer can't see why their balance is lower.
// Balance Due is only shown on a credit/part-paid bill — a COD order
// (online, nothing paid yet) is left alone, since the courier collects
// that rather than the customer paying a balance.
function paymentBreakdown(sale: Sale) {
  const isQuotation = sale.status === "quotation";
  const storeCredit = isQuotation ? 0 : sale.store_credit_applied ?? 0;
  const cashPaid = Math.max(0, sale.amount_paid - storeCredit);
  const amountOwed = sale.total - sale.amount_paid;
  const showBalance =
    !isQuotation && !sale.is_voided && amountOwed > 0 && (storeCredit > 0 || sale.payment_method === "credit" || sale.sale_type === "in_store");
  const showPaid = (storeCredit > 0 || showBalance) && cashPaid > 0;
  // Why the credit was available at all, e.g. "Return on invoice
  // STR261X0240" — so the deduction isn't an unexplained mystery line.
  const creditSources = storeCredit > 0 ? sale.store_credit_sources ?? [] : [];
  return { storeCredit, cashPaid, amountOwed, showBalance, showPaid, creditSources };
}

// What the customer is charged for delivery and whether it's been paid —
// only when there actually is a charge (not free, not a quotation, which
// has no delivery yet). Without the state, a bill showing "Delivery
// +550" next to a total that doesn't include it leaves everyone
// guessing whether the 550 was already paid.
//   state 'paid'      — settled up front with the order, nothing due
//   state 'collected' — the courier has delivered and collected it
//   state 'due'       — still to be collected on delivery (cod)
// payable is the total WITH delivery, shown for ordinary orders; a
// credit order's product total stays on the customer's account, so only
// the delivery fee is collected on delivery and no combined total applies.
// A bill for an exchange gives the amounts only — what comes off for the old items, not which items or from which invoices
// (a long exchange would turn the bill into an essay; the details are in the system).
// The figures of a quoted exchange by delivery, to print under the total: what comes off for the old items, the delivery,
// the customer's pickup share, and what they pay. Null for everything else.
function exchangeQuoteView(sale: Sale) {
  return sale.status === "quotation" ? sale.exchange_quote ?? null : null;
}

export function deliveryBreakdown(sale: Sale) {
  if (sale.status === "quotation" || sale.sale_type !== "online") return null;
  const fee = sale.delivery_fee ?? 0;
  const cod = sale.delivery_cod_amount ?? 0;
  const state: "paid" | "collected" | "due" = sale.delivery_status === "delivered" ? "collected" : cod > 0 ? "due" : "paid";
  // Free delivery is said outright ("FREE"), not left off the bill. There's no
  // delivery fee to add, so no combined total; whatever is still to be paid
  // (the order itself, on delivery) is the COD amount.
  // An exchange waiting for its old item: the old item's value comes off once it's
  // collected, and the customer's share of the pickup charge rides along in the COD.
  // What they pay at the door is the COD figure, not total + fee.
  const exchange = sale.exchange && sale.exchange.status === "awaiting_pickup" ? sale.exchange : null;
  // An exchange paid up front (a bank transfer, say): everything taken so far — the part of the order the customer owed,
  // the delivery fee and their share of the pickup charge.
  const prepaid = exchange ? (sale.amount_paid ?? 0) + (sale.delivery_fee_paid ?? 0) + (sale.delivery_pickup_prepaid ?? 0) : 0;
  if (sale.delivery_is_free) {
    return { fee: 0, free: true, note: null as string | null, cod, state, payable: null as number | null, exchange, prepaid };
  }
  if (!(fee > 0)) return null;
  return {
    fee,
    free: false,
    note: null as string | null,
    cod,
    state,
    payable: (sale.payment_method === "credit" || exchange ? null : sale.total + fee) as number | null,
    exchange,
    prepaid,
  };
}

// An Uber / PickMe order has no delivery charge on the bill when either the
// customer pays the rider themselves, or the ride isn't booked yet (billed
// or credited first, Flash later) — say so, so a missing delivery line isn't
// read as "free". Null when deliveryBreakdown has a charge to show anyway,
// or the delivery is free for the customer.
export function deliveryNotice(sale: Sale): { value: string; text: string } | null {
  if (sale.status === "quotation" || sale.sale_type !== "online") return null;
  // A parcel going abroad isn't priced at checkout — its delivery charge is added by hand once the courier quotes it.
  if (sale.delivery_charge_pending) return { value: "To be confirmed", text: "Delivery charge to be confirmed" };
  if (sale.delivery_partner_kind !== "on_demand") return null;
  if (sale.delivery_rider_direct) return { value: "Pay the rider direct", text: "Customer pays the rider directly" };
  if (sale.delivery_actual_fare == null && sale.delivery_paid_by !== "shop" && !sale.delivery_is_free) {
    return { value: "To be confirmed", text: "Delivery fare to be confirmed" };
  }
  return null;
}

// The three order lines every invoice carries — each is simply left off
// when there's nothing to say, so an in-store bill isn't padded out with
// blanks:
//   Order Type — Online / In-Store, plus "Wholesale" when it was rung up as
//                a wholesale order, so a low price reads as the reason
//   Delivery   — the courier or service (Fardar, PickMe Flash…) and, once
//                it has one, its waybill number
//   Shipping   — the delivery address
function orderTypeLabel(sale: Sale): string {
  const type = sale.sale_type === "online" ? "Online" : "In-Store";
  return sale.is_wholesale ? `${type} · Wholesale` : type;
}

function deliveryService(sale: Sale): { name: string; label: string; waybill: string | null } | null {
  if (sale.sale_type !== "online" || !sale.delivery_partner_name) return null;
  const tracking = sale.delivery_tracking_number?.trim();
  // An on-demand app has no waybill of its own — the invoice number stands
  // in for it, which would only repeat the line above. `label` is what the
  // Delivery line prints: the service, plus "Free" when delivery costs the
  // customer nothing.
  return {
    name: sale.delivery_partner_name,
    label: sale.delivery_is_free ? `${sale.delivery_partner_name} · Free` : sale.delivery_partner_name,
    waybill: tracking && tracking !== sale.invoice ? tracking : null,
  };
}

function shippingAddress(sale: Sale): string | null {
  const addr = sale.delivery_address;
  if (sale.sale_type !== "online" || !addr) return null;
  return addressText(addr) || null;
}

// What to show as "Payment". A COD order's payment_method is stored as
// the method that WILL eventually collect it (usually "cash") even
// though nothing has actually been paid yet — printed as-is, that reads
// as a contradiction next to Status: Unpaid. Anything online that isn't
// fully paid is still awaiting COD collection, so it's shown as exactly
// that, with the same shop/courier code already used on the waybill
// (e.g. "MNM X CPAK") rather than a payment method that hasn't happened.
function paymentDisplay(sale: Sale): string {
  // A credit order isn't cash on delivery — the product goes on the customer's
  // account (any delivery fee still shows on its own line). Only a normal
  // unpaid online order is COD.
  if (sale.payment_method === "credit") return "Credit";
  // An exchange paid up front is only "partial" until its old items are received — the courier collects nothing for it.
  if (sale.exchange?.status === "awaiting_pickup" && sale.payment_status === "partial" && (sale.delivery_cod_amount ?? 0) === 0) {
    return formatPaymentMethod(sale.payment_method);
  }
  if (sale.sale_type === "online" && sale.payment_status !== "paid") {
    return `COD [${sale.delivery_partner_waybill_code ?? waybillShopCode(sale.delivery_partner)}]`;
  }
  return formatPaymentMethod(sale.payment_method);
}

// ---------------------------------------------------------------------
// A4 invoice PDF — barcode + wordmark up top, a stacked key/value
// summary, then a bordered item table and totals. Matches the shop's
// own preferred invoice layout (an existing manually-made design),
// redrawn with jsPDF's own primitives rather than a screenshot so the
// output stays crisp regardless of screen zoom or device pixel ratio.
// ---------------------------------------------------------------------
export function generateA4Pdf(sale: Sale, businessInfo?: BusinessInfo | null): jsPDF {
  const isQuotation = sale.status === "quotation";
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageWidth = 210;
  const marginX = 18;
  const rightX = pageWidth - marginX;
  let y = 14;

  // A one-line summary right at the very top, styled like the footer
  // (small, gray, factual) rather than part of the main content — no
  // live "generated at" timestamp: re-downloading the same invoice
  // later would print a different one each time without the sale
  // itself having changed, and no date at all here since the Date row
  // below already covers that — just the customer's ID, their name,
  // and the invoice number, same stacking convention as the item
  // subline below (sku · size · color).
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(160);
  const billToName = sale.customer_name ?? (sale.deleted_customer_snapshot ? sale.deleted_customer_snapshot : "Walk-in");
  const headerParts = [sale.customer_code, billToName, sale.invoice].filter(Boolean);
  doc.text(headerParts.join("  ·  "), marginX, y);
  y += 10;

  // Header: barcode (encodes the invoice number) on the left, the
  // shop's own logo on the right — a real image, not a text wordmark.
  const barcode = barcodePng(sale.invoice);
  if (barcode) {
    const bcWidth = 55;
    const bcHeight = Math.min(14, bcWidth / barcode.aspect);
    doc.addImage(barcode.dataUrl, "PNG", marginX, y - 6, bcWidth, bcHeight, undefined, "FAST");
  }
  const logoWidth = 42;
  const logoHeight = logoWidth / NAME_LOGO_ASPECT_RATIO;
  doc.addImage(NAME_LOGO_PNG_BASE64, "PNG", rightX - logoWidth, y - 8, logoWidth, logoHeight, undefined, "SLOW");
  y += 20;

  // A quotation needs to read as unmistakably NOT a tax invoice the
  // instant someone glances at the printed page — this is the one thing
  // that's genuinely different about the layout rather than just a
  // swapped label below.
  if (isQuotation) {
    // A quiet title — regular weight, sentence case — so the heading doesn't shout over the bill's own figures.
    doc.setFont("helvetica", "normal");
    doc.setFontSize(14);
    doc.setTextColor(60);
    doc.text("Payment request", marginX, y);
    y += 8;
  }

  // Key/value summary — one shared value column wide enough for the
  // longest label ("Bill To"), so every value lines up regardless of
  // how short its own label is.
  const labelX = marginX;
  const valueX = marginX + 31;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(12);

  function kvRow(label: string, draw: (x: number, yy: number) => void) {
    doc.setTextColor(150);
    doc.text(label, labelX, y);
    doc.setTextColor(20);
    draw(valueX, y);
    y += 5.8;
  }

  // Nothing has actually been paid on a quotation — "Status: Unpaid" /
  // "Payment: —" would just read as a contradiction next to a document
  // that's deliberately not asking for money yet. "Valid Until" is the
  // one thing that matters here instead.
  if (isQuotation) {
    if (sale.quotation_valid_until) {
      kvRow("Pay By", (x, yy) => doc.text(formatDate(sale.quotation_valid_until!), x, yy));
    }
  } else {
    // An exchange waiting for its old items isn't "unpaid" or "partial": its value is covered by what's on its way back.
    const exchangeWaiting = sale.exchange?.status === "awaiting_pickup" && sale.payment_status !== "paid";
    kvRow("Status", (x, yy) => doc.text(exchangeWaiting ? "Exchange pending" : formatStatus(sale.payment_status), x, yy));
    kvRow("Payment", (x, yy) => doc.text(paymentDisplay(sale), x, yy));
  }
  kvRow(isQuotation ? "Request" : "Invoice", (x, yy) => doc.text(sale.invoice, x, yy));
  kvRow("Date", (x, yy) => doc.text(formatDate(sale.date), x, yy));
  kvRow("Bill To", (x, yy) => {
    const name = sale.customer_name ?? (sale.deleted_customer_snapshot ? sale.deleted_customer_snapshot : "Walk-in");
    doc.text(name, x, yy);
    if (sale.customer_phone) {
      doc.setFont("helvetica", "italic");
      doc.text(sale.customer_phone, x + doc.getTextWidth(name) + 3, yy);
      doc.setFont("helvetica", "normal");
    }
  });
  kvRow("Order Type", (x, yy) => doc.text(orderTypeLabel(sale), x, yy));
  const service = deliveryService(sale);
  if (service) {
    kvRow("Delivery", (x, yy) => {
      doc.text(service.label, x, yy);
      if (service.waybill) {
        doc.setFont("helvetica", "italic");
        doc.text(`Waybill ${service.waybill}`, x + doc.getTextWidth(service.label) + 3, yy);
        doc.setFont("helvetica", "normal");
      }
    });
  }
  const shipTo = shippingAddress(sale);
  if (shipTo) kvRow("Shipping", (x, yy) => doc.text(shipTo, x, yy));

  y += 6;

  // Item table — back to the plain hairline style: a rule under the
  // header, then a single hairline under each item, no box, no grid.
  // Each row uses the same top padding before its title, and the
  // divider is drawn exactly at the row's own boundary (not offset a
  // few mm short of it) — so the gap from one item's content down to
  // the line is the same as the gap from that line down to the next
  // item's title, instead of the line sitting flush against whatever
  // comes after it. Customer-facing content only: no SKU, no row
  // numbers — those are internal stock-tracking details.
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(140);
  doc.text("ITEM", marginX + 2, y);
  doc.text("QTY", rightX - 55, y, { align: "right" });
  doc.text("UNIT PRICE", rightX - 30, y, { align: "right" });
  doc.text("LINE TOTAL", rightX, y, { align: "right" });
  y += 3;
  doc.setDrawColor(190);
  doc.setLineWidth(0.3);
  doc.line(marginX, y, rightX, y);

  const items = groupSaleItemsForDisplay(sale.items ?? [], { wholesale: !!sale.is_wholesale });
  // Main line (name, qty, price, total) at 10.5pt, the color/size
  // subline at 9pt — bigger than before on both, but the same 1.5pt
  // gap between them, so the subline stays clearly secondary rather
  // than competing with the name.
  const rowHeight = 17.5;
  const topPadding = 6.5;
  const sublineGap = 4.5;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];

    if (y + rowHeight > 275) {
      doc.addPage();
      y = 20;
    }

    const textY = y + topPadding;
    doc.setFontSize(10.5);
    doc.setTextColor(20);
    doc.text(item.product_title ?? "Item", marginX + 2, textY);

    doc.setFontSize(9);
    doc.setTextColor(150);
    const colorSize = [item.color, item.size].filter(Boolean).join(" · ");
    doc.text(colorSize, marginX + 2, textY + sublineGap);

    doc.setFontSize(10.5);
    doc.setTextColor(90);
    doc.text(String(item.quantity), rightX - 55, textY, { align: "right" });

    // Unit price always the same weight and color whether or not this
    // row is discounted — a column should read as one rhythm top to
    // bottom, not switch between bold and plain row by row. The struck
    // original, when there is one, sits below it — level with the
    // color/size line, safely inside this row's own top padding.
    const wasDiscounted = item.original_selling_price != null && item.original_selling_price > item.unit_price;
    const priceX = rightX - 30;
    doc.setFontSize(10.5);
    doc.setTextColor(20);
    doc.text(amountOnly(item.unit_price), priceX, textY, { align: "right" });

    if (wasDiscounted) {
      doc.setFontSize(9);
      doc.setTextColor(150);
      const originalText = amountOnly(item.original_selling_price!);
      doc.text(originalText, priceX, textY + sublineGap, { align: "right" });
      const textWidth = doc.getTextWidth(originalText);
      doc.setDrawColor(150);
      doc.setLineWidth(0.2);
      doc.line(priceX - textWidth, textY + sublineGap - 0.8, priceX, textY + sublineGap - 0.8);
    }

    doc.setFontSize(10.5);
    doc.setTextColor(0);
    doc.text(amountOnly(item.line_total), rightX, textY, { align: "right" });

    y += rowHeight;
    doc.setDrawColor(230);
    doc.setLineWidth(0.2);
    doc.line(marginX, y, rightX, y);
  }

  // What buying at today's marked-down price actually saved them,
  // summed across every discounted line — shown once, near the end of
  // the totals, as a closing "here's what you got" rather than buried
  // per-line where it's easy to skim past.
  const totalSavings = items.reduce((sum, it) => {
    if (it.original_selling_price != null && it.original_selling_price > it.unit_price) {
      return sum + (it.original_selling_price - it.unit_price) * it.quantity;
    }
    return sum;
  }, 0);

  y += 4;
  // The totals block (and, below it, a possible Pay Here block) has a
  // variable height depending on discounts/coupons/savings/loyalty
  // points — with enough items already pushing y close to the page
  // bottom, this guards against either one running into the fixed
  // footer position.
  // What's still owed once store credit and anything already paid are
  // taken off the total. Shown on a credit/part-paid bill so the number
  // the customer actually has to pay is on the page — not just the full
  // total, which would overstate it whenever store credit (from a
  // return, say) covered part of it. A COD order (online, nothing paid
  // yet) is left alone: the courier collects that, not a bank transfer.
  const { storeCredit, cashPaid, amountOwed, showBalance, showPaid, creditSources } = paymentBreakdown(sale);
  const paymentLines = (storeCredit > 0 ? 1 : 0) + (showPaid ? 1 : 0) + (showBalance ? 1 : 0);

  const delivery = deliveryBreakdown(sale);
  const quote = exchangeQuoteView(sale);
  const notice = delivery ? null : deliveryNotice(sale);
  const deliveryRoom =
    (delivery ? 7 + (delivery.note ? 4.5 : 0) + (delivery.payable !== null ? 7 : 0) + 7 + (delivery.exchange ? 18 + (delivery.prepaid > 0 ? 7 : 0) : 0) : notice ? 7 : 0) +
    (quote ? 40 : 0) +
    (sale.exchange_outcome ? 22 : 0);

  if (y + 46 + paymentLines * 6.5 + creditSources.length * 4.5 + deliveryRoom > 270) {
    doc.addPage();
    y = 20;
  }
  // No rule opening this block — the last item's own hairline already
  // closes the table off; a second line right under it just doubled up.
  const totalsX = rightX - 60;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.setTextColor(90);
  y += 6;
  // A sale with items taken back keeps the bill's own total in view: "Bill total" (the subtotal itself when there is no discount), then what came off.
  const adjusted = hasReturnAdjustment(sale);
  doc.text(adjusted && sale.discount <= 0 ? "Bill total" : "Subtotal", totalsX, y);
  doc.text(amountOnly(sale.subtotal), rightX, y, { align: "right" });
  y += 6;

  if (sale.discount > 0) {
    doc.text("Discounts & Coupons", totalsX, y);
    doc.text(`- ${amountOnly(sale.discount)}`, rightX, y, { align: "right" });
    y += 6;
    if (sale.coupon_code) {
      doc.setFontSize(7.5);
      doc.setTextColor(150);
      doc.text(`Coupon: ${sale.coupon_code}`, totalsX, y);
      doc.setFontSize(9.5);
      doc.setTextColor(90);
      y += 5;
    }
  }

  // Items taken back that had not been paid for come off the total (nothing is paid back), and a courier return's delivery share can be added —
  // said here so the total adds up from the subtotal.
  if (adjusted && sale.discount > 0) {
    doc.text("Bill total", totalsX, y);
    doc.text(amountOnly(billedTotal(sale)), rightX, y, { align: "right" });
    y += 6;
  }
  if ((sale.returned_off ?? 0) > 0) {
    doc.text("Returned items (not paid for)", totalsX, y);
    doc.text(`- ${amountOnly(sale.returned_off!)}`, rightX, y, { align: "right" });
    y += 6;
  }
  if ((sale.return_charge_added ?? 0) > 0) {
    doc.text("Return delivery charge", totalsX, y);
    doc.text(`+ ${amountOnly(sale.return_charge_added!)}`, rightX, y, { align: "right" });
    y += 6;
  }

  y += 2;
  doc.setDrawColor(200);
  doc.line(totalsX, y, rightX, y);
  y += 6.5;
  // Total kept at the same weight as everything above it — the rule
  // and its position already mark it as the total — except the amount
  // itself, sized up a couple points so the one number that matters
  // most still stands out without going back to bold.
  doc.setFontSize(10);
  doc.setTextColor(20);
  doc.text(adjusted ? "Total after return" : "Total", totalsX, y);
  doc.setFontSize(12);
  doc.text(amountLKR(sale.total), rightX, y, { align: "right" });
  doc.setFontSize(10);

  if (storeCredit > 0) {
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Store Credit", totalsX, y);
    doc.text(`- ${amountOnly(storeCredit)}`, rightX, y, { align: "right" });
    for (const src of creditSources) {
      y += 4.5;
      doc.setFontSize(7.5);
      doc.setTextColor(150);
      doc.text(creditSources.length > 1 ? `${src.label} (${amountOnly(src.amount)})` : src.label, totalsX, y);
      doc.setFontSize(9.5);
      doc.setTextColor(90);
    }
  }
  if (showPaid) {
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Paid", totalsX, y);
    doc.text(`- ${amountOnly(cashPaid)}`, rightX, y, { align: "right" });
  }
  if (showBalance) {
    y += 3;
    doc.setDrawColor(200);
    doc.line(totalsX, y, rightX, y);
    y += 6.5;
    doc.setFontSize(10);
    doc.setTextColor(20);
    doc.text("Balance Due", totalsX, y);
    doc.setFontSize(12);
    doc.text(amountLKR(amountOwed), rightX, y, { align: "right" });
    doc.setFontSize(10);
  }

  if (quote) {
    // A quoted exchange: what comes off for the old items, the delivery and the pickup share, and what to pay.
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Old items collected", totalsX, y);
    doc.text(`- ${amountOnly(quote.applied_amount)}`, rightX, y, { align: "right" });
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Delivery Charges", totalsX, y);
    doc.text(quote.is_free_delivery ? "FREE" : `+ ${amountOnly(quote.delivery_fee)}`, rightX, y, { align: "right" });
    if (quote.pickup_collected > 0) {
      y += 6;
      doc.text("Return charge (your share)", totalsX, y);
      doc.text(`+ ${amountOnly(quote.pickup_collected)}`, rightX, y, { align: "right" });
    }
    y += 3;
    doc.setDrawColor(200);
    doc.line(totalsX, y, rightX, y);
    y += 6.5;
    doc.setFontSize(10);
    doc.setTextColor(20);
    doc.text("Amount to pay", totalsX, y);
    doc.setFontSize(12);
    doc.text(amountLKR(quote.amount_to_pay), rightX, y, { align: "right" });
    doc.setFontSize(9.5);
    doc.setTextColor(90);
  }
  if (delivery) {
    if (delivery.exchange) {
      // The old item's value, taken off once the courier has collected the item.
      y += 6;
      doc.setFontSize(9.5);
      doc.setTextColor(90);
      doc.text("Exchange credit", totalsX, y);
      doc.text(`- ${amountOnly(delivery.exchange.applied_amount)}`, rightX, y, { align: "right" });
    }
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Delivery Charges", totalsX, y);
    doc.text(delivery.free ? "FREE" : `+ ${amountOnly(delivery.fee)}`, rightX, y, { align: "right" });
    if (delivery.exchange && delivery.exchange.pickup_collected > 0) {
      y += 6;
      doc.text("Return charge (your share)", totalsX, y);
      doc.text(`+ ${amountOnly(delivery.exchange.pickup_collected)}`, rightX, y, { align: "right" });
    }
    if (delivery.exchange && delivery.prepaid > 0) {
      y += 6;
      doc.text(`Paid (${formatPaymentMethod(sale.payment_method)})`, totalsX, y);
      doc.text(`- ${amountOnly(delivery.prepaid)}`, rightX, y, { align: "right" });
    }
    if (delivery.note) {
      y += 4.5;
      doc.setFontSize(7.5);
      doc.setTextColor(150);
      doc.text(delivery.note, totalsX, y);
    }
    if (delivery.payable !== null) {
      y += 3;
      doc.setDrawColor(200);
      doc.line(totalsX, y, rightX, y);
      y += 6.5;
      doc.setFontSize(10);
      doc.setTextColor(20);
      doc.text("Total incl. Delivery", totalsX, y);
      doc.setFontSize(12);
      doc.text(amountLKR(delivery.payable), rightX, y, { align: "right" });
    }
    // The line that answers "did they pay for delivery?" — spelled out
    // rather than left to be inferred from the numbers above. When the
    // closing recap below already says it ("Pay 3,900LKR on delivery", or
    // "Delivery Fee — Paid"), this row would just say it a second time, so
    // it's left out then and the totals end on "Total incl. Delivery".
    const closingRecapSaysIt = delivery.free || !!delivery.exchange || (!showBalance && delivery.payable !== null);
    if (!closingRecapSaysIt) {
      y += 6.5;
      doc.setFontSize(10);
      doc.setTextColor(20);
      if (delivery.state === "due") {
        doc.text("Pay on Delivery", totalsX, y);
        doc.text(amountLKR(delivery.cod), rightX, y, { align: "right" });
      } else {
        doc.text("Delivery Fee", totalsX, y);
        doc.text(delivery.state === "paid" ? "PAID" : "COLLECTED", rightX, y, { align: "right" });
      }
    }
    doc.setFontSize(9.5);
    doc.setTextColor(90);
  } else if (notice) {
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Delivery Fee", totalsX, y);
    doc.text(notice.value, rightX, y, { align: "right" });
  }

  // An exchange whose old items haven't come back: said at the foot of the totals what clears (and what becomes store credit) once they arrive.
  if (sale.exchange_outcome) {
    const note = doc.splitTextToSize(`${sale.exchange_outcome.lead}. ${sale.exchange_outcome.text}.`, 60) as string[];
    y += 6;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(90);
    note.forEach((line, i) => {
      if (i > 0) y += 4;
      doc.text(line, totalsX, y);
    });
    doc.setFontSize(9.5);
  }

  if (totalSavings > 0) {
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Inline Discount", totalsX, y);
    doc.text(amountOnly(totalSavings), rightX, y, { align: "right" });
  }

  // Only a real loyalty customer earns points on a sale — a walk-in or
  // guest checkout leaves this at 0, so the line simply doesn't print.
  // A quotation hasn't earned anything yet either way — that only
  // happens once it's actually converted to a sale.
  if (!isQuotation && sale.loyalty_points_earned > 0) {
    y += 6;
    doc.setFontSize(9.5);
    doc.setTextColor(90);
    doc.text("Loyalty Points", totalsX, y);
    doc.text(`+${sale.loyalty_points_earned.toLocaleString()}pts`, rightX, y, { align: "right" });
  }
  // Once the right-side summary is done, a plain recap in the same
  // key/value style as the header (Status, Payment, Bill To) — left
  // aligned, not a second right-aligned column — closes the invoice
  // out. "Pay Here" only for an actual credit sale with a real
  // balance still owed — not a COD order (collected by the courier,
  // not bank transfer) and not anything already settled.
  // A payment request is paid before the order goes out, usually by transfer — so it carries the shop's account too.
  const needsPayHere =
    (sale.payment_method === "credit" && sale.payment_status !== "paid" && amountOwed > 0) ||
    (isQuotation && (quote ? quote.amount_to_pay : sale.total) > 0);
  // Needs about 30mm for Total alone, or 42mm with Pay Here — start a
  // fresh page rather than let it run into the footer. A bill with a
  // Balance Due already states its Total and Balance in the totals
  // block above, so its recap skips the Total row and needs less room.
  const recapNeeds = showBalance ? (needsPayHere ? 41 : 17) : needsPayHere ? 42 : 30;
  if (y + recapNeeds > 270) {
    doc.addPage();
    y = 20;
  }
  y += 10;
  doc.setFont("helvetica", "normal");
  doc.setFontSize(12);
  if (!showBalance) {
    // With delivery on the bill, the closing line is just where delivery
    // stands — what's still to be paid on delivery, or that it's settled.
    // No separate "Payable" figure here: next to a Paid status it read
    // as if the whole amount was still owed, and the combined total is
    // already stated in the totals block above.
    if (delivery && (delivery.free || delivery.exchange) && delivery.state === "due") {
      // Free delivery, or an exchange: what's paid on delivery is the COD figure.
      kvRow("Pay", (x, yy) => doc.text(`${delivery.cod.toLocaleString()}LKR on delivery`, x, yy));
    } else if (delivery && !delivery.free && !delivery.exchange && delivery.payable !== null) {
      if (delivery.state === "due") {
        kvRow("Pay", (x, yy) => doc.text(`${delivery.cod.toLocaleString()}LKR on delivery`, x, yy));
      } else {
        kvRow("Delivery Fee", (x, yy) => doc.text(delivery.state === "paid" ? "Paid" : "Collected on delivery", x, yy));
      }
    } else if (delivery && delivery.exchange) {
      // An exchange with nothing left to collect at the door (paid up front, or the old items cover it).
      kvRow("Pay", (x, yy) => doc.text("Nothing on delivery", x, yy));
    } else if (quote) {
      kvRow("Pay", (x, yy) => doc.text(`${quote.amount_to_pay.toLocaleString()}LKR`, x, yy));
    } else if (isQuotation) {
      kvRow("Pay", (x, yy) => doc.text(`${sale.total.toLocaleString()}LKR`, x, yy));
    } else {
      kvRow("Total", (x, yy) => doc.text(`${sale.total.toLocaleString()}LKR`, x, yy));
    }
  }

  if (needsPayHere) {
    // The amount still owed, right above the account to pay it into — so the
    // two read together at a glance instead of the figure being up in the
    // totals block. (Only the balance: if part was already paid, that's
    // what is left to pay, not the full total.)
    if (showBalance) kvRow("Pay", (x, yy) => doc.text(`${amountOwed.toLocaleString()}LKR`, x, yy));
    const { accountName, accountNumber, bankName } = shopBankDetails(businessInfo);
    kvRow("Pay Here", (x, yy) => doc.text(accountName, x, yy));
    doc.setTextColor(20);
    doc.text(accountNumber, valueX, y);
    y += 5.8;
    doc.text(bankName, valueX, y);
    y += 5.8;
  }

  y += 4;
  doc.setFont("helvetica", "italic");
  doc.setFontSize(9);
  doc.setTextColor(120);
  doc.text(
    isQuotation
      ? "This is a payment request, not a tax invoice — send the payment and we'll get your order ready."
      : `Thank you for shopping with ${businessInfo?.business_name || "M&M Clothing"}!`,
    marginX,
    y
  );
  doc.setFont("helvetica", "normal");

  // Footer — stamped on every page (not just the last), since a
  // multi-item order can spill onto a second page. "Page X of N"
  // replaces the invoice number here — that's already on every page
  // via the barcode/header, so repeating it in the footer was just
  // noise; the page count is the thing that actually changes per page.
  const footerY = 285;
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.setTextColor(160);
    doc.text(`Cashier: ${sale.salesperson ?? "—"}`, marginX, footerY);
    doc.text("System generated — no signature required", pageWidth / 2, footerY, { align: "center" });
    doc.text(`Page ${p} of ${totalPages}`, rightX, footerY, { align: "right" });
  }

  return doc;
}

export async function downloadA4Pdf(sale: Sale) {
  // General Settings is the real source of truth for the shop's bank
  // details now — this is the one place that actually reads it. Falls
  // back to the hardcoded defaults above if it's never been filled in
  // (or the request fails) rather than leaving the invoice blank.
  const businessInfo = await api.get<BusinessInfo | null>("/business-info").catch(() => null);
  const doc = generateA4Pdf(sale, businessInfo);
  previewPdf(doc, `${sale.status === "quotation" ? "PaymentRequest" : "Invoice"}${sale.invoice}.pdf`);
}

// ---------------------------------------------------------------------
// 80mm thermal receipt PDF — a genuinely different, narrow till-receipt
// layout: condensed monospace-style text, no logo/barcode image, just
// what a real thermal printer would produce. Height grows with content
// since thermal rolls aren't a fixed page size.
// ---------------------------------------------------------------------
export function generateThermalPdf(sale: Sale): jsPDF {
  const isQuotation = sale.status === "quotation";
  const widthMm = 80;
  const marginX = 4;
  const contentWidth = widthMm - marginX * 2;
  const items = groupSaleItemsForDisplay(sale.items ?? [], { wholesale: !!sale.is_wholesale });
  const shipTo = shippingAddress(sale);
  const service = deliveryService(sale);

  // Estimate height: header + meta + optional address line + one line per
  // item (plus a possible wrapped SKU line) + totals + footer, with
  // generous line spacing.
  const breakdown = paymentBreakdown(sale);
  const estimatedHeight =
    60 +
    (shipTo ? 8 : 0) +
    (service ? (service.waybill ? 8 : 4) : 0) +
    items.length * 10 +
    40 +
    (breakdown.storeCredit > 0 || breakdown.showBalance ? 12 : 0) +
    breakdown.creditSources.length * 6 +
    (deliveryBreakdown(sale) ? 22 + (deliveryBreakdown(sale)!.exchange ? 10 : 0) : deliveryNotice(sale) ? 6 : 0) +
    (sale.exchange_outcome ? 18 : 0);

  const doc = new jsPDF({ unit: "mm", format: [widthMm, estimatedHeight] });
  let y = 8;

  const logoWidth = 40;
  const logoHeight = logoWidth / NAME_LOGO_ASPECT_RATIO;
  doc.addImage(NAME_LOGO_PNG_BASE64, "PNG", (widthMm - logoWidth) / 2, y, logoWidth, logoHeight, undefined, "SLOW");
  y += logoHeight + 3;
  doc.setFont("courier", "normal");
  doc.setFontSize(7.5);
  doc.text(isQuotation ? "Payment Request" : "POS Receipt", widthMm / 2, y, { align: "center" });
  y += 6;

  doc.setLineDashPattern([0.5, 0.5], 0);
  doc.line(marginX, y, widthMm - marginX, y);
  y += 5;

  doc.setFontSize(8);
  doc.text(`Invoice: ${sale.invoice}`, marginX, y);
  y += 4;
  doc.text(`Date: ${formatDate(sale.date)}`, marginX, y);
  y += 4;
  doc.text(`Customer: ${sale.customer_name ?? "Walk-in"}`, marginX, y);
  y += 4;
  doc.text(`Type: ${orderTypeLabel(sale)}`, marginX, y);
  y += 4;
  if (service) {
    doc.text(`Delivery: ${service.label}`, marginX, y);
    y += 4;
    if (service.waybill) {
      doc.text(`Waybill: ${service.waybill}`, marginX, y);
      y += 4;
    }
  }
  if (shipTo) {
    const addressLines = doc.splitTextToSize(`Shipping: ${shipTo}`, contentWidth);
    doc.text(addressLines, marginX, y);
    y += addressLines.length * 3.6;
  }
  y += 1;

  doc.line(marginX, y, widthMm - marginX, y);
  y += 5;

  for (const item of items) {
    doc.setFont("courier", "bold");
    doc.setFontSize(8);
    const titleLines = doc.splitTextToSize(item.product_title ?? "Item", contentWidth);
    doc.text(titleLines, marginX, y);
    y += titleLines.length * 3.6;

    doc.setFont("courier", "normal");
    doc.setFontSize(7);
    const detail = [item.size, item.color].filter(Boolean).join("/");
    doc.text(sale.is_wholesale ? `${money(item.unit_price)} each` : detail || "—", marginX, y);
    // The quantity sits just left of the line total — measured, so a big wholesale total
    // (Rs. 32,400) never runs into it.
    const totalText = money(item.line_total);
    doc.text(`x${item.quantity}`, widthMm - marginX - doc.getTextWidth(totalText) - 3, y, { align: "right" });
    doc.text(totalText, widthMm - marginX, y, { align: "right" });
    y += 4.2;

    // Marked down: the original price, struck through. A price above the
    // original (an admin's call) shows nothing extra.
    const wasDiscounted = item.original_selling_price != null && item.original_selling_price > item.unit_price;
    if (wasDiscounted) {
      doc.setFontSize(6.5);
      doc.setTextColor(140);
      const originalText = money(item.original_selling_price!);
      const rightEdge = widthMm - marginX;
      doc.text(originalText, rightEdge, y, { align: "right" });
      const strikeWidth = doc.getTextWidth(originalText);
      doc.setDrawColor(140);
      doc.setLineWidth(0.15);
      doc.setLineDashPattern([], 0);
      doc.line(rightEdge - strikeWidth, y - 0.9, rightEdge, y - 0.9);
      doc.setTextColor(0);
      doc.setDrawColor(0);
      y += 3.5;
    }
    y += 1.3;
  }

  doc.line(marginX, y, widthMm - marginX, y);
  y += 5;

  doc.setFontSize(8);
  const adjusted = hasReturnAdjustment(sale);
  doc.text(adjusted && sale.discount <= 0 ? "Bill total" : "Subtotal", marginX, y);
  doc.text(money(sale.subtotal), widthMm - marginX, y, { align: "right" });
  y += 4.5;

  if (sale.discount > 0) {
    doc.text("Discounts & Coupons", marginX, y);
    doc.text(`-${money(sale.discount)}`, widthMm - marginX, y, { align: "right" });
    y += 4.5;
    if (sale.coupon_code) {
      doc.setFontSize(6.5);
      doc.text(`(${sale.coupon_code})`, marginX, y);
      doc.setFontSize(8);
      y += 4;
    }
  }

  if (adjusted && sale.discount > 0) {
    doc.text("Bill total", marginX, y);
    doc.text(money(billedTotal(sale)), widthMm - marginX, y, { align: "right" });
    y += 4.5;
  }
  if ((sale.returned_off ?? 0) > 0) {
    doc.text("Returned (not paid for)", marginX, y);
    doc.text(`-${money(sale.returned_off!)}`, widthMm - marginX, y, { align: "right" });
    y += 4.5;
  }
  if ((sale.return_charge_added ?? 0) > 0) {
    doc.text("Return delivery charge", marginX, y);
    doc.text(`+${money(sale.return_charge_added!)}`, widthMm - marginX, y, { align: "right" });
    y += 4.5;
  }

  doc.setFont("courier", "bold");
  doc.setFontSize(10);
  doc.text(adjusted ? "AFTER RETURN" : "TOTAL", marginX, y);
  doc.text(money(sale.total), widthMm - marginX, y, { align: "right" });
  y += 6;

  doc.setFont("courier", "normal");
  doc.setFontSize(7);
  // Nothing's been paid yet on a quotation — showing "Paid: Rs. 0" would
  // read as a mistake rather than as intended. "Valid until" is the one
  // thing worth printing here instead.
  if (isQuotation) {
    const quote = exchangeQuoteView(sale);
    if (quote) {
      // A quoted exchange: what comes off for the old items, the delivery and the pickup share, and what to pay.
      doc.text("Old items collected", marginX, y);
      doc.text(`-${money(quote.applied_amount)}`, widthMm - marginX, y, { align: "right" });
      y += 4;
      doc.text("Delivery charges", marginX, y);
      doc.text(quote.is_free_delivery ? "FREE" : `+${money(quote.delivery_fee)}`, widthMm - marginX, y, { align: "right" });
      y += 4;
      if (quote.pickup_collected > 0) {
        doc.text("Return charge (your share)", marginX, y);
        doc.text(`+${money(quote.pickup_collected)}`, widthMm - marginX, y, { align: "right" });
        y += 4;
      }
      doc.setFont("courier", "bold");
      doc.setFontSize(8);
      doc.text("AMOUNT TO PAY", marginX, y);
      doc.text(money(quote.amount_to_pay), widthMm - marginX, y, { align: "right" });
      doc.setFont("courier", "normal");
      doc.setFontSize(7);
      y += 6;
    }
    if (sale.quotation_valid_until) {
      doc.text("Pay by", marginX, y);
      doc.text(formatDate(sale.quotation_valid_until), widthMm - marginX, y, { align: "right" });
      y += 6;
    }
  } else {
    const { storeCredit, cashPaid, amountOwed, showBalance, showPaid, creditSources } = paymentBreakdown(sale);
    const delivery = deliveryBreakdown(sale);
    if (storeCredit > 0) {
      doc.text("Store credit", marginX, y);
      doc.text(`-${money(storeCredit)}`, widthMm - marginX, y, { align: "right" });
      y += 4;
      doc.setFontSize(6);
      for (const src of creditSources) {
        const text = creditSources.length > 1 ? `${src.label} (${money(src.amount)})` : src.label;
        const wrapped = doc.splitTextToSize(text, contentWidth);
        doc.text(wrapped, marginX, y);
        y += wrapped.length * 3;
      }
      doc.setFontSize(7);
      y += 1;
    }
    if (showPaid) {
      doc.text(`Paid (${formatPaymentMethod(sale.payment_method)})`, marginX, y);
      doc.text(`-${money(cashPaid)}`, widthMm - marginX, y, { align: "right" });
      y += 4.5;
    } else if (storeCredit === 0 && !showBalance && !delivery?.exchange) {
      doc.text(`Paid (${formatPaymentMethod(sale.payment_method)})`, marginX, y);
      doc.text(money(sale.amount_paid), widthMm - marginX, y, { align: "right" });
      y += 6;
    }
    if (showBalance) {
      doc.setFont("courier", "bold");
      doc.setFontSize(9);
      doc.text("BALANCE DUE", marginX, y);
      doc.text(money(amountOwed), widthMm - marginX, y, { align: "right" });
      doc.setFont("courier", "normal");
      doc.setFontSize(7);
      y += 6;
    } else if (storeCredit > 0) {
      y += 1.5;
    }

    if (delivery) {
      if (delivery.exchange) {
        doc.text("Exchange credit", marginX, y);
        doc.text(`-${money(delivery.exchange.applied_amount)}`, widthMm - marginX, y, { align: "right" });
        y += 4;
      }
      doc.text("Delivery charges", marginX, y);
      doc.text(delivery.free ? "FREE" : `+${money(delivery.fee)}`, widthMm - marginX, y, { align: "right" });
      y += 4;
      if (delivery.exchange && delivery.exchange.pickup_collected > 0) {
        doc.text("Return charge (your share)", marginX, y);
        doc.text(`+${money(delivery.exchange.pickup_collected)}`, widthMm - marginX, y, { align: "right" });
        y += 4;
      }
      if (delivery.exchange && delivery.prepaid > 0) {
        doc.text(`Paid (${formatPaymentMethod(sale.payment_method)})`, marginX, y);
        doc.text(`-${money(delivery.prepaid)}`, widthMm - marginX, y, { align: "right" });
        y += 4;
      }
      if (delivery.note) {
        doc.setFontSize(6);
        doc.text(delivery.note, marginX, y);
        doc.setFontSize(7);
        y += 3.5;
      }
      doc.setFont("courier", "bold");
      if (delivery.payable !== null) {
        doc.setFontSize(8);
        doc.text("TOTAL + DELIVERY", marginX, y);
        doc.text(money(delivery.payable), widthMm - marginX, y, { align: "right" });
        y += 5;
      }
      // Whether delivery has been paid, stated outright. Free delivery has no
      // fee to be paid or collected — only what's still to pay on delivery.
      const showClosing = !delivery.free || delivery.state === "due" || !!delivery.exchange;
      doc.setFontSize(8);
      if (delivery.state === "due") {
        doc.text("PAY ON DELIVERY", marginX, y);
        doc.text(money(delivery.cod), widthMm - marginX, y, { align: "right" });
      } else if (delivery.exchange) {
        doc.text("PAY ON DELIVERY", marginX, y);
        doc.text("NOTHING", widthMm - marginX, y, { align: "right" });
      } else if (!delivery.free) {
        doc.text("DELIVERY FEE", marginX, y);
        doc.text(delivery.state === "paid" ? "PAID" : "COLLECTED", widthMm - marginX, y, { align: "right" });
      }
      doc.setFont("courier", "normal");
      doc.setFontSize(7);
      y += showClosing ? 6 : 2;
    } else {
      const notice = deliveryNotice(sale);
      if (notice) {
        doc.text("Delivery fee", marginX, y);
        doc.text(notice.value, widthMm - marginX, y, { align: "right" });
        y += 5;
      }
    }
  }

  // An exchange whose old items haven't come back: what clears (and what becomes store credit) once they arrive.
  if (sale.exchange_outcome) {
    doc.setFont("courier", "normal");
    doc.setFontSize(6.5);
    const note = doc.splitTextToSize(`${sale.exchange_outcome.lead}. ${sale.exchange_outcome.text}.`, contentWidth) as string[];
    doc.text(note, marginX, y);
    y += note.length * 3 + 2;
    doc.setFontSize(7);
  }

  doc.line(marginX, y, widthMm - marginX, y);
  y += 5;

  doc.setFontSize(7);
  if (isQuotation) {
    doc.text("This is a payment request, not a tax invoice.", widthMm / 2, y, { align: "center" });
    y += 4;
    doc.text("Confirm with us to proceed to payment.", widthMm / 2, y, { align: "center" });
  } else {
    doc.text("Thank you for shopping with us!", widthMm / 2, y, { align: "center" });
    y += 4;
    doc.text("No returns without this receipt.", widthMm / 2, y, { align: "center" });
  }

  return doc;
}

export function downloadThermalPdf(sale: Sale) {
  const doc = generateThermalPdf(sale);
  previewPdf(doc, `${sale.status === "quotation" ? "PaymentRequest" : "Invoice"}${sale.invoice}.pdf`);
}

// ---------------------------------------------------------------------
// WhatsApp text bill — a plain-text order summary opened in wa.me,
// pre-filled and ready to send to the customer's saved phone number.
// ---------------------------------------------------------------------
export function buildWhatsAppMessage(sale: Sale, businessInfo?: BusinessInfo | null): string {
  const isQuotation = sale.status === "quotation";
  const items = groupSaleItemsForDisplay(sale.items ?? [], { wholesale: !!sale.is_wholesale });
  const lines: string[] = [];

  lines.push(`*${businessInfo?.business_name || "M&M Clothing"} — ${isQuotation ? "Payment Request" : "Receipt"}*`);
  lines.push(`${isQuotation ? "Payment request" : "Invoice"}: ${sale.invoice}`);
  lines.push(`Date: ${formatDate(sale.date)}`);
  lines.push(`Order Type: ${orderTypeLabel(sale)}`);
  const service = deliveryService(sale);
  if (service) lines.push(`Delivery: ${service.label}${service.waybill ? ` (Waybill ${service.waybill})` : ""}`);
  const shipTo = shippingAddress(sale);
  if (shipTo) lines.push(`Shipping: ${shipTo}`);
  lines.push("");
  for (const item of items) {
    const detail = [item.size, item.color].filter(Boolean).join("/");
    const wasDiscounted = item.original_selling_price != null && item.original_selling_price > item.unit_price;
    // The struck-through price is the original PER PIECE, so on a multi-piece line say so.
    const wasNote = wasDiscounted ? ` ~${money(item.original_selling_price!)}~${item.quantity > 1 ? " each" : ""}` : "";
    lines.push(`${item.product_title ?? "Item"}${detail ? ` (${detail})` : ""} x${item.quantity} — ${money(item.line_total)}${wasNote}`);
  }
  lines.push("");
  const adjusted = hasReturnAdjustment(sale);
  lines.push(`${adjusted && sale.discount <= 0 ? "Bill total" : "Subtotal"}: ${money(sale.subtotal)}`);
  if (sale.discount > 0) {
    const couponNote = sale.coupon_code ? ` (${sale.coupon_code})` : "";
    lines.push(`Discounts & Coupons: -${money(sale.discount)}${couponNote}`);
    if (adjusted) lines.push(`Bill total: ${money(billedTotal(sale))}`);
  }
  if ((sale.returned_off ?? 0) > 0) lines.push(`Returned items (not paid for): -${money(sale.returned_off!)}`);
  if ((sale.return_charge_added ?? 0) > 0) lines.push(`Return delivery charge: +${money(sale.return_charge_added!)}`);
  lines.push(`*${adjusted ? "Total after return" : "Total"}: ${money(sale.total)}*`);
  if (isQuotation) {
    const quote = exchangeQuoteView(sale);
    if (quote) {
      lines.push(`Old items collected: -${money(quote.applied_amount)}`);
      lines.push(quote.is_free_delivery ? "Delivery charges: FREE" : `Delivery charges: +${money(quote.delivery_fee)}`);
      if (quote.pickup_collected > 0) lines.push(`Return charge (your share): +${money(quote.pickup_collected)}`);
      lines.push(`*Amount to pay: ${money(quote.amount_to_pay)}*`);
      const bank = shopBankDetails(businessInfo);
      if (quote.amount_to_pay > 0 && (bank.accountName || bank.accountNumber)) {
        lines.push(`Pay to: ${[bank.accountName, bank.accountNumber, bank.bankName].filter(Boolean).join(" · ")}`);
      }
    }
    if (!quote && sale.total > 0) {
      const bank = shopBankDetails(businessInfo);
      lines.push(`Pay to: ${[bank.accountName, bank.accountNumber, bank.bankName].filter(Boolean).join(" · ")}`);
    }
    if (sale.quotation_valid_until) lines.push(`Pay by: ${formatDate(sale.quotation_valid_until)}`);
    lines.push("");
    lines.push("This is a payment request, not a tax invoice — send the payment and reply here, and we'll get your order ready.");
  } else {
    const { storeCredit, cashPaid, amountOwed, showBalance, showPaid, creditSources } = paymentBreakdown(sale);
    if (storeCredit > 0) {
      lines.push(`Store credit: -${money(storeCredit)}`);
      for (const src of creditSources) {
        lines.push(`_${src.label}${creditSources.length > 1 ? ` (${money(src.amount)})` : ""}_`);
      }
    }
    const delivery = deliveryBreakdown(sale);
    if (showPaid) lines.push(`Paid: -${money(cashPaid)} (${formatPaymentMethod(sale.payment_method)})`);
    else if (storeCredit === 0 && !showBalance && !delivery?.exchange) lines.push(`Paid: ${money(sale.amount_paid)} (${formatPaymentMethod(sale.payment_method)})`);
    if (showBalance) lines.push(`*Balance due: ${money(amountOwed)}*`);
    if (delivery) {
      if (delivery.exchange) {
        lines.push(`Exchange credit: -${money(delivery.exchange.applied_amount)}`);
      }
      lines.push(delivery.free ? "Delivery charges: FREE" : `Delivery charges: +${money(delivery.fee)}`);
      if (delivery.exchange && delivery.exchange.pickup_collected > 0) {
        lines.push(`Return charge (your share): +${money(delivery.exchange.pickup_collected)}`);
      }
      if (delivery.exchange && delivery.prepaid > 0) lines.push(`Paid: -${money(delivery.prepaid)} (${formatPaymentMethod(sale.payment_method)})`);
      if (delivery.note) lines.push(`_${delivery.note}_`);
      if (delivery.payable !== null) lines.push(`*Total incl. delivery: ${money(delivery.payable)}*`);
      if (delivery.state === "due") lines.push(`*To pay on delivery: ${money(delivery.cod)}*`);
      else if (delivery.exchange) lines.push("*To pay on delivery: nothing*");
      else if (!delivery.free) lines.push(delivery.state === "paid" ? "Delivery fee: PAID" : "Delivery fee: collected");
    } else {
      const notice = deliveryNotice(sale);
      if (notice) lines.push(`Delivery fee: ${notice.value}`);
    }
    if (sale.exchange_outcome) lines.push("", `_${sale.exchange_outcome.lead}. ${sale.exchange_outcome.text}._`);
    lines.push("");
    lines.push("Thank you for shopping with us!");
  }

  return lines.join("\n");
}

// Opens WhatsApp (web or app) with the bill pre-filled to the customer's
// saved phone number. Assumes a Sri Lankan local number and strips a
// leading 0 before prefixing the country code, matching the pattern
// already used for the WhatsApp icon on the Customers page.
export function sendWhatsAppBill(sale: Sale, phone: string) {
  // The tab has to open synchronously, right here in the click handler
  // — browsers only allow window.open without it being blocked as a
  // popup when it happens inside the original user gesture, not after
  // an await. So it opens blank first, and gets pointed at the real
  // WhatsApp URL once the business-info fetch (for the shop name in
  // the message) resolves.
  const win = window.open("", "_blank");
  api
    .get<BusinessInfo | null>("/business-info")
    .catch(() => null)
    .then((businessInfo) => {
      const text = encodeURIComponent(buildWhatsAppMessage(sale, businessInfo));
      if (win) win.location.href = `https://wa.me/${whatsappNumber(phone)}?text=${text}`;
    });
}
