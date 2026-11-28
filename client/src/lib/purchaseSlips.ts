import jsPDF from "jspdf";
import { api } from "./api";
import { BusinessInfo } from "./types";
import { drawBrand } from "./logo";
import { amountOnly, amountWithCode } from "./receipts";
import { barcodePng } from "./waybillLabelPdf";
import { previewPdf } from "./pdfPreview";
import { shopName } from "./shop";

// The slips for one purchase, all laid out like the shop's A4 invoice (quiet line at the top, barcode left and the shop's mark right, the same
// key / value block and hairline table) and opened in the usual PDF preview, where they can be printed or downloaded:
//
//   Purchase Statement  — what was bought, product by product (pieces, cost each, amount) with the total at the end, then a ledger of everything
//                         taken off it — each payment (when, and how) and any goods sent back — with the balance after every line, and what is still to
//                         pay on it. It is what gets sent to the supplier after a purchase is paid for, once or in several goes.
//   Goods Received Note — what came in from the supplier, quantities only (no prices), with two lines to sign: who received the goods, who handed
//                         them over. Those lines always print. For the times the supplier sends the goods.
//
// Nothing that is zero is printed (no "Paid 0", no empty payments list), and a balance of nothing reads "Settled". No amount in words either: that
// belongs on a cheque only. A supplier's code (NZM23 and the
// like) is the shop's own filing reference, so it never goes on paper: the data type below doesn't even carry it.

interface SlipLine {
  description: string;
  // What is on the line now: pieces sent back to the supplier have come off it.
  quantity: number;
  returned_quantity?: number;
  unit_cost: number;
}

interface SlipItem {
  product_title: string | null;
  size: string | null;
  color: string | null;
  quantity: number;
  unit_cost: number;
}

// What `/purchases/:id/detail` returns, as much of it as the slips use.
export interface PurchaseSlipData {
  purchase_code: string;
  purchase_date: string;
  supplier_name: string;
  supplier_phone?: string | null;
  supplier_city?: string | null;
  description: string | null;
  total_cost: number;
  amount_paid: number;
  // What is really still to pay on this purchase (money paid past another purchase, or supplier credit, already counted).
  to_pay?: number;
  // Supplier credit that came off it automatically when it was recorded.
  credit_applied?: number;
  // What the supplier's account holds: credit (from goods sent back) and payments made in general — what an otherwise unexplained reduction is.
  supplier_credit?: number;
  supplier_on_account?: number;
  // What was counted when the goods arrived (a rough line each), and — for a purchase entered straight into stock — the pieces by size and colour.
  lines: SlipLine[];
  items: SlipItem[];
  // Goods sent back to the supplier from this purchase: credited against what is owed ("supplier_credit") or paid back in cash ("cash_refund").
  returns?: { total_amount: number; resolution: "cash_refund" | "supplier_credit"; created_at: string; pieces: number }[];
  // Payments made on it later, from the supplier payments screen, and — for a purchase recorded the older way — what was paid when the goods arrived.
  payments: { payment_date: string; amount: number; method: string | null; notes: string | null }[];
  at_purchase: { entry_date: string; amount: number; payment_method: string | null; notes: string | null }[];
}

type SlipKind = "statement" | "note";

const TITLE: Record<SlipKind, string> = { statement: "Purchase Statement", note: "Goods Received Note" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2 Oct 2026" from "2026-10-02 15:06:11".
function longDate(stamp: string): string {
  const [y, m, d] = stamp.slice(0, 10).split("-").map(Number);
  return y && m && d ? `${d} ${MONTHS[m - 1]} ${y}` : stamp.slice(0, 10);
}

// "Bank transfer", "Cash", "Cheque #346951" — how a payment was made. Only the cheque number is taken from the notes: the rest (bank accounts,
// remarks) is the shop's business and stays off the supplier's copy.
function methodWord(method: string | null, notes: string | null): string {
  const base = (method ?? "").trim();
  if (!base) return "Payment";
  const word = base.charAt(0).toUpperCase() + base.slice(1).replace(/_/g, " ");
  if (base === "cheque") {
    const number = /cheque\s*#\s*([A-Za-z0-9-]+)/i.exec(notes ?? "")?.[1];
    return number ? `Cheque #${number}` : word;
  }
  return word;
}

interface PaymentRow {
  date: string;
  method: string;
  amount: number;
}

// Every payment on the purchase, oldest first. The supplier payments recorded against it are the list; a purchase recorded the older way also has
// a cash book entry for the same money, which only fills in the method of a payment that has none (or stands in for one that is missing) — never
// counted twice. Whatever the purchase says was paid beyond these is supplier credit that came off it automatically, and any rest (a purchase
// from before payments were recorded, such as opening stock) is shown as earlier payments.
function paymentRows(p: PurchaseSlipData): PaymentRow[] {
  const unmatchedCash = [...p.at_purchase];
  const rows: PaymentRow[] = [];
  for (const sp of p.payments) {
    const at = unmatchedCash.findIndex((c) => Math.abs(c.amount - sp.amount) < 0.01);
    const cash = at >= 0 ? unmatchedCash.splice(at, 1)[0] : null;
    rows.push({ date: sp.payment_date, method: methodWord(sp.method ?? cash?.payment_method ?? null, sp.notes), amount: sp.amount });
  }
  for (const c of unmatchedCash) rows.push({ date: c.entry_date, method: methodWord(c.payment_method, c.notes), amount: c.amount });
  rows.sort((a, b) => a.date.localeCompare(b.date));
  const gap = Math.round((p.amount_paid - rows.reduce((sum, r) => sum + r.amount, 0)) * 100) / 100;
  const credit = Math.min(gap, p.credit_applied ?? 0);
  if (credit > 0.5) rows.push({ date: p.purchase_date, method: "Supplier credit", amount: credit });
  if (gap - credit > 0.5) rows.push({ date: p.purchase_date, method: "Earlier payments", amount: Math.round((gap - credit) * 100) / 100 });
  return rows.filter((r) => r.amount > 0);
}

interface LedgerRow {
  date: string | null;
  what: string;
  // How much it took off what is owed (negative: it put some back).
  amount: number;
  // What was still owed after it.
  balance: number;
}

// The statement's ledger: everything taken off the purchase, oldest first — each payment, and goods sent back (credited against what is owed; a
// cash refund is paid back, so it takes nothing off) — with what was still owed after each line. The supplier's own figure for this purchase
// (`to_pay`, the same one the supplier list uses) is the last word: anything that explains the rest (credit or a general payment put against it, or
// credit from its return that was used on a later purchase) is one more line, so the balance always ends where the supplier's does.
function ledgerFor(p: PurchaseSlipData): { rows: LedgerRow[]; balance: number } {
  const entries: { date: string | null; what: string; amount: number }[] = paymentRows(p).map((r) => ({ date: r.date, what: r.method, amount: r.amount }));
  for (const r of p.returns ?? []) {
    const pieces = r.pieces > 0 ? ` (${r.pieces} pc${r.pieces === 1 ? "" : "s"})` : "";
    entries.push({ date: r.created_at, what: `Goods returned${pieces}`, amount: r.total_amount });
    if (r.resolution === "cash_refund") entries.push({ date: r.created_at, what: "Refund received", amount: -r.total_amount });
  }
  entries.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const credited = (p.returns ?? []).filter((r) => r.resolution === "supplier_credit").reduce((sum, r) => sum + r.total_amount, 0);
  const balance = Math.max(0, p.to_pay ?? p.total_cost - p.amount_paid - credited);
  let running = p.total_cost;
  const rows: LedgerRow[] = entries.map((e) => {
    running = Math.round((running - e.amount) * 100) / 100;
    return { ...e, balance: Math.max(0, running) };
  });
  const gap = Math.round((running - balance) * 100) / 100;
  // Say what it is when the supplier's account says so: credit from goods sent back, or money paid in general.
  const unexplained =
    (p.supplier_credit ?? 0) > 0.5 && (p.supplier_on_account ?? 0) < 0.5 ? "Supplier credit" : (p.supplier_on_account ?? 0) > 0.5 && (p.supplier_credit ?? 0) < 0.5 ? "Payment on account" : "Credit / payment on account";
  if (gap > 0.5) rows.push({ date: null, what: unexplained, amount: gap, balance });
  else if (gap < -0.5 && running >= 0) rows.push({ date: null, what: "Credit applied to another purchase", amount: gap, balance });
  return { rows, balance };
}

// One row of the item table: a name, a small line under it (size and colour), and the figures.
interface Row {
  name: string;
  sub: string;
  quantity: number;
  unit_cost: number;
}

function buildSlip(kind: SlipKind, p: PurchaseSlipData, businessInfo: BusinessInfo | null): jsPDF {
  const title = TITLE[kind];
  const isNote = kind === "note";
  const businessName = businessInfo?.business_name || shopName();
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageWidth = 210;
  const marginX = 18;
  const rightX = pageWidth - marginX;
  let y = 14;

  // What the purchase was: the lines counted at the door when there are any, otherwise the pieces that were entered. The statement names each product
  // once ("Denim · 10 pcs · 2,500 · 25,000"); the note keeps every size and colour, since it is what is checked against the goods.
  const entered: Row[] = p.items.map((i) => ({ name: i.product_title ?? "Item", sub: [i.size, i.color].filter(Boolean).join(" · "), quantity: i.quantity, unit_cost: i.unit_cost }));
  const perProduct: Row[] = [];
  for (const r of entered) {
    const same = perProduct.find((x) => x.name === r.name && x.unit_cost === r.unit_cost);
    if (same) same.quantity += r.quantity;
    else perProduct.push({ name: r.name, sub: "", quantity: r.quantity, unit_cost: r.unit_cost });
  }
  const rows: Row[] =
    p.lines.length > 0
      ? p.lines.map((l) => ({ name: l.description, sub: "", quantity: l.quantity + (l.returned_quantity ?? 0), unit_cost: l.unit_cost }))
      : isNote
      ? entered
      : perProduct;
  const totalPieces = rows.reduce((sum, r) => sum + r.quantity, 0);
  // A statement works from the purchase's own total, so what was paid and what is left add up to it.
  const totalCost = p.total_cost;

  // The quiet one-line summary at the very top, as on the invoice.
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(160);
  doc.text([p.supplier_name, title].join("  ·  "), marginX, y);
  y += 10;

  // Barcode (the purchase code) on the left, the shop's mark on the right.
  const barcode = barcodePng(p.purchase_code);
  if (barcode) {
    const bcWidth = 55;
    const bcHeight = Math.min(14, bcWidth / barcode.aspect);
    doc.addImage(barcode.dataUrl, "PNG", marginX, y - 6, bcWidth, bcHeight, undefined, "FAST");
  }
  drawBrand(doc, { anchor: "right", x: rightX, y: y - 8, w: 42, fontSize: 16 });
  y += 20;

  doc.setFont("helvetica", "normal");
  doc.setFontSize(14);
  doc.setTextColor(60);
  doc.text(title, marginX, y);
  y += 8;

  // Key / value summary, one shared value column.
  const valueX = marginX + 31;
  doc.setFontSize(12);
  function kvRow(label: string, value: string) {
    doc.setTextColor(150);
    doc.text(label, marginX, y);
    doc.setTextColor(20);
    const wrapped = doc.splitTextToSize(value, rightX - valueX) as string[];
    doc.text(wrapped, valueX, y);
    y += 5.8 * wrapped.length;
  }
  if (isNote) {
    kvRow("Note No.", p.purchase_code);
    kvRow("Received", longDate(p.purchase_date));
    kvRow("From", p.supplier_name);
  } else {
    kvRow("Purchase No.", p.purchase_code);
    kvRow("Date", longDate(p.purchase_date));
    kvRow("Supplier", p.supplier_name);
  }
  const contact = [p.supplier_phone, p.supplier_city].filter(Boolean).join(" / ");
  if (contact) kvRow("Contact", contact);
  if (p.description?.trim()) kvRow("Note", p.description.trim());

  y += 6;

  // A new page when what comes next won't fit, with the table's heading repeated if it is in the middle of a table.
  function room(needed: number, redraw?: () => void) {
    if (y + needed > 272) {
      doc.addPage();
      y = 20;
      redraw?.();
    }
  }

  // Item table — the invoice's plain hairline style. The note lists quantities only; the statement adds the cost and the amount.
  const qtyX = isNote ? rightX : rightX - 62;
  const eachX = rightX - 32;
  function itemHead() {
    doc.setFontSize(8.5);
    doc.setTextColor(140);
    doc.text("ITEM", marginX + 2, y);
    doc.text("QTY", qtyX, y, { align: "right" });
    if (!isNote) {
      doc.text("COST EACH", eachX, y, { align: "right" });
      doc.text("AMOUNT", rightX, y, { align: "right" });
    }
    y += 3;
    doc.setDrawColor(190);
    doc.setLineWidth(0.3);
    doc.line(marginX, y, rightX, y);
  }
  itemHead();

  const topPadding = 6.5;
  const sublineGap = 4.5;
  const nameWidth = isNote ? qtyX - marginX - 30 : qtyX - marginX - 22;
  for (const row of rows) {
    doc.setFontSize(10.5);
    const nameLines = doc.splitTextToSize(row.name, nameWidth) as string[];
    const rowHeight = topPadding + 4 + (nameLines.length - 1) * 4.6 + (row.sub ? sublineGap : 0) + 3;
    room(rowHeight, itemHead);
    const textY = y + topPadding;
    doc.setFontSize(10.5);
    doc.setTextColor(20);
    doc.text(nameLines, marginX + 2, textY);
    if (row.sub) {
      doc.setFontSize(9);
      doc.setTextColor(150);
      doc.text(row.sub, marginX + 2, textY + (nameLines.length - 1) * 4.6 + sublineGap);
      doc.setFontSize(10.5);
    }
    doc.setTextColor(isNote ? 20 : 90);
    doc.text(String(row.quantity), qtyX, textY, { align: "right" });
    if (!isNote) {
      doc.setTextColor(20);
      doc.text(amountOnly(row.unit_cost), eachX, textY, { align: "right" });
      doc.setTextColor(0);
      doc.text(amountOnly(row.quantity * row.unit_cost), rightX, textY, { align: "right" });
    }
    y += rowHeight;
    doc.setDrawColor(230);
    doc.setLineWidth(0.2);
    doc.line(marginX, y, rightX, y);
  }

  // Totals, right-aligned like the invoice's. The note only counts the pieces.
  const totalsX = rightX - 60;
  room(isNote ? 70 : 34);
  y += 10;
  doc.setFontSize(9.5);
  doc.setTextColor(90);
  doc.text("Total Pieces", totalsX, y);
  doc.setTextColor(isNote ? 20 : 90);
  doc.text(totalPieces.toLocaleString(), rightX, y, { align: "right" });
  if (!isNote) {
    y += 3;
    doc.setDrawColor(200);
    doc.setLineWidth(0.3);
    doc.line(totalsX, y, rightX, y);
    y += 6.5;
    doc.setFontSize(10);
    doc.setTextColor(20);
    doc.text("Total", totalsX, y);
    doc.setFontSize(12);
    doc.text(amountWithCode(totalCost), rightX, y, { align: "right" });
  }

  if (!isNote) {
    const totalsX = rightX - 60;
    // The ledger — nothing is printed for a purchase nothing has been taken off.
    const { rows: ledger, balance } = ledgerFor(p);
    if (ledger.length > 0) {
      y += 14;
      const dateX = marginX + 2;
      const whatX = marginX + 32;
      const amountX = rightX - 36;
      const ledgerHead = () => {
        doc.setFontSize(8.5);
        doc.setTextColor(140);
        doc.text("DATE", dateX, y);
        doc.text("DETAILS", whatX, y);
        doc.text("AMOUNT", amountX, y, { align: "right" });
        doc.text("BALANCE", rightX, y, { align: "right" });
        y += 3;
        doc.setDrawColor(190);
        doc.setLineWidth(0.3);
        doc.line(marginX, y, rightX, y);
      };
      room(30);
      ledgerHead();
      for (const r of ledger) {
        room(10, ledgerHead);
        y += 7.5;
        doc.setFontSize(10.5);
        doc.setTextColor(20);
        if (r.date) doc.text(longDate(r.date), dateX, y);
        doc.text(r.what, whatX, y);
        doc.setTextColor(0);
        doc.text(r.amount >= 0 ? amountOnly(r.amount) : `+ ${amountOnly(-r.amount)}`, amountX, y, { align: "right" });
        doc.setTextColor(90);
        doc.text(r.balance > 0 ? amountOnly(r.balance) : "Settled", rightX, y, { align: "right" });
        y += 2.5;
        doc.setDrawColor(230);
        doc.setLineWidth(0.2);
        doc.line(marginX, y, rightX, y);
      }
    }

    // What is left on this purchase — a balance of nothing reads "Settled".
    room(24);
    y += 10;
    doc.setFontSize(10);
    doc.setTextColor(20);
    doc.text("Balance", totalsX, y);
    doc.setFontSize(12);
    doc.text(balance > 0 ? amountWithCode(balance) : "Settled", rightX, y, { align: "right" });
  } else {
    // Closing line and the two signatures — always printed.
    y += 18;
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9);
    doc.setTextColor(120);
    doc.text("Goods received from the supplier.", marginX, y);
    doc.setFont("helvetica", "normal");
    y += 26;
    const sigWidth = 70;
    doc.setDrawColor(150);
    doc.setLineWidth(0.3);
    doc.line(marginX, y, marginX + sigWidth, y);
    doc.line(rightX - sigWidth, y, rightX, y);
    doc.setFontSize(8.5);
    doc.setTextColor(140);
    doc.text(`Received by (${businessName})`, marginX, y + 4.5);
    doc.text("Handed over by (supplier)", rightX - sigWidth, y + 4.5);
    doc.text("Name · Signature · Date", marginX, y + 9);
    doc.text("Name · Signature · Date", rightX - sigWidth, y + 9);
  }

  // Footer on every page, as on the invoice.
  const footerY = 285;
  const totalPages = doc.getNumberOfPages();
  for (let page = 1; page <= totalPages; page++) {
    doc.setPage(page);
    doc.setFontSize(7.5);
    doc.setTextColor(160);
    doc.text(businessName, marginX, footerY);
    doc.text(`${title} · ${p.purchase_code}`, pageWidth / 2, footerY, { align: "center" });
    doc.text(`Page ${page} of ${totalPages}`, rightX, footerY, { align: "right" });
  }
  return doc;
}

export const generatePurchaseStatement = (p: PurchaseSlipData, businessInfo: BusinessInfo | null) => buildSlip("statement", p, businessInfo);
export const generateGoodsReceivedNote = (p: PurchaseSlipData, businessInfo: BusinessInfo | null) => buildSlip("note", p, businessInfo);

// One click: fetches the purchase and opens its slip in the preview (Print / Download there).
async function printSlip(kind: SlipKind, purchaseId: number): Promise<void> {
  const [purchase, businessInfo] = await Promise.all([
    api.get<PurchaseSlipData>(`/purchases/${purchaseId}/detail`),
    api.get<BusinessInfo | null>("/business-info").catch(() => null),
  ]);
  const file = TITLE[kind].replace(/\s+/g, "");
  previewPdf(buildSlip(kind, purchase, businessInfo), `${file}-${purchase.purchase_code}-${purchase.purchase_date.slice(0, 10)}.pdf`);
}

export const printPurchaseStatement = (purchaseId: number) => printSlip("statement", purchaseId);
export const printGoodsReceivedNote = (purchaseId: number) => printSlip("note", purchaseId);
