import { useEffect, useMemo, useState } from "react";
import { Package } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { formatDate } from "../lib/dates";
import { useAdminApproval } from "../components/AdminApproval";
import { useToast } from "../components/Feedback";
import { PageLoader } from "../components/Loader";
import { Badge, Button, Card, Dropdown, EmptyState, ErrorText, FormGroup, Input, Label, Modal, MoneyInput, PageHeader, RefLink } from "../components/ui";
import NotInStockModal from "../components/NotInStockModal";
import { cur, sym } from "../lib/shop";

// Pieces sold at the till that weren't in stock. Each one stays here until it's settled with its supplier — paid for, or (when the
// customer gave it back) returned to them. They are grouped by supplier, identical pieces are one line, and a supplier is settled in
// one go: nothing has to be closed before the day ends.
interface OpenItem {
  id: number;
  sku: string;
  size: string | null;
  color: string | null;
  status: string;
  cost_price: number | null;
  selling_price: number | null;
  product_id: number;
  // false for the placeholder product a not-in-stock sale used to make on its own
  product_public: number;
  product_title: string;
  purchase_code: string;
  supplier_id: number;
  supplier_name: string;
  sale_id: number | null;
  invoice: string | null;
  sale_date: string | null;
}

// Identical pieces (same name, colour, size, cost, price and whether the customer still has it) shown as one line.
interface Line {
  key: string;
  title: string;
  variant: string;
  back: boolean; // the customer gave it back — it is with us again
  cost: number;
  price: number;
  ids: number[];
  invoices: { id: number | null; invoice: string }[];
  date: string | null;
  // the product the pieces are recorded under, and whether it is an ordinary product yet
  productId: number;
  productPublic: boolean;
}

// A piece that is held (borrowed, not sold yet), and identical ones as one line.
interface HeldRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  product_id: number | null;
  product_title: string;
  color: string | null;
  size: string | null;
  cost_price: number;
  selling_price: number;
  created_at: string;
}
interface HeldLine {
  key: string;
  supplierId: number;
  supplierName: string;
  title: string;
  variant: string;
  cost: number;
  price: number;
  ids: number[];
  productId: number | null;
  since: string;
}

// What is being kept in stock: held pieces, or pieces that came back from a customer.
interface Keeping {
  kind: "held" | "back";
  ids: number[];
  title: string;
  variant: string;
  supplierName: string;
  cost: number;
  price: number;
  productId: number | null;
  // true when the pieces already sit under an ordinary product (no question to ask about which product)
  productPublic: boolean;
}

interface Group {
  supplierId: number;
  name: string;
  lines: Line[];
}

type Settling = { kind: "paid" | "returned"; group: Group; lines: Line[] } | null;

const money = (n: number) => `${cur()}${n.toLocaleString()}`;
const sum = (lines: Line[], pick: (l: Line) => number) => lines.reduce((total, l) => total + pick(l) * l.ids.length, 0);
const count = (lines: Line[]) => lines.reduce((total, l) => total + l.ids.length, 0);
const pieces = (n: number) => `${n} piece${n === 1 ? "" : "s"}`;

function groupBySupplier(items: OpenItem[]): Group[] {
  const groups = new Map<number, Group>();
  for (const item of items) {
    let group = groups.get(item.supplier_id);
    if (!group) groups.set(item.supplier_id, (group = { supplierId: item.supplier_id, name: item.supplier_name, lines: [] }));
    const back = item.status === "removed";
    const variant = [item.color, item.size].filter(Boolean).join(" / ");
    const key = [item.product_title, variant, item.cost_price ?? 0, item.selling_price ?? 0, back ? "back" : "kept"].join("|");
    let line = group.lines.find((l) => l.key === key);
    if (!line) {
      line = {
        key,
        title: item.product_title,
        variant,
        back,
        cost: item.cost_price ?? 0,
        price: item.selling_price ?? 0,
        ids: [],
        invoices: [],
        date: item.sale_date,
        productId: item.product_id,
        productPublic: !!item.product_public,
      };
      group.lines.push(line);
    }
    line.ids.push(item.id);
    if (item.invoice && !line.invoices.some((i) => i.invoice === item.invoice)) line.invoices.push({ id: item.sale_id, invoice: item.invoice });
    if (item.sale_date && (!line.date || item.sale_date < line.date)) line.date = item.sale_date;
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function groupHeld(rows: HeldRow[]): HeldLine[] {
  const lines: HeldLine[] = [];
  for (const h of rows) {
    const variant = [h.color, h.size].filter(Boolean).join(" / ");
    const key = [h.supplier_id, h.product_title, variant, h.cost_price, h.selling_price].join("|");
    let line = lines.find((l) => l.key === key);
    if (!line) {
      line = { key, supplierId: h.supplier_id, supplierName: h.supplier_name, title: h.product_title, variant, cost: h.cost_price, price: h.selling_price, ids: [], productId: h.product_id, since: h.created_at };
      lines.push(line);
    }
    line.ids.push(h.id);
    if (h.created_at < line.since) line.since = h.created_at;
  }
  return lines.sort((a, b) => a.supplierName.localeCompare(b.supplierName) || a.title.localeCompare(b.title));
}

export default function BorrowedItemsPage() {
  const { runWithApproval } = useAdminApproval();
  const toast = useToast();
  const [items, setItems] = useState<OpenItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set()); // line keys, qualified by supplier
  const [settling, setSettling] = useState<Settling>(null);
  const [method, setMethod] = useState<"cash" | "card">("cash");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);
  const [held, setHeld] = useState<HeldRow[]>([]);
  const [holding, setHolding] = useState(false);
  const [keeping, setKeeping] = useState<Keeping | null>(null);
  const [heldAction, setHeldAction] = useState<{ kind: "return" | "remove"; line: HeldLine } | null>(null);

  async function load() {
    try {
      const [open, heldRows] = await Promise.all([api.get<OpenItem[]>("/manual-items/open"), api.get<HeldRow[]>("/manual-items/held")]);
      setItems(open);
      setHeld(heldRows);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiRequestError ? err.message : "Couldn't load the list");
    }
  }

  useEffect(() => {
    load();
  }, []);

  const groups = useMemo(() => (items ? groupBySupplier(items) : []), [items]);
  const heldLines = useMemo(() => groupHeld(held), [held]);
  const tickKey = (g: Group, l: Line) => `${g.supplierId}|${l.key}`;

  function toggle(g: Group, l: Line) {
    setTicked((prev) => {
      const next = new Set(prev);
      const k = tickKey(g, l);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  function clearTicks(g: Group) {
    setTicked((prev) => new Set([...prev].filter((k) => !k.startsWith(`${g.supplierId}|`))));
  }

  function start(kind: "paid" | "returned", group: Group, lines: Line[]) {
    setSettling({ kind, group, lines });
    setMethod("cash");
    setNote("");
    setSettleError(null);
  }

  async function confirm() {
    if (!settling) return;
    setBusy(true);
    setSettleError(null);
    const ids = settling.lines.flatMap((l) => l.ids);
    try {
      await runWithApproval((approval) =>
        api.post(
          "/manual-items/settle-many",
          { ids, resolution: settling.kind, payment_method: settling.kind === "paid" ? method : undefined, note: note.trim() || undefined },
          { approval }
        )
      );
      toast.success(
        settling.kind === "paid"
          ? `Paid ${settling.group.name} ${money(sum(settling.lines, (l) => l.cost))} for ${pieces(ids.length)}`
          : `${pieces(ids.length)} returned to ${settling.group.name}`
      );
      clearTicks(settling.group);
      setSettling(null);
      await load();
    } catch (err) {
      setSettleError(err instanceof ApiRequestError ? err.message : "Couldn't save that — try again");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="p-4 lg:p-6 max-w-5xl">
      <PageHeader
        title="Not in stock"
        subtitle="Pieces sold before they were in stock, and pieces you're holding that aren't sold yet. Pay for the ones customers kept; return or keep the ones that came back or weren't sold."
        action={<Button onClick={() => setHolding(true)}>Hold a piece</Button>}
      />

      {loadError && <ErrorText>{loadError}</ErrorText>}
      {!items && !loadError && <PageLoader />}

      {items && groups.length === 0 && heldLines.length === 0 && (
        <EmptyState icon={Package} title="Nothing to settle" subtitle="Every piece sold without being in stock has been paid for or returned." />
      )}

      {heldLines.length > 0 && (
        <Card className="mb-4 !p-0 overflow-hidden">
          <div className="px-4 lg:px-5 py-4 border-b border-gray-100">
            <h2 className="text-base font-semibold text-gray-900">Held — not sold yet</h2>
            <p className="text-sm text-gray-500 mt-0.5">
              {pieces(held.length)} borrowed and still here. Nothing is in your stock or owed. Sell one at the till (choose it under "Item not in stock"), send it back, or keep it.
            </p>
          </div>
          <ul className="divide-y divide-gray-100">
            {heldLines.map((line) => (
              <li key={line.key} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 lg:px-5 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900">
                    {line.title}
                    {line.variant && <span className="font-normal text-gray-500"> · {line.variant}</span>}
                    <span className="font-semibold text-gray-900"> × {line.ids.length}</span>
                  </p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    <RefLink to={`/suppliers/${line.supplierId}`}>{line.supplierName}</RefLink> · cost {money(line.cost)} each · held since {formatDate(line.since)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs font-medium">
                  <button
                    type="button"
                    onClick={() =>
                      setKeeping({ kind: "held", ids: line.ids, title: line.title, variant: line.variant, supplierName: line.supplierName, cost: line.cost, price: line.price, productId: line.productId, productPublic: false })
                    }
                    className="text-gray-700 underline underline-offset-2 hover:text-gray-900"
                  >
                    Keep in stock
                  </button>
                  <button type="button" onClick={() => setHeldAction({ kind: "return", line })} className="text-gray-700 underline underline-offset-2 hover:text-gray-900">
                    Send back
                  </button>
                  <button type="button" onClick={() => setHeldAction({ kind: "remove", line })} className="text-gray-400 underline underline-offset-2 hover:text-gray-700">
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="space-y-4">
        {groups.map((group) => {
          const kept = group.lines.filter((l) => !l.back);
          const back = group.lines.filter((l) => l.back);
          const owed = sum(kept, (l) => l.cost);
          const chosen = group.lines.filter((l) => ticked.has(tickKey(group, l)));
          const chosenOnlyBack = chosen.length > 0 && chosen.every((l) => l.back);
          return (
            <Card key={group.supplierId} className="!p-0 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 lg:px-5 py-4 border-b border-gray-100">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-gray-900">
                    <RefLink to={`/suppliers/${group.supplierId}`}>{group.name}</RefLink>
                  </h2>
                  <p className="text-sm text-gray-500 mt-0.5">
                    {pieces(count(group.lines))}
                    {owed > 0 && (
                      <>
                        {" · you owe "}
                        <span className="font-medium text-gray-900">{money(owed)}</span>
                        {" for what the customers kept"}
                      </>
                    )}
                    {back.length > 0 && ` · ${count(back)} back with us`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {chosen.length > 0 ? (
                    <>
                      <button type="button" onClick={() => clearTicks(group)} className="text-sm text-gray-500 hover:text-gray-900 px-2 py-1">
                        Clear
                      </button>
                      {chosenOnlyBack && (
                        <Button onClick={() => start("returned", group, chosen)}>Return {pieces(count(chosen))}</Button>
                      )}
                      <Button variant="primary" onClick={() => start("paid", group, chosen)}>
                        Pay {pieces(count(chosen))} · {money(sum(chosen, (l) => l.cost))}
                      </Button>
                    </>
                  ) : (
                    owed > 0 && (
                      <Button variant="primary" onClick={() => start("paid", group, kept)}>
                        Pay all · {money(owed)}
                      </Button>
                    )
                  )}
                </div>
              </div>

              <ul className="divide-y divide-gray-100">
                {group.lines.map((line) => {
                  const on = ticked.has(tickKey(group, line));
                  return (
                    <li key={line.key} className={`flex items-start gap-3 px-4 lg:px-5 py-3 ${on ? "bg-gray-50" : ""}`}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => toggle(group, line)}
                        aria-label={`Select ${line.title}`}
                        className="mt-1 h-4 w-4 accent-black flex-shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-900">
                          {line.title}
                          {line.variant && <span className="font-normal text-gray-500"> · {line.variant}</span>}
                          <span className="font-semibold text-gray-900"> × {line.ids.length}</span>
                        </p>
                        <p className="text-xs text-gray-500 mt-0.5">
                          Cost {money(line.cost)} each · sold for {money(line.price)}
                          {line.date ? ` · ${formatDate(line.date)}` : ""}
                          {line.invoices.length > 0 && " · "}
                          {line.invoices.slice(0, 3).map((inv, i) => (
                            <span key={inv.invoice}>
                              {i > 0 && ", "}
                              {inv.id ? <RefLink to={`/sales/${inv.id}`}>{inv.invoice}</RefLink> : inv.invoice}
                            </span>
                          ))}
                          {line.invoices.length > 3 && ` +${line.invoices.length - 3} more`}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1.5 flex-shrink-0">
                        <span className="text-sm font-medium text-gray-900 tabular-nums">{money(line.cost * line.ids.length)}</span>
                        {line.back ? (
                          <>
                            <Badge label="Back with us" />
                            <button
                              type="button"
                              onClick={() =>
                                setKeeping({
                                  kind: "back",
                                  ids: line.ids,
                                  title: line.title,
                                  variant: line.variant,
                                  supplierName: group.name,
                                  cost: line.cost,
                                  price: line.price,
                                  productId: line.productId,
                                  productPublic: line.productPublic,
                                })
                              }
                              className="text-xs font-medium text-gray-700 underline underline-offset-2 hover:text-gray-900"
                            >
                              Keep in stock
                            </button>
                            <button
                              type="button"
                              onClick={() => start("returned", group, [line])}
                              className="text-xs font-medium text-gray-700 underline underline-offset-2 hover:text-gray-900"
                            >
                              Return to supplier
                            </button>
                          </>
                        ) : (
                          <Badge label="With customer" />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          );
        })}
      </div>

      {settling && (
        <Modal
          title={settling.kind === "paid" ? `Pay ${settling.group.name}` : `Return to ${settling.group.name}`}
          subtitle={
            settling.kind === "paid"
              ? `${pieces(count(settling.lines))} · ${money(sum(settling.lines, (l) => l.cost))}`
              : `${pieces(count(settling.lines))} go back to the supplier`
          }
          onClose={() => !busy && setSettling(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button onClick={() => setSettling(null)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" onClick={confirm} disabled={busy}>
                {busy ? "Saving..." : settling.kind === "paid" ? `Record payment · ${money(sum(settling.lines, (l) => l.cost))}` : "Record return"}
              </Button>
            </div>
          }
        >
          <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 mb-4">
            {settling.lines.map((l) => (
              <li key={l.key} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 text-gray-900">
                  {l.title}
                  {l.variant && <span className="text-gray-500"> · {l.variant}</span>}
                  <span className="font-medium"> × {l.ids.length}</span>
                </span>
                <span className="text-gray-700 tabular-nums flex-shrink-0">{money(l.cost * l.ids.length)}</span>
              </li>
            ))}
          </ul>
          <div className="space-y-3">
            {settling.kind === "paid" && (
              <FormGroup>
                <Label>How was the supplier paid?</Label>
                <Dropdown
                  value={method}
                  onChange={(v) => setMethod(v as "cash" | "card")}
                  options={[
                    { value: "cash", label: "Cash" },
                    { value: "card", label: "Card" },
                  ]}
                />
              </FormGroup>
            )}
            <FormGroup>
              <Label>Note (optional)</Label>
              <Input value={note} onChange={(e) => setNote(e.target.value)} />
            </FormGroup>
            {settleError && <ErrorText>{settleError}</ErrorText>}
          </div>
        </Modal>
      )}

      {holding && (
        <NotInStockModal
          mode="hold"
          onClose={() => setHolding(false)}
          onHeld={() => {
            setHolding(false);
            toast.success("Held — it's on this list until it's sold, sent back or kept.");
            load();
          }}
        />
      )}

      {keeping && (
        <KeepModal
          keeping={keeping}
          onClose={() => setKeeping(null)}
          onDone={() => {
            setKeeping(null);
            load();
          }}
        />
      )}

      {heldAction && (
        <HeldActionModal
          action={heldAction}
          onClose={() => setHeldAction(null)}
          onDone={() => {
            setHeldAction(null);
            load();
          }}
        />
      )}
    </div>
  );
}

// Keep pieces in stock instead of sending them back: held pieces, or pieces that came back from a customer. They become ordinary stock under a
// product — one the shop already has, or a new one — with barcodes to print, and the supplier is still owed their cost.
function KeepModal({ keeping, onClose, onDone }: { keeping: Keeping; onClose: () => void; onDone: () => void }) {
  const { runWithApproval } = useAdminApproval();
  const toast = useToast();
  const [products, setProducts] = useState<{ id: number; title: string; category: string | null; selling_price: number }[]>([]);
  // Which product: an existing one, or a new product from these pieces. Pieces already under an ordinary product need no question.
  const ask = keeping.kind === "held" || !keeping.productPublic;
  const [mode, setMode] = useState<"existing" | "new">(keeping.kind === "held" && keeping.productId ? "existing" : "new");
  const [productId, setProductId] = useState(keeping.kind === "held" && keeping.productId ? String(keeping.productId) : "");
  const [price, setPrice] = useState(keeping.price ? String(keeping.price) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = keeping.ids.length;

  useEffect(() => {
    api.get<typeof products>("/manual-items/products").then(setProducts).catch(() => setProducts([]));
  }, []);

  function pick(id: string) {
    setProductId(id);
    const p = products.find((x) => String(x.id) === id);
    if (p?.selling_price) setPrice(String(p.selling_price));
  }

  async function go() {
    if (ask && mode === "existing" && !productId) return setError("Pick the product, or choose a new one.");
    setBusy(true);
    setError(null);
    try {
      const body = {
        ids: keeping.ids,
        ...(ask && mode === "existing" ? { product_id: Number(productId) } : {}),
        selling_price: parseFloat(price) >= 0 ? parseFloat(price) : undefined,
      };
      await runWithApproval((approval) => api.post(keeping.kind === "held" ? "/manual-items/held/keep" : "/manual-items/keep", body, { approval }));
      toast.success(`${pieces(n)} kept in stock — print the barcode labels from Manage.`);
      onDone();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't keep it — try again");
      setBusy(false);
    }
  }

  return (
    <Modal
      size="sm"
      title="Keep in stock"
      subtitle={`${keeping.title}${keeping.variant ? ` · ${keeping.variant}` : ""} × ${n}`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={go} disabled={busy}>
            {busy ? "Saving…" : `Keep ${pieces(n)}`}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {ask && (
          <FormGroup>
            <Label>Which product is it?</Label>
            <div className="flex gap-2 mb-2">
              {(
                [
                  ["existing", "One I already have"],
                  ["new", "A new product"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setMode(value)}
                  className={`flex-1 rounded-xl border px-3 py-2 text-sm font-medium transition ${
                    mode === value ? "border-black bg-black text-white" : "border-gray-200 bg-white text-gray-600 hover:border-gray-400"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === "existing" ? (
              <Dropdown
                value={productId}
                onChange={pick}
                searchable
                placeholder="— Search your products —"
                options={products.map((p) => ({ value: String(p.id), label: p.title, sublabel: p.category ?? undefined }))}
              />
            ) : (
              <p className="text-xs text-gray-500">A new product called "{keeping.title}" is made for {n === 1 ? "it" : "them"}. Add its category and brand later in Manage.</p>
            )}
          </FormGroup>
        )}
        <FormGroup>
          <Label>Selling price ({sym()})</Label>
          <MoneyInput value={price} onChange={setPrice} />
        </FormGroup>
        <p className="text-xs text-gray-500">
          {n === 1 ? "It becomes" : `They become ${n}`} ordinary stock you can sell, with a barcode to print. You still owe {keeping.supplierName} {money(keeping.cost * n)} for {n === 1 ? "it" : "them"} — pay it from Suppliers as usual.
        </p>
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </Modal>
  );
}

// Send held pieces back to the supplier, or take them off the list (entered by mistake). Nothing was in stock or owed, so it is just closed.
function HeldActionModal({ action, onClose, onDone }: { action: { kind: "return" | "remove"; line: HeldLine }; onClose: () => void; onDone: () => void }) {
  const { runWithApproval } = useAdminApproval();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { line, kind } = action;
  const n = line.ids.length;

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await runWithApproval((approval) =>
        api.post(kind === "return" ? "/manual-items/held/return" : "/manual-items/held/cancel", { ids: line.ids, note: note.trim() || undefined }, { approval })
      );
      toast.success(kind === "return" ? `${pieces(n)} sent back to ${line.supplierName}.` : `${pieces(n)} removed from the list.`);
      onDone();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't save that — try again");
      setBusy(false);
    }
  }

  return (
    <Modal
      size="sm"
      title={kind === "return" ? `Send back to ${line.supplierName}` : "Remove from the list"}
      subtitle={`${line.title}${line.variant ? ` · ${line.variant}` : ""} × ${n}`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={kind === "return" ? "primary" : "danger"} onClick={go} disabled={busy}>
            {busy ? "Saving…" : kind === "return" ? "They've gone back" : "Remove"}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-gray-600">
        {kind === "return"
          ? "Record this once the pieces have really gone back. Nothing was in your stock or owed, so there is no money to settle."
          : "Use this only if it was entered by mistake — it isn't recorded as sent back."}
      </p>
      <FormGroup>
        <Label>Note (optional)</Label>
        <Input value={note} onChange={(e) => setNote(e.target.value)} />
      </FormGroup>
      {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}
