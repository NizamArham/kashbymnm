import { useEffect, useMemo, useState } from "react";
import { api, ApiRequestError } from "../lib/api";
import { Button, Dropdown, ErrorText, FormGroup, Input, Label, Modal, MoneyInput } from "./ui";
import { sym } from "../lib/shop";

// What the till needs to record a piece that is not in stock.
export interface NotInStockDraft {
  title: string;
  color: string;
  size: string;
  quantity: number;
  cost_price: number;
  unit_price: number;
  supplier_id: number;
  supplier_name: string;
  // a product the shop already has — the piece is recorded under it instead of starting a copy
  product_id?: number;
  // a held piece this sells
  held_id?: number;
}

interface Product {
  id: number;
  title: string;
  category: string | null;
  cost_price: number;
  selling_price: number;
  supplier_id: number | null;
  sizes: string[];
  colors: string[];
}
interface Held {
  id: number;
  supplier_id: number;
  supplier_name: string;
  product_id: number | null;
  product_title: string;
  color: string | null;
  size: string | null;
  cost_price: number;
  selling_price: number;
}

const variantText = (color?: string | null, size?: string | null) => [color, size].filter(Boolean).join(" / ");

// A piece that is not in stock — borrowed from a supplier, or not entered yet. At the till it is sold now ("sell": it goes into the cart and
// is settled with the supplier later). Not sold yet, it can just be held ("hold": nothing is recorded in stock, it only waits on the Not in
// stock page). Either way the first question is whether it is a product the shop already has, so it is recorded under that product and not
// as a second copy of it.
export default function NotInStockModal({
  mode,
  onClose,
  onSell,
  onHeld,
  excludeHeldIds = [],
}: {
  mode: "sell" | "hold";
  // held pieces already in this sale's cart, so one piece can't be sold twice
  excludeHeldIds?: number[];
  onClose: () => void;
  onSell?: (draft: NotInStockDraft) => void;
  onHeld?: () => void;
}) {
  const [suppliers, setSuppliers] = useState<{ id: number; name: string }[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [held, setHeld] = useState<Held[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [heldId, setHeldId] = useState("");
  const [known, setKnown] = useState<"yes" | "no">("yes");
  const [productId, setProductId] = useState("");
  const [title, setTitle] = useState("");
  const [color, setColor] = useState("");
  const [size, setSize] = useState("");
  const [qty, setQty] = useState("1");
  const [cost, setCost] = useState("");
  const [price, setPrice] = useState("");
  const [supplierId, setSupplierId] = useState("");

  useEffect(() => {
    Promise.all([
      api.get<{ id: number; name: string }[]>("/manual-items/suppliers"),
      api.get<Product[]>("/manual-items/products"),
      mode === "sell" ? api.get<Held[]>("/manual-items/held") : Promise.resolve([] as Held[]),
    ])
      .then(([s, p, h]) => {
        setSuppliers(s);
        setProducts(p);
        setHeld(h.filter((x) => !excludeHeldIds.includes(x.id)));
        if (p.length === 0) setKnown("no");
      })
      .catch((err) => setError(err instanceof ApiRequestError ? err.message : "Couldn't load the lists"))
      .finally(() => setLoaded(true));
  }, [mode]);

  const product = products.find((p) => String(p.id) === productId);
  const heldPiece = held.find((h) => String(h.id) === heldId);
  const sameName = useMemo(() => {
    const t = title.trim().toLowerCase();
    return known === "no" && t ? products.find((p) => p.title.trim().toLowerCase() === t) : undefined;
  }, [known, title, products]);

  function pickProduct(id: string) {
    setProductId(id);
    const p = products.find((x) => String(x.id) === id);
    if (!p) return;
    setTitle(p.title);
    setCost(String(p.cost_price || ""));
    setPrice(String(p.selling_price || ""));
    if (p.supplier_id && suppliers.some((s) => s.id === p.supplier_id)) setSupplierId(String(p.supplier_id));
  }

  function pickHeld(id: string) {
    setHeldId(id);
    const h = held.find((x) => String(x.id) === id);
    if (!h) return;
    setQty("1");
    setTitle(h.product_title);
    setColor(h.color ?? "");
    setSize(h.size ?? "");
    setCost(String(h.cost_price));
    setPrice(h.selling_price ? String(h.selling_price) : "");
    setSupplierId(String(h.supplier_id));
    if (h.product_id) {
      setKnown("yes");
      setProductId(String(h.product_id));
    } else {
      setKnown("no");
      setProductId("");
    }
  }

  // What was entered, checked. `forHold` skips the selling price, which a held piece doesn't need yet.
  function read(forHold: boolean) {
    const quantity = parseInt(qty, 10);
    const costNum = parseFloat(cost);
    const priceNum = parseFloat(price);
    if (known === "yes" && !product) return setError("Pick the product, or choose \"No, it's new\"."), null;
    if (known === "no" && !title.trim()) return setError("Enter the item's name"), null;
    if (!supplierId) return setError("Pick the supplier this piece comes from"), null;
    if (!quantity || quantity < 1 || quantity > 50) return setError("Quantity must be between 1 and 50"), null;
    if (isNaN(costNum) || costNum < 0) return setError("Enter the cost price — what the supplier charges for it"), null;
    if (!forHold && (isNaN(priceNum) || priceNum < 0)) return setError("Enter the selling price"), null;
    return { quantity, costNum, priceNum: isNaN(priceNum) ? 0 : priceNum };
  }

  function add() {
    setError(null);
    const v = read(false);
    if (!v) return;
    onSell?.({
      title: (known === "yes" && product ? product.title : title).trim(),
      color: color.trim(),
      size: size.trim(),
      quantity: heldPiece ? 1 : v.quantity,
      cost_price: v.costNum,
      unit_price: v.priceNum,
      supplier_id: Number(supplierId),
      supplier_name: suppliers.find((s) => String(s.id) === supplierId)?.name ?? "",
      product_id: known === "yes" && product ? product.id : undefined,
      held_id: heldPiece ? heldPiece.id : undefined,
    });
  }

  async function hold() {
    setError(null);
    const v = read(true);
    if (!v) return;
    setBusy(true);
    try {
      await api.post("/manual-items/held", {
        supplier_id: Number(supplierId),
        ...(known === "yes" && product ? { product_id: product.id } : {}),
        product_title: (known === "yes" && product ? product.title : title).trim(),
        color: color.trim() || undefined,
        size: size.trim() || undefined,
        quantity: v.quantity,
        cost_price: v.costNum,
        selling_price: v.priceNum || 0,
      });
      onHeld?.();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't hold it — try again");
      setBusy(false);
    }
  }

  const locked = !!heldPiece;
  const seg = (on: boolean) =>
    `flex-1 rounded-xl border px-3 py-2 text-sm font-medium transition ${on ? "border-black bg-black text-white" : "border-gray-200 bg-white text-gray-600 hover:border-gray-400"} ${locked ? "pointer-events-none opacity-60" : ""}`;

  return (
    <Modal
      size="md"
      onClose={onClose}
      title={mode === "sell" ? "Item not in stock" : "Hold a piece"}
      subtitle={mode === "sell" ? "Sold now, settled with the supplier later from the Not in stock page" : "Borrowed and not sold yet — nothing is added to your stock"}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {mode === "sell" ? (
            <>
              <Button onClick={hold} disabled={busy || locked}>
                {busy ? "Holding…" : "Hold, not sold yet"}
              </Button>
              <Button variant="primary" onClick={add} disabled={busy}>
                Add to sale
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={hold} disabled={busy}>
              {busy ? "Holding…" : "Hold it"}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        {mode === "sell" && held.length > 0 && (
          <FormGroup>
            <Label>Selling a piece you're holding?</Label>
            <Dropdown
              value={heldId}
              onChange={pickHeld}
              placeholder="— No, a different piece —"
              options={[
                { value: "", label: "— No, a different piece —" },
                ...held.map((h) => ({ value: String(h.id), label: h.product_title, sublabel: `${variantText(h.color, h.size) || "—"} · ${h.supplier_name}` })),
              ]}
            />
          </FormGroup>
        )}

        <FormGroup>
          <Label>Is this a product you already have?</Label>
          <div className="flex gap-2">
            <button type="button" className={seg(known === "yes")} onClick={() => setKnown("yes")} disabled={products.length === 0}>
              Yes, pick it
            </button>
            <button
              type="button"
              className={seg(known === "no")}
              onClick={() => {
                setKnown("no");
                setProductId("");
              }}
            >
              No, it's new
            </button>
          </div>
        </FormGroup>

        {known === "yes" ? (
          <FormGroup>
            <Label>Product</Label>
            <Dropdown
              value={productId}
              onChange={pickProduct}
              placeholder={loaded ? "— Search your products —" : "Loading…"}
              searchable
              disabled={locked}
              options={products.map((p) => ({ value: String(p.id), label: p.title, sublabel: p.category ?? undefined }))}
            />
            <p className="mt-1.5 text-xs text-gray-500">It is recorded under this product, so it isn't counted as a separate one.</p>
          </FormGroup>
        ) : (
          <FormGroup>
            <Label>Item name</Label>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} disabled={locked} autoFocus={!locked} />
            {sameName && (
              <p className="mt-1.5 text-xs text-amber-700">
                You already have a product called "{sameName.title}".{" "}
                <button
                  type="button"
                  className="font-medium underline"
                  onClick={() => {
                    setKnown("yes");
                    pickProduct(String(sameName.id));
                  }}
                >
                  Use it
                </button>
              </p>
            )}
          </FormGroup>
        )}

        <div className="grid grid-cols-2 gap-3">
          <FormGroup>
            <Label>Color (optional)</Label>
            <Input value={color} onChange={(e) => setColor(e.target.value)} list="nis-colors" disabled={locked} />
            <datalist id="nis-colors">{(product?.colors ?? []).map((c) => <option key={c} value={c} />)}</datalist>
          </FormGroup>
          <FormGroup>
            <Label>Size (optional)</Label>
            <Input value={size} onChange={(e) => setSize(e.target.value)} list="nis-sizes" disabled={locked} />
            <datalist id="nis-sizes">{(product?.sizes ?? []).map((s) => <option key={s} value={s} />)}</datalist>
          </FormGroup>
        </div>
        <FormGroup>
          <Label>Supplier</Label>
          <Dropdown
            value={supplierId}
            onChange={setSupplierId}
            placeholder="— Select —"
            disabled={locked}
            options={suppliers.map((s) => ({ value: String(s.id), label: s.name }))}
          />
        </FormGroup>
        <div className="grid grid-cols-3 gap-3">
          <FormGroup>
            <Label>Quantity</Label>
            <Input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} disabled={locked} />
          </FormGroup>
          <FormGroup>
            <Label>Cost price ({sym()})</Label>
            <MoneyInput value={cost} onChange={setCost} />
          </FormGroup>
          <FormGroup>
            <Label>{mode === "sell" ? `Selling price (${sym()})` : "Selling price (optional)"}</Label>
            <MoneyInput value={price} onChange={setPrice} />
          </FormGroup>
        </div>
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </Modal>
  );
}
