import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, ClipboardCheck } from "lucide-react";
import { Link } from "react-router-dom";
import { api, ApiRequestError } from "../lib/api";
import { formatDate, formatDateTime } from "../lib/dates";
import { downloadTabularReport, todayLongDate } from "../lib/reportPdf";
import { compareSizes } from "../lib/sizeSort";
import { Button, Card, Dropdown, EmptyState, ErrorText, Modal, PageHeader } from "../components/ui";
import { PageLoader } from "../components/Loader";
import { useConfirm, useToast } from "../components/Feedback";
import { useAdminApproval } from "../components/AdminApproval";
import ProductsViewToggle from "../components/ProductsViewToggle";
import { shopName } from "../lib/shop";

interface Line {
  id: number;
  size: string;
  color: string;
  expected: number;
  counted: number;
  // pieces already being looked for from an earlier recount (not a new difference)
  known_missing: number;
  // counted − expected + known_missing: negative = short, positive = extra
  difference: number;
  resolution: "written_off" | "noted" | "looking" | "found" | null;
  resolved_reason: string | null;
  resolved_note: string | null;
  written_off: number;
  found: number;
  // short pieces still being looked for
  remaining: number;
  written_off_value?: number;
}
type Status = "open" | "matched" | "needs_review" | "looking" | "resolved" | "skipped" | "missed";
interface Recount {
  id: number;
  week_start: string;
  status: Status;
  attempts: number;
  picked_why: string;
  skip_reason: string | null;
  note: string | null;
  counted_at: string | null;
  resolved_at: string | null;
  product: { id: number; product_title: string; brand: string | null; category: string | null; product_type: string };
  combos: { size: string; color: string }[];
  looking_for: { size: string; color: string; remaining: number; since: string | null }[];
  lines: Line[];
  totals: { expected: number; counted: number; short: number; extra: number; looking: number; known_missing: number };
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
  found: number;
  looking: number;
  skip_reason: string | null;
}
interface Missing {
  line_id: number;
  recount_id: number;
  product_id: number;
  product_title: string;
  size: string;
  color: string;
  remaining: number;
  found: number;
  since: string;
  // how many of that size/colour the system has now (fewer than `remaining` = the rest was sold or taken out since)
  available: number;
}

const KEY_SEP = "\u0000";
const keyOf = (size: string, color: string) => `${size}${KEY_SEP}${color}`;
const labelOf = (size: string, color: string) => [color, size].filter(Boolean).join(" · ") || "—";
const pieces = (n: number) => `${n} piece${n === 1 ? "" : "s"}`;
const daysSince = (stamp: string) => Math.max(0, Math.floor((Date.now() - new Date(stamp.replace(" ", "T")).getTime()) / 86400000));
const ago = (stamp: string) => {
  const d = daysSince(stamp);
  return d === 0 ? "today" : d === 1 ? "yesterday" : d < 14 ? `${d} days ago` : `${Math.floor(d / 7)} weeks ago`;
};
const errText = (err: unknown) => (err instanceof ApiRequestError ? err.message : "That didn't work — try again");

// Weekly recount: one product a week, counted on the shelf for every size and colour, then compared with the system. A piece that is
// short is usually just somewhere else in the shop — it goes on a "still looking for" list until it is found.
export default function StockRecountPage() {
  const [current, setCurrent] = useState<Recount | null | undefined>(undefined);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [missing, setMissing] = useState<Missing[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [cur, hist, miss] = await Promise.all([
        api.get<Recount | null>("/stock-recounts/current"),
        api.get<HistoryRow[]>("/stock-recounts"),
        api.get<Missing[]>("/stock-recounts/missing"),
      ]);
      setCurrent(cur);
      setHistory(hist);
      setMissing(miss);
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
          {missing.length > 0 && <LookingList items={missing} onChanged={load} />}
          <History rows={history} onChanged={load} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// This week's recount

function ThisWeek({ recount, onChange, onChanged }: { recount: Recount; onChange: (r: Recount) => void; onChanged: () => void }) {
  const { askReason } = useConfirm();
  const { runWithApproval } = useAdminApproval();
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const p = recount.product;
  const sub = [p.brand, p.category, p.product_type].filter(Boolean).join(" · ");

  async function run(path: string, body?: object): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      // Counting is open to anyone; skipping, swapping the product and the like need an admin (or an admin's password).
      const next =
        path === "count"
          ? await api.post<Recount>(`/stock-recounts/${recount.id}/${path}`, body ?? {})
          : await runWithApproval((approval) => api.post<Recount>(`/stock-recounts/${recount.id}/${path}`, body ?? {}, { approval }));
      onChange(next);
      onChanged();
      return true;
    } catch (err) {
      setError(errText(err));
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

      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}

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

      {recount.status === "matched" && <Matched recount={recount} />}
      {recount.status === "needs_review" && <Review recount={recount} onChange={onChange} onChanged={onChanged} />}
      {(recount.status === "looking" || recount.status === "resolved") && <Decided recount={recount} onChanged={onChanged} />}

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
  const base = "rounded-full px-2.5 py-1 text-xs font-medium";
  if (status === "open") return <span className={`${base} bg-gray-100 text-gray-700`}>To count</span>;
  if (status === "matched") return <span className={`${base} bg-emerald-50 text-emerald-600`}>Matched</span>;
  if (status === "needs_review")
    return (
      <span className={`${base} bg-amber-50 text-amber-700`}>
        {[totals.short ? `${totals.short} short` : "", totals.extra ? `${totals.extra} extra` : ""].filter(Boolean).join(" · ")}
      </span>
    );
  if (status === "looking") return <span className={`${base} bg-amber-50 text-amber-700`}>Looking for {totals.looking}</span>;
  if (status === "resolved") return <span className={`${base} bg-gray-100 text-gray-700`}>Settled</span>;
  return <span className={`${base} bg-gray-100 text-gray-500`}>Skipped</span>;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The count: a grid with a box for every colour and size. Blank means none on the shelf.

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
  const gridRef = useRef<HTMLDivElement>(null);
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

  // Enter moves to the next box, so a whole shelf can be typed in without reaching for the mouse.
  function nextBox(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const boxes = [...(gridRef.current?.querySelectorAll<HTMLInputElement>("input[data-box]") ?? [])];
    const next = boxes[boxes.indexOf(e.currentTarget) + 1];
    next?.focus();
    next?.select();
  }

  // A blank sheet of the same grid, to count on paper in the stockroom and type in afterwards.
  function printSheet() {
    downloadTabularReport({
      headerLabel: `${shopName()} — Stock count sheet`,
      headerFields: [
        { label: "Report", value: "Weekly recount" },
        { label: "Product", value: recount.product.product_title },
        { label: "Week of", value: formatDate(recount.week_start) },
        { label: "Generated", value: todayLongDate() },
      ],
      rangeLabel: `Week of ${formatDate(recount.week_start)}`,
      columns: [
        { label: sizesDown ? "Size" : "Colour", width: 100 },
        // wide enough for the longest colour name, so headers aren't cut off
        ...colKeys.map((c) => ({ label: c || "—", width: Math.min(96, Math.max(44, Math.round((c || "—").length * 5.8 + 14))), align: "center" as const })),
        { label: "Total", width: 50, align: "right" as const },
      ],
      rows: rowKeys.map((r) => ({ cells: [r || "—", ...colKeys.map(() => ""), ""] })),
      filename: `count-sheet-${recount.product.product_title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-${recount.week_start}`,
      orientation: "auto",
    });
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
      {recount.looking_for.length > 0 && (
        <div className="mb-3 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
          Still looking for {recount.looking_for.map((l) => `${l.remaining} × ${labelOf(l.size, l.color)}`).join(", ")} — keep an eye out while you count.
        </div>
      )}
      <p className="mb-3 text-sm text-gray-600">Count the pieces you could sell today, for each size and colour. Leave a box empty if there are none.</p>
      <div ref={gridRef} className="overflow-x-auto rounded-xl border border-gray-200">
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
                  const v = values[keyOf(size, color)] ?? "";
                  return (
                    <td key={c} className="px-1.5 py-1.5 text-center">
                      <input
                        data-box
                        inputMode="numeric"
                        placeholder="0"
                        aria-label={`${color || "No colour"} ${size || "no size"}`}
                        value={v}
                        onFocus={(e) => e.currentTarget.select()}
                        onKeyDown={nextBox}
                        onChange={(e) => setValues((all) => ({ ...all, [keyOf(size, color)]: e.target.value.replace(/\D/g, "").slice(0, 5) }))}
                        className={`w-14 rounded-lg border px-2 py-1.5 text-center tabular-nums placeholder:text-gray-300 focus:border-gray-900 focus:outline-none ${
                          v ? "border-gray-900 bg-gray-50 font-medium" : "border-gray-300"
                        }`}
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

      {/* The total and the button stay in view while scrolling a long grid. */}
      <div className="sticky bottom-0 z-10 -mx-5 mt-4 flex items-center justify-between gap-3 border-t border-gray-100 bg-white/95 px-5 py-3 backdrop-blur">
        <p className="text-sm text-gray-600">
          Counted so far <span className="font-medium tabular-nums text-gray-900">{total}</span>
        </p>
        <Button variant="primary" onClick={finish} disabled={busy}>
          {busy ? "Checking…" : "Finish count"}
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-4 text-sm">
        <button type="button" onClick={printSheet} className="text-gray-500 underline hover:text-gray-800">
          Print a count sheet
        </button>
        <button type="button" onClick={onChangeProduct} disabled={busy} className="text-gray-500 underline hover:text-gray-800">
          Pick a different product
        </button>
        <button type="button" onClick={onSkip} disabled={busy} className="text-gray-500 underline hover:text-gray-800">
          Skip this week
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Everything matched

function Matched({ recount }: { recount: Recount }) {
  const stillLooking = recount.lines.filter((l) => l.known_missing > 0);
  return (
    <div className="mt-4 rounded-xl bg-gray-50 px-4 py-3">
      <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-600">
        <Check size={15} /> All matched — nothing missing
      </p>
      <p className="mt-1 text-sm text-gray-600">
        {pieces(recount.totals.counted)} counted, the same as the system
        {recount.counted_at ? ` (${formatDateTime(recount.counted_at)})` : ""}. Done for this week; the next product is picked on Monday.
      </p>
      {recount.note && <p className="mt-1 text-sm text-gray-600">{recount.note}.</p>}
      {stillLooking.length > 0 && (
        <p className="mt-1 text-sm text-amber-700">
          Still looking for {stillLooking.map((l) => `${l.known_missing} × ${labelOf(l.size, l.color)}`).join(", ")}.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A difference: what happened to each short size/colour? Most of the time the piece is just somewhere else in the shop, so
// "I'll look for it" is already chosen. Nothing changes in the stock unless something is written off.

type Choice = "looking" | "Lost" | "Stolen" | "Other";
const CHOICES: { value: Choice; label: string }[] = [
  { value: "looking", label: "I'll look for it" },
  { value: "Lost", label: "Lost" },
  { value: "Stolen", label: "Stolen" },
  { value: "Other", label: "Other" },
];

function Review({ recount, onChange, onChanged }: { recount: Recount; onChange: (r: Recount) => void; onChanged: () => void }) {
  const { confirm } = useConfirm();
  const { runWithApproval } = useAdminApproval();
  const [choice, setChoice] = useState<Record<string, Choice>>({});
  const [showMatched, setShowMatched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const differing = recount.lines.filter((l) => l.difference !== 0);
  const matched = recount.lines.filter((l) => l.difference === 0);
  const shorts = differing.filter((l) => l.difference < 0);
  const extras = differing.filter((l) => l.difference > 0);
  const pick = (l: Line): Choice => choice[keyOf(l.size, l.color)] ?? "looking";

  // A short piece and an extra one that share a colour or a size usually mean one piece is on the wrong shelf.
  const misfiled = shorts.flatMap((s) =>
    extras.filter((e) => (e.color === s.color) !== (e.size === s.size)).map((e) => `${labelOf(s.size, s.color)} is short and ${labelOf(e.size, e.color)} has an extra`)
  );

  async function save() {
    const writes = shorts.filter((l) => pick(l) !== "looking");
    if (writes.length > 0) {
      const n = writes.reduce((s, l) => s - l.difference, 0);
      const ok = await confirm({
        title: `Write off ${pieces(n)}?`,
        message: writes.map((l) => `${-l.difference} × ${labelOf(l.size, l.color)} — ${pick(l)}`).join(" · "),
        confirmLabel: "Write off",
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      const lines = differing.map((l) => {
        if (l.difference > 0) return { size: l.size, color: l.color, action: "noted" };
        const c = pick(l);
        return c === "looking" ? { size: l.size, color: l.color, action: "looking" } : { size: l.size, color: l.color, action: "write_off", reason: c };
      });
      const next = await runWithApproval((approval) => api.post<Recount>(`/stock-recounts/${recount.id}/resolve`, { lines }, { approval }));
      onChange(next);
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function countAgain() {
    setBusy(true);
    setError(null);
    try {
      onChange(await runWithApproval((approval) => api.post<Recount>(`/stock-recounts/${recount.id}/recount`, {}, { approval })));
      onChanged();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-4">
      <p className="text-sm font-medium text-gray-900">
        {differing.length === 1 ? "One size didn't match" : `${differing.length} sizes and colours didn't match`}
      </p>
      <p className="mb-3 mt-0.5 text-sm text-gray-600">
        You counted {recount.totals.counted}; the system has {recount.totals.expected}. Nothing changes until you decide below.
      </p>

      {misfiled.length > 0 && (
        <div className="mb-3 rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
          <p className="font-medium">It may just be on the wrong shelf</p>
          <p className="mt-0.5">{misfiled.join("; ")}. Move it to the right place and press Count again.</p>
        </div>
      )}

      <div className="divide-y divide-gray-100 rounded-xl border border-gray-200">
        {differing.map((l) => (
          <div key={keyOf(l.size, l.color)} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-gray-900">{labelOf(l.size, l.color)}</p>
              <p className="text-xs text-gray-500">
                System {l.expected - l.known_missing} · you counted {l.counted}{" "}
                <span className={l.difference < 0 ? "text-amber-700" : "text-gray-500"}>
                  ({l.difference > 0 ? `${l.difference} extra` : `${-l.difference} short`})
                </span>
              </p>
            </div>
            {l.difference < 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {CHOICES.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setChoice((all) => ({ ...all, [keyOf(l.size, l.color)]: c.value }))}
                    className={`rounded-lg border px-3 py-1.5 text-sm font-medium transition ${
                      pick(l) === c.value ? "border-black bg-black text-white" : "border-gray-300 text-gray-700 hover:border-gray-400"
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            ) : (
              <p className="max-w-xs text-xs text-gray-500">
                An extra piece — noted. To put it in the stock, add it through Restock in{" "}
                <Link to="/products" className="underline hover:text-gray-800">
                  Manage
                </Link>
                .
              </p>
            )}
          </div>
        ))}
      </div>

      {shorts.length > 0 && (
        <p className="mt-2 text-xs text-gray-500">
          Most missing pieces turn up on another shelf. "I'll look for it" keeps it on your list below until you find it — nothing is taken out of the stock.
        </p>
      )}

      {matched.length > 0 && (
        <button type="button" onClick={() => setShowMatched((v) => !v)} className="mt-3 inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800">
          {showMatched ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {matched.length} other {matched.length === 1 ? "size and colour" : "sizes and colours"} matched
        </button>
      )}
      {showMatched && <p className="mt-1 text-xs text-gray-500">{matched.map((l) => `${labelOf(l.size, l.color)} (${l.counted})`).join(" · ")}</p>}

      {recount.note && <p className="mt-3 text-sm text-gray-600">{recount.note}.</p>}
      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button onClick={countAgain} disabled={busy}>
          Count again
        </Button>
      </div>
    </div>
  );
}

// What was decided, once everything has been dealt with (or is on the still-looking list).
function Decided({ recount, onChanged }: { recount: Recount; onChanged: () => void }) {
  const [putBack, setPutBack] = useState<Line | null>(null);
  const rows = recount.lines.filter((l) => l.difference !== 0 || l.known_missing > 0);
  return (
    <div className="mt-4 rounded-xl bg-gray-50 px-4 py-3">
      <p className="text-sm font-medium text-gray-900">
        {recount.status === "looking" ? "Decided — still looking for some" : "Settled"}
        {recount.resolved_at ? ` · ${formatDateTime(recount.resolved_at)}` : ""}
      </p>
      <ul className="mt-1.5 space-y-0.5 text-sm text-gray-600">
        {rows.map((l) => (
          <li key={keyOf(l.size, l.color)}>
            {labelOf(l.size, l.color)} — {decision(l)}
            {l.written_off > 0 && (
              <button type="button" onClick={() => setPutBack(l)} className="ml-2 text-xs text-gray-500 underline hover:text-gray-800">
                It turned up — put back
              </button>
            )}
          </li>
        ))}
      </ul>
      {recount.note && <p className="mt-1.5 text-sm text-gray-600">{recount.note}.</p>}
      {recount.status === "looking" && <p className="mt-2 text-xs text-gray-500">When you spot a missing piece, mark it found in the list below.</p>}
      {putBack && (
        <PutBackModal
          line={putBack}
          title={recount.product.product_title}
          onClose={() => setPutBack(null)}
          onDone={() => {
            setPutBack(null);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function decision(l: Line): string {
  if (l.difference > 0) return l.resolution === "noted" ? `${l.difference} extra, noted` : `${l.difference} extra, not decided yet`;
  if (l.difference === 0) return l.known_missing > 0 ? `still looking for ${l.known_missing}` : "matched";
  const parts: string[] = [];
  if (l.found > 0) parts.push(`${l.found} found`);
  if (l.written_off > 0) parts.push(`${l.written_off} written off${l.resolved_reason ? ` as ${l.resolved_reason}` : ""}`);
  if (l.remaining > 0) parts.push(`still looking for ${l.remaining}`);
  if (parts.length === 0) parts.push(`${-l.difference} short, not decided yet`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The pieces still being looked for

function LookingList({ items, onChanged }: { items: Missing[]; onChanged: () => void }) {
  const [acting, setActing] = useState<{ item: Missing; mode: "found" | "writeoff" } | null>(null);
  const total = items.reduce((s, i) => s + i.remaining, 0);
  return (
    <Card>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold text-gray-900">Still looking for</h2>
        <span className="text-xs font-medium text-amber-700">{pieces(total)}</span>
      </div>
      <p className="mb-2 mt-0.5 text-xs text-gray-500">Missing in a recount. They are still counted in your stock — mark each one found when you spot it.</p>
      <div className="divide-y divide-gray-100">
        {items.map((i) => (
          <div key={i.line_id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-gray-900">{i.product_title}</p>
              <p className="text-xs text-gray-500">
                {labelOf(i.size, i.color)} · {pieces(i.remaining)} · missing since {formatDate(i.since)} ({ago(i.since)})
              </p>
              {i.available < i.remaining && (
                <p className="mt-0.5 text-xs text-amber-700">
                  The system only has {i.available} of this left — the rest was sold or taken out since. Mark it found to clear it.
                </p>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => setActing({ item: i, mode: "found" })}>
                Found it
              </Button>
              <Button onClick={() => setActing({ item: i, mode: "writeoff" })} disabled={i.available < i.remaining}>
                Give up…
              </Button>
            </div>
          </div>
        ))}
      </div>
      {acting && (
        <LookingModal
          item={acting.item}
          mode={acting.mode}
          onClose={() => setActing(null)}
          onDone={() => {
            setActing(null);
            onChanged();
          }}
        />
      )}
    </Card>
  );
}

function LookingModal({ item, mode, onClose, onDone }: { item: Missing; mode: "found" | "writeoff"; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const { runWithApproval } = useAdminApproval();
  const [qty, setQty] = useState(String(item.remaining));
  const [reason, setReason] = useState<"Lost" | "Stolen" | "Other">("Lost");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = Math.min(item.remaining, Math.max(1, parseInt(qty, 10) || 1));

  async function go() {
    setBusy(true);
    setError(null);
    try {
      if (mode === "found") {
        await runWithApproval((approval) => api.post(`/stock-recounts/lines/${item.line_id}/found`, { quantity: n }, { approval }));
        toast.success(n === 1 ? "Found — it's off your list." : `Found ${n} — off your list.`);
      } else {
        await runWithApproval((approval) => api.post(`/stock-recounts/lines/${item.line_id}/write-off`, { reason, quantity: n }, { approval }));
        toast.success(`${pieces(n)} written off as ${reason}.`);
      }
      onDone();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  }

  return (
    <Modal
      size="sm"
      title={mode === "found" ? "Found it" : "Give up looking"}
      subtitle={`${item.product_title} · ${labelOf(item.size, item.color)}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={mode === "found" ? "primary" : "danger"} onClick={go} disabled={busy}>
            {busy ? "Saving…" : mode === "found" ? "It's back" : `Write off ${pieces(n)}`}
          </Button>
        </>
      }
    >
      {item.remaining > 1 && (
        <div className="mb-4">
          <p className="mb-1.5 text-sm text-gray-700">{mode === "found" ? "How many did you find?" : "How many are you giving up on?"}</p>
          <input
            inputMode="numeric"
            aria-label="How many"
            value={qty}
            onChange={(e) => setQty(e.target.value.replace(/\D/g, "").slice(0, 4))}
            className="w-24 rounded-lg border border-gray-300 px-3 py-2 text-center tabular-nums focus:border-gray-900 focus:outline-none"
          />
          <span className="ml-2 text-xs text-gray-500">of {item.remaining}</span>
        </div>
      )}
      {mode === "found" ? (
        <p className="text-sm text-gray-600">Nothing changes in the stock — it was never taken out. It just comes off the list.</p>
      ) : (
        <>
          <p className="mb-1.5 text-sm text-gray-700">What happened to it?</p>
          <div className="flex gap-1.5">
            {(["Lost", "Stolen", "Other"] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setReason(r)}
                className={`rounded-lg border px-3 py-1.5 text-sm font-medium transition ${reason === r ? "border-black bg-black text-white" : "border-gray-300 text-gray-700 hover:border-gray-400"}`}
              >
                {r}
              </button>
            ))}
          </div>
          <p className="mt-3 text-xs text-gray-500">The piece leaves your stock (the oldest of that size and colour) and the reason goes in the history.</p>
        </>
      )}
      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
    </Modal>
  );
}

// A piece that was written off turned up after all: it goes back into the stock.
function PutBackModal({ line, title, onClose, onDone }: { line: Line; title: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const { runWithApproval } = useAdminApproval();
  const [qty, setQty] = useState(String(line.written_off));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = Math.min(line.written_off, Math.max(1, parseInt(qty, 10) || 1));

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await runWithApproval((approval) => api.post(`/stock-recounts/lines/${line.id}/put-back`, { quantity: n }, { approval }));
      toast.success(`${pieces(n)} back in your stock.`);
      onDone();
    } catch (err) {
      setError(errText(err));
      setBusy(false);
    }
  }

  return (
    <Modal
      size="sm"
      title="Put back in stock"
      subtitle={`${title} · ${labelOf(line.size, line.color)}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={go} disabled={busy}>
            {busy ? "Saving…" : `Put back ${pieces(n)}`}
          </Button>
        </>
      }
    >
      {line.written_off > 1 && (
        <div className="mb-4">
          <p className="mb-1.5 text-sm text-gray-700">How many turned up?</p>
          <input
            inputMode="numeric"
            aria-label="How many"
            value={qty}
            onChange={(e) => setQty(e.target.value.replace(/\D/g, "").slice(0, 4))}
            className="w-24 rounded-lg border border-gray-300 px-3 py-2 text-center tabular-nums focus:border-gray-900 focus:outline-none"
          />
          <span className="ml-2 text-xs text-gray-500">of {line.written_off} written off</span>
        </div>
      )}
      <p className="text-sm text-gray-600">The same pieces the recount took out go back on sale, and the history says they were found.</p>
      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
    </Modal>
  );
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

function History({ rows, onChanged }: { rows: HistoryRow[]; onChanged: () => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const [detail, setDetail] = useState<Recount | null>(null);
  const [putBack, setPutBack] = useState<Line | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    setDetail(null);
    if (open === null) return;
    api.get<Recount>(`/stock-recounts/${open}`).then(setDetail).catch(() => setDetail(null));
  }, [open, version]);

  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Past recounts</h2>
      {rows.length === 0 ? (
        <EmptyState bare icon={ClipboardCheck} title="Nothing yet" subtitle="Each week's recount will be listed here." />
      ) : (
        <div className="divide-y divide-gray-100">
          {rows.map((r) => (
            <div key={r.id}>
              <button
                type="button"
                onClick={() => setOpen(open === r.id ? null : r.id)}
                className="-mx-2 flex w-full flex-wrap items-center gap-x-3 gap-y-0.5 rounded px-2 py-2.5 text-left transition hover:bg-gray-50"
              >
                <span className="w-16 shrink-0 text-xs text-gray-500">{formatDate(r.week_start)}</span>
                <span className="min-w-0 flex-1 basis-40 truncate text-sm text-gray-900">{r.product_title}</span>
                <span className="ml-16 shrink-0 text-xs sm:ml-0">{historyResult(r)}</span>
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
                      {detail.note && <p className="mb-1">{detail.note}.</p>}
                      <ul className="space-y-0.5">
                        {detail.lines.map((l) => (
                          <li key={keyOf(l.size, l.color)}>
                            {labelOf(l.size, l.color)}: {l.counted} counted of {l.expected}
                            {l.difference !== 0 || l.known_missing > 0 ? ` — ${decision(l)}` : ""}
                            {l.written_off > 0 && (
                              <button type="button" onClick={() => setPutBack(l)} className="ml-2 text-gray-500 underline hover:text-gray-800">
                                It turned up — put back
                              </button>
                            )}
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
      {putBack && detail && (
        <PutBackModal
          line={putBack}
          title={detail.product.product_title}
          onClose={() => setPutBack(null)}
          onDone={() => {
            setPutBack(null);
            setVersion((v) => v + 1);
            onChanged();
          }}
        />
      )}
    </Card>
  );
}

function historyResult(r: HistoryRow) {
  const diff = [r.short ? `${r.short} short` : "", r.extra ? `${r.extra} extra` : ""].filter(Boolean).join(" · ");
  if (r.status === "matched") return <span className="text-emerald-600">Matched · {r.counted}</span>;
  if (r.status === "needs_review") return <span className="text-amber-700">{diff} — to decide</span>;
  if (r.status === "looking") return <span className="text-amber-700">{diff} · looking for {r.looking}</span>;
  if (r.status === "resolved") {
    const outcome = [r.found ? `${r.found} found` : "", r.written_off ? `${r.written_off} written off` : ""].filter(Boolean).join(" · ");
    return <span className="text-gray-600">{[diff, outcome || "noted"].filter(Boolean).join(" · ")}</span>;
  }
  if (r.status === "skipped") return <span className="text-gray-500">Skipped</span>;
  if (r.status === "missed") return <span className="text-gray-500">Not done</span>;
  return <span className="text-gray-500">To count</span>;
}
