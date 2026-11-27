import type { jsPDF } from "jspdf";
import { shop, shopName } from "./shop";

// THE SHOP'S LOGO ON PAPER. Receipts, slips, reports and waybills put the shop's picture in the top corner; the picture is whatever the
// shop uploaded in Settings (any shape — a wide wordmark or a square badge), fitted into the space the layout leaves for it. A shop
// without a logo gets its NAME there in bold instead, so the page never has a hole in it.

export interface LogoBox {
  w: number;
  h: number;
}

// The picture's size when fitted into a box `w` wide and (by default) up to a third of that tall; nothing if there is no logo.
export function fitLogo(w: number, maxH: number = w / 3): LogoBox {
  const logo = shop().logo;
  if (!logo) return { w: 0, h: 0 };
  let width = w;
  let height = w / logo.aspect;
  if (height > maxH) {
    height = maxH;
    width = maxH * logo.aspect;
  }
  return { w: width, h: height };
}

function formatOf(dataUrl: string): "PNG" | "JPEG" {
  return dataUrl.startsWith("data:image/png") ? "PNG" : "JPEG";
}

// Draws the logo (already fitted by fitLogo) with its top-left corner at x, y. Does nothing when there isn't one.
export function drawLogo(doc: jsPDF, x: number, y: number, box: LogoBox, compression: "FAST" | "SLOW" = "SLOW") {
  const logo = shop().logo;
  if (!logo || box.w === 0) return;
  doc.addImage(logo.data_url, formatOf(logo.data_url), x, y, box.w, box.h, undefined, compression);
}

// The shop's mark in a page header: its logo if it has one, otherwise its name in bold. `anchor` is where it lines up (the right edge,
// the middle, or the left edge) at x; `w` is the space the logo may use. Returns how much height it took, in the document's own units.
export function drawBrand(
  doc: jsPDF,
  o: { anchor: "left" | "center" | "right"; x: number; y: number; w: number; fontSize: number; compression?: "FAST" | "SLOW" }
): number {
  const box = fitLogo(o.w);
  if (box.w > 0) {
    const left = o.anchor === "right" ? o.x - box.w : o.anchor === "center" ? o.x - box.w / 2 : o.x;
    drawLogo(doc, left, o.y, box, o.compression ?? "SLOW");
    return box.h;
  }
  // no logo: the name, shrunk if it is long so it doesn't run across the page
  const name = shopName();
  let size = o.fontSize;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(size);
  while (size > 9 && doc.getTextWidth(name) > o.w * 2.4) {
    size -= 1;
    doc.setFontSize(size);
  }
  const height = size / doc.internal.scaleFactor;
  doc.setTextColor(20);
  doc.text(name, o.x, o.y + height * 0.85, { align: o.anchor });
  doc.setFont("helvetica", "normal");
  return height;
}
