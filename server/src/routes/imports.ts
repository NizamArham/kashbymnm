import { Router } from "express";
import { z } from "zod";
import { ApiError, asyncHandler } from "../lib/errors";
import { logAudit } from "../lib/auditLog";
import { IMPORT_KINDS, ImportKind, importColumns, previewImport, recordOpeningBalances, runImport, templateCsv } from "../lib/dataImport";

// Settings → Import data (see lib/dataImport.ts). Admin only — mounted in index.ts behind the login check, with a larger body limit than the
// rest of the API, because a spreadsheet of a few thousand products is bigger than any other request.
export const importRouter = Router();

const kindOf = (raw: string): ImportKind => {
  if (!(IMPORT_KINDS as string[]).includes(raw)) throw new ApiError(404, "Unknown kind of import");
  return raw as ImportKind;
};

const fileInput = z.object({ csv: z.string().min(1, "Choose a file first").max(10_000_000, "That file is too big") });
const balanceInput = z.object({ cash: z.number().nonnegative().default(0), bank: z.number().nonnegative().default(0) });

// The file to fill in
importRouter.get("/:kind/template", (req, res) => {
  const kind = kindOf(req.params.kind);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="kash-${kind}-template.csv"`);
  res.send(templateCsv(kind));
});

// The columns, for the screen to explain
importRouter.get("/:kind/columns", (req, res) => {
  res.json(importColumns(kindOf(req.params.kind)));
});

// The money the shop starts with
importRouter.post(
  "/opening-balance",
  asyncHandler(async (req, res) => {
    const { cash, bank } = balanceInput.parse(req.body);
    const result = recordOpeningBalances(cash, bank);
    logAudit(req.user!, "data_import", "cash_book", null, `Recorded the opening balance (cash ${cash.toLocaleString()}, bank ${bank.toLocaleString()})`);
    res.status(201).json(result);
  })
);

// Check a file without importing it
importRouter.post(
  "/:kind/preview",
  asyncHandler(async (req, res) => {
    const kind = kindOf(req.params.kind);
    const { csv } = fileInput.parse(req.body);
    res.json(previewImport(kind, csv));
  })
);

// Import it (all of it, or — if anything is wrong — none of it)
importRouter.post(
  "/:kind",
  asyncHandler(async (req, res) => {
    const kind = kindOf(req.params.kind);
    const { csv } = fileInput.parse(req.body);
    const result = await runImport(kind, csv);
    const parts = Object.entries(result.added).map(([what, n]) => `${n.toLocaleString()} ${what}`).join(", ");
    logAudit(req.user!, "data_import", "settings", null, `Imported ${kind} from a spreadsheet: ${parts}`);
    res.status(201).json(result);
  })
);
