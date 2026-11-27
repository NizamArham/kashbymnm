import { ReactNode, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileText } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { InventoryUnit } from "../lib/types";
import { summarizeProductVariants } from "../lib/sizeSort";
import { downloadTabularReport, buildReportFilename, todayLongDate, type ReportCellStyle, type ReportRow } from "../lib/reportPdf";
import { Button, Modal, Table, Td, Th } from "./ui";
import { PRODUCT_POPUP } from "./ProductViewTabs";
import { shopName } from "../lib/shop";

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

// A product's stock as one row per colour / size / status — what the report is built from.
function stockReportRows(units: InventoryUnit[]) {
  return summarizeProductVariants<InventoryUnit>(units).map((v) => ({
    size: v.size,
    color: v.color,
    qty: v.count,
    sku: v.skuSample,
    barcode: v.barcodeRange,
    supplier: v.batchSupplierCode ?? "—",
    status: v.status,
  }));
}

// ---------------------------------------------------------------------------
// Product download popup — matrix report (Color × Size). Loads the product's own stock, so any page can open it.
// ---------------------------------------------------------------------------
export default function ProductDownloadModal({
  productId,
  title,
  onClose,
  tabs,
}: {
  productId: number;
  title: string;
  onClose: () => void;
  tabs?: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<ReturnType<typeof stockReportRows> | null>(null);
  const matrix = useMemo(() => buildStockMatrix(rows ?? []), [rows]);

  // Sellable and damaged pieces, the same two lists the stock page shows.
  useEffect(() => {
    Promise.all([
      api.get<InventoryUnit[]>(`/inventory?status=available&product_id=${productId}`),
      api.get<InventoryUnit[]>(`/inventory?status=damaged&product_id=${productId}`),
    ])
      .then(([available, damaged]) => setRows(stockReportRows([...available, ...damaged])))
      .catch((err) => setError(err instanceof ApiRequestError ? err.message : "Couldn't load this product's stock"));
  }, [productId]);

  function handleDownloadA4() {
    if (!rows) return;
    try {
      const { sizes, colors, grid, sizeTotals, grandTotal } = matrix;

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
        headerLabel: `${shopName()} — Stock Breakdown`,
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
          disabled={!rows}
          className="w-full max-w-sm flex items-center gap-3 px-4 py-3 border border-gray-200 rounded-xl hover:border-black hover:shadow-sm transition text-left disabled:opacity-50"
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
          {!rows ? (
            <p className="text-sm text-gray-500">Loading…</p>
          ) : matrix.colors.length === 0 ? (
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
