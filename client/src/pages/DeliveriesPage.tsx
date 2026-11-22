import { useEffect, useState, useMemo, useRef, Fragment, ReactNode } from "react";
import { PageLoader } from "../components/Loader";
import { Truck, Package, PackageCheck, Send, CheckCircle2, RotateCcw, FileDown, Ban, ExternalLink, ChevronDown, ChevronRight, MoreHorizontal, Download, MessageCircle } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { Delivery, DeliveryStatus, BusinessInfo } from "../lib/types";
import { PageHeader, Card, Table, Th, Td, Button, EmptyState, EmptyAction, ErrorText, DateRangePicker, Badge, RowCard, RowCardStats, RowCardStat, RefLink } from "../components/ui";
import ExchangeNotice from "../components/ExchangeNotice";
import ReturnPickupList from "../components/ReturnsOnTheWay";
import PackWaybillModal from "../components/PackWaybillModal";
import ChangePartnerModal from "../components/ChangePartnerModal";
import DeliveryFareModal from "../components/DeliveryFareModal";
import DeliveryChargeModal from "../components/DeliveryChargeModal";
import { useAdminApproval } from "../components/AdminApproval";
import { courierTrackingUrl, waybillShopCode, partnerLabel as partnerName, useDeliveryPartners, waybillItemsDescription, isAwaitingFare, isAwaitingCharge, paidByOf, findPartner, partnerTakesNoCod, deliveryMoney } from "../lib/delivery";
import { generateWaybillLabelPdf, generateExchangeWaybillsPdf, returnItemsOf } from "../lib/waybillLabelPdf";
import { WaybillLabelData } from "../components/WaybillLabel";
import { applyBusinessInfoToReturnAddress } from "../lib/businessInfo";
import { previewPdf } from "../lib/pdfPreview";
import { countOpenPickups } from "../lib/returnsCounts";
import { whatsappNumber } from "../lib/phone";
import { addressText, isInternational } from "../lib/address";
import { useConfirm } from "../components/Feedback";
import { formatDate, formatDateTime } from "../lib/dates";

function formatLabelDate(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

// Re-creates the same waybill PDF from what's already on file — the
// original pack/pcs/weight typed in at packing time was never stored
// beyond the tracking number itself, so this is a fresh copy (today's
// date, 1 piece unless a weight was saved) rather than a byte-for-byte
// reprint. The tracking number and barcode — the only thing a courier
// actually scans — are identical either way, which is what matters if
// the original physical label was lost or damaged.
async function redownloadWaybill(d: Delivery) {
  const businessInfo = await api.get<BusinessInfo | null>("/business-info").catch(() => null);
  let returnBusinessName = "M&M Clothing";
  let returnAddress = "78/2 Anderson Rd, Dehiwala,\nSri Lanka.";
  let returnPhone = "+94 70-5500174";
  let returnWebsite = "www.mnmclothing.lk";
  if (businessInfo) {
    applyBusinessInfoToReturnAddress(
      businessInfo,
      (v) => (returnBusinessName = v),
      (v) => (returnAddress = v),
      (v) => (returnPhone = v),
      (v) => (returnWebsite = v)
    );
  }

  const codAmount = d.cod_amount ?? 0;
  const labelData: WaybillLabelData = {
    shopCode: waybillShopCode(d.delivery_partner),
    date: formatLabelDate(new Date()),
    customerName: d.customer_name ?? "",
    addressLines: [d.address_line1, d.address_line2].filter(Boolean) as string[],
    city: d.city ?? "",
    country: isInternational(d.country) ? d.country!.trim() : undefined,
    addressNotNeeded: findPartner(d.delivery_partner)?.kind === "on_demand",
    phones: [d.customer_phone ?? ""],
    orderRef: d.invoice ?? "",
    pcs: 1,
    weight: d.package_weight_kg ? String(d.package_weight_kg) : "",
    paymentType: codAmount > 0 ? "COD" : "Prepaid",
    codAmount,
    description: waybillItemsDescription(d.items),
    trackingNumber: d.tracking_number ?? "",
    returnBusinessName,
    returnAddressLines: returnAddress.split("\n"),
    returnPhone,
    returnWebsite,
  };

  // An exchange still waiting for its old items reprints all three labels.
  const returnItems = returnItemsOf(d.exchange);
  const pdf = returnItems ? generateExchangeWaybillsPdf(labelData, returnItems) : generateWaybillLabelPdf(labelData);
  previewPdf(pdf, `M&M_${returnItems ? "Exchange_Waybills" : "Waybill"}_${d.tracking_number}.pdf`);
}

// No fetch needed — phone and invoice are already on the delivery
// object — so this stays fully synchronous. window.open has to happen
// inside the click itself or Chrome silently blocks it as a popup.
function contactViaWhatsApp(d: Delivery) {
  if (!d.customer_phone) return;
  const message = `Hi ${d.customer_name ?? "there"}, this is M&M Clothing regarding your order ${d.invoice ?? ""}.`;
  window.open(`https://wa.me/${whatsappNumber(d.customer_phone)}?text=${encodeURIComponent(message)}`, "_blank");
}

function toISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function money(n: number | null | undefined): string {
  return `Rs. ${(n ?? 0).toLocaleString()}`;
}

// "Uber · Rs. 650 · customer pays" for an on-demand order, where who
// bears the fare matters; just the partner's name for a courier. A fare
// that isn't entered yet reads "fare to be confirmed".
function partnerLabel(d: Delivery): string {
  const name = partnerName(d.delivery_partner);
  const paidBy = paidByOf(d);
  if (!paidBy) return name;
  if (paidBy === "rider_direct") return `${name} · customer pays the rider`;
  const who = paidBy === "shop" ? "free — we pay" : "customer pays";
  return `${name} · ${d.actual_fare == null ? "fare to be confirmed" : money(d.actual_fare)} · ${who}`;
}

// An order waiting for its fare can't say "Prepaid" — the delivery charge
// (and so what's collected on delivery) isn't known yet.
// The same goes for a parcel going abroad that is waiting for its delivery charge.
function CodCell({ delivery, awaitingFare }: { delivery: Delivery; awaitingFare: boolean }) {
  // A courier that takes no COD (EMS) collects nothing at the door, whatever the order is worth.
  if (partnerTakesNoCod(findPartner(delivery.delivery_partner))) return <Badge label="No COD" tone="neutral" />;
  const waitingFor = awaitingFare ? "fare" : isAwaitingCharge(delivery) ? "charge" : null;
  if (delivery.cod_amount > 0) {
    return (
      <span className="font-semibold text-gray-900 whitespace-nowrap">
        {money(delivery.cod_amount)}
        {waitingFor && <span className="block text-xs font-normal text-gray-500">+ {waitingFor}</span>}
      </span>
    );
  }
  return waitingFor ? <Badge label={waitingFor === "fare" ? "Fare pending" : "Charge pending"} tone="neutral" /> : <Badge label="Prepaid" tone="neutral" />;
}

// Where the delivery money stands on a parcel whose courier takes no COD (EMS): the customer settles it with us directly, so show the charge,
// what they have paid toward it, and what is still owed — or left over — once the exact fare is in.
function DeliveryMoneyLine({ d }: { d: Delivery }) {
  if (!partnerTakesNoCod(findPartner(d.delivery_partner))) return null;
  const m = deliveryMoney(d);
  if (d.charge_pending) {
    return <div className="text-xs text-amber-700">{m.paid > 0 ? `Fare to add · customer has paid ${money(m.paid)}` : "Fare to add"}</div>;
  }
  if (d.is_free_delivery) {
    return <div className="text-xs text-gray-500">{m.paid > 0 ? `Free for the customer · give back ${money(m.paid)}` : "Free for the customer"}</div>;
  }
  if (m.charge <= 0 && m.paid <= 0) return null;
  return (
    <div className="text-xs text-gray-500">
      Delivery {money(m.charge)} · paid {money(m.paid)} ·{" "}
      {m.balance > 0 ? (
        <span className="font-medium text-amber-700">owes {money(m.balance)}</span>
      ) : m.balance < 0 ? (
        <span className="font-medium text-gray-700">{money(-m.balance)} left over</span>
      ) : (
        "settled"
      )}
    </div>
  );
}

// What the courier itself says about the parcel (e.g. "Out for delivery"),
// beneath our own status — so staff can see it even when it isn't a change
// the system acts on.
function CourierStatusLine({ delivery }: { delivery: Delivery }) {
  if (!delivery.courier_status) return null;
  return (
    <div className="text-xs text-gray-500 mt-0.5" title="Latest status reported by the courier">
      Courier: {delivery.courier_status}
      {delivery.courier_status_at ? ` · ${formatDateTime(delivery.courier_status_at)}` : ""}
    </div>
  );
}

function TrackingLink({ delivery }: { delivery: Delivery }) {
  if (!delivery.tracking_number) return null;
  const url = courierTrackingUrl(delivery.delivery_partner, delivery.tracking_number);
  if (!url) return <span className="block text-sm font-semibold text-gray-900">{delivery.tracking_number}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1 text-sm font-semibold text-gray-900 hover:text-black underline decoration-dotted"
    >
      {delivery.tracking_number}
      <ExternalLink size={12} className="flex-shrink-0" />
    </a>
  );
}

function TimelineStep({ label, date, reached, isLast }: { label: string; date: string | null; reached: boolean; isLast: boolean }) {
  return (
    <div className="flex gap-3">
      <div className="flex flex-col items-center">
        <div
          className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
            reached ? "bg-black" : "bg-white border-2 border-gray-300"
          }`}
        />
        {!isLast && <div className={`w-px flex-1 min-h-[28px] ${reached ? "bg-black" : "bg-gray-200"}`} />}
      </div>
      <div className={isLast ? "" : "pb-5"}>
        <p className={`text-sm font-medium ${reached ? "text-gray-900" : "text-gray-500"}`}>{label}</p>
        <p className="text-xs text-gray-500 mt-0.5">{date ? formatDate(date) : "Not yet"}</p>
      </div>
    </div>
  );
}

// A small flag next to the invoice when this delivery is also collecting an old
// item (an online exchange) that hasn't come back yet.
function ExchangeFlag({ d }: { d: Delivery }) {
  if (!d.exchange || d.exchange.status !== "awaiting_pickup") return null;
  return (
    <span className="ml-2 align-middle">
      <Badge label={d.delivery_status === "delivered" ? "Exchange · item to receive" : "Exchange · collect old item"} tone="warning" />
    </span>
  );
}

// A small tag next to the invoice when the parcel is going abroad.
function InternationalTag({ d }: { d: Delivery }) {
  if (!d.is_international) return null;
  return (
    <span className="ml-2 inline-flex flex-wrap items-center gap-1 align-middle">
      <Badge label={d.country ? `International · ${d.country}` : "International"} tone="neutral" />
      {isAwaitingCharge(d) && <Badge label="Charge to add" tone="warning" />}
    </span>
  );
}

function ExpandedDetail({ d, onReload, onNotDelivered }: { d: Delivery; onReload: () => void; onNotDelivered: (id: number) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function handleClickOutside(e: globalThis.MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [menuOpen]);

  // A waybill only ever existed once tracking_number was set (at
  // packing time) — before that there's nothing to re-download and
  // no one to message about a shipment that hasn't been packed yet.
  const hasWaybill = !!d.tracking_number;

  return (
    <div className="relative">
      {d.exchange && (
        <ExchangeNotice exchange={d.exchange} delivered={d.delivery_status === "delivered"} deliveryStatus={d.delivery_status} canAct onChanged={onReload} className="mb-5 lg:mr-10" />
      )}
      {(hasWaybill || d.delivery_status === "delivered") && (
        <div className="absolute top-0 right-0" ref={menuRef}>
          <button
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((v) => !v);
            }}
            aria-label="More actions"
            title="More actions"
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition"
          >
            <MoreHorizontal size={16} />
          </button>
          {menuOpen && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute right-0 mt-1 w-56 bg-white border border-gray-200 rounded-xl shadow-lg z-10 overflow-hidden"
            >
              {hasWaybill && (
                <button
                  onClick={() => {
                    redownloadWaybill(d);
                    setMenuOpen(false);
                  }}
                  className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                >
                  <Download size={14} />
                  Download waybill
                </button>
              )}
              {hasWaybill && d.customer_phone && (
                <button
                  onClick={() => {
                    contactViaWhatsApp(d);
                    setMenuOpen(false);
                  }}
                  className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                >
                  <MessageCircle size={14} className="text-green-600" />
                  Contact via WhatsApp
                </button>
              )}
              {d.delivery_status === "delivered" && (
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    onNotDelivered(d.id);
                  }}
                  title="Marked delivered by mistake? Put it back to Dispatched"
                  className={`w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition ${
                    hasWaybill ? "border-t border-gray-100" : ""
                  }`}
                >
                  <RotateCcw size={14} />
                  Not delivered yet
                </button>
              )}
            </div>
          )}
        </div>
      )}

    <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto_240px] gap-6 lg:gap-8 items-start">
      {/* Items */}
      <div>
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2.5">Items</p>
        {d.items && d.items.length > 0 ? (
          <div className="divide-y divide-gray-100 text-sm">
            {d.items.map((it) => (
              <div key={it.id} className="flex items-baseline gap-3 py-2 first:pt-0">
                <span className="text-gray-700">
                  {it.quantity}× {it.product_title}
                  {(it.size || it.color) && (
                    <span className="text-gray-500"> ({[it.size, it.color].filter(Boolean).join(", ")})</span>
                  )}
                </span>
                <span className="text-gray-900 font-medium flex-shrink-0 ml-auto">{money(it.line_total)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-gray-500">Loading items...</p>
        )}
      </div>

      {/* Contact — only what isn't already visible in the row itself
          (customer name and address are already the Customer/Location
          columns, so repeating them here would just be noise) */}
      {d.customer_phone && (
        <div className="text-sm">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2.5">Contact</p>
          <div className="flex items-baseline gap-3">
            <span className="text-gray-500 w-14 flex-shrink-0">Phone</span>
            <span className="text-gray-900 font-medium">{d.customer_phone}</span>
          </div>
        </div>
      )}

      {/* Timeline */}
      <div className="lg:border-l lg:border-gray-200 lg:pl-8">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">Timeline</p>
        <TimelineStep label="Packed" date={d.packed_at} reached={!!d.packed_at} isLast={false} />
        <TimelineStep label="Dispatched" date={d.dispatched_at} reached={!!d.dispatched_at} isLast={false} />
        <TimelineStep label="Delivered" date={d.delivery_date} reached={!!d.delivery_date} isLast={true} />

        {d.notes && (
          <div className="mt-5 pt-5 border-t border-gray-200">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Notes</p>
            <p className="text-sm text-gray-800 leading-relaxed">{d.notes}</p>
          </div>
        )}
      </div>
    </div>
    </div>
  );
}

const TABS: { key: DeliveryStatus; label: string; icon: any }[] = [
  { key: "pending", label: "Pending", icon: Package },
  { key: "packed", label: "Packed", icon: FileDown },
  { key: "dispatched", label: "Dispatched", icon: Send },
  { key: "delivered", label: "Delivered", icon: CheckCircle2 },
];

// A dispatched parcel the courier couldn't deliver has moved to "on the way back" (Returns on the way) — it isn't on the normal pipeline any more.
const onThePipeline = (d: Delivery) => !(d.delivery_status === "dispatched" && d.coming_back_at);

export default function DeliveriesPage() {
  const { confirm: confirmDialog } = useConfirm();
  // A cashier works the whole pipeline; the steps that change money (marking a parcel returned, or putting one
  // back that would take a payment off an order) ask for an admin's password once, at that step.
  const { runWithApproval } = useAdminApproval();
  // Loads the partner list (names, waybill codes, tracking links) the
  // rows below read from.
  const { partners } = useDeliveryPartners();
  const [activeTab, setActiveTab] = useState<DeliveryStatus>("pending");
  // Items coming back to the shop (returns by delivery, and the old items of exchanges) — not one of the order statuses, so a pill of their own.
  const [showPickups, setShowPickups] = useState(false);
  const [openPickups, setOpenPickups] = useState(0);
  // Everything on its way back: returns by delivery, the old items of delivered exchanges, and parcels the courier couldn't deliver.
  const countPickups = () => countOpenPickups().then(setOpenPickups).catch(() => {});
  useEffect(() => {
    countPickups();
  }, []);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The page opens on the first stage that has orders in it (not always an empty Pending); once that's done — or the
  // person has picked a tab themselves — it never moves them again.
  const tabChosen = useRef(false);

  const [packingDelivery, setPackingDelivery] = useState<Delivery | null>(null);
  // The order whose courier is being changed from the list itself.
  const [changingPartnerFor, setChangingPartnerFor] = useState<Delivery | null>(null);
  // The on-demand order whose fare is being added or corrected.
  const [farePricingFor, setFarePricingFor] = useState<Delivery | null>(null);
  // A parcel going abroad: its delivery charge is added (or corrected) by hand, here.
  const [chargePricingFor, setChargePricingFor] = useState<Delivery | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const [startDate, setStartDate] = useState<string | null>(() => {
    const d = new Date();
    return toISODate(new Date(d.getFullYear(), d.getMonth(), 1));
  });
  const [endDate, setEndDate] = useState<string | null>(() => toISODate(new Date()));

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setDeliveries(await api.get<Delivery[]>("/deliveries"));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to load deliveries");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  // "International only": just the parcels going abroad. The chip for it shows only while there is one on the pipeline.
  const [onlyInternational, setOnlyInternational] = useState(false);
  const keep = (d: Delivery) => !onlyInternational || !!d.is_international;
  const internationalCount = deliveries.filter((d) => d.is_international && onThePipeline(d)).length;

  const filtered = useMemo(() => {
    return deliveries.filter((d) => {
      if (d.delivery_status !== activeTab) return false;
      if (!onThePipeline(d)) return false;
      if (onlyInternational && !d.is_international) return false;
      if (!startDate || !endDate || !d.sale_date) return true;
      const saleDate = d.sale_date.slice(0, 10);
      return saleDate >= startDate && saleDate <= endDate;
    });
  }, [deliveries, activeTab, startDate, endDate, onlyInternational]);

  // An empty stage is never a dead end: it points at the next stage that has orders in it, and at the orders hidden by the date range.
  const inDateRange = (d: Delivery) => {
    if (!startDate || !endDate || !d.sale_date) return true;
    const saleDate = d.sale_date.slice(0, 10);
    return saleDate >= startDate && saleDate <= endDate;
  };
  const waitingIn = (status: DeliveryStatus) => deliveries.filter((d) => d.delivery_status === status && onThePipeline(d) && inDateRange(d) && keep(d)).length;
  const emptyActions = (): EmptyAction[] => {
    const goTo = (status: DeliveryStatus) => () => {
      tabChosen.current = true;
      setActiveTab(status);
      setExpandedId(null);
    };
    const WORDS: Record<string, (n: number) => string> = {
      pending: (n) => `${n} waiting to be packed`,
      packed: (n) => `${n} packed, waiting to dispatch`,
      dispatched: (n) => `${n} on the way to customers`,
    };
    const actions: EmptyAction[] = [];
    const nextStage = (["pending", "packed", "dispatched"] as DeliveryStatus[]).find((st) => st !== activeTab && waitingIn(st) > 0);
    if (nextStage) actions.push({ label: WORDS[nextStage](waitingIn(nextStage)), onClick: goTo(nextStage) });
    const hidden = deliveries.filter((d) => d.delivery_status === activeTab && onThePipeline(d) && !inDateRange(d) && keep(d)).length;
    if (hidden > 0) {
      actions.push({
        label: `${hidden} more outside this date range`,
        onClick: () => {
          setStartDate(null);
          setEndDate(null);
        },
      });
    }
    return actions;
  };

  useEffect(() => {
    if (loading || tabChosen.current) return;
    tabChosen.current = true;
    const inRange = (d: Delivery) => {
      if (!startDate || !endDate || !d.sale_date) return true;
      const saleDate = d.sale_date.slice(0, 10);
      return saleDate >= startDate && saleDate <= endDate;
    };
    const first = TABS.slice(0, 3).find((tab) => deliveries.some((d) => d.delivery_status === tab.key && onThePipeline(d) && inRange(d)));
    if (first) setActiveTab(first.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, deliveries]);

  // The stage chips are one strip that scrolls sideways when the screen is too narrow for them all; the one that's
  // selected is kept in view, and a soft fade on the right says there is more.
  const chipStrip = useRef<HTMLDivElement>(null);
  const [moreChipsRight, setMoreChipsRight] = useState(false);
  const checkChipScroll = () => {
    const el = chipStrip.current;
    if (el) setMoreChipsRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };
  useEffect(() => {
    chipStrip.current?.querySelector<HTMLElement>("[data-active-chip]")?.scrollIntoView({ inline: "center", block: "nearest" });
    checkChipScroll();
    window.addEventListener("resize", checkChipScroll);
    return () => window.removeEventListener("resize", checkChipScroll);
  }, [activeTab, showPickups, loading]);

  const returnedCount = deliveries.filter((d) => d.delivery_status === "returned").length;
  const cancelledCount = deliveries.filter((d) => d.delivery_status === "cancelled").length;

  const showWaybill = activeTab !== "pending";

  async function toggleExpand(d: Delivery) {
    if (expandedId === d.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(d.id);
    if (!d.items) {
      try {
        const full = await api.get<Delivery>(`/deliveries/${d.id}`);
        setDeliveries((prev) => prev.map((x) => (x.id === d.id ? { ...x, ...full } : x)));
      } catch {
        // detail fetch failing shouldn't block the row from expanding
      }
    }
  }

  async function openPackModal(d: Delivery) {
    const full = await api.get<Delivery>(`/deliveries/${d.id}`);
    setPackingDelivery(full);
  }

  // After the courier changes from inside the waybill modal: refresh the
  // list and reopen the modal on the updated order, so its waybill code,
  // tracking field and COD all reflect the new courier.
  async function handlePartnerChangedInModal() {
    if (!packingDelivery) return;
    const id = packingDelivery.id;
    await load();
    setPackingDelivery(await api.get<Delivery>(`/deliveries/${id}`));
  }

  // Asks CityPak right now where the open parcels are (this also happens
  // automatically every 30 minutes). Fardar needs no check — it reports
  // its own updates as they happen.
  async function checkCourierStatus() {
    setSyncing(true);
    setSyncMessage(null);
    setActionError(null);
    try {
      const r = await api.post<{ checked: number; updated: number; notFound: number; errors: number; changes: { invoice: string; to: string }[] }>(
        "/deliveries/sync-couriers"
      );
      setSyncMessage(
        r.checked === 0
          ? "No open CityPak parcels to check."
          : `Checked ${r.checked} CityPak parcel${r.checked === 1 ? "" : "s"} — ${
              r.updated > 0 ? r.changes.map((c) => `${c.invoice} → ${c.to}`).join(", ") : "no status changes"
            }${r.notFound > 0 ? ` (${r.notFound} not recognised by CityPak)` : ""}${r.errors > 0 ? ` (${r.errors} couldn't be checked)` : ""}.`
      );
      await load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Couldn't check the courier status");
    } finally {
      setSyncing(false);
    }
  }

  async function handlePacked(trackingNumber: string) {
    if (!packingDelivery) return;
    try {
      await api.put(`/deliveries/${packingDelivery.id}/pack`, { tracking_number: trackingNumber });
      setPackingDelivery(null);
      load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Waybill was saved, but the order status couldn't be updated — check its status.");
    }
  }

  async function dispatch(id: number) {
    setActionError(null);
    // It can still be added once the courier has the parcel, but it is easy to forget — ask before sending it off without one.
    const going = deliveries.find((x) => x.id === id);
    if (
      going &&
      isAwaitingCharge(going) &&
      !(await confirmDialog({
        title: "No delivery charge yet",
        message: `This parcel is going${going.country ? ` to ${going.country.trim()}` : " abroad"} and its delivery charge hasn't been added. You can still add it after dispatching, but it has to be there before the parcel is marked delivered.`,
        confirmLabel: "Dispatch anyway",
      }))
    ) {
      return;
    }
    try {
      await api.put(`/deliveries/${id}/dispatch`, {});
      load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Failed to dispatch");
    }
  }

  async function markDelivered(id: number) {
    // Delivered means the COD is collected and the courier owes it to you — the order gets settled
    // on their next payout. So it's worth a second look at their portal before saying so.
    const d = deliveries.find((x) => x.id === id);
    const courier = d?.delivery_partner ? partnerName(d.delivery_partner) : null;
    const message = courier
      ? `Has ${courier} delivered ${d?.invoice ?? "this parcel"}?\n\nOnly mark it delivered once ${courier} shows it as Delivered. A delivered parcel counts as COD collected, and its order is marked paid when you record ${courier}'s next settlement.`
      : `Mark ${d?.invoice ?? "this order"} as delivered?`;
    const [askTitle, ...askRest] = message.split("\n\n");
    if (!(await confirmDialog({ title: askTitle, message: askRest.join("\n\n") || undefined, confirmLabel: "Yes, delivered" }))) return;
    setActionError(null);
    try {
      await api.put(`/deliveries/${id}/deliver`, {});
      load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Failed to mark delivered");
    }
  }

  // The way back from a delivered parcel that wasn't really delivered (rescheduled, still with the rider).
  async function markNotDelivered(id: number) {
    const d = deliveries.find((x) => x.id === id);
    if (
      !(await confirmDialog({
        title: `Put ${d?.invoice ?? "this parcel"} back to Dispatched?`,
        message: "Use this if it was marked delivered by mistake. It stops counting as delivered, and if a courier settlement had already marked the order paid, that payment is taken back off the order.",
        confirmLabel: "Put it back",
      }))
    )
      return;
    setActionError(null);
    try {
      await runWithApproval((approval) => api.put<{ taken_back: number }>(`/deliveries/${id}/undeliver`, {}, { approval }));
      load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Couldn't put it back to dispatched");
    }
  }

  // The courier couldn't deliver it: it moves to "on the way back" (Returns on the way) until it reaches the shop and is put to Returned.
  async function markComingBack(id: number) {
    const isExchangeParcel = deliveries.find((x) => x.id === id)?.exchange?.status === "awaiting_pickup";
    const message = isExchangeParcel
      ? "The courier couldn't deliver this exchange parcel? It moves to \"on the way back\" — nothing is cancelled until it reaches you and you put it to Returned."
      : "The courier couldn't deliver this order? It moves to \"on the way back\" until it reaches you and you put it to Returned.";
    if (!(await confirmDialog({ title: "Couldn't be delivered?", message, confirmLabel: "Yes, on its way back", danger: true }))) return;
    setActionError(null);
    try {
      await api.put(`/deliveries/${id}/coming-back`, {});
      load();
      countPickups();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Couldn't mark it as on its way back");
    }
  }

  async function markReturned(id: number) {
    const isExchangeParcel = deliveries.find((x) => x.id === id)?.exchange?.status === "awaiting_pickup";
    const message = isExchangeParcel
      ? "Mark this exchange parcel as returned? The exchange is cancelled (the customer keeps their old items) and the replacement pieces go back into stock."
      : "Mark this order as returned? This removes it from the normal pipeline.";
    if (!(await confirmDialog({ title: "Mark as returned?", message, confirmLabel: "Mark returned", danger: true }))) return;
    setActionError(null);
    try {
      await runWithApproval((approval) => api.put(`/deliveries/${id}/return`, {}, { approval }));
      load();
    } catch (err) {
      setActionError(err instanceof ApiRequestError ? err.message : "Failed to mark returned");
    }
  }

  // Only before the courier has it — once dispatched, COD and settlement
  // are tied to that courier.
  function ChangeCourierLink({ d }: { d: Delivery }) {
    if (d.delivery_status !== "pending" && d.delivery_status !== "packed") return null;
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setChangingPartnerFor(d);
        }}
        className="ml-1.5 text-gray-400 hover:text-gray-800 underline decoration-dotted"
      >
        change
      </button>
    );
  }

  // Uber / PickMe-style orders go where the customer tells the rider, so a
  // missing address isn't a gap there.
  function isOnDemandOrder(d: Delivery) {
    return partners.find((p) => p.code === d.delivery_partner)?.kind === "on_demand";
  }

  // An Uber / PickMe order that already has its fare (or none is needed) can
  // still have it corrected, until the order is delivered.
  function EditFareLink({ d }: { d: Delivery }) {
    const onDemand = partners.find((p) => p.code === d.delivery_partner)?.kind === "on_demand";
    if (!onDemand || isAwaitingFare(d, partners) || !["pending", "packed", "dispatched"].includes(d.delivery_status)) return null;
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setFarePricingFor(d);
        }}
        className="ml-1.5 text-gray-400 hover:text-gray-800 underline decoration-dotted"
      >
        edit fare
      </button>
    );
  }

  // A parcel going abroad: its charge is typed in by hand — "add charge" while it is missing, "edit charge" to correct it, until delivered.
  function ChargeLink({ d }: { d: Delivery }) {
    if (!d.is_international || isOnDemandOrder(d) || !["pending", "packed", "dispatched"].includes(d.delivery_status)) return null;
    const missing = isAwaitingCharge(d);
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setChargePricingFor(d);
        }}
        className={`ml-1.5 underline decoration-dotted ${missing ? "font-medium text-amber-700 hover:text-amber-900" : "text-gray-400 hover:text-gray-800"}`}
      >
        {missing ? "add charge" : "edit charge"}
      </button>
    );
  }

  function PrimaryAction({ d }: { d: Delivery }) {
    let content: ReactNode;
    if (d.delivery_status === "pending" && isAwaitingFare(d, partners)) {
      // Billed (or put on credit) before the ride was booked — on hold until
      // the fare is known, since the waybill and COD both depend on it.
      content = (
        <div className="flex items-center gap-2 whitespace-nowrap">
          <Badge label="On hold" tone="neutral" />
          <Button size="sm" variant="primary" onClick={() => setFarePricingFor(d)}>
            Add fare
          </Button>
        </div>
      );
    } else if (d.delivery_status === "pending") {
      content = (
        <Button size="sm" variant="primary" onClick={() => openPackModal(d)}>
          Generate waybill
        </Button>
      );
    } else if (d.delivery_status === "packed") {
      content = (
        <div className="flex gap-2">
          <Button size="sm" variant="primary" onClick={() => dispatch(d.id)}>
            Dispatch
          </Button>
          <Button size="sm" variant="danger" onClick={() => markReturned(d.id)}>
            Returned
          </Button>
        </div>
      );
    } else if (d.delivery_status === "dispatched") {
      content = (
        <div className="flex gap-2">
          <Button size="sm" variant="primary" onClick={() => markDelivered(d.id)}>
            Mark delivered
          </Button>
          <Button size="sm" variant="danger" onClick={() => markComingBack(d.id)} title="The courier couldn't deliver it — it's on its way back to you">
            Couldn't deliver
          </Button>
        </div>
      );
    } else if (d.delivery_status === "delivered") {
      content = <span className="text-xs text-gray-500">{formatDate(d.delivery_date)}</span>;
    } else {
      content = null;
    }
    return (
      <div className="whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
        {content}
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Shipping"
        subtitle="Online orders move through this pipeline automatically once placed."
        action={
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" onClick={checkCourierStatus} disabled={syncing} title="Ask CityPak where the open parcels are right now">
              {syncing ? "Checking..." : "Check courier status"}
            </Button>
            {(internationalCount > 0 || onlyInternational) && (
              <button
                type="button"
                onClick={() => {
                  setOnlyInternational((v) => !v);
                  setExpandedId(null);
                }}
                aria-pressed={onlyInternational}
                title="Show only the parcels going abroad"
                className={`inline-flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 rounded-xl text-sm font-medium transition ${
                  onlyInternational ? "bg-black text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                International
                <span className={`text-xs px-1.5 py-0.5 rounded-full ${onlyInternational ? "bg-white/20" : "bg-white text-gray-500"}`}>{internationalCount}</span>
              </button>
            )}
            <DateRangePicker
              startDate={startDate}
              endDate={endDate}
              idle="All dates"
              onChange={(s, e) => {
                setStartDate(s);
                setEndDate(e);
              }}
            />
          </div>
        }
      />

      <div className="relative mb-5">
      <div ref={chipStrip} onScroll={checkChipScroll} className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const count = deliveries.filter((d) => d.delivery_status === tab.key && onThePipeline(d) && keep(d)).length;
          const isActive = !showPickups && activeTab === tab.key;
          return (
            <button
              key={tab.key}
              data-active-chip={isActive ? "" : undefined}
              onClick={() => {
                tabChosen.current = true;
                setShowPickups(false);
                setActiveTab(tab.key);
                setExpandedId(null);
              }}
              className={`flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2 rounded-xl text-sm font-medium transition ${
                isActive ? "bg-black text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              }`}
            >
              <Icon size={14} />
              {tab.label}
              <span className={`text-xs px-1.5 py-0.5 rounded-full ${isActive ? "bg-white/20" : "bg-white text-gray-500"}`}>{count}</span>
            </button>
          );
        })}
        <div className="w-px h-6 flex-shrink-0 bg-gray-200 mx-1" />
        <button
          data-active-chip={!showPickups && activeTab === "returned" ? "" : undefined}
          onClick={() => {
            tabChosen.current = true;
            setShowPickups(false);
            setActiveTab("returned");
            setExpandedId(null);
          }}
          className={`flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2 rounded-xl text-sm font-medium transition ${
            !showPickups && activeTab === "returned" ? "bg-red-600 text-white" : "bg-red-50 text-red-600 hover:bg-red-100"
          }`}
        >
          <RotateCcw size={14} />
          Returned
          <span className={`text-xs px-1.5 py-0.5 rounded-full ${activeTab === "returned" ? "bg-white/20" : "bg-white"}`}>{returnedCount}</span>
        </button>
        <button
          data-active-chip={!showPickups && activeTab === "cancelled" ? "" : undefined}
          onClick={() => {
            tabChosen.current = true;
            setShowPickups(false);
            setActiveTab("cancelled");
            setExpandedId(null);
          }}
          className={`flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2 rounded-xl text-sm font-medium transition ${
            !showPickups && activeTab === "cancelled" ? "bg-gray-700 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
          }`}
        >
          <Ban size={14} />
          Cancelled
          <span className={`text-xs px-1.5 py-0.5 rounded-full ${!showPickups && activeTab === "cancelled" ? "bg-white/20" : "bg-white"}`}>{cancelledCount}</span>
        </button>
        <div className="w-px h-6 flex-shrink-0 bg-gray-200 mx-1" />
        <button
          data-active-chip={showPickups ? "" : undefined}
          onClick={() => {
            tabChosen.current = true;
            setShowPickups(true);
            setExpandedId(null);
          }}
          title="Items coming back to the shop — customers' returns and the old items of exchanges"
          className={`flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2 rounded-xl text-sm font-medium transition ${
            showPickups ? "bg-black text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
          }`}
        >
          <PackageCheck size={14} />
          Returns on the way
          <span className={`text-xs px-1.5 py-0.5 rounded-full ${showPickups ? "bg-white/20" : "bg-white text-gray-500"}`}>{openPickups}</span>
        </button>
      </div>
      {moreChipsRight && <div className="pointer-events-none absolute right-0 top-0 h-full w-10 bg-gradient-to-l from-white to-transparent" />}
      </div>

      {error && <ErrorText>{error}</ErrorText>}
      {actionError && <ErrorText>{actionError}</ErrorText>}
      {syncMessage && <p className="text-xs text-gray-500 mb-3">{syncMessage}</p>}

      {showPickups ? (
        <ReturnPickupList status="open" onChanged={countPickups} />
      ) : loading ? (
        <PageLoader />
      ) : filtered.length === 0 ? (
        <EmptyState icon={Truck} title={`No ${activeTab} orders${startDate && endDate ? " in this date range" : ""}`} actions={emptyActions()} />
      ) : (
        <>
          {/* Desktop table — detail lives INSIDE the row */}
          <Card className="p-0 overflow-clip hidden lg:block">
            <Table>
              <thead>
                <tr>
                  <Th>{showWaybill ? "Waybill" : "Order"}</Th>
                  <Th align="right">COD</Th>
                  <Th>Location</Th>
                  <Th>Customer</Th>
                  <Th>Courier</Th>
                  <Th></Th>
                  <Th></Th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((d) => {
                  const isExpanded = expandedId === d.id;
                  return (
                    <Fragment key={d.id}>
                      <tr
                        onClick={() => toggleExpand(d)}
                        className={`cursor-pointer transition-colors ${
                          isExpanded ? "bg-gray-50" : "hover:bg-gray-50"
                        }`}
                      >
                        <Td>
                          {showWaybill ? (
                            <>
                              <div className="font-semibold text-gray-900">{d.waybill_number ?? "Not packed yet"}</div>
                              <div className="text-xs text-gray-500 mt-0.5">
                                <RefLink to={`/sales/${d.sale_id}`}>{d.invoice}</RefLink>
                                <ExchangeFlag d={d} />
                                <InternationalTag d={d} />
                              </div>
                            </>
                          ) : (
                            <div className="font-semibold text-gray-900">
                              <RefLink to={`/sales/${d.sale_id}`}>{d.invoice}</RefLink>
                              <ExchangeFlag d={d} />
                              <InternationalTag d={d} />
                            </div>
                          )}
                        </Td>
                        <Td align="right">
                          <CodCell delivery={d} awaitingFare={isAwaitingFare(d, partners)} />
                        </Td>
                        <Td className="max-w-[220px]">
                          {d.address_line1 ? (
                            <>
                              <div className="truncate text-gray-900">{d.address_line1}</div>
                              {(d.city || isInternational(d.country)) && (
                                <div className="text-xs text-gray-500 truncate mt-0.5">
                                  {[d.city, isInternational(d.country) ? d.country : null].filter(Boolean).join(", ")}
                                </div>
                              )}
                            </>
                          ) : d.city ? (
                            <div className="text-gray-900">
                              {d.city} <span className="text-xs text-gray-500">— no street address</span>
                            </div>
                          ) : (
                            <span className="text-gray-400">{isOnDemandOrder(d) ? "No address needed" : "No address on file"}</span>
                          )}
                        </Td>
                        <Td className="text-gray-900">{d.customer_name ?? "Walk-in"}</Td>
                        <Td>
                          <TrackingLink delivery={d} />
                          <CourierStatusLine delivery={d} />
                          <div className="text-xs text-gray-500 mt-0.5">
                            {partnerLabel(d)}
                            <ChangeCourierLink d={d} />
                            <EditFareLink d={d} />
                            <ChargeLink d={d} />
                          </div>
                          <DeliveryMoneyLine d={d} />
                        </Td>
                        <Td>
                          <PrimaryAction d={d} />
                        </Td>
                        <Td className="w-8">
                          {isExpanded ? <ChevronDown size={14} className="text-gray-400" /> : <ChevronRight size={14} className="text-gray-400" />}
                        </Td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-gray-50">
                          <Td colSpan={7} className="!py-0 !px-0">
                            <div className="px-5 pb-4 pt-3 border-t border-gray-100">
                              <ExpandedDetail d={d} onReload={load} onNotDelivered={markNotDelivered} />
                            </div>
                          </Td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </Table>
          </Card>

          {/* Mobile cards — detail lives INSIDE the card */}
          <div className="lg:hidden space-y-3">
            {filtered.map((d) => {
              const isExpanded = expandedId === d.id;
              return (
                <RowCard key={d.id} onClick={() => toggleExpand(d)}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-semibold text-gray-900">
                        {showWaybill ? (
                          d.waybill_number ?? "Not packed yet"
                        ) : (
                          <RefLink to={`/sales/${d.sale_id}`}>{d.invoice}</RefLink>
                        )}
                      </p>
                      {showWaybill && (
                        <p className="text-xs text-gray-500 mt-0.5">
                          <RefLink to={`/sales/${d.sale_id}`}>{d.invoice}</RefLink>
                          <ExchangeFlag d={d} />
                          <InternationalTag d={d} />
                        </p>
                      )}
                      {!showWaybill && ((d.exchange && d.exchange.status === "awaiting_pickup") || d.is_international) && (
                        <p className="mt-1">
                          <ExchangeFlag d={d} />
                          <InternationalTag d={d} />
                        </p>
                      )}
                      <p className="text-sm text-gray-700 mt-1.5">{d.customer_name ?? "Walk-in"}</p>
                      <p className="text-xs text-gray-500 truncate mt-0.5">
                        {addressText(d) || (isOnDemandOrder(d) ? "No address needed" : "No address on file")}
                      </p>
                    </div>
                    {isExpanded ? (
                      <ChevronDown size={16} className="text-gray-400 flex-shrink-0 mt-1" />
                    ) : (
                      <ChevronRight size={16} className="text-gray-400 flex-shrink-0 mt-1" />
                    )}
                  </div>

                  <RowCardStats>
                    <RowCardStat label="COD" value={<CodCell delivery={d} awaitingFare={isAwaitingFare(d, partners)} />} />
                    <RowCardStat
                      label="Courier"
                      value={
                        <span>
                          {partnerLabel(d)}
                          <ChangeCourierLink d={d} />
                          <EditFareLink d={d} />
                          <ChargeLink d={d} />
                          <DeliveryMoneyLine d={d} />
                        </span>
                      }
                    />
                    {d.tracking_number && (
                      <RowCardStat
                        label="Tracking"
                        value={
                          <>
                            <TrackingLink delivery={d} />
                            <CourierStatusLine delivery={d} />
                          </>
                        }
                      />
                    )}
                  </RowCardStats>

                  <div className="mt-3 pt-3 border-t border-gray-100">
                    <PrimaryAction d={d} />
                  </div>

                  {isExpanded && (
                    <div
                      className="mt-2 pt-2 border-t border-gray-100 -mx-4 px-4"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <ExpandedDetail d={d} onReload={load} onNotDelivered={markNotDelivered} />
                    </div>
                  )}
                </RowCard>
              );
            })}
          </div>
        </>
      )}

      {packingDelivery && (
        <PackWaybillModal
          key={`${packingDelivery.id}-${packingDelivery.delivery_partner}`}
          delivery={packingDelivery}
          onClose={() => setPackingDelivery(null)}
          onPacked={handlePacked}
          onPartnerChanged={handlePartnerChangedInModal}
        />
      )}
      {changingPartnerFor && (
        <ChangePartnerModal delivery={changingPartnerFor} onClose={() => setChangingPartnerFor(null)} onChanged={load} />
      )}
      {farePricingFor && <DeliveryFareModal delivery={farePricingFor} onClose={() => setFarePricingFor(null)} onSaved={load} />}
      {chargePricingFor && <DeliveryChargeModal delivery={chargePricingFor} onClose={() => setChargePricingFor(null)} onSaved={load} />}
    </div>
  );
}