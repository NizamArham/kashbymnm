import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, Eye, EyeOff, ShieldCheck } from "lucide-react";
import { Link } from "react-router-dom";
import { api, ApiRequestError } from "../lib/api";
import { formatDate } from "../lib/dates";
import { todayInShop, cur, shopName } from "../lib/shop";
import { downloadTabularReport, todayLongDate } from "../lib/reportPdf";
import { Button, Card, DateRangePicker, Dropdown, EmptyState, ErrorText, PageHeader } from "../components/ui";
import { PageLoader } from "../components/Loader";
import ProductsViewToggle from "../components/ProductsViewToggle";

interface Shrinkage {
  period: { from: string | null; to: string | null };
  totals: { pieces: number; value: number; undated: number };
  by_reason: { reason: string; pieces: number; value: number }[];
  by_product: { product_id: number; title: string; pieces: number; value: number; reasons: Record<string, number> }[];
  by_category: { category: string; pieces: number; value: number }[];
  by_month: { month: string; pieces: number; value: number }[];
  looking: { pieces: number; value: number; items: { product_title: string; size: string; color: string; remaining: number; since: string; value: number }[] };
  coverage: { recounts_done: number; matched: number; with_difference: number; not_done: number; products_counted_ever: number; products_in_stock: number };
  units_total: number;
  units: { id: number; sku: string; removed_at: string | null; product_title: string; size: string; color: string; reason: string; note: string | null; value: number; from_recount: boolean }[];
}

const rs = (n: number) => `${cur()}${Math.round(n).toLocaleString()}`;
const pieces = (n: number) => `${n} piece${n === 1 ? "" : "s"}`;
const labelOf = (size: string, color: string) => [color, size].filter(Boolean).join(" · ") || "—";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
const REASON_WORDS: Record<string, string> = { Stolen: "stolen", Lost: "lost", Damaged: "damaged", Other: "other", Gifted: "gifted", "Staff Use": "staff use" };

type Preset = "month" | "last_month" | "three_months" | "year" | "all";
const PRESETS: { value: Preset; label: string }[] = [
  { value: "month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "three_months", label: "Last 3 months" },
  { value: "year", label: "This year" },
  { value: "all", label: "All time" },
];

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
function presetRange(p: Preset): { from: string | null; to: string | null } {
  const today = todayInShop();
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (p === "all") return { from: null, to: null };
  if (p === "month") return { from: `${y}-${pad(m)}-01`, to: today };
  if (p === "last_month") {
    const py = m === 1 ? y - 1 : y;
    const pm = m === 1 ? 12 : m - 1;
    return { from: `${py}-${pad(pm)}-01`, to: `${py}-${pad(pm)}-${pad(lastDay(py, pm))}` };
  }
  if (p === "three_months") {
    const back = m - 2;
    const sy = back >= 1 ? y : y - 1;
    const sm = back >= 1 ? back : back + 12;
    return { from: `${sy}-${pad(sm)}-01`, to: today };
  }
  return { from: `${y}-01-01`, to: today };
}
const periodText = (from: string | null, to: string | null) => (!from && !to ? "All time" : `${formatDate(from)} – ${formatDate(to)}`);

// Shrinkage: what left the shelf without a sale — stolen, lost, damaged, given away, staff use — over a period, with the pieces still
// being looked for and how much of the stock has been counted on the shelf. Costs stay hidden until asked for.
export default function StockShrinkagePage() {
  const [preset, setPreset] = useState<Preset>("month");
  const [custom, setCustom] = useState<{ start: string | null; end: string | null }>({ start: null, end: null });
  const [data, setData] = useState<Shrinkage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCost, setShowCost] = useState(false);

  const range = useMemo(() => (custom.start || custom.end ? { from: custom.start, to: custom.end } : presetRange(preset)), [preset, custom]);

  const load = useCallback(async () => {
    try {
      const qs = [range.from ? `from=${range.from}` : "", range.to ? `to=${range.to}` : ""].filter(Boolean).join("&");
      setData(await api.get<Shrinkage>(`/shrinkage${qs ? `?${qs}` : ""}`));
      setError(null);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't load the report");
    }
  }, [range]);
  useEffect(() => {
    load();
  }, [load]);

  const label = periodText(range.from, range.to);

  function downloadPdf() {
    if (!data) return;
    downloadTabularReport({
      headerLabel: `${shopName()} — Shrinkage Report`,
      headerFields: [
        { label: "Report", value: "Stock taken out without a sale" },
        { label: "Period", value: label },
        { label: "Generated", value: todayLongDate() },
      ],
      rangeLabel: label,
      columns: [
        { label: "Date", width: 70 },
        { label: "Product", width: 190 },
        { label: "Colour · size", width: 110 },
        { label: "Reason", width: 70 },
        { label: "At cost", width: 75, align: "right" },
      ],
      rows: data.units.map((u) => ({
        cells: [u.removed_at ? formatDate(u.removed_at) : "No date", u.product_title, labelOf(u.size, u.color), u.reason, rs(u.value)],
        detail: u.note ? `${u.sku} — ${u.note}` : u.sku,
      })),
      summaryLines: [
        ...data.by_reason.map((r) => ({ text: `${r.reason}: ${pieces(r.pieces)} — ${rs(r.value)}` })),
        ...(data.units_total > data.units.length ? [{ text: `Showing the latest ${data.units.length} of ${data.units_total} pieces.` }] : []),
        ...(data.looking.pieces > 0 ? [{ text: `Still being looked for (not counted above): ${pieces(data.looking.pieces)} — ${rs(data.looking.value)} at cost`, bold: false }] : []),
        ...(data.totals.undated > 0 ? [{ text: `${pieces(data.totals.undated)} taken out before dates were kept.` }] : []),
      ],
      totalSummary: { label: "Total taken out", amount: rs(data.totals.value), note: `${pieces(data.totals.pieces)} at what they cost` },
      filename: `shrinkage-${range.from ?? "all"}${range.to ? `-to-${range.to}` : ""}`,
      orientation: "portrait",
    });
  }

  return (
    <div>
      <PageHeader title="Inventory" compact />
      <div className="mb-5">
        <ProductsViewToggle current="shrinkage" />
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="w-44">
          <Dropdown
            value={custom.start || custom.end ? "" : preset}
            placeholder="Custom range"
            onChange={(v) => {
              setCustom({ start: null, end: null });
              setPreset(v as Preset);
            }}
            options={PRESETS}
          />
        </div>
        <DateRangePicker startDate={custom.start} endDate={custom.end} onChange={(start, end) => setCustom({ start, end })} idle={label} />
        <div className="ml-auto flex items-center gap-2">
          <Button onClick={() => setShowCost((v) => !v)} className="inline-flex items-center gap-1.5">
            {showCost ? <EyeOff size={14} /> : <Eye size={14} />}
            {showCost ? "Hide cost" : "Show cost"}
          </Button>
          <Button onClick={downloadPdf} disabled={!data} className="inline-flex items-center gap-1.5">
            <Download size={14} />
            PDF
          </Button>
        </div>
      </div>

      {error && <ErrorText>{error}</ErrorText>}
      {!data ? (
        <PageLoader />
      ) : (
        <div className="max-w-5xl space-y-5">
          <Summary data={data} showCost={showCost} label={label} />

          {data.totals.pieces === 0 ? (
            <EmptyState
              icon={ShieldCheck}
              title="Nothing left the shelf without a sale"
              subtitle={`No pieces were stolen, lost, damaged or given away in this period (${label}).`}
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                <ByReason data={data} showCost={showCost} />
                <Months data={data} showCost={showCost} />
              </div>
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                <ByProduct data={data} showCost={showCost} />
                <ByCategory data={data} showCost={showCost} />
              </div>
              <EveryPiece data={data} showCost={showCost} />
            </>
          )}
          {data.totals.pieces === 0 && <Months data={data} showCost={showCost} />}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------------------

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "amber" }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="mt-0.5 text-2xl font-medium tabular-nums text-gray-900">{value}</p>
      {sub && <p className={`mt-0.5 text-xs ${tone === "amber" ? "text-amber-700" : "text-gray-500"}`}>{sub}</p>}
    </div>
  );
}

function Summary({ data, showCost, label }: { data: Shrinkage; showCost: boolean; label: string }) {
  const c = data.coverage;
  return (
    <Card>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-3">
        <Stat
          label={`Taken out without a sale · ${label}`}
          value={pieces(data.totals.pieces)}
          sub={showCost ? `${rs(data.totals.value)} at cost${data.totals.undated > 0 ? ` · ${data.totals.undated} with no date` : ""}` : data.totals.undated > 0 ? `${data.totals.undated} with no date` : undefined}
        />
        <div>
          <Stat
            label="Still looking for"
            value={pieces(data.looking.pieces)}
            sub={data.looking.pieces > 0 ? (showCost ? `${rs(data.looking.value)} at cost · not counted as lost yet` : "not counted as lost yet") : "nothing missing"}
            tone={data.looking.pieces > 0 ? "amber" : undefined}
          />
          {data.looking.pieces > 0 && (
            <Link to="/inventory/recount" className="mt-1 inline-block text-xs text-gray-500 underline hover:text-gray-800">
              See the list
            </Link>
          )}
        </div>
        <Stat
          label="Counted on the shelf"
          value={`${c.products_counted_ever} of ${c.products_in_stock}`}
          sub={`products ever recounted${c.recounts_done > 0 ? ` · ${c.recounts_done} recount${c.recounts_done === 1 ? "" : "s"} in this period, ${c.matched} matched` : ""}`}
        />
      </div>
    </Card>
  );
}

function Bar({ value, max }: { value: number; max: number }) {
  return (
    <div className="h-1.5 w-full rounded-full bg-gray-100">
      <div className="h-1.5 rounded-full bg-gray-900" style={{ width: `${max > 0 ? Math.max(4, (value / max) * 100) : 0}%` }} />
    </div>
  );
}

function ByReason({ data, showCost }: { data: Shrinkage; showCost: boolean }) {
  const max = Math.max(...data.by_reason.map((r) => r.pieces), 1);
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Why they left</h2>
      <div className="space-y-3">
        {data.by_reason.map((r) => (
          <div key={r.reason}>
            <div className="mb-1 flex items-baseline justify-between text-sm">
              <span className="text-gray-900">{r.reason}</span>
              <span className="tabular-nums text-gray-600">
                {pieces(r.pieces)}
                {showCost && <span className="ml-3 text-gray-900">{rs(r.value)}</span>}
              </span>
            </div>
            <Bar value={r.pieces} max={max} />
          </div>
        ))}
      </div>
    </Card>
  );
}

function Months({ data, showCost }: { data: Shrinkage; showCost: boolean }) {
  const max = Math.max(...data.by_month.map((m) => m.pieces), 1);
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Last 6 months</h2>
      <div className="space-y-2.5">
        {data.by_month.map((m) => (
          <div key={m.month} className="flex items-center gap-3 text-sm">
            <span className="w-14 shrink-0 text-xs text-gray-500">{monthLabel(m.month)}</span>
            <div className="min-w-0 flex-1">{m.pieces > 0 ? <Bar value={m.pieces} max={max} /> : <div className="h-1.5 w-full rounded-full bg-gray-50" />}</div>
            <span className={`shrink-0 whitespace-nowrap text-right tabular-nums text-gray-600 ${showCost ? "w-44" : "w-24"}`}>
              {m.pieces > 0 ? pieces(m.pieces) : "—"}
              {showCost && m.pieces > 0 && <span className="ml-2 text-gray-900">{rs(m.value)}</span>}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

function ByProduct({ data, showCost }: { data: Shrinkage; showCost: boolean }) {
  const rows = data.by_product.slice(0, 10);
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Products</h2>
      <div className="divide-y divide-gray-100">
        {rows.map((p) => (
          <div key={p.product_id} className="flex items-baseline justify-between gap-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm text-gray-900">{p.title}</p>
              <p className="text-xs text-gray-500">
                {Object.entries(p.reasons)
                  .map(([r, n]) => `${n} ${REASON_WORDS[r] ?? r.toLowerCase()}`)
                  .join(" · ")}
              </p>
            </div>
            <span className="shrink-0 text-sm tabular-nums text-gray-600">
              {pieces(p.pieces)}
              {showCost && <span className="ml-3 text-gray-900">{rs(p.value)}</span>}
            </span>
          </div>
        ))}
      </div>
      {data.by_product.length > rows.length && <p className="mt-2 text-xs text-gray-500">And {data.by_product.length - rows.length} more products.</p>}
    </Card>
  );
}

function ByCategory({ data, showCost }: { data: Shrinkage; showCost: boolean }) {
  const rows = data.by_category.slice(0, 8);
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Categories</h2>
      <div className="divide-y divide-gray-100">
        {rows.map((c) => (
          <div key={c.category} className="flex items-baseline justify-between gap-3 py-2">
            <p className="min-w-0 truncate text-sm text-gray-900">{c.category}</p>
            <span className="shrink-0 text-sm tabular-nums text-gray-600">
              {pieces(c.pieces)}
              {showCost && <span className="ml-3 text-gray-900">{rs(c.value)}</span>}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}

function EveryPiece({ data, showCost }: { data: Shrinkage; showCost: boolean }) {
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-900">Every piece</h2>
      <div className="divide-y divide-gray-100">
        {data.units.map((u) => (
          <div key={u.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2.5">
            <span className="w-16 shrink-0 text-xs text-gray-500">{u.removed_at ? formatDate(u.removed_at) : "No date"}</span>
            <span className="min-w-0 flex-1 basis-48">
              <span className="block truncate text-sm text-gray-900">{u.product_title}</span>
              <span className="block text-xs text-gray-500">
                {labelOf(u.size, u.color)} · {u.sku}
                {u.note ? ` · ${u.note}` : ""}
              </span>
            </span>
            <span className="shrink-0 text-xs">
              <span className="text-gray-900">{u.reason}</span>
              {u.from_recount && <span className="ml-1.5 text-gray-400">· recount</span>}
              {showCost && <span className="ml-3 tabular-nums text-gray-900">{rs(u.value)}</span>}
            </span>
          </div>
        ))}
      </div>
      {data.units_total > data.units.length && <p className="mt-2 text-xs text-gray-500">Showing the latest {data.units.length} of {data.units_total}. Narrow the period to see the rest.</p>}
    </Card>
  );
}
