import jsPDF from "jspdf";
import { api } from "./api";
import { BusinessInfo } from "./types";
import { drawBrand } from "./logo";
import { amountOnly, amountWithCode } from "./receipts";
import { barcodePng } from "./waybillLabelPdf";
import { previewPdf } from "./pdfPreview";
import { shopName } from "./shop";

// The "Return Statement" for one supplier return — the slip that goes back with the goods: what was sent back from which purchase, why, what it was
// worth, and how it was settled (credit against what is owed, or paid back in cash). Laid out like the purchase statement and the shop's A4 invoice, with
// nothing to sign. Opened in the usual PDF preview, where it can be printed or downloaded.
// The supplier's code never goes on paper, and nothing that is zero is printed: a return with no cost on its pieces lists quantities only.

export interface ReturnStatementData {
  return_code: string;
  created_at: string;
  reason: string;
  resolution: "cash_refund" | "supplier_credit";
  total_amount: number;
  supplier_name: string;
  supplier_phone?: string | null;
  supplier_city?: string | null;
  purchase_code: string;
  // A line sent back (its description) or a piece taken from stock (product, size, colour), with how many and what each cost.
  items: { quantity: number; unit_cost: number; line_description: string | null; product_title: string | null; size: string | null; color: string | null }[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2 Oct 2026" from "2026-10-02 15:06:11".
function longDate(stamp: string): string {
  const [y, m, d] = stamp.slice(0, 10).split("-").map(Number);
  return y && m && d ? `${d} ${MONTHS[m - 1]} ${y}` : stamp.slice(0, 10);
}

const SETTLED_AS = { supplier_credit: "Credit on account", cash_refund: "Cash refund" } as const;

interface Row {
  name: string;
  quantity: number;
  unit_cost: number;
}

export function generateReturnStatement(r: ReturnStatementData, businessInfo: BusinessInfo | null): jsPDF {
  const title = "Return Statement";
  const businessName = businessInfo?.business_name || shopName();
  const doc = new jsPDF({ unit: "mm", format: "a4" });
  const pageWidth = 210;
  const marginX = 18;
  const rightX = pageWidth - marginX;
  let y = 14;

  // Each product once, however many pieces of it: ("Denim · 10 pcs · 2,500 · 25,000"), the way the purchase statement reads.
  const rows: Row[] = [];
  for (const i of r.items) {
    const name = i.line_description ?? i.product_title ?? "Item";
    const same = rows.find((x) => x.name === name && x.unit_cost === i.unit_cost);
    if (same) same.quantity += i.quantity;
    else rows.push({ name, quantity: i.quantity, unit_cost: i.unit_cost });
  }
  const totalPieces = rows.reduce((sum, x) => sum + x.quantity, 0);
  const priced = r.total_amount > 0;

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(160);
  doc.text([r.supplier_name, title].join("  ·  "), marginX, y);
  y += 10;

  const barcode = barcodePng(r.return_code);
  if (barcode) {
    const bcWidth = 55;
    const bcHeight = Math.min(14, bcWidth / barcode.aspect);
    doc.addImage(barcode.dataUrl, "PNG", marginX, y - 6, bcWidth, bcHeight, undefined, "FAST");
  }
  drawBrand(doc, { anchor: "right", x: rightX, y: y - 8, w: 42, fontSize: 16 });
  y += 20;

  doc.setFontSize(14);
  doc.setTextColor(60);
  doc.text(title, marginX, y);
  y += 8;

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
  kvRow("Return No.", r.return_code);
  kvRow("Date", longDate(r.created_at));
  kvRow("To", r.supplier_name);
  const contact = [r.supplier_phone, r.supplier_city].filter(Boolean).join(" / ");
  if (contact) kvRow("Contact", contact);
  kvRow("Purchase", r.purchase_code);
  if (r.reason?.trim()) kvRow("Reason", r.reason.trim());

  y += 6;

  function room(needed: number, redraw?: () => void) {
    if (y + needed > 272) {
      doc.addPage();
      y = 20;
      redraw?.();
    }
  }

  const qtyX = priced ? rightX - 62 : rightX;
  const eachX = rightX - 32;
  function itemHead() {
    doc.setFontSize(8.5);
    doc.setTextColor(140);
    doc.text("ITEM", marginX + 2, y);
    doc.text("QTY", qtyX, y, { align: "right" });
    if (priced) {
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
  const nameWidth = priced ? qtyX - marginX - 22 : qtyX - marginX - 30;
  for (const row of rows) {
    doc.setFontSize(10.5);
    const nameLines = doc.splitTextToSize(row.name, nameWidth) as string[];
    const rowHeight = topPadding + 4 + (nameLines.length - 1) * 4.6 + 3;
    room(rowHeight, itemHead);
    const textY = y + topPadding;
    doc.setFontSize(10.5);
    doc.setTextColor(20);
    doc.text(nameLines, marginX + 2, textY);
    doc.setTextColor(priced ? 90 : 20);
    doc.text(String(row.quantity), qtyX, textY, { align: "right" });
    if (priced) {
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

  // Totals, then how it was settled.
  const totalsX = rightX - 60;
  room(priced ? 40 : 24);
  y += 10;
  doc.setFontSize(9.5);
  doc.setTextColor(90);
  doc.text("Total Pieces", totalsX, y);
  doc.setTextColor(priced ? 90 : 20);
  doc.text(totalPieces.toLocaleString(), rightX, y, { align: "right" });
  if (priced) {
    y += 3;
    doc.setDrawColor(200);
    doc.setLineWidth(0.3);
    doc.line(totalsX, y, rightX, y);
    y += 6.5;
    doc.setFontSize(10);
    doc.setTextColor(20);
    doc.text("Total", totalsX, y);
    doc.setFontSize(12);
    doc.text(amountWithCode(r.total_amount), rightX, y, { align: "right" });
  }
  y += 9;
  doc.setFontSize(9.5);
  doc.setTextColor(90);
  doc.text("Settled as", totalsX, y);
  doc.setTextColor(20);
  doc.text(SETTLED_AS[r.resolution] ?? r.resolution, rightX, y, { align: "right" });

  const footerY = 285;
  const totalPages = doc.getNumberOfPages();
  for (let page = 1; page <= totalPages; page++) {
    doc.setPage(page);
    doc.setFontSize(7.5);
    doc.setTextColor(160);
    doc.text(businessName, marginX, footerY);
    doc.text(`${title} · ${r.return_code}`, pageWidth / 2, footerY, { align: "center" });
    doc.text(`Page ${page} of ${totalPages}`, rightX, footerY, { align: "right" });
  }
  return doc;
}

// One click: fetches the return and opens its statement in the preview (Print / Download there).
export async function printReturnStatement(returnId: number): Promise<void> {
  const [ret, businessInfo] = await Promise.all([
    api.get<ReturnStatementData>(`/purchases/returns/${returnId}`),
    api.get<BusinessInfo | null>("/business-info").catch(() => null),
  ]);
  previewPdf(generateReturnStatement(ret, businessInfo), `ReturnStatement-${ret.return_code}-${ret.created_at.slice(0, 10)}.pdf`);
}
