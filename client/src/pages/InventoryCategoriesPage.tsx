import { Fragment, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Loader2,
  Package,
  RefreshCw,
  Search,
  X,
  MoreVertical,
  Download,
  FileText,
  AlertTriangle,
  Receipt,
  BarChart3,
  Eye,
  EyeOff,
  Info,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { api, ApiRequestError } from "../lib/api";
import { InventoryUnit } from "../lib/types";
import { useAuth } from "../context/AuthContext";
import ProductSalesModal from "../components/ProductSalesModal";
import ProductAnalyticsModal from "../components/ProductAnalyticsModal";
import ProductDetailsModal from "../components/ProductDetailsModal";
import { openProductInInventory } from "../lib/productView";
import ProductViewTabs, { PRODUCT_POPUP, type ProductView } from "../components/ProductViewTabs";
import ProductsViewToggle from "../components/ProductsViewToggle";
import {
  buildCategoryTree,
  buildGenderCategoryTree,
  splitCategoryWithGender,
  CategoryTreeNode,
  ProductGender,
} from "../lib/categoryTree";
import { groupByProduct, summarizeProductVariants } from "../lib/sizeSort";
import { createProductSearchIndex, searchProductUnits } from "../lib/productSearch";
import { GenderNavTabs, GenderNavPanel, GenderNavItem } from "../components/GenderNav";
import { Button, Card, Input, ErrorText, EmptyState, Modal, Table, Th, Td, Badge, inventoryStatusTone, RowCard, RowCardStats, RowCardStat, ActionMenu, PageHeader } from "../components/ui";
import { downloadTabularReport, buildReportFilename, todayLongDate, type ReportCellStyle, type ReportRow } from "../lib/reportPdf";
import { useKeyboardShortcut } from "../lib/useKeyboardShortcut";
import { readMemory, useRemembered, useRememberedScroll, writeMemory } from "../lib/viewMemory";
import { FilterBreadcrumb } from "../components/FilterBreadcrumb";

interface SelectedFilter {
  gender?: ProductGender;
  category?: string;
  subCategory?: string;
  brand?: string; // NEW: brand filter
}

type SortKey = "product" | "subCategory" | "brand" | "qty" | "price";
type SortDir = "asc" | "desc";

const summarizeVariants = summarizeProductVariants<InventoryUnit>;
const ALL = "__all__";

// The colour × size grid of a product's stock, with row/column totals — one calculation for both the PDF and the preview next to it.
function buildStockMatrix(rows: { size: string; color: string; qty: number }[]) {
  const sizes = Array.from(new Set(rows.map((r) => r.size))).sort((a, b) => {
    const [aw, ai] = a.split("/").map((n) => parseInt(n, 10));
    const [bw, bi] = b.split("/").map((n) => parseInt(n, 10));
    if (!isNaN(aw) && !isNaN(bw) && aw !== bw) return aw - bw;
    if (!isNaN(ai) && !isNaN(bi) && ai !== bi) return ai - bi;
    return a.localeCompare(b);
  });

  const colors = Array.from(new Set(rows.map((r) => r.color))).sort((a, b) =>
    a.localeCompare(b)
  );

  const grid: Record<string, Record<string, number>> = {};
  for (const c of colors) {
    grid[c] = {};
    for (const s of sizes) grid[c][s] = 0;
  }
  for (const r of rows) {
    grid[r.color][r.size] = (grid[r.color][r.size] ?? 0) + r.qty;
  }

  const sizeTotals: Record<string, number> = {};
  for (const s of sizes) {
    sizeTotals[s] = colors.reduce((sum, c) => sum + grid[c][s], 0);
  }
  const grandTotal = Object.values(sizeTotals).reduce((a, b) => a + b, 0);
  return { sizes, colors, grid, sizeTotals, grandTotal };
}

// ---------------------------------------------------------------------------
// Product download modal — matrix report (Color × Size)
// ---------------------------------------------------------------------------
function ProductDownloadModal({
  title,
  rows,
  onClose,
  tabs,
}: {
  title: string;
  rows: { size: string; color: string; qty: number; sku: string; barcode: string; supplier: string; status: string }[];
  onClose: () => void;
  tabs?: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const matrix = useMemo(() => buildStockMatrix(rows), [rows]);

  function handleDownloadA4() {
    try {
      const { sizes, colors, grid, sizeTotals, grandTotal } = buildStockMatrix(rows);

      // An empty cell reads as a light "-" rather than a 0, so the pieces
      // that actually exist stand out in the grid.
      const dimDash: ReportCellStyle = { color: 185 };
      const qtyCell = (n: number) => (n === 0 ? "-" : String(n));
      const withDashStyles = (cells: string[], base?: ReportCellStyle): ReportRow["styles"] =>
        cells.map((t) => (t === "-" ? { ...base, ...dimDash } : base));

      const pdfRows: ReportRow[] = colors.map((c) => {
        const rowTotal = sizes.reduce((sum, s) => sum + grid[c][s], 0);
        const cells = [c, ...sizes.map((s) => qtyCell(grid[c][s])), qtyCell(rowTotal)];
        return { cells, styles: withDashStyles(cells) };
      });

      const totalCells = ["TOTAL", ...sizes.map((s) => qtyCell(sizeTotals[s])), qtyCell(grandTotal)];
      pdfRows.push({ cells: totalCells, styles: withDashStyles(totalCells, { bold: true }) });

      const longestColor = Math.max(...colors.map((c) => c.length), 6);
      const colorColWidth = Math.min(180, Math.max(80, longestColor * 6));

      downloadTabularReport({
        headerLabel: "M&M Clothing — Stock Breakdown",
        headerFields: [
          { label: "Product", value: title },
          { label: "Generated", value: todayLongDate() },
        ],
        rangeLabel: title,
        orientation: "landscape",
        // A size like "28/29 SLIM" stacks onto two lines in its header; if
        // there are more sizes than fit across one page the table carries
        // on in further parts, repeating Color and TOTAL on each.
        columns: [
          { label: "Color", width: colorColWidth },
          ...sizes.map((s) => ({ label: s.replace(" ", "\n"), width: 52, align: "center" as const })),
          { label: "TOTAL", width: 52, align: "center" as const },
        ],
        pinEndColumns: 1,
        fillWidth: true,
        splitNote: "TOTAL is the whole row, across all sizes",
        rows: pdfRows,
        totalSummary: {
          label: "Grand total",
          amount: String(grandTotal),
          note: `${colors.length} color${colors.length !== 1 ? "s" : ""} · ${sizes.length} size${sizes.length !== 1 ? "s" : ""}`,
        },
        filename: buildReportFilename("Stock", title.replace(/[^\w]+/g, "-")),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate report");
    }
  }

  return (
    <Modal size={PRODUCT_POPUP.size} height={PRODUCT_POPUP.height} tabs={tabs} onClose={onClose} title="Download report" subtitle={title} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="space-y-5">
        <button
          onClick={handleDownloadA4}
          className="w-full max-w-sm flex items-center gap-3 px-4 py-3 border border-gray-200 rounded-xl hover:border-black hover:shadow-sm transition text-left"
        >
          <div className="w-9 h-9 bg-gray-100 rounded-lg flex items-center justify-center flex-shrink-0">
            <FileText size={16} className="text-gray-700" />
          </div>
          <div>
            <p className="text-sm font-medium text-gray-900">Stock Breakdown (PDF)</p>
            <p className="text-xs text-gray-500">Color × Size matrix with totals</p>
          </div>
        </button>

        {error && (
          <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            <AlertTriangle size={12} className="text-amber-600 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-amber-800">{error}</p>
          </div>
        )}

        {/* What the PDF will contain, so the numbers can be checked before downloading */}
        <div>
          <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-gray-500">In the report</p>
          {matrix.colors.length === 0 ? (
            <p className="text-sm text-gray-500">No stock to report.</p>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Color</Th>
                  {matrix.sizes.map((sz) => (
                    <Th key={sz} className="text-center whitespace-nowrap">
                      {sz}
                    </Th>
                  ))}
                  <Th className="text-center">Total</Th>
                </tr>
              </thead>
              <tbody>
                {matrix.colors.map((c) => (
                  <tr key={c}>
                    <Td className="whitespace-nowrap font-medium">{c}</Td>
                    {matrix.sizes.map((sz) => (
                      <Td key={sz} className={`text-center tabular-nums ${matrix.grid[c][sz] === 0 ? "text-gray-300" : ""}`}>
                        {matrix.grid[c][sz] === 0 ? "-" : matrix.grid[c][sz]}
                      </Td>
                    ))}
                    <Td className="text-center tabular-nums font-medium">{matrix.sizes.reduce((sum, sz) => sum + matrix.grid[c][sz], 0)}</Td>
                  </tr>
                ))}
                <tr className="bg-gray-50">
                  <Td className="font-medium">Total</Td>
                  {matrix.sizes.map((sz) => (
                    <Td key={sz} className="text-center tabular-nums font-medium">
                      {matrix.sizeTotals[sz]}
                    </Td>
                  ))}
                  <Td className="text-center tabular-nums font-medium">{matrix.grandTotal}</Td>
                </tr>
              </tbody>
            </Table>
          )}
        </div>
      </div>
    </Modal>
  );
}

const rupees = (n: number) => `Rs. ${Math.round(n).toLocaleString()}`;

function StockStat({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: "good" | "bad" }) {
  const color = tone === "good" ? "text-emerald-600" : tone === "bad" ? "text-red-600" : "text-gray-900";
  return (
    <div className="min-w-0">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className={`mt-0.5 text-lg font-medium tabular-nums ${color}`}>{value}</dd>
      {note && <p className="text-xs text-gray-500">{note}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sortable header cell
// ---------------------------------------------------------------------------
function SortHeader({
  label,
  sortKey,
  currentKey,
  currentDir,
  onSort,
  className,
  align,
}: {
  label: string;
  sortKey: SortKey;
  currentKey: SortKey;
  currentDir: SortDir;
  onSort: (key: SortKey) => void;
  className?: string;
  align?: "left" | "right";
}) {
  const isActive = currentKey === sortKey;
  return (
    <Th className={className}>
      <button
        onClick={() => onSort(sortKey)}
        // A right-aligned header keeps its label flush with the figures below it: the sort arrow goes before the label, and only
        // shows on the column being sorted (an invisible arrow would still take up room and push the label off the edge).
        className={`inline-flex items-center gap-1 hover:text-gray-900 transition ${
          isActive ? "text-gray-900" : ""
        } ${align === "right" ? "flex-row-reverse justify-start w-full" : ""}`}
      >
        <span>{label}</span>
        {isActive ? currentDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} /> : null}
      </button>
    </Th>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export default function InventoryCategoriesPage() {
  const [units, setUnits] = useState<InventoryUnit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeGender, setActiveGender] = useState<ProductGender | null>(null);
  const [selectedFilter, setSelectedFilter] = useState<SelectedFilter>({});
  // Where the list was left — filters and search (kept in the address and remembered below), the open product, the
  // scroll — is remembered for this tab (lib/viewMemory.ts), so another page and back finds it as it was.
  const [expandedProductId, setExpandedProductId] = useRemembered<number | null>("inventory.expanded", null);
  const leftQuery = useRef(readMemory<string>("inventory.qs") ?? "");
  // Set only when a product is picked from the search dropdown — floats
  // that one row to the top of the (still normally sorted) table so
  // it's visible without scrolling, without changing anyone else's
  // position. Cleared by any further manual sort/filter/row action, so
  // it never lingers and silently reorders the table later.
  const [pinnedProductId, setPinnedProductId] = useState<number | null>(null);
  const [hoveredNav, setHoveredNav] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copiedPos, setCopiedPos] = useState<{ x: number; y: number } | null>(null);

  // NEW: sorting
  const [sortKey, setSortKey] = useState<SortKey>("product");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  // ---- Per-row menu + download modal ----
  const [openMenuId, setOpenMenuId] = useState<number | null>(null);
  const [downloadTarget, setDownloadTarget] = useState<{ productId: number; title: string; rows: any[] } | null>(null);
  // Admin only: the product whose sold-invoices list is open.
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [salesFor, setSalesFor] = useState<{ id: number; title: string } | null>(null);
  const [analyticsFor, setAnalyticsFor] = useState<{ id: number; title: string } | null>(null);
  const [detailsFor, setDetailsFor] = useState<{ id: number; title: string } | null>(null);
  const navigate = useNavigate();
  // The money figures stay out of sight until asked for (anyone glancing at the screen shouldn't see them); not remembered between visits.
  const [showStockValue, setShowStockValue] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const searchBoxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const searchOpen = searchFocused && query.trim().length > 0;

  // "/" jumps straight into the search box — same convention as the POS
  // product search.
  useKeyboardShortcut("/", () => inputRef.current?.focus());

  // ---- Debounce query (150ms) ----
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(t);
  }, [query]);

  // ---- Restore filters from URL on mount ----
  useEffect(() => {
    // The address carries the filters; coming back to /inventory plain (from the sidebar) uses what was left.
    const p = new URLSearchParams(window.location.search || leftQuery.current);
    const g = p.get("g") as ProductGender | null;
    const c = p.get("c");
    const s = p.get("s");
    const b = p.get("b");
    const q = p.get("q");
    const sk = p.get("sk") as SortKey | null;
    const sd = p.get("sd") as SortDir | null;

    if (g) {
      setActiveGender(g);
      setSelectedFilter({
        gender: g,
        category: c ?? undefined,
        subCategory: s ?? undefined,
        brand: b ?? undefined,
      });
    } else if (c || s || b) {
      setSelectedFilter({
        category: c ?? undefined,
        subCategory: s ?? undefined,
        brand: b ?? undefined,
      });
    }

    if (q) {
      setQuery(q);
      setDebouncedQuery(q);
      setAppliedQuery(q);
    }

    if (sk) setSortKey(sk);
    if (sd) setSortDir(sd);
  }, []);

  // ---- Sync filters → URL ----
  useEffect(() => {
    const p = new URLSearchParams();
    if (selectedFilter.gender) p.set("g", selectedFilter.gender);
    if (selectedFilter.category) p.set("c", selectedFilter.category);
    if (selectedFilter.subCategory) p.set("s", selectedFilter.subCategory);
    if (selectedFilter.brand) p.set("b", selectedFilter.brand);
    if (appliedQuery) p.set("q", appliedQuery);
    if (sortKey !== "product") p.set("sk", sortKey);
    if (sortDir !== "asc") p.set("sd", sortDir);
    const qs = p.toString();
    window.history.replaceState({}, "", qs ? `?${qs}` : window.location.pathname);
    writeMemory("inventory.qs", qs);
  }, [selectedFilter, appliedQuery, sortKey, sortDir]);
  useRememberedScroll("inventory", !loading);

  // ---- Click outside closes dropdown + row menu ----
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setSearchFocused(false);
      }
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const [available, damaged] = await Promise.all([
        api.get<InventoryUnit[]>(`/inventory?status=available`),
        api.get<InventoryUnit[]>(`/inventory?status=damaged`),
      ]);
      setUnits([...available, ...damaged]);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to load categories");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const flatTree = useMemo(() => buildCategoryTree(units), [units]);
  const genderGroups = useMemo(() => buildGenderCategoryTree(units), [units]);

  // ---- Brand list (sorted) ----
  const allBrands = useMemo(() => {
    const set = new Set<string>();
    for (const u of units) {
      if (u.brand) set.add(u.brand);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [units]);

  const searchIndex = useMemo(() => createProductSearchIndex(units), [units]);
  const searchMatches = useMemo(() => {
    if (!debouncedQuery.trim()) return [];
    return groupByProduct(searchProductUnits(searchIndex, debouncedQuery)).slice(0, 8);
  }, [searchIndex, debouncedQuery]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [searchMatches]);

  const genderNavItems: GenderNavItem[] = [
    { value: ALL, label: "All", count: units.length, categories: flatTree },
    ...genderGroups.map((g) => ({
      value: g.gender,
      label: g.label,
      count: g.count,
      categories: g.categories,
    })),
  ];
  const hoveredItem = genderNavItems.find((i) => i.value === hoveredNav && i.categories.length > 0);

  function selectGender(value: string) {
    const gender = value === ALL ? null : (value as ProductGender);
    setActiveGender(gender);
    setSelectedFilter(gender ? { gender } : {});
    setPinnedProductId(null);
  }

  function selectCategory(genderValue: string, category: string) {
    const gender = genderValue === ALL ? null : (genderValue as ProductGender);
    setActiveGender(gender);
    setSelectedFilter({ gender: gender ?? undefined, category });
    setHoveredNav(null);
    setPinnedProductId(null);
  }

  function selectSubCategory(genderValue: string, category: string, subCategory: string) {
    const gender = genderValue === ALL ? null : (genderValue as ProductGender);
    setActiveGender(gender);
    setSelectedFilter({ gender: gender ?? undefined, category, subCategory });
    setHoveredNav(null);
    setPinnedProductId(null);
  }

  function selectSearchResult(productId: number, sampleUnit: InventoryUnit) {
    const parts = splitCategoryWithGender(sampleUnit.category);
    setActiveGender(parts.gender);
    setSelectedFilter({
      gender: parts.gender,
      category: parts.category || undefined,
      subCategory: parts.subCategory || undefined,
    });
    setExpandedProductId(productId);
    setPinnedProductId(productId);
    setQuery("");
    setDebouncedQuery("");
    setAppliedQuery("");
    setSearchFocused(false);
  }

  function commitSearch() {
    setAppliedQuery(query.trim());
    setExpandedProductId(null);
    setPinnedProductId(null);
    setSearchFocused(false);
    inputRef.current?.blur();
  }

  function clearSearch() {
    setQuery("");
    setDebouncedQuery("");
    setAppliedQuery("");
    setSearchFocused(false);
  }

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
    setPinnedProductId(null);
  }

  // ---- Filtered units ----
  const filteredUnits = useMemo(() => {
    let base = units;

    // Search matches (title + brand + SKU + barcode, via productSearch helper)
    if (appliedQuery) {
      const matchedGroups = groupByProduct(searchProductUnits(searchIndex, appliedQuery));
      const matchedIds = new Set(matchedGroups.map((g) => g.product_id));
      base = units.filter((u) => u.product_id != null && matchedIds.has(u.product_id));
    }

    return base.filter((u) => {
      const parts = splitCategoryWithGender(u.category);
      if (selectedFilter.gender && parts.gender !== selectedFilter.gender) return false;
      if (selectedFilter.category && parts.category !== selectedFilter.category) return false;
      if (selectedFilter.subCategory && parts.subCategory !== selectedFilter.subCategory) return false;

      // Brand filter — case-insensitive substring match
      if (selectedFilter.brand) {
        const b = (u.brand ?? "").toLowerCase();
        if (!b.includes(selectedFilter.brand.toLowerCase())) return false;
      }

      return true;
    });
  }, [units, selectedFilter, appliedQuery, searchIndex]);

  // What the pieces currently shown add up to (follows the search and filters): sellable pieces at cost and at selling price.
  // Damaged pieces aren't sellable, so they're counted apart instead of inflating the stock value.
  const stockTotals = useMemo(() => {
    const products = new Set<number>();
    let pieces = 0;
    let cost = 0;
    let worth = 0;
    let damaged = 0;
    let damagedCost = 0;
    for (const u of filteredUnits) {
      if (u.status === "damaged") {
        damaged += 1;
        damagedCost += u.cost_price ?? 0;
      } else if (u.status === "available") {
        pieces += 1;
        products.add(u.product_id);
        cost += u.cost_price ?? 0;
        worth += u.selling_price ?? u.product_selling_price ?? 0;
      }
    }
    return { pieces, products: products.size, cost, worth, profit: worth - cost, damaged, damagedCost };
  }, [filteredUnits]);

  // ---- Grouped + sorted ----
  const groups = useMemo(() => {
    const g = groupByProduct(filteredUnits);

    const sorted = [...g].sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "product":
          cmp = a.product_title.localeCompare(b.product_title);
          break;
        case "subCategory": {
          const sa = splitCategoryWithGender(a.units[0]?.category).subCategory ?? "";
          const sb = splitCategoryWithGender(b.units[0]?.category).subCategory ?? "";
          cmp = sa.localeCompare(sb);
          break;
        }
        case "brand":
          cmp = (a.brand ?? "").localeCompare(b.brand ?? "");
          break;
        case "qty":
          cmp = a.units.length - b.units.length;
          break;
        case "price":
          cmp = (a.selling_price ?? 0) - (b.selling_price ?? 0);
          break;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });

    if (pinnedProductId != null) {
      const pinnedIndex = sorted.findIndex((grp) => grp.product_id === pinnedProductId);
      if (pinnedIndex > 0) {
        const [pinned] = sorted.splice(pinnedIndex, 1);
        sorted.unshift(pinned);
      }
    }

    return sorted;
  }, [filteredUnits, sortKey, sortDir, pinnedProductId]);

  const showSubCategoryColumn = !selectedFilter.subCategory;

  // ---- Copy helper ----
  async function copyValue(key: string, value: string, e: React.MouseEvent) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setCopiedPos({ x: e.clientX, y: e.clientY });
      setTimeout(() => {
        setCopiedKey(null);
        setCopiedPos(null);
      }, 1200);
    } catch {
      /* ignore */
    }
  }

  function firstBarcode(range: string): string {
    return range.split(/\s*[-–]\s*/)[0].trim();
  }
  function isBarcodeRange(range: string): boolean {
    return /[-–]/.test(range);
  }

  function buildDownloadRows(group: (typeof groups)[number]) {
    const variants = summarizeVariants(group.units);
    return variants.map((v) => ({
      size: v.size,
      color: v.color,
      qty: v.count,
      sku: v.skuSample,
      barcode: v.barcodeRange,
      supplier: v.batchSupplierCode ?? "—",
      status: v.status,
    }));
  }

  // The "⋮" menu's three views share one popup frame; the strip across its top moves between them without closing.
  function showProductView(view: ProductView, id: number, title: string) {
    setSalesFor(null);
    setAnalyticsFor(null);
    setDetailsFor(null);
    setDownloadTarget(null);
    if (view === "sales") setSalesFor({ id, title });
    else if (view === "analytics") setAnalyticsFor({ id, title });
    else if (view === "details") setDetailsFor({ id, title });
    else {
      const group = groups.find((g) => g.product_id === id);
      if (group) setDownloadTarget({ productId: id, title, rows: buildDownloadRows(group) });
    }
  }
  // Only an admin has more than one view (invoices and analytics are admin-only), so a cashier gets no strip.
  function productTabs(view: ProductView, id: number, title: string) {
    return isAdmin ? <ProductViewTabs current={view} onSelect={(v) => showProductView(v, id, title)} /> : undefined;
  }

  return (
    // The table header pins just under the pinned toolbar (see Th).
    <div className="lg:[--sticky-top:3.5rem]">
      {/* ================= Header: the title, then the pinned toolbar of tabs and search ================= */}
      <PageHeader title="Inventory" compact />
      <div
        className="lg:sticky lg:top-0 z-20 pb-3 mb-5 bg-gray-50/95 backdrop-blur-sm lg:border-b lg:border-gray-200 relative"
        onMouseLeave={() => setHoveredNav(null)}
      >
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          {isAdmin && (
            <div className="flex-shrink-0">
              <ProductsViewToggle current="stock" />
            </div>
          )}

          <div className="min-w-0 max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <GenderNavTabs
              items={genderNavItems}
              activeValue={activeGender ?? ALL}
              onHover={setHoveredNav}
              onSelectGender={selectGender}
            />
          </div>

          <div className="flex items-center gap-2 flex-1 min-w-[220px]">
            <div className="relative flex-1 min-w-0" ref={searchBoxRef}>
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Search size={14} className="text-gray-400" />
              </div>
              <Input
                ref={inputRef}
                className="pl-8 pr-7 py-2 text-sm"
                placeholder="Search product, brand, SKU, barcode…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (searchMatches.length === 0) return;
                    setHighlightedIndex((i) => Math.min(i + 1, searchMatches.length - 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setHighlightedIndex((i) => Math.max(i - 1, 0));
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (searchMatches.length > 0) {
                      const chosen = searchMatches[highlightedIndex];
                      selectSearchResult(chosen.product_id, chosen.units[0] as InventoryUnit);
                    } else {
                      commitSearch();
                    }
                  } else if (e.key === "Escape") {
                    setSearchFocused(false);
                    inputRef.current?.blur();
                  }
                }}
              />
              {query && (
                <button
                  onClick={clearSearch}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                >
                  <X size={14} />
                </button>
              )}

              {searchOpen && (
                <div className="absolute right-0 top-full mt-1.5 w-[28rem] max-w-[95vw] bg-white border border-gray-200 rounded-xl shadow-lg z-30 max-h-96 overflow-y-auto">
                  <div className="px-4 py-2 text-xs uppercase tracking-wide text-gray-500 border-b border-gray-100 bg-gray-50/60 flex items-center justify-between">
                    <span>
                      {searchMatches.length > 0
                        ? `${searchMatches.length} match${searchMatches.length === 1 ? "" : "es"}`
                        : `No matches for "${query}"`}
                    </span>
                    {searchMatches.length > 0 && (
                      <span className="normal-case tracking-normal text-gray-400">
                        ↑↓ · Enter to pick
                      </span>
                    )}
                  </div>

                  {searchMatches.map((group, idx) => {
                    const parts = splitCategoryWithGender(group.units[0]?.category);
                    const isHighlighted = idx === highlightedIndex;
                    return (
                      <button
                        key={group.product_id}
                        onMouseEnter={() => setHighlightedIndex(idx)}
                        onClick={() =>
                          selectSearchResult(group.product_id, group.units[0] as InventoryUnit)
                        }
                        className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors border-b border-gray-50 last:border-0 ${
                          isHighlighted ? "bg-gray-100" : "hover:bg-gray-50"
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="text-sm text-gray-900 truncate">{group.product_title}</p>
                          <p className="text-xs text-gray-500 truncate">
                            {[parts.category, parts.subCategory].filter(Boolean).join(" › ")}
                            {group.brand ? ` · ${group.brand}` : ""}
                          </p>
                        </div>
                        <span className="text-xs text-gray-500 flex-shrink-0 tabular-nums">
                          {group.units.length}
                        </span>
                      </button>
                    );
                  })}

                  {searchMatches.length > 0 && (
                    <button
                      onClick={commitSearch}
                      className="w-full px-4 py-2.5 text-xs text-gray-700 hover:bg-gray-100 text-left border-t border-gray-100 font-medium"
                    >
                      ↵ Show all {searchMatches.length} in table · "{query}"
                    </button>
                  )}
                </div>
              )}
            </div>

            <button
              onClick={load}
              disabled={loading}
              aria-label="Refresh"
              title="Refresh"
              className="p-2.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-xl transition-all"
            >
              <RefreshCw size={18} className={loading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>

        {hoveredItem && (
          <GenderNavPanel
            key={hoveredItem.value}
            item={hoveredItem}
            selectedGender={selectedFilter.gender ?? ALL}
            selectedCategory={selectedFilter.category}
            selectedSubCategory={selectedFilter.subCategory}
            onSelectCategory={selectCategory}
            onSelectSubCategory={selectSubCategory}
          />
        )}
      </div>

      {/* ---- Active filter chips ---- */}
      {(selectedFilter.brand || selectedFilter.category || selectedFilter.subCategory || appliedQuery) && (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          {selectedFilter.brand && (
            <button
              onClick={() => {
                setSelectedFilter((f) => ({ ...f, brand: undefined }));
                setPinnedProductId(null);
              }}
              className="inline-flex items-center gap-1.5 text-xs bg-gray-100 text-gray-900 hover:bg-gray-200 rounded-full pl-2.5 pr-1.5 py-1 transition"
            >
              Brand: {selectedFilter.brand}
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* ================= Body ================= */}
      {error && <ErrorText>{error}</ErrorText>}

      {loading ? (
        <div className="flex flex-col items-center justify-center py-24">
          <Loader2 size={28} className="animate-spin text-gray-300" />
          <p className="mt-3 text-sm text-gray-500">Loading categories…</p>
        </div>
      ) : (
        <Card flatOnPhone className="lg:p-0 lg:overflow-clip">
          <div className="px-1 lg:px-5 py-3.5 lg:border-b lg:border-gray-100 flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              {appliedQuery && (
                <button
                  onClick={clearSearch}
                  className="inline-flex items-center gap-1.5 text-xs bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-full pl-2.5 pr-1.5 py-1 transition-colors flex-shrink-0"
                  title={`Search: ${appliedQuery}`}
                >
                  <Search size={12} />
                  <span className="max-w-[160px] truncate">"{appliedQuery}"</span>
                  <span className="text-xs bg-gray-200 text-gray-600 rounded-full px-1.5 py-0.5 tabular-nums">
                    {groups.length}
                  </span>
                  <X size={12} />
                </button>
              )}
              <p className="text-sm text-gray-500 truncate">
                {appliedQuery ? (
                  <span className="text-gray-700">Search results</span>
                ) : (
                  <FilterBreadcrumb
                    crumbs={[
                      { label: "All", onClick: () => selectGender(ALL) },
                      ...(selectedFilter.gender
                        ? [
                            {
                              label: genderGroups.find((g) => g.gender === selectedFilter.gender)?.label ?? String(selectedFilter.gender),
                              onClick: () => selectGender(selectedFilter.gender as string),
                            },
                          ]
                        : []),
                      ...(selectedFilter.category
                        ? [{ label: selectedFilter.category, onClick: () => selectCategory(selectedFilter.gender ?? ALL, selectedFilter.category as string) }]
                        : []),
                      ...(selectedFilter.subCategory ? [{ label: selectedFilter.subCategory }] : []),
                    ]}
                  />
                )}
              </p>
            </div>
            <div className="flex flex-shrink-0 items-center gap-3">
              {isAdmin && stockTotals.pieces > 0 && (
                <button
                  type="button"
                  onClick={() => setShowStockValue((v) => !v)}
                  aria-pressed={showStockValue}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-gray-500 transition hover:bg-gray-100 hover:text-gray-800"
                >
                  {showStockValue ? <EyeOff size={13} /> : <Eye size={13} />}
                  {showStockValue ? "Hide stock value" : "Stock value"}
                </button>
              )}
              <p className="text-xs text-gray-500 tabular-nums">
                {groups.length} product{groups.length === 1 ? "" : "s"}, {filteredUnits.length} unit
                {filteredUnits.length === 1 ? "" : "s"}
              </p>
            </div>
          </div>

          {/* Stock in hand: pieces, what they cost, what they'd sell for. Admin only (cost prices are never shown to staff) and hidden until asked for. */}
          {isAdmin && showStockValue && stockTotals.pieces > 0 && (
            <div className="border-b border-gray-100 px-1 py-3 lg:px-5">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-4">
                <StockStat label="In stock" value={`${stockTotals.pieces.toLocaleString()} pcs`} note={`${stockTotals.products} product${stockTotals.products === 1 ? "" : "s"}`} />
                <StockStat label="Stock at cost" value={rupees(stockTotals.cost)} note="money tied up" />
                <StockStat label="Worth at selling price" value={rupees(stockTotals.worth)} note="if all sold at today's prices" />
                <StockStat
                  label="Profit if all sells"
                  value={`${stockTotals.profit < 0 ? "−" : "+"}${rupees(Math.abs(stockTotals.profit))}`}
                  note={stockTotals.worth > 0 ? `${Math.round((stockTotals.profit / stockTotals.worth) * 100)}% of selling price` : undefined}
                  tone={stockTotals.profit >= 0 ? "good" : "bad"}
                />
              </dl>
              {stockTotals.damaged > 0 && (
                <p className="mt-2.5 text-xs text-gray-500">
                  Not counted above: {stockTotals.damaged} damaged piece{stockTotals.damaged === 1 ? "" : "s"} ({rupees(stockTotals.damagedCost)} at cost)
                </p>
              )}
            </div>
          )}

          {groups.length === 0 ? (
            <EmptyState
              icon={Package}
              title={
                appliedQuery
                  ? `No products match "${appliedQuery}"`
                  : "No products in this selection"
              }
              actions={[appliedQuery ? { label: "Clear search", onClick: clearSearch } : { label: "Show all products", onClick: () => selectGender(ALL) }]}
            />
          ) : (
            <>
            <div className="hidden lg:block">
            <Table className="[table-layout:fixed]">
              <thead>
                <tr>
                  <Th className="w-6"></Th>
                  <SortHeader
                    label="Product"
                    sortKey="product"
                    currentKey={sortKey}
                    currentDir={sortDir}
                    onSort={toggleSort}
                    className={showSubCategoryColumn ? "w-[30%]" : "w-[40%]"}
                  />
                  {showSubCategoryColumn && (
                    <SortHeader
                      label="Sub-category"
                      sortKey="subCategory"
                      currentKey={sortKey}
                      currentDir={sortDir}
                      onSort={toggleSort}
                      className="w-[16%]"
                    />
                  )}
                  <SortHeader
                    label="Brand"
                    sortKey="brand"
                    currentKey={sortKey}
                    currentDir={sortDir}
                    onSort={toggleSort}
                    className={showSubCategoryColumn ? "w-[16%]" : "w-[20%]"}
                  />
                  <SortHeader
                    label="Qty"
                    sortKey="qty"
                    currentKey={sortKey}
                    currentDir={sortDir}
                    onSort={toggleSort}
                    className="w-[14%] text-right"
                    align="right"
                  />
                  <SortHeader
                    label="Price"
                    sortKey="price"
                    currentKey={sortKey}
                    currentDir={sortDir}
                    onSort={toggleSort}
                    className="w-[14%] text-right"
                    align="right"
                  />
                  <Th className="w-[8%]"></Th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => {
                  const isExpanded = expandedProductId === group.product_id;
                  const variants = isExpanded ? summarizeVariants(group.units) : [];
                  const subCategory = splitCategoryWithGender(group.units[0]?.category).subCategory;
                  return (
                    <Fragment key={group.product_id}>
                      <tr
                        onClick={() => {
                          setExpandedProductId(isExpanded ? null : group.product_id);
                          if (group.product_id !== pinnedProductId) setPinnedProductId(null);
                        }}
                        className="cursor-pointer hover:bg-gray-50 transition-colors"
                      >
                        <Td className="w-6">
                          {isExpanded ? (
                            <ChevronDown size={12} className="text-gray-400" />
                          ) : (
                            <ChevronRight size={12} className="text-gray-400" />
                          )}
                        </Td>
                        <Td className="font-medium text-gray-900 break-words" title={group.product_title}>
                          {group.product_title}
                        </Td>
                        {showSubCategoryColumn && (
                          <Td className="break-words text-gray-500">{subCategory || "—"}</Td>
                        )}
                        <Td className="break-words" title={group.brand ?? undefined}>
                          {group.brand ? (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedFilter((f) => ({ ...f, brand: group.brand ?? undefined }));
                                setPinnedProductId(null);
                              }}
                              className="hover:underline text-left"
                              title={`Filter by ${group.brand}`}
                            >
                              {group.brand}
                            </button>
                          ) : (
                            "—"
                          )}
                        </Td>
                        <Td className="text-right tabular-nums">{group.units.length}</Td>
                        <Td className="text-right tabular-nums">
                          {group.selling_price
                            ? `Rs. ${group.selling_price.toLocaleString()}`
                            : "—"}
                        </Td>

                        <Td className="text-right">
                          <div
                            className="relative inline-block"
                            ref={openMenuId === group.product_id ? menuRef : undefined}
                          >
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenMenuId(
                                  openMenuId === group.product_id ? null : group.product_id
                                );
                              }}
                              className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition"
                              title="Actions"
                            >
                              <MoreVertical size={16} />
                            </button>
                            {openMenuId === group.product_id && (
                              <div
                                onClick={(e) => e.stopPropagation()}
                                className="absolute right-0 z-20 mt-1 w-48 bg-white border border-gray-200 rounded-xl shadow-lg py-1"
                              >
                                <button
                                  onClick={() => {
                                    setOpenMenuId(null);
                                    setDownloadTarget({
                                      productId: group.product_id,
                                      title: group.product_title,
                                      rows: buildDownloadRows(group),
                                    });
                                  }}
                                  className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                                >
                                  <Download size={14} />
                                  Download report
                                </button>
                                {isAdmin && (
                                  <button
                                    onClick={() => {
                                      setOpenMenuId(null);
                                      setSalesFor({ id: group.product_id, title: group.product_title });
                                    }}
                                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                                  >
                                    <Receipt size={14} />
                                    Sold invoices
                                  </button>
                                )}
                                {isAdmin && (
                                  <button
                                    onClick={() => {
                                      setOpenMenuId(null);
                                      setAnalyticsFor({ id: group.product_id, title: group.product_title });
                                    }}
                                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                                  >
                                    <BarChart3 size={14} />
                                    Analytics
                                  </button>
                                )}
                                {isAdmin && (
                                  <button
                                    onClick={() => {
                                      setOpenMenuId(null);
                                      setDetailsFor({ id: group.product_id, title: group.product_title });
                                    }}
                                    className="w-full flex items-center gap-2 px-3.5 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 transition"
                                  >
                                    <Info size={14} />
                                    Details
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </Td>
                      </tr>

                      {isExpanded && (
                        <tr>
                          <Td
                            colSpan={showSubCategoryColumn ? 7 : 6}
                            className="bg-gray-50/70 !py-3 !px-4"
                          >
                            <div className="bg-white rounded-xl overflow-hidden shadow-sm">
                              <table className="w-full text-sm">
                                <thead>
                                  <tr className="bg-gray-50">
                                    {["Size", "Color", "Qty", "SKU", "Barcode", ...(isAdmin ? ["Supplier"] : []), "Status"].map(
                                      (h) => (
                                        <th
                                          key={h}
                                          className="text-left px-4 py-2.5 text-xs font-semibold text-gray-500 uppercase tracking-wide"
                                        >
                                          {h}
                                        </th>
                                      )
                                    )}
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100">
                                  {variants.map((row, i) => {
                                    const skuKey = `sku-${group.product_id}-${i}`;
                                    const barcodeKey = `bc-${group.product_id}-${i}`;
                                    const hasRange = isBarcodeRange(row.barcodeRange);
                                    const barcodeToCopy = firstBarcode(row.barcodeRange);

                                    return (
                                      <tr
                                        key={`${row.color}-${row.size}-${row.status}`}
                                        className={
                                          i % 2 === 1
                                            ? "bg-gray-50/50 hover:bg-gray-100/70"
                                            : "hover:bg-gray-50"
                                        }
                                      >
                                        <td className="px-4 py-2 font-medium text-gray-900">
                                          {row.size}
                                        </td>
                                        <td className="px-4 py-2 text-gray-600">{row.color}</td>
                                        <td className="px-4 py-2 text-gray-600">{row.count}</td>
                                        <td
                                          onClick={(e) => copyValue(skuKey, row.skuSample, e)}
                                          className="px-4 py-2 text-gray-600 cursor-pointer hover:bg-gray-100 rounded transition-colors select-none"
                                          title="Click to copy SKU"
                                        >
                                          {row.count > 1
                                            ? `${row.skuSample} (+${row.count - 1} more)`
                                            : row.skuSample}
                                        </td>
                                        <td
                                          onClick={(e) =>
                                            copyValue(barcodeKey, barcodeToCopy, e)
                                          }
                                          className="px-4 py-2 font-mono text-xs text-gray-500 cursor-pointer hover:bg-gray-100 rounded transition-colors select-none"
                                          title={
                                            hasRange
                                              ? `Click to copy first: ${barcodeToCopy}`
                                              : "Click to copy barcode"
                                          }
                                        >
                                          {row.barcodeRange}
                                        </td>
                                        {/* Which supplier a batch came from is the owner's business, not the till's. */}
                                        {isAdmin && (
                                          <td className="px-4 py-2 text-gray-500">
                                            {row.batchSupplierCode ?? "—"}
                                          </td>
                                        )}
                                        <td className="px-4 py-2">
                                          <Badge
                                            label={row.status}
                                            tone={inventoryStatusTone(row.status)}
                                          />
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </Td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </Table>
            </div>

            {/* Phone / tablet-portrait: a card per product; opening one lists its sizes and colours as short rows */}
            <div className="lg:hidden space-y-2.5">
              {groups.map((group) => {
                const isExpanded = expandedProductId === group.product_id;
                const variants = isExpanded ? summarizeVariants(group.units) : [];
                const subCategory = splitCategoryWithGender(group.units[0]?.category).subCategory;
                return (
                  <RowCard
                    key={group.product_id}
                    onClick={() => {
                      setExpandedProductId(isExpanded ? null : group.product_id);
                      if (group.product_id !== pinnedProductId) setPinnedProductId(null);
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-gray-900 leading-snug">{group.product_title}</p>
                        {(subCategory || group.brand) && <p className="mt-0.5 text-xs text-gray-500">{[subCategory, group.brand].filter(Boolean).join(" · ")}</p>}
                      </div>
                      <div className="flex flex-shrink-0 items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                        <ActionMenu
                          items={[
                            { label: "Download report", icon: <Download size={14} />, onClick: () => setDownloadTarget({ productId: group.product_id, title: group.product_title, rows: buildDownloadRows(group) }) },
                            ...(isAdmin ? [{ label: "Sold invoices", icon: <Receipt size={14} />, onClick: () => setSalesFor({ id: group.product_id, title: group.product_title }) }] : []),
                            ...(isAdmin ? [{ label: "Analytics", icon: <BarChart3 size={14} />, onClick: () => setAnalyticsFor({ id: group.product_id, title: group.product_title }) }] : []),
                            ...(isAdmin ? [{ label: "Details", icon: <Info size={14} />, onClick: () => setDetailsFor({ id: group.product_id, title: group.product_title }) }] : []),
                          ]}
                        />
                        {isExpanded ? <ChevronDown size={16} className="text-gray-400" /> : <ChevronRight size={16} className="text-gray-300" />}
                      </div>
                    </div>
                    <RowCardStats>
                      <RowCardStat label="In stock" value={group.units.length} />
                      <RowCardStat label="Price" value={group.selling_price ? `Rs. ${group.selling_price.toLocaleString()}` : "—"} />
                    </RowCardStats>
                    {isExpanded && (
                      <div className="mt-3 space-y-1.5 border-t border-gray-100 pt-3" onClick={(e) => e.stopPropagation()}>
                        {variants.map((row, i) => (
                          <div key={`${row.color}-${row.size}-${row.status}`} className="rounded-lg bg-gray-50 px-3 py-2">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-sm text-gray-900">
                                <span className="font-medium">{row.size}</span>
                                <span className="text-gray-500"> · {row.color}</span>
                              </p>
                              <span className="flex flex-shrink-0 items-center gap-2">
                                <span className="text-sm tabular-nums text-gray-700">× {row.count}</span>
                                <Badge label={row.status} tone={inventoryStatusTone(row.status)} />
                              </span>
                            </div>
                            <p
                              onClick={(e) => copyValue(`sku-${group.product_id}-${i}`, row.skuSample, e)}
                              className="mt-1 cursor-pointer select-none break-all text-xs text-gray-500"
                              title="Tap to copy the SKU"
                            >
                              {row.count > 1 ? `${row.skuSample} (+${row.count - 1} more)` : row.skuSample}
                            </p>
                            <p
                              onClick={(e) => copyValue(`bc-${group.product_id}-${i}`, firstBarcode(row.barcodeRange), e)}
                              className="cursor-pointer select-none break-all font-mono text-xs text-gray-500"
                              title="Tap to copy the barcode"
                            >
                              {row.barcodeRange}
                            </p>
                            {isAdmin && row.batchSupplierCode && <p className="text-xs text-gray-500">Supplier {row.batchSupplierCode}</p>}
                          </div>
                        ))}
                      </div>
                    )}
                  </RowCard>
                );
              })}
            </div>
            </>
          )}
        </Card>
      )}

      {/* ---------- Floating copy tooltip ---------- */}
      {copiedKey && copiedPos && (
        <div
          className="fixed z-50 pointer-events-none px-2.5 py-1 rounded-md bg-gray-900 text-white text-xs font-medium shadow-lg"
          style={{
            left: copiedPos.x + 10,
            top: copiedPos.y - 30,
          }}
        >
          Copied!
        </div>
      )}

      {salesFor && <ProductSalesModal productId={salesFor.id} productTitle={salesFor.title} tabs={productTabs("sales", salesFor.id, salesFor.title)} onClose={() => setSalesFor(null)} />}
      {analyticsFor && <ProductAnalyticsModal productId={analyticsFor.id} productTitle={analyticsFor.title} tabs={productTabs("analytics", analyticsFor.id, analyticsFor.title)} onClose={() => setAnalyticsFor(null)} />}
      {detailsFor && (
        <ProductDetailsModal
          productId={detailsFor.id}
          productTitle={detailsFor.title}
          tabs={productTabs("details", detailsFor.id, detailsFor.title)}
          onEdit={() => openProductInInventory(navigate, detailsFor.id, "details")}
          onClose={() => setDetailsFor(null)}
        />
      )}

      {/* ---------- Product download modal ---------- */}
      {downloadTarget && (
        <ProductDownloadModal
          title={downloadTarget.title}
          rows={downloadTarget.rows}
          tabs={productTabs("report", downloadTarget.productId, downloadTarget.title)}
          onClose={() => setDownloadTarget(null)}
        />
      )}
    </div>
  );
}