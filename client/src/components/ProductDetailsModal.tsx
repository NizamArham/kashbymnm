import { ReactNode, useEffect, useState } from "react";
import { api, ApiRequestError } from "../lib/api";
import { Button, ErrorText, Modal, RefLink, Table, Td, Th } from "./ui";
import { PRODUCT_POPUP } from "./ProductViewTabs";
import { formatDate } from "../lib/dates";
import { cur } from "../lib/shop";

interface Lot {
  purchase_id: number | null;
  purchase_code: string | null;
  date: string | null;
  supplier_name: string | null;
  supplier_code: string | null;
  cost_price: number | null;
  selling_price: number | null;
  pieces: number;
  in_stock: number;
}

interface Details {
  product: {
    id: number;
    product_title: string;
    brand: string | null;
    category: string | null;
    product_type: string | null;
    cost_price: number;
    selling_price: number;
    is_public: number;
    allow_returns: number;
    created_at: string;
  };
  supplier: { id: number; supplier_code: string; name: string; phone: string | null; city: string | null } | null;
  stock: { purchased: number; sold: number; left: number; taken_out: number };
  lots: Lot[];
  pieces: number;
  in_stock: number;
  // The weekly recount: when it was last counted on the shelf, and pieces of it still being looked for.
  recount?: { last: { week_start: string; status: string } | null; looking: number };
}

const RECOUNT_WORDS: Record<string, string> = { matched: "matched", needs_review: "a difference to decide", looking: "some pieces being looked for", resolved: "a difference settled" };

const rs = (n: number | null | undefined) => (n == null ? "—" : `${cur()}${Math.round(n).toLocaleString()}`);

// What a product is and where its stock came from — cost, selling price, supplier, and one line per purchase it was bought on.
// Admin only: the numbers come from an admin-only endpoint (cost prices and suppliers are never shown to staff).
export default function ProductDetailsModal({ productId, productTitle, onClose, tabs, onEdit }: { productId: number; productTitle: string; onClose: () => void; tabs?: ReactNode; onEdit?: () => void }) {
  const [data, setData] = useState<Details | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<Details>(`/products/${productId}/details`)
      .then(setData)
      .catch((err) => setError(err instanceof ApiRequestError ? err.message : "Couldn't load this product's details"));
  }, [productId]);

  const p = data?.product;
  const margin = p ? p.selling_price - p.cost_price : 0;
  const marginPct = p && p.selling_price > 0 ? Math.round((margin / p.selling_price) * 100) : null;

  return (
    <Modal
      size={PRODUCT_POPUP.size}
      height={PRODUCT_POPUP.height}
      onClose={onClose}
      tabs={tabs}
      title={`Details — ${productTitle}`}
      subtitle={data ? undefined : error ? undefined : "Loading…"}
      footer={
        <>
          {onEdit && (
            <Button onClick={onEdit} className="mr-auto">
              Edit details
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      {error && <ErrorText>{error}</ErrorText>}
      {data && p && (
        <div className="grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.3fr)]">
          <div>
            <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">Product</p>
            <dl className="divide-y divide-gray-100 border-y border-gray-100">
              <Fact label="Brand" value={p.brand || "—"} />
              <Fact label="Category" value={p.category || "—"} />
              <Fact label="Type" value={p.product_type || "—"} />
              <Fact label="Selling price" value={rs(p.selling_price)} strong />
              <Fact label="Cost price" value={rs(p.cost_price)} strong />
              <Fact
                label="Profit per piece"
                value={`${margin < 0 ? "−" : "+"}${rs(Math.abs(margin))}${marginPct != null ? ` · ${marginPct}%` : ""}`}
                tone={margin >= 0 ? "good" : "bad"}
              />
              <Fact
                label="Supplier"
                value={data.supplier ? `${data.supplier.name} · ${data.supplier.supplier_code}` : "—"}
                note={data.supplier ? [data.supplier.phone, data.supplier.city].filter(Boolean).join(" · ") : undefined}
              />
              <Fact label="On the website" value={p.is_public ? "Yes" : "No"} />
              <Fact label="Returns" value={p.allow_returns ? "Allowed" : "Not allowed"} />
              <Fact label="Added" value={formatDate(p.created_at)} />
            </dl>
          </div>

          <div className="min-w-0">
            <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">Stock</p>
            {/* The quick answer: bought, sold, left. A fourth box appears only when pieces were taken out of stock. */}
            <div className="mb-5 flex divide-x divide-gray-100 rounded-xl border border-gray-100">
              <StockCount label="Purchased" value={data.stock.purchased} />
              <StockCount label="Sold" value={data.stock.sold} />
              <StockCount label="Left" value={data.stock.left} />
              {data.stock.taken_out > 0 && <StockCount label="Taken out" value={data.stock.taken_out} muted />}
            </div>
            {data.recount && (
              <p className="-mt-3 mb-5 text-xs text-gray-500">
                {data.recount.last ? `Last counted on the shelf ${formatDate(data.recount.last.week_start)} — ${RECOUNT_WORDS[data.recount.last.status] ?? data.recount.last.status}` : "Not counted on the shelf yet"}
                {data.recount.looking > 0 && <span className="text-amber-700"> · {data.recount.looking} {data.recount.looking === 1 ? "piece" : "pieces"} being looked for</span>}
              </p>
            )}
            <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">Where the stock came from</p>
            <Table>
              <thead>
                <tr>
                  <Th>Bought</Th>
                  <Th>Purchase</Th>
                  <Th>Supplier</Th>
                  <Th align="right">Pcs</Th>
                  <Th align="right">Left</Th>
                  <Th align="right">Cost each</Th>
                </tr>
              </thead>
              <tbody>
                {data.lots.map((l) => (
                  <tr key={`${l.purchase_id ?? "none"}-${l.cost_price}-${l.selling_price}`}>
                    <Td className="whitespace-nowrap">{l.date ? formatDate(l.date) : "—"}</Td>
                    <Td className="whitespace-nowrap">
                      {l.purchase_id ? <RefLink to={`/purchases/${l.purchase_id}`}>{l.purchase_code}</RefLink> : <span className="text-gray-500">No purchase record</span>}
                    </Td>
                    <Td>{l.supplier_name ? `${l.supplier_name}${l.supplier_code ? ` · ${l.supplier_code}` : ""}` : "—"}</Td>
                    <Td align="right">{l.pieces}</Td>
                    <Td align="right">{l.in_stock}</Td>
                    <Td align="right" className="whitespace-nowrap">
                      {rs(l.cost_price)}
                    </Td>
                  </tr>
                ))}
                <tr className="bg-gray-50">
                  <Td className="font-medium">Total</Td>
                  <Td>{""}</Td>
                  <Td>{""}</Td>
                  <Td align="right" className="font-medium">
                    {data.pieces}
                  </Td>
                  <Td align="right" className="font-medium">
                    {data.in_stock}
                  </Td>
                  <Td>{""}</Td>
                </tr>
              </tbody>
            </Table>
            {data.lots.some((l) => !l.purchase_id) && (
              <p className="mt-2 text-xs text-gray-500">"No purchase record": stock that was added by hand or came in with the first stock upload, so there is no supplier on it.</p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function StockCount({ label, value, muted }: { label: string; value: number; muted?: boolean }) {
  return (
    <div className="min-w-0 flex-1 px-3 py-2">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-xl font-medium tabular-nums ${muted ? "text-gray-500" : "text-gray-900"}`}>
        {value.toLocaleString()} <span className="text-xs font-normal text-gray-500">pc{value === 1 ? "" : "s"}</span>
      </p>
    </div>
  );
}

function Fact({ label, value, note, strong, tone }: { label: string; value: string; note?: string; strong?: boolean; tone?: "good" | "bad" }) {
  const color = tone === "good" ? "text-emerald-600" : tone === "bad" ? "text-red-600" : "text-gray-900";
  return (
    <div className="flex items-start justify-between gap-4 py-2 text-sm">
      <dt className="flex-shrink-0 text-gray-500">{label}</dt>
      <dd className="min-w-0 text-right">
        <p className={`${strong ? "font-medium" : ""} ${color} tabular-nums`}>{value}</p>
        {note && <p className="text-xs text-gray-500">{note}</p>}
      </dd>
    </div>
  );
}
