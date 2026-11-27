import { useState, useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { PageLoader } from "../components/Loader";
import { Building2, MapPin, Phone, Mail, Globe, Landmark, Pencil, Keyboard, DatabaseBackup, Download, Send } from "lucide-react";
import { api, ApiRequestError, downloadFile } from "../lib/api";
import { BusinessInfo } from "../lib/types";
import { formatDateTime } from "../lib/dates";
import { NAV_SHORTCUTS } from "../lib/navShortcuts";
import { PageHeader, Card, Input, Label, FormGroup, ErrorText, SuccessText, Button, TabToggle } from "../components/ui";
import ReturnSplitSettings from "../components/ReturnSplitSettings";
import ShopLookSettings from "../components/ShopLookSettings";
import DataImport from "../components/DataImport";

type SettingsTab = "business" | "import" | "returns" | "reference" | "backup";

interface AutoBackupStatus {
  enabled: boolean;
  folder: string | null;
  kind: "icloud" | "custom" | "local" | "off";
  keep_days: number;
  count: number;
  newest_file: string | null;
  newest_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
}

interface ShortcutEntry {
  keys: string;
  action: string;
  where: string;
}

const SHORTCUTS: ShortcutEntry[] = [
  { keys: "Ctrl/Cmd + Shift + D", action: "Open this page's report (preview, then Download)", where: "Sale History, Analytics, Purchases (History tab)" },
  { keys: "Ctrl/Cmd + Shift + D", action: "Open this statement (preview, then Download)", where: "Customer / Supplier Payment History" },
  { keys: "Ctrl/Cmd + Shift + D", action: "Open the waybill PDF (preview, then Download)", where: "Waybill Generator, on the final (package) step" },
  { keys: "Ctrl/Cmd + Shift + D", action: "Open “Get Receipt”", where: "Sale Detail" },
  { keys: "Esc", action: "Close the PDF preview", where: "Any report, invoice, statement or waybill preview" },
  { keys: "Enter / Esc", action: "Save / cancel the row you're editing", where: "Cash Book (inline edit)" },
  { keys: "↑ / ↓", action: "Recall a recently-looked-up code", where: "Find" },
  { keys: "Esc", action: "Clear the search box and result", where: "Find" },
  {
    keys: "/",
    action: "Jump into the search box",
    where: "POS, Stocks, Manage Products, Customers, Staff, Find, Audit Log",
  },
];

type FormState = {
  business_name: string;
  address_line1: string;
  address_line2: string;
  city: string;
  phone: string;
  email: string;
  website: string;
  bank_name: string;
  bank_account_no: string;
  bank_account_name: string;
  notes: string;
};

const EMPTY_FORM: FormState = {
  business_name: "",
  address_line1: "",
  address_line2: "",
  city: "",
  phone: "",
  email: "",
  website: "",
  bank_name: "",
  bank_account_no: "",
  bank_account_name: "",
  notes: "",
};

export default function GeneralSettingsPage() {
  const [params] = useSearchParams();
  const wanted = params.get("tab");
  const [tab, setTab] = useState<SettingsTab>(["business", "import", "returns", "reference", "backup"].includes(wanted ?? "") ? (wanted as SettingsTab) : "business");
  const [saved, setSaved] = useState<FormState>(EMPTY_FORM);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [isEditing, setIsEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [downloadingBackup, setDownloadingBackup] = useState(false);
  // The backup holds every customer's data, so the first click only asks
  // "are you sure?" — a stray touch can't save a copy of it.
  const [confirmingBackup, setConfirmingBackup] = useState(false);
  const [backupDownloadError, setBackupDownloadError] = useState<string | null>(null);
  const [emailingBackup, setEmailingBackup] = useState(false);
  const [backupEmailError, setBackupEmailError] = useState<string | null>(null);
  const [backupEmailSuccess, setBackupEmailSuccess] = useState<string | null>(null);
  // The automatic daily backup: where it goes, how many copies there are, when the newest was made, and any failure.
  const [autoBackup, setAutoBackup] = useState<AutoBackupStatus | null>(null);
  const [autoBackupRunning, setAutoBackupRunning] = useState(false);
  const [autoBackupError, setAutoBackupError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<BusinessInfo | null>("/business-info")
      .then((info) => {
        if (info) {
          const loaded: FormState = {
            business_name: info.business_name ?? "",
            address_line1: info.address_line1 ?? "",
            address_line2: info.address_line2 ?? "",
            city: info.city ?? "",
            phone: info.phone ?? "",
            email: info.email ?? "",
            website: info.website ?? "",
            bank_name: info.bank_name ?? "",
            bank_account_no: info.bank_account_no ?? "",
            bank_account_name: info.bank_account_name ?? "",
            notes: info.notes ?? "",
          };
          setSaved(loaded);
          setForm(loaded);
        }
      })
      .catch((err) => setError(err instanceof ApiRequestError ? err.message : "Failed to load business info"))
      .finally(() => setLoading(false));
  }, []);

  function update(field: keyof FormState, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  function startEdit() {
    setForm(saved);
    setError(null);
    setSuccess(null);
    setIsEditing(true);
  }

  function cancelEdit() {
    setForm(saved);
    setError(null);
    setIsEditing(false);
  }

  async function handleSave() {
    setError(null);
    setSuccess(null);
    setSaving(true);
    try {
      await api.put("/business-info", {
        business_name: form.business_name.trim() || undefined,
        address_line1: form.address_line1.trim() || undefined,
        address_line2: form.address_line2.trim() || undefined,
        city: form.city.trim() || undefined,
        phone: form.phone.trim() || undefined,
        email: form.email.trim() || undefined,
        website: form.website.trim() || undefined,
        bank_name: form.bank_name.trim() || undefined,
        bank_account_no: form.bank_account_no.trim() || undefined,
        bank_account_name: form.bank_account_name.trim() || undefined,
        notes: form.notes.trim() || undefined,
      });
      setSaved(form);
      setSuccess("Business info saved.");
      setIsEditing(false);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to save business info");
    } finally {
      setSaving(false);
    }
  }

  const address = [saved.address_line1, saved.address_line2, saved.city].filter(Boolean).join(", ");

  useEffect(() => {
    if (tab !== "backup") return;
    api.get<AutoBackupStatus>("/backup/status").then(setAutoBackup).catch(() => setAutoBackup(null));
  }, [tab]);

  async function handleRunBackup() {
    setAutoBackupError(null);
    setAutoBackupRunning(true);
    try {
      await api.post("/backup/run");
      setAutoBackup(await api.get<AutoBackupStatus>("/backup/status"));
    } catch (err) {
      setAutoBackupError(err instanceof ApiRequestError ? err.message : "The backup didn't work");
      api.get<AutoBackupStatus>("/backup/status").then(setAutoBackup).catch(() => {});
    } finally {
      setAutoBackupRunning(false);
    }
  }

  async function handleDownloadBackup() {
    setConfirmingBackup(false);
    setBackupDownloadError(null);
    setDownloadingBackup(true);
    try {
      await downloadFile("/backup/download", "mm-clothing-backup.db");
    } catch (err) {
      setBackupDownloadError(err instanceof ApiRequestError ? err.message : "Failed to download backup");
    } finally {
      setDownloadingBackup(false);
    }
  }

  async function handleEmailBackup() {
    setBackupEmailError(null);
    setBackupEmailSuccess(null);
    setEmailingBackup(true);
    try {
      const result = await api.post<{ sent_to: string[] }>("/backup/email");
      setBackupEmailSuccess(`Sent to ${result.sent_to.join(", ")}.`);
    } catch (err) {
      setBackupEmailError(err instanceof ApiRequestError ? err.message : "Failed to email backup");
    } finally {
      setEmailingBackup(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="General settings"
        subtitle="Business details used on receipts, waybills, and invoices."
        tabs={
          <TabToggle
            value={tab}
            onChange={setTab}
            options={[
              { value: "business", label: "Business Info" },
              { value: "import", label: "Import" },
              { value: "returns", label: "Returns" },
              { value: "reference", label: "Reference" },
              { value: "backup", label: "Backup" },
            ]}
          />
        }
      />

      {tab === "business" ? (
        <>
      {loading ? (
        <PageLoader />
      ) : !isEditing ? (
        <Card className="max-w-2xl">
          <div className="flex items-start justify-between">
            <div className="flex items-start gap-3">
              <div className="w-12 h-12 rounded-xl bg-gray-900 text-white flex items-center justify-center flex-shrink-0">
                <Building2 size={20} />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-gray-900">{saved.business_name || "Business name not set"}</h2>
                {address && (
                  <p className="text-sm text-gray-500 flex items-start gap-1 mt-0.5">
                    <MapPin size={12} className="mt-0.5 flex-shrink-0" />
                    {address}
                  </p>
                )}
              </div>
            </div>
            <button
              onClick={startEdit}
              className="text-xs text-gray-500 hover:text-gray-800 inline-flex items-center gap-1 px-2 py-1 rounded hover:bg-gray-100 flex-shrink-0"
            >
              <Pencil size={12} />
              Edit
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-4 pt-4 border-t border-gray-100 text-sm">
            <div className="flex items-center gap-2">
              <Phone size={14} className="text-gray-400 flex-shrink-0" />
              <span className="text-gray-900">{saved.phone || "—"}</span>
            </div>
            <div className="flex items-center gap-2">
              <Mail size={14} className="text-gray-400 flex-shrink-0" />
              <span className="text-gray-900">{saved.email || "—"}</span>
            </div>
            <div className="flex items-center gap-2">
              <Globe size={14} className="text-gray-400 flex-shrink-0" />
              <span className="text-gray-900">{saved.website || "—"}</span>
            </div>
          </div>

          <div className="mt-4 pt-4 border-t border-gray-100">
            <p className="text-xs text-gray-500 mb-2 flex items-center gap-1">
              <Landmark size={12} />
              Bank details
            </p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
              <div>
                <p className="text-xs text-gray-500">Bank</p>
                <p className="text-gray-900">{saved.bank_name || "—"}</p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Account number</p>
                <p className="text-gray-900">{saved.bank_account_no || "—"}</p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Account name</p>
                <p className="text-gray-900">{saved.bank_account_name || "—"}</p>
              </div>
            </div>
          </div>

          {saved.notes && <p className="text-xs text-gray-500 mt-4 pt-4 border-t border-gray-100">{saved.notes}</p>}

          {success && <SuccessText>{success}</SuccessText>}
        </Card>
      ) : (
        <Card className="max-w-2xl">
          <h2 className="text-base font-semibold text-gray-900 mb-3">Business info</h2>
          <FormGroup>
            <Label>Business name</Label>
            <Input value={form.business_name} onChange={(e) => update("business_name", e.target.value)} />
          </FormGroup>
          <div className="grid grid-cols-2 gap-3">
            <FormGroup>
              <Label>Address line 1</Label>
              <Input value={form.address_line1} onChange={(e) => update("address_line1", e.target.value)} />
            </FormGroup>
            <FormGroup>
              <Label>Address line 2</Label>
              <Input value={form.address_line2} onChange={(e) => update("address_line2", e.target.value)} />
            </FormGroup>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <FormGroup>
              <Label>City</Label>
              <Input value={form.city} onChange={(e) => update("city", e.target.value)} />
            </FormGroup>
            <FormGroup>
              <Label>Phone</Label>
              <Input value={form.phone} onChange={(e) => update("phone", e.target.value)} />
            </FormGroup>
            <FormGroup>
              <Label>Email</Label>
              <Input value={form.email} onChange={(e) => update("email", e.target.value)} />
            </FormGroup>
          </div>
          <FormGroup>
            <Label>Website</Label>
            <Input value={form.website} onChange={(e) => update("website", e.target.value)} />
          </FormGroup>

          <h2 className="text-base font-semibold text-gray-900 mb-3 mt-4">Bank details</h2>
          <div className="grid grid-cols-3 gap-3">
            <FormGroup>
              <Label>Bank name</Label>
              <Input value={form.bank_name} onChange={(e) => update("bank_name", e.target.value)} />
            </FormGroup>
            <FormGroup>
              <Label>Account number</Label>
              <Input value={form.bank_account_no} onChange={(e) => update("bank_account_no", e.target.value)} />
            </FormGroup>
            <FormGroup>
              <Label>Account name</Label>
              <Input value={form.bank_account_name} onChange={(e) => update("bank_account_name", e.target.value)} />
            </FormGroup>
          </div>

          <FormGroup>
            <Label>Notes (optional)</Label>
            <Input value={form.notes} onChange={(e) => update("notes", e.target.value)} />
          </FormGroup>

          {error && <ErrorText>{error}</ErrorText>}

          <div className="flex justify-end gap-2 mt-2">
            <Button onClick={cancelEdit} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" onClick={handleSave} disabled={saving}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </div>
        </Card>
      )}
      {!loading && !isEditing && <ShopLookSettings />}
        </>
      ) : tab === "import" ? (
        <DataImport />
      ) : tab === "returns" ? (
        <ReturnSplitSettings />
      ) : tab === "reference" ? (
      <>
      <Card className="max-w-2xl">
        <h2 className="text-base font-semibold text-gray-900 mb-1">Invoice code reference</h2>
        <p className="text-xs text-gray-500 mb-3">
          What each invoice prefix means, and how the number after it is built — kept here since it's easy to forget.
        </p>
        <div className="grid grid-cols-1 gap-1.5 text-sm">
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">STR</span>
            <span className="text-gray-600">In-store, paid now (cash / card / bank)</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">SCR</span>
            <span className="text-gray-600">In-store, credit (balance due)</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">OCD</span>
            <span className="text-gray-600">Online, cash on delivery</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">OCR</span>
            <span className="text-gray-600">Online, credit (delivery fee still COD)</span>
          </div>
          <div className="flex justify-between pb-1.5">
            <span className="font-medium text-gray-900">OPS</span>
            <span className="text-gray-600">Online, fully paid upfront</span>
          </div>
        </div>
        <p className="text-xs text-gray-500 mt-3">
          After the prefix: 3 digits for the sale's date (month−1)×30 + day, then a fixed "X", then a running number
          shared across every prefix, starting at 0240 and never resetting — e.g. STR261X0240 was created on day 261
          of that scheme, and whichever sale came next (any prefix) became ...0241.
        </p>
      </Card>

      <Card className="max-w-2xl mt-4">
        <h2 className="text-base font-semibold text-gray-900 mb-1">Customer code reference</h2>
        <p className="text-xs text-gray-500 mb-3">How a customer's code (e.g. C3090001M) is built, segment by segment.</p>
        <div className="grid grid-cols-1 gap-1.5 text-sm">
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">C</span>
            <span className="text-gray-600">Fixed prefix</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">3</span>
            <span className="text-gray-600">Shop year — the shop's own age, not the calendar year (2024 = 1, 2025 = 2, 2026 = 3, …)</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">09</span>
            <span className="text-gray-600">The month they joined (2 digits)</span>
          </div>
          <div className="flex justify-between border-b border-gray-100 pb-1.5">
            <span className="font-medium text-gray-900">0001</span>
            <span className="text-gray-600">A lifetime running number — shared across every gender, never resets</span>
          </div>
          <div className="flex justify-between pb-1.5">
            <span className="font-medium text-gray-900">M / F / U</span>
            <span className="text-gray-600">Gender at signup — Male / Female / Unspecified</span>
          </div>
        </div>
        <p className="text-xs text-gray-500 mt-3">
          Correcting a customer's gender later only changes future filtering/segmentation — it never regenerates their
          code, the same way a sale's invoice number is fixed forever once issued.
        </p>
      </Card>

      <Card className="max-w-2xl mt-4">
        <h2 className="text-base font-semibold text-gray-900 mb-1 flex items-center gap-1.5">
          <Keyboard size={16} className="text-gray-400" />
          Jump to a page
        </h2>
        <p className="text-xs text-gray-500 mb-3">
          Hold <kbd className="font-mono bg-gray-100 text-gray-700 rounded px-1.5 py-0.5">Alt</kbd> (<kbd className="font-mono bg-gray-100 text-gray-700 rounded px-1.5 py-0.5">Option</kbd> on a Mac) and press the letter — from any page, even while typing.
          Dashboard and Inventory also answer to <kbd className="font-mono bg-gray-100 text-gray-700 rounded px-1.5 py-0.5">Ctrl/Cmd</kbd> + D / I. Staff accounts only get the pages they can open.
          Hover a sidebar item to see its shortcut.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8">
          {NAV_SHORTCUTS.map((s) => (
            <div key={s.letter} className="flex items-center justify-between gap-3 py-1.5 border-b border-gray-100 text-sm">
              <span className="min-w-0">
                <span className="block text-gray-900 truncate">
                  {s.label}
                  {s.adminOnly && <span className="ml-1.5 text-xs text-gray-500 align-middle">admin</span>}
                </span>
                {s.withCtrlCmd && <span className="block text-xs text-gray-500">also Ctrl/Cmd + {s.letter.toUpperCase()}</span>}
              </span>
              <span className="font-mono text-xs bg-gray-100 text-gray-700 rounded-md px-2 py-1 flex-shrink-0">Alt/Option + {s.letter.toUpperCase()}</span>
            </div>
          ))}
        </div>
        <p className="text-xs text-gray-500 mt-3">
          Plain letters (just “S” or “C”) aren't used on purpose — they'd fire while you type or while a barcode scanner is entering a code — and Ctrl/Cmd + S or C
          are Save and Copy.
        </p>
      </Card>

      <Card className="max-w-2xl mt-4">
        <h2 className="text-base font-semibold text-gray-900 mb-1 flex items-center gap-1.5">
          <Keyboard size={16} className="text-gray-400" />
          On a page
        </h2>
        <p className="text-xs text-gray-500 mb-3">Available on the pages listed — a text field always keeps its own keystrokes.</p>
        <div className="grid grid-cols-1 gap-1.5 text-sm">
          {SHORTCUTS.map((s, i) => (
            <div key={i} className={`flex items-center justify-between gap-3 py-1.5 ${i < SHORTCUTS.length - 1 ? "border-b border-gray-100" : ""}`}>
              <span className="font-mono text-xs bg-gray-100 text-gray-700 rounded-md px-2 py-1 flex-shrink-0">{s.keys}</span>
              <div className="text-right">
                <p className="text-gray-900">{s.action}</p>
                <p className="text-gray-500 text-xs">{s.where}</p>
              </div>
            </div>
          ))}
        </div>
      </Card>
      </>
      ) : (
      <>
      <Card className="max-w-2xl">
        <h2 className="text-base font-semibold text-gray-900 mb-1 flex items-center gap-1.5">
          <DatabaseBackup size={16} className="text-gray-400" />
          Database backup
        </h2>
        <p className="text-xs text-gray-500 mb-4">
          A full snapshot of everything in Kash — products, sales, customers, all of it. Worth grabbing one regularly.
        </p>

        {autoBackup && (
          <div className="flex items-center justify-between gap-4 py-3 border-t border-gray-100">
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900">Automatic daily backup</p>
              {!autoBackup.enabled ? (
                <p className="text-xs text-amber-700">Off — nothing is being backed up automatically.</p>
              ) : (
                <>
                  <p className="text-xs text-gray-500">
                    {autoBackup.kind === "icloud"
                      ? "Saved to iCloud Drive › Kash Backups"
                      : autoBackup.kind === "local"
                      ? "Saved on this computer only (no iCloud Drive found) — not safe if the computer is lost"
                      : `Saved to ${autoBackup.folder}`}
                    {" · "}the last {autoBackup.keep_days} days are kept.
                  </p>
                  <p className="text-xs text-gray-500">
                    {autoBackup.newest_at ? `Newest copy: ${formatDateTime(autoBackup.newest_at)} · ${autoBackup.count} saved.` : "No copy yet — the first one is made a minute after the server starts."}
                  </p>
                </>
              )}
              {autoBackup.last_error && <p className="text-xs text-red-600">The last attempt failed: {autoBackup.last_error}</p>}
              {autoBackupError && <p className="text-xs text-red-600">{autoBackupError}</p>}
            </div>
            {autoBackup.enabled && (
              <Button onClick={handleRunBackup} disabled={autoBackupRunning} className="inline-flex items-center gap-1.5 flex-shrink-0">
                <DatabaseBackup size={14} />
                {autoBackupRunning ? "Saving..." : "Back up now"}
              </Button>
            )}
          </div>
        )}

        <div className="flex items-center justify-between py-3 border-t border-gray-100">
          <div>
            <p className="text-sm font-medium text-gray-900">Download backup now</p>
            <p className="text-xs text-gray-500">Saves a .db file straight to your computer.</p>
          </div>
          {confirmingBackup ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-gray-500">Save a full copy of your data?</span>
              <Button variant="primary" size="sm" onClick={handleDownloadBackup}>
                Yes, download
              </Button>
              <Button size="sm" onClick={() => setConfirmingBackup(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button onClick={() => setConfirmingBackup(true)} disabled={downloadingBackup} className="inline-flex items-center gap-1.5">
              <Download size={14} />
              {downloadingBackup ? "Preparing..." : "Download"}
            </Button>
          )}
        </div>
        {backupDownloadError && <ErrorText>{backupDownloadError}</ErrorText>}

        <div className="flex items-center justify-between py-3 border-t border-gray-100">
          <div>
            <p className="text-sm font-medium text-gray-900">Email backup now</p>
            <p className="text-xs text-gray-500">Sends the same file to the address(es) configured on the server.</p>
          </div>
          <Button onClick={handleEmailBackup} disabled={emailingBackup} className="inline-flex items-center gap-1.5">
            <Send size={14} />
            {emailingBackup ? "Sending..." : "Email"}
          </Button>
        </div>
        {backupEmailError && <ErrorText>{backupEmailError}</ErrorText>}
        {backupEmailSuccess && <SuccessText>{backupEmailSuccess}</SuccessText>}
      </Card>
      </>
      )}
    </div>
  );
}
