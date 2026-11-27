import { Sale } from "../lib/types";
import { deliveryBreakdown, deliveryNotice } from "../lib/receipts";
import { Badge } from "./ui";
import { cur } from "../lib/shop";

// One line saying what delivery cost on an online order and whether it
// has been paid — so nobody has to work it out from a "+550" sitting
// next to a total that doesn't include it.
export default function DeliveryChargeSummary({ sale, className = "" }: { sale: Sale; className?: string }) {
  const d = deliveryBreakdown(sale);
  if (!d) {
    const notice = deliveryNotice(sale);
    if (!notice) return null;
    return (
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-sm ${className}`}>
        <span className="text-gray-500">Delivery{sale.delivery_partner_name ? ` (${sale.delivery_partner_name})` : ""}</span>
        <span className="font-medium text-gray-900">{notice.text.replace(/^Delivery fare /, "Fare ")}</span>
      </div>
    );
  }
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-sm ${className}`}>
      <span className="text-gray-500">Delivery{sale.delivery_partner_name ? ` (${sale.delivery_partner_name})` : ""}</span>
      <span className="font-medium text-gray-900">{d.free ? "Free" : `${cur()}${d.fee.toLocaleString()}`}</span>
      {d.payable !== null && (
        <span className="text-gray-500">
          Total incl. delivery <strong className="text-gray-900">{cur()}{d.payable.toLocaleString()}</strong>
        </span>
      )}
      {d.state === "paid" && !d.free && <Badge label="delivery paid" tone="success" />}
      {d.state === "collected" && !d.free && <Badge label="collected on delivery" tone="success" />}
      {d.state === "due" && <Badge label={`${cur()}${d.cod.toLocaleString()} to pay on delivery`} tone="warning" />}
      {d.note && <span className="text-xs text-gray-500">{d.note}</span>}
    </div>
  );
}
