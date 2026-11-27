import { ChangeEvent, useRef, useState } from "react";
import { CheckCircle2, Download, FileSpreadsheet, Upload } from "lucide-react";
import { api, ApiRequestError, downloadFile } from "../lib/api";
import { cur } from "../lib/shop";
import { Button, Card, ErrorText, FormGroup, HelperText, Label, MoneyInput } from "./ui";

// Settings → Import. A shop that already has its suppliers, products and customers on a spreadsheet loads them here instead of typing them
// in one by one. Each file is CHECKED first — what will happen, and every problem with its spreadsheet row — and imported only when
// nothing is wrong, all at once. (The server side is lib/dataImport.ts.)

interface Problem {
  row: number;
  message: string;
}
interface Preview {
  ok: boolean;
  problems: Problem[];
  lines: number;
  summary: string[];
  sample: string[][];
}
interface Result {
  added: Record<string, number>;
  safety_copy: string | null;
}

type Kind = "suppliers" | "products" | "customers";

const CARDS: { kind: Kind; step: number; title: string; blurb: string; columns: string }[] = [
  {
    kind: "suppliers",
    step: 1,
    title: "Suppliers",
    blurb: "Who you buy from. Do this first, so products can be linked to them.",
    columns: "Name*, Phone, City, Notes",
  },
  {
    kind: "products",
    step: 2,
    title: "Products and stock",
    blurb:
      "What is on your shelves now. One line per size and colour; lines with the same product name are one product. Each piece gets its own barcode, and the stock is recorded as already paid for.",
    columns: "Product*, Brand, Category, Sub-category, For (Men/Women/Kids), Type, Size, Colour, Quantity*, Cost price*, Selling price*, Supplier",
  },
  {
    kind: "customers",
    step: 3,
    title: "Customers",
    blurb: "Your customer list, with any loyalty points they already have. A phone number can belong to only one customer.",
    columns: "Name*, Phone, Phone 2, Gender, Loyalty points, Address line 1, Address line 2, City, Country",
  },
];

function ImportCard({ kind, step, title, blurb, columns }: (typeof CARDS)[number]) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [csv, setCsv] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problems, setProblems] = useState<{ list: Problem[]; more: number } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState<"checking" | "importing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looksBroken, setLooksBroken] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function reset() {
    setFileName(null);
    setCsv("");
    setPreview(null);
    setProblems(null);
    setResult(null);
    setError(null);
    setLooksBroken(false);
  }

  async function choose(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    reset();
    setFileName(file.name);
    setBusy("checking");
    try {
      const text = await file.text();
      setLooksBroken(text.includes("�"));
      setCsv(text);
      const result = await api.post<Preview>(`/import/${kind}/preview`, { csv: text });
      setPreview(result);
      if (!result.ok) setProblems({ list: result.problems.slice(0, 15), more: Math.max(0, result.problems.length - 15) });
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't read that file");
    } finally {
      setBusy(null);
    }
  }

  async function run() {
    setError(null);
    setBusy("importing");
    try {
      setResult(await api.post<Result>(`/import/${kind}`, { csv }));
      setPreview(null);
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === "import_problems") {
        const list = (err.details?.problems ?? []) as Problem[];
        setProblems({ list: list.slice(0, 15), more: Math.max(0, list.length - 15) + (Number(err.details?.more) || 0) });
        setPreview(null);
      } else setError(err instanceof ApiRequestError ? err.message : "The import didn't work — nothing was imported");
    } finally {
      setBusy(null);
    }
  }

  // "3 products, 28 pieces of stock added" — in plain words (the purchase records made behind the scenes aren't mentioned)
  const LABELS: Record<string, [string, string]> = { suppliers: ["supplier", "suppliers"], customers: ["customer", "customers"], products: ["product", "products"], pieces: ["piece of stock", "pieces of stock"] };
  const added = result
    ? Object.entries(result.added)
        .filter(([what]) => LABELS[what])
        .map(([what, n]) => `${n.toLocaleString()} ${LABELS[what][n === 1 ? 0 : 1]}`)
        .join(", ")
    : "";

  return (
    <Card className="max-w-3xl mt-4 first:mt-0">
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-gray-900 text-sm font-semibold text-white">{step}</div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <p className="mt-0.5 text-xs text-gray-500">{blurb}</p>
          <p className="mt-1.5 text-xs text-gray-400">
            Columns: <span className="text-gray-600">{columns}</span> <span className="text-gray-400">(* needed)</span>
          </p>
        </div>
      </div>

      {!result && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button onClick={() => downloadFile(`/import/${kind}/template`, `kash-${kind}-template.csv`)} className="inline-flex items-center gap-1.5">
            <Download size={14} />
            Download the template
          </Button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={choose} />
          <Button variant="primary" onClick={() => fileRef.current?.click()} disabled={busy !== null} className="inline-flex items-center gap-1.5">
            <Upload size={14} />
            {fileName ? "Choose another file" : "Choose your file"}
          </Button>
          {fileName && (
            <span className="inline-flex items-center gap-1 text-xs text-gray-500">
              <FileSpreadsheet size={13} />
              {fileName}
            </span>
          )}
        </div>
      )}

      {busy === "checking" && <p className="mt-3 text-sm text-gray-500">Checking the file…</p>}
      {error && <ErrorText>{error}</ErrorText>}
      {looksBroken && !result && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Some letters in this file look wrong. In your spreadsheet choose <b>Save As → CSV UTF-8</b> and try again.
        </p>
      )}

      {problems && (
        <div className="mt-4 rounded-xl border border-red-100 bg-red-50 p-3">
          <p className="text-sm font-medium text-red-700">
            This file has problems — nothing was imported. Fix them in your spreadsheet, save, and choose the file again.
          </p>
          <ul className="mt-2 space-y-1 text-sm text-red-700">
            {problems.list.map((p, i) => (
              <li key={i}>
                <span className="font-medium">{p.row > 0 ? `Row ${p.row}:` : "File:"}</span> {p.message}
              </li>
            ))}
          </ul>
          {problems.more > 0 && <p className="mt-1 text-xs text-red-600">…and {problems.more.toLocaleString()} more.</p>}
        </div>
      )}

      {preview?.ok && (
        <div className="mt-4 rounded-xl border border-gray-100 bg-gray-50 p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-gray-900">
            <CheckCircle2 size={15} className="text-green-600" />
            The file is fine — {preview.lines.toLocaleString()} line{preview.lines === 1 ? "" : "s"} read.
          </p>
          <ul className="mt-1.5 space-y-0.5 text-sm text-gray-700">
            {preview.summary.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr>
                  {preview.sample[0].map((h, i) => (
                    <th key={i} className="px-2 py-1 text-left font-medium text-gray-500">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.sample.slice(1).map((r, i) => (
                  <tr key={i} className="border-t border-gray-100">
                    {r.map((c, j) => (
                      <td key={j} className="px-2 py-1 text-gray-800">
                        {c || "—"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-gray-400">A copy of your data is saved just before the import, so it can be undone if you change your mind.</p>
          <div className="mt-3 flex gap-2">
            <Button variant="primary" onClick={run} disabled={busy !== null}>
              {busy === "importing" ? "Importing…" : "Import it"}
            </Button>
            <Button onClick={reset} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {result && (
        <div className="mt-4 rounded-xl border border-green-100 bg-green-50 p-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-green-800">
            <CheckCircle2 size={15} />
            Done — {added} added.
          </p>
          {result.safety_copy && <p className="mt-1 text-xs text-green-700">A copy of your data from just before was saved ({result.safety_copy}).</p>}
          <button onClick={reset} className="mt-2 text-xs text-green-800 underline">
            Import another file
          </button>
        </div>
      )}
    </Card>
  );
}

function OpeningBalance() {
  const [cash, setCash] = useState("");
  const [bank, setBank] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function record() {
    setError(null);
    setBusy(true);
    try {
      await api.post("/import/opening-balance", { cash: Number(cash) || 0, bank: Number(bank) || 0 });
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't record it");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="max-w-3xl mt-4">
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-gray-900 text-sm font-semibold text-white">4</div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-gray-900">Money you start with</h2>
          <p className="mt-0.5 text-xs text-gray-500">The cash in your till and the balance in your bank account today, so the Cash Book and dashboard start from real numbers. You can only do this once.</p>
        </div>
      </div>
      {done ? (
        <p className="mt-4 flex items-center gap-1.5 text-sm font-medium text-green-800">
          <CheckCircle2 size={15} />
          Recorded in the Cash Book.
        </p>
      ) : (
        <div className="mt-4">
          <div className="grid max-w-md grid-cols-2 gap-3">
            <FormGroup>
              <Label>Cash in hand ({cur().trim()})</Label>
              <MoneyInput value={cash} onChange={setCash} />
            </FormGroup>
            <FormGroup>
              <Label>In the bank ({cur().trim()})</Label>
              <MoneyInput value={bank} onChange={setBank} />
            </FormGroup>
          </div>
          <HelperText>Leave one empty if it doesn't apply.</HelperText>
          {error && <ErrorText>{error}</ErrorText>}
          <div className="mt-3">
            <Button variant="primary" onClick={record} disabled={busy || (!Number(cash) && !Number(bank))}>
              {busy ? "Recording…" : "Record it"}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

export default function DataImport() {
  return (
    <div>
      <Card className="max-w-3xl mb-4">
        <h2 className="text-base font-semibold text-gray-900">Bring in what you already have</h2>
        <p className="mt-1 text-sm text-gray-600">
          Keep your lists on a spreadsheet? Load them here instead of typing them in. For each one: download the template, put your lines in it, save it as <b>CSV</b>{" "}
          (in Excel: <i>File → Save As → CSV UTF-8</i>), and choose it below.
        </p>
        <p className="mt-2 text-xs text-gray-500">
          Every file is checked before anything is imported — you'll see what will happen and any problem with its row number. If anything is wrong, nothing is imported, so you can fix the
          spreadsheet and try again. Do them in the order below.
        </p>
      </Card>
      {CARDS.map((c) => (
        <ImportCard key={c.kind} {...c} />
      ))}
      <OpeningBalance />
    </div>
  );
}
