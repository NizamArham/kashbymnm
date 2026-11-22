import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { formatDate, formatDateTime } from "../lib/dates";
import { compareSizes } from "../lib/sizeSort";
import { Button, Card, Dropdown, ErrorText, Modal, PageHeader } from "../components/ui";
import { PageLoader } from "../components/Loader";
import { useConfirm } from "../components/Feedback";
import { useAdminApproval } from "../components/AdminApproval";
import ProductsViewToggle from "../components/ProductsViewToggle";

interface Line {
  size: string;
  color: string;
  expected: number;
  counted: number;
  difference: number;
  resolution: "written_off" | "noted" | null;
  resolved_reason: string | null;
  resolved_note: string | null;
  written_off: number;
  written_off_value?: number;
}
type Status = "open" | "matched" | "needs_review" | "resolved" | "skipped" | "missed";
interface Recount {
  id: number;
  week_start: string;
  status: Status;
  attempts: number;
  picked_why: string;
  skip_reason: string | null;
  counted_at: string | null;
  resolved_at: string | null;
  product: { id: number; product_title: string; brand: string | null; category: string | null; product_type: string };
  combos: { size: string; color: string }[];
  lines: Line[];
  totals: { expected: number; counted: number; short: number; extra: number };
  last: { week_start: string; status: Status } | null;
  is_current: boolean;
}
interface HistoryRow {
  id: number;
  week_start: string;
  status: Status;
  product_title: string;
  expected: number;
  counted: number;
  short: number;
  extra: number;
  written_off: number;
  skip_reason: string | null;
}

const KEY_SEP = "\u0000";
const keyOf = (size: string, color: string) => `${size}${KEY_SEP}${color}`;
const labelOf = (size: string, color: string) => [color, size].filter(Boolean).join(" · ") || "—";
const pieces = (n: number) => `${n} piece${n === 1 ? "" : "s"}`;

// Weekly recount: one product a week, counted on the shelf for every size and colour, then compared with the system.
export default function StockRecountPage() {
  const [current, setCurrent] = useState<Recount | null | undefined>(undefined);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [cur, hist] = await Promise.all([api.get<Recount | null>("/stock-recounts/current"), api.get<HistoryRow[]>("/stock-recounts")]);
      setCurrent(cur);
      setHistory(hist);
      setError(null);
    } catch (err) {
      setCurrent((c) => (c === undefined ? null : c));
      setError(err instanceof ApiRequestError ? err.message : "Couldn't load the recount");
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <PageHeader title="Inventory" compact />
      <div className="mb-5">
        <ProductsViewToggle current="recount" />
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      {current === undefined ? (
        <PageLoader />
      ) : (
        <div className="max-w-4xl space-y-6">
          {current ? (
            <ThisWeek recount={current} onChange={setCurrent} onChanged={load} />
          ) : (
            <Card>
              <h2 className="text-base font-semibold text-gray-900">Weekly recount</h2>
              <p className="mt-1 text-sm text-gray-500">Nothing is in stock to recount yet.</p>
            </Card>
          )}
          <History rows={history} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// This week's recount

function ThisWeek({ recount, onChange, onChanged }: { recount: Recount; onChange: (r: Recount) => void; onChanged: () => void }) {
  const { askReason } = useConfirm();
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const p = recount.product;
  const sub = [p.brand, p.category, p.product_type].filter(Boolean).join(" · ");

  async function run(path: string, body?: object): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      const next = await api.post<Recount>(`/stock-recounts/${recount.id}/${path}`, body ?? {});
      onChange(next);
      onChanged();
      return true;
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "That didn't work — try again");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function skip() {
    const reason = await askReason({
      title: "Skip this week's recount?",
      message: "It stays in the history with your reason.",
      reasonLabel: "Why?",
      required: true,
      confirmLabel: "Skip this week",
    });
    if (reason) await run("skip", { reason });
  }

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-gray-500">Weekly recount · week of {formatDate(recount.week_start)}</p>
          <h2 className="mt-0.5 text-lg font-semibold text-gray-900">{p.product_title}</h2>
          {sub && <p className="text-sm text-gray-500">{sub}</p>}
          {recount.status === "open" && (
            <p className="mt-1 text-xs text-gray-500">
              {recount.picked_why}
              {recount.last ? ` · last counted ${formatDate(recount.last.week_start)}` : ""}
            </p>
          )}
        </div>
        <StatusChip status={recount.status} totals={recount.totals} />
      </div>

      {error && <div className="mt-3"><ErrorText>{error}</ErrorText></div>}

      {recount.status === "open" && (
        <CountGrid
          key={`${recount.id}-${recount.attempts}`}
          recount={recount}
          busy={busy}
          onFinish={(lines) => run("count", { lines })}
          onChangeProduct={() => setChanging(true)}
          onSkip={skip}
        />
      )}

      {recount.status === "matched" && (
        <div className="mt-4 rounded-xl bg-gray-50 px-4 py-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-600">
            <Check size={15} /> Everything matches
          </p>
          <p className="mt-1 text-sm text-gray-600">
            {pieces(recount.totals.counted)} counted, the same as the system. Done for this week
            {recount.counted_at ? ` (${formatDateTime(recount.counted_at)})` : ""}. The next one is picked on Monday.
          </p>
        </div>
      )}

      {recount.status === "needs_review" && <Review recount={recount} onChange={onChange} onChanged={onChanged} />}

      {recount.status === "resolved" && <Decided recount={recount} />}

      {recount.status === "skipped" && (
        <div className="mt-4 rounded-xl bg-gray-50 px-4 py-3">
          <p className="text-sm text-gray-700">Skipped this week — {recount.skip_reason}</p>
          <div className="mt-2 flex gap-2">
            <Button onClick={() => run("reopen")} disabled={busy}>
              Count it after all
            </Button>
            <Button onClick={() => setChanging(true)} disabled={busy}>
              Pick a different product
            </Button>
          </div>
        </div>
      )}

      {changing && (
        <ChangeProductModal
          currentId={recount.product.id}
          onClose={() => setChanging(false)}
          onPick={async (productId) => {
            setChanging(false);
            await run("change-product", productId ? { product_id: productId } : {});
          }}
        />
      )}
    </Card>
  );
}

function StatusChip({ status, totals }: { status: Status; totals: Recount["totals"] }) {
  if (status === "open") return <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700">To count</span>;
  if (status === "matched") return <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-600">Matched</span>;
  if (status === "needs_review")
    return (
      <span className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700">
        {[totals.short ? `${totals.short} short` : "", totals.extra ? `${totals.extra} extra` : ""].filter(Boolean).join(" · ")}
      </span>
    );
  if (status === "resolved") return <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700">Settled</span>;
  return <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-500">Skipped</span>;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The count: colours down, sizes across, a number in each. Blank means none on the shelf.

function CountGrid({
  recount,
  busy,
  onFinish,
  onChangeProduct,
  onSkip,
}: {
  recount: Recount;
  busy: boolean;
  // Resolves to whether the count was accepted.
  onFinish: (lines: { size: string; color: string; counted: number }[]) => Promise<boolean>;
  onChangeProduct: () => void;
  onSkip: () => void;
}) {
  const { confirm } = useConfirm();
  const draftKey = `recount-draft-${recount.id}`;
  // A count that is half done survives a refresh or a sale made in between. It is read once, when the count opens (not in an effect:
  // an effect would save the empty start over it before it was read).
  const [draft] = useState(() => {
    try {
      return (JSON.parse(localStorage.getItem(draftKey) ?? "null") ?? {}) as { values?: Record<string, string>; extraSizes?: string[]; extraColors?: string[] };
    } catch {
      return {};
    }
  });
  const [values, setValues] = useState<Record<string, string>>(draft.values ?? {});
  const [extraSizes, setExtraSizes] = useState<string[]>(draft.extraSizes ?? []);
  const [extraColors, setExtraColors] = useState<string[]>(draft.extraColors ?? []);
  const [adding, setAdding] = useState<"size" | "color" | null>(null);
  const [newName, setNewName] = useState("");
  useEffect(() => {
    try {
      localStorage.setItem(draftKey, JSON.stringify({ values, extraSizes, extraColors }));
    } catch {
      // the draft just isn't kept
    }
  }, [draftKey, values, extraSizes, extraColors]);

  const sizes = useMemo(() => {
    const set = new Set<string>([...recount.combos.map((c) => c.size), ...extraSizes]);
    return [...set].sort(compareSizes);
  }, [recount.combos, extraSizes]);
  const colors = useMemo(() => {
    const set = new Set<string>([...recount.combos.map((c) => c.color), ...extraColors]);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [recount.combos, extraColors]);

  const num = (size: string, color: string) => parseInt(values[keyOf(size, color)] ?? "", 10) || 0;
  const total = sizes.reduce((s, size) => s + colors.reduce((t, color) => t + num(size, color), 0), 0);
  // The longer list runs down the page, the shorter one across, so the grid fits without scrolling sideways.
  const sizesDown = sizes.length > colors.length;
  const rowKeys = sizesDown ? sizes : colors;
  const colKeys = sizesDown ? colors : sizes;
  const cell = (r: string, c: string) => (sizesDown ? { size: r, color: c } : { size: c, color: r });

  function addName() {
    const name = newName.trim();
    if (name) {
      if (adding === "size" && !sizes.some((s) => s.toLowerCase() === name.toLowerCase())) setExtraSizes((l) => [...l, name]);
      if (adding === "color" && !colors.some((c) => c.toLowerCase() === name.toLowerCase())) setExtraColors((l) => [...l, name]);
    }
    setNewName("");
    setAdding(null);
  }

  async function finish() {
    if (total === 0) {
      const ok = await confirm({
        title: "Nothing counted?",
        message: "Every box is empty, so this says there is none on the shelf at all.",
        confirmLabel: "Yes, none",
        danger: true,
      });
      if (!ok) return;
    }
    const lines = sizes.flatMap((size) => colors.map((color) => ({ size, color, counted: num(size, color) }))).filter((l) => l.counted > 0);
    if (await onFinish(lines)) {
      try {
        localStorage.removeItem(draftKey);
      } catch {
        // nothing to clear
      }
    }
  }

  return (
    <div className="mt-4">
      <p className="mb-3 text-sm text-gray-600">Count what is on the shelf for each size and colour. Leave a box empty if there are none.</p>
      <div className="overflow-x-auto rounded-xl border border-gray-200">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50 text-xs text-gray-500">
              <th className="sticky left-0 bg-gray-50 px-3 py-2 text-left font-medium">{sizesDown ? "Size" : "Colour"}</th>
              {colKeys.map((c) => (
                <th key={c} className="px-2 py-2 text-center font-medium">
                  {c || "—"}
                </th>
              ))}
              <th className="px-3 py-2 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            {rowKeys.map((r) => (
              <tr key={r} className="border-b border-gray-100 last:border-0">
                <td className="sticky left-0 whitespace-nowrap bg-white px-3 py-1.5 text-gray-900">{r || "—"}</td>
                {colKeys.map((c) => {
                  const { size, color } = cell(r, c);
                  return (
                    <td key={c} className="px-1.5 py-1.5 text-center">
                      <input
                        inputMode="numeric"
                        aria-label={`${color || "No colour"} ${size || "no size"}`}
                        value={values[keyOf(size, color)] ?? ""}
                        onChange={(e) => setValues((v) => ({ ...v, [keyOf(size, color)]: e.target.value.replace(/\D/g, "").slice(0, 5) }))}
                        className="w-14 rounded-lg border border-gray-300 px-2 py-1.5 text-center tabular-nums focus:border-gray-900 focus:outline-none"
                      />
                    </td>
                  );
                })}
                <td className="px-3 py-1.5 text-right tabular-nums text-gray-600">
                  {colKeys.reduce((t, c) => {
                    const { size, color } = cell(r, c);
                    return t + num(size, color);
                  }, 0) || ""}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-gray-200 bg-gray-50 text-xs text-gray-500">
              <td className="sticky left-0 bg-gray-50 px-3 py-2 font-medium">Total</td>
              {colKeys.map((c) => (
                <td key={c} className="px-2 py-2 text-center tabular-nums">
                  {rowKeys.reduce((t, r) => {
                    const { size, color } = cell(r, c);
                    return t + num(size, color);
                  }, 0) || ""}
                </td>
              ))}
              <td className="px-3 py-2 text-right text-sm font-medium tabular-nums text-gray-900">{total}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {adding ? (
          <span className="inline-flex items-center gap-2">
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addName();
                if (e.key === "Escape") setAdding(null);
              }}
              placeholder={adding === "size" ? "New size" : "New colour"}
              className="w-32 rounded-lg border border-gray-300 px-2 py-1 text-sm focus:border-gray-900 focus:outline-none"
            />
            <button type="button" onClick={addName} className="font-medium text-gray-700 underline">
              Add
            </button>
          </span>
        ) : (
          <>
            <button type="button" onClick={() => setAdding("size")} className="font-medium text-gray-700 underline hover:text-gray-900">
              + A size that isn't listed
            </button>
            <button type="button" onClick={() => setAdding("color")} className="font-medium text-gray-700 underline hover:text-gray-900">
              + A colour that isn't listed
            </button>
          </>
        )}
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={finish} disabled={busy}>
          {busy ? "Checking…" : `Finish count — ${pieces(total)}`}
        </Button>
        <Button onClick={onChangeProduct} disabled={busy}>
          Pick a different product
        </Button>
        <button type="button" onClick={onSkip} disabled={busy} className="px-2 text-sm text-gray-500 underline hover:text-gray-800">
          Skip this week
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A difference: decide what happened to each short size/colour. Nothing changes until this is saved.

const CHOICES = [
  { value: "Lost", label: "Lost" },
  { value: "Stolen", label: "Stolen" },
  { value: "Other", label: "Written off — other reason" },
  { value: "keep", label: "Leave the stock as it is" },
];

function Review({ recount, onChange, onChanged }: { recount: Recount; onChange: (r: Recount) => void; onChanged: () => void }) {
  const { confirm } = useConfirm();
  const { runWithApproval } = useAdminApproval();
  const [choice, setChoice] = useState<Record<string, string>>({});
  const [showMatched, setShowMatched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const differing = recount.lines.filter((l) => l.difference !== 0);
  const matched = recount.lines.filter((l) => l.difference === 0);
  const shorts = differing.filter((l) => l.difference < 0);
  const ready = shorts.every((l) => choice[keyOf(l.size, l.color)]);

  async function save() {
    const writes = shorts.filter((l) => !["keep", ""].includes(choice[keyOf(l.size, l.color)] ?? ""));
    if (writes.length > 0) {
      const n = writes.reduce((s, l) => s - l.difference, 0);
      const ok = await confirm({
        title: `Write off ${pieces(n)}?`,
        message: writes.map((l) => `${-l.difference} × ${labelOf(l.size, l.color)} — ${choice[keyOf(l.size, l.color)]}`).join(" · "),
        confirmLabel: "Write off",
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const lines = differing.map((l) => {
        const c = choice[keyOf(l.size, l.color)];
        return l.difference > 0 || c === "keep" ? { size: l.size, color: l.color, action: "noted" } : { size: l.size, color: l.color, action: "write_off", reason: c };
      });
      const next = await runWithApproval((approval) => api.post<Recount>(`/stock-recounts/${recount.id}/resolve`, { lines }, { approval }));
      onChange(next);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "That didn't work — try again");
    } finally {
      setBusy(false);
    }
  }

  async function countAgain() {
    setBusy(true);
    setError(null);
    try {
      onChange(await api.post<Recount>(`/stock-recounts/${recount.id}/recount`, {}));
      onChanged();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "That didn't work — try again");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4">
      <p className="mb-3 text-sm text-gray-600">
        You counted {pieces(recount.totals.counted)}; the system has {recount.totals.expected}. Nothing changes until you decide below.
      </p>
      <div className="overflow-x-auto rounded-xl border border-gray-200">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 bg-gray-50 text-xs text-gray-500">
              <th className="px-3 py-2 text-left font-medium">Colour · size</th>
              <th className="px-3 py-2 text-right font-medium">System</th>
              <th className="px-3 py-2 text-right font-medium">You counted</th>
              <th className="px-3 py-2 text-left font-medium">What happened?</th>
            </tr>
          </thead>
          <tbody>
            {differing.map((l) => (
              <tr key={keyOf(l.size, l.color)} className="border-b border-gray-100 last:border-0">
                <td className="px-3 py-2 text-gray-900">{labelOf(l.size, l.color)}</td>
                <td className="px-3 py-2 text-right tabular-nums text-gray-600">{l.expected}</td>
                <td className="px-3 py-2 text-right tabular-nums text-gray-900">
                  {l.counted} <span className={`text-xs ${l.difference < 0 ? "text-amber-700" : "text-gray-500"}`}>({l.difference > 0 ? "+" : ""}{l.difference})</span>
                </td>
                <td className="w-64 px-3 py-2">
                  {l.difference < 0 ? (
                    <Dropdown value={choice[keyOf(l.size, l.color)] ?? ""} onChange={(v) => setChoice((c) => ({ ...c, [keyOf(l.size, l.color)]: v }))} options={CHOICES} placeholder="— Choose —" />
                  ) : (
                    <span className="text-xs text-gray-500">Extra — not in the system. Add them through Restock.</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {matched.length > 0 && (
        <button type="button" onClick={() => setShowMatched((v) => !v)} className="mt-2 inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800">
          {showMatched ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {matched.length} other {matched.length === 1 ? "size and colour" : "sizes and colours"} matched
        </button>
      )}
      {showMatched && (
        <p className="mt-1 text-xs text-gray-500">{matched.map((l) => `${labelOf(l.size, l.color)} (${l.counted})`).join(" · ")}</p>
      )}

      {error && <div className="mt-3"><ErrorText>{error}</ErrorText></div>}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={save} disabled={!ready || busy}>
          {busy ? "Saving…" : "Save decisions"}
        </Button>
        <Button onClick={countAgain} disabled={busy}>
          Count again
        </Button>
        {!ready && <span className="text-xs text-gray-500">Choose what happened to each short one first.</span>}
      </div>
    </div>
  );
}

function Decided({ recount }: { recount: Recount }) {
  const differing = recount.lines.filter((l) => l.difference !== 0);
  return (
    <div className="mt-4 rounded-xl bg-gray-50 px-4 py-3">
      <p className="text-sm font-medium text-gray-900">Settled{recount.resolved_at ? ` · ${formatDateTime(recount.resolved_at)}` : ""}</p>
      <ul className="mt-1.5 space-y-0.5 text-sm text-gray-600">
        {differing.map((l) => (
          <li key={keyOf(l.size, l.color)}>
            {labelOf(l.size, l.color)} — {decision(l)}
          </li>
        ))}
      </ul>
    </div>
  );
}

function decision(l: Line): string {
  if (l.resolution === "written_off") return `${pieces(l.written_off)} written off as ${l.resolved_reason}`;
  if (l.resolution === "noted") return l.difference > 0 ? `${l.difference} extra noted` : `${-l.difference} short noted, stock left as it is`;
  return `${l.difference > 0 ? `${l.difference} extra` : `${-l.difference} short`}, not decided yet`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pick a different product

function ChangeProductModal({ currentId, onClose, onPick }: { currentId: number; onClose: () => void; onPick: (productId: number | null) => void }) {
  const [options, setOptions] = useState<{ value: string; label: string; sublabel?: string }[]>([]);
  const [chosen, setChosen] = useState("");
  useEffect(() => {
    api
      .get<{ id: number; title: string; pieces: number }[]>("/stock-recounts/products")
      .then((rows) => setOptions(rows.filter((r) => r.id !== currentId).map((r) => ({ value: String(r.id), label: r.title, sublabel: `${r.pieces} in stock` }))))
      .catch(() => setOptions([]));
  }, [currentId]);
  return (
    <Modal
      size="sm"
      title="Pick a different product"
      onClose={onClose}
      footer={
        <>
          <Button onClick={() => onPick(null)}>Pick another for me</Button>
          <Button variant="primary" disabled={!chosen} onClick={() => onPick(Number(chosen))}>
            Use this one
          </Button>
        </>
      }
    >
      <Dropdown value={chosen} onChange={setChosen} options={options} placeholder="— Search a product —" searchable />
    </Modal>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The history

function History({ rows }: { rows: HistoryRow[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [detail, setDetail] = useState<Recount | null>(null);
  useEffect(() => {
    setDetail(null);
    if (open === null) return;
    api.get<Recount>(`/stock-recounts/${open}`).then(setDetail).catch(() => setDetail(null));
  }, [open]);

  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Past recounts</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">Nothing yet. Each week's recount will be listed here.</p>
      ) : (
        <div className="divide-y divide-gray-100">
          {rows.map((r) => (
            <div key={r.id}>
              <button type="button" onClick={() => setOpen(open === r.id ? null : r.id)} className="flex w-full items-center gap-3 py-2.5 text-left hover:bg-gray-50 -mx-2 px-2 rounded transition">
                <span className="w-16 shrink-0 text-xs text-gray-500">{formatDate(r.week_start)}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-gray-900">{r.product_title}</span>
                <span className="shrink-0 text-xs">{historyResult(r)}</span>
                {open === r.id ? <ChevronDown size={14} className="text-gray-400" /> : <ChevronRight size={14} className="text-gray-400" />}
              </button>
              {open === r.id && (
                <div className="mb-2 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">
                  {!detail ? (
                    "Loading…"
                  ) : detail.status === "skipped" ? (
                    `Skipped — ${detail.skip_reason}`
                  ) : detail.status === "missed" ? (
                    "Not done that week."
                  ) : detail.lines.length === 0 ? (
                    "No pieces on the shelf."
                  ) : (
                    <>
                      <p className="mb-1">
                        Counted {detail.counted_at ? formatDateTime(detail.counted_at) : ""} · {pieces(detail.totals.counted)} counted, {detail.totals.expected} in the system
                      </p>
                      <ul className="space-y-0.5">
                        {detail.lines.map((l) => (
                          <li key={keyOf(l.size, l.color)}>
                            {labelOf(l.size, l.color)}: {l.counted} counted of {l.expected}
                            {l.difference !== 0 ? ` — ${decision(l)}` : ""}
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function historyResult(r: HistoryRow) {
  if (r.status === "matched") return <span className="text-emerald-600">Matched · {r.counted}</span>;
  if (r.status === "needs_review")
    return <span className="text-amber-700">{[r.short ? `${r.short} short` : "", r.extra ? `${r.extra} extra` : ""].filter(Boolean).join(" · ")} — to decide</span>;
  if (r.status === "resolved")
    return (
      <span className="text-gray-600">
        {[r.short ? `${r.short} short` : "", r.extra ? `${r.extra} extra` : ""].filter(Boolean).join(" · ")}
        {r.written_off > 0 ? ` · ${r.written_off} written off` : " · noted"}
      </span>
    );
  if (r.status === "skipped") return <span className="text-gray-500">Skipped</span>;
  if (r.status === "missed") return <span className="text-gray-500">Not done</span>;
  return <span className="text-gray-500">To count</span>;
}
