import { ChangeEvent, useRef, useState } from "react";
import { Coins, ImageIcon, Info, Pencil } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { applyShop, ShopProfile, useShop, waybillPrefix } from "../lib/shop";
import { Button, Card, Dropdown, ErrorText, FormGroup, HelperText, Input, Label, SuccessText } from "./ui";

// Settings → Business Info, below the shop's details: the country and money the shop uses, and its logo. Everything that prints an amount,
// a phone box or a receipt header reads these.

// a picture, made small enough to keep (and to print) without a fuss
async function prepareLogo(file: File): Promise<{ data_url: string; aspect: number }> {
  if (!/^image\/(png|jpeg)$/.test(file.type)) throw new Error("Use a PNG or JPEG picture");
  const original: string = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Couldn't read that file"));
    reader.readAsDataURL(file);
  });
  const img: HTMLImageElement = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("That doesn't look like a picture"));
    el.src = original;
  });
  const aspect = img.width / img.height;
  if (file.size <= 350_000 && img.width <= 1200) return { data_url: original, aspect };
  const scale = Math.min(1, 1000 / img.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
  let out = canvas.toDataURL("image/png");
  if (out.length > 600_000) out = canvas.toDataURL("image/jpeg", 0.85);
  return { data_url: out, aspect };
}

export default function ShopLookSettings() {
  const { profile } = useShop();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ country: "", currency_symbol: "", currency_code: "", currency_name: "", currency_minor: "", dial_code: "", waybill_prefix: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoError, setLogoError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const presets = profile.presets ?? [];
  const set = (key: keyof typeof form, value: string) => setForm((f) => ({ ...f, [key]: value }));

  function startEdit() {
    setForm({
      country: profile.country,
      currency_symbol: profile.currency_symbol,
      currency_code: profile.currency_code,
      currency_name: profile.currency_name,
      currency_minor: profile.currency_minor,
      dial_code: profile.dial_code,
      waybill_prefix: profile.waybill_prefix,
    });
    setError(null);
    setSuccess(null);
    setEditing(true);
  }

  // choosing a country fills in what usually goes with it (all still editable)
  function pickCountry(country: string) {
    const p = presets.find((x) => x.country === country);
    if (!p) return set("country", country);
    setForm((f) => ({ ...f, country: p.country, currency_symbol: p.currency_symbol, currency_code: p.currency_code, currency_name: p.currency_name, currency_minor: p.currency_minor, dial_code: p.dial_code }));
  }

  async function save() {
    setError(null);
    setSaving(true);
    try {
      applyShop(await api.put<ShopProfile>("/app-settings/shop", form));
      setEditing(false);
      setSuccess("Saved. Amounts, phone boxes and printouts now use these.");
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't save");
    } finally {
      setSaving(false);
    }
  }

  async function chooseLogo(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setLogoError(null);
    setLogoBusy(true);
    try {
      applyShop(await api.put<ShopProfile>("/app-settings/logo", await prepareLogo(file)));
    } catch (err) {
      setLogoError(err instanceof ApiRequestError || err instanceof Error ? err.message : "Couldn't save the logo");
    } finally {
      setLogoBusy(false);
    }
  }

  async function removeLogo() {
    setLogoError(null);
    setLogoBusy(true);
    try {
      applyShop(await api.delete<ShopProfile>("/app-settings/logo"));
    } catch (err) {
      setLogoError(err instanceof ApiRequestError ? err.message : "Couldn't remove the logo");
    } finally {
      setLogoBusy(false);
    }
  }

  const countryOptions = [...presets.map((p) => ({ value: p.country, label: p.country })), ...(presets.some((p) => p.country === form.country) || !form.country ? [] : [{ value: form.country, label: form.country }])];

  return (
    <>
      <Card className="max-w-2xl mt-4">
        <div className="flex items-start justify-between">
          <h2 className="flex items-center gap-1.5 text-base font-semibold text-gray-900">
            <Coins size={16} className="text-gray-400" />
            Country and currency
          </h2>
          {!editing && (
            <button onClick={startEdit} className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-800">
              <Pencil size={12} />
              Edit
            </button>
          )}
        </div>

        {!editing ? (
          <>
            <div className="mt-3 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
              <div>
                <p className="text-xs text-gray-500">Country</p>
                <p className="text-gray-900">{profile.country}</p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Money</p>
                <p className="text-gray-900">
                  {profile.currency_symbol} · {profile.currency_code} · {profile.currency_name}
                </p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Phone code</p>
                <p className="text-gray-900">{profile.dial_code}</p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Time zone</p>
                <p className="text-gray-900">{profile.timezone}</p>
              </div>
              <div>
                <p className="text-xs text-gray-500">Waybill code</p>
                <p className="text-gray-900">{profile.waybill_prefix} X …</p>
              </div>
            </div>
            <p className="mt-3 text-xs text-gray-500">The time zone is set on the computer Kash runs on (TIMEZONE in its settings file), so dates are always the shop's own.</p>
            {success && <SuccessText>{success}</SuccessText>}
          </>
        ) : (
          <div className="mt-3">
            <FormGroup>
              <Label>Country</Label>
              <Dropdown value={form.country} onChange={pickCountry} options={countryOptions} searchable />
              <HelperText>Choosing one fills in the usual money and phone code. Change any of them below if yours differ.</HelperText>
            </FormGroup>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <FormGroup>
                <Label>Currency sign</Label>
                <Input value={form.currency_symbol} onChange={(e) => set("currency_symbol", e.target.value)} maxLength={6} />
              </FormGroup>
              <FormGroup>
                <Label>Code</Label>
                <Input value={form.currency_code} onChange={(e) => set("currency_code", e.target.value.toUpperCase())} maxLength={3} />
              </FormGroup>
              <FormGroup>
                <Label>Money is called</Label>
                <Input value={form.currency_name} onChange={(e) => set("currency_name", e.target.value)} />
              </FormGroup>
              <FormGroup>
                <Label>Hundredth is called</Label>
                <Input value={form.currency_minor} onChange={(e) => set("currency_minor", e.target.value)} />
              </FormGroup>
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <FormGroup>
                <Label>Phone code</Label>
                <Input value={form.dial_code} onChange={(e) => set("dial_code", e.target.value)} />
              </FormGroup>
              <FormGroup>
                <Label>Waybill code</Label>
                <Input value={form.waybill_prefix} onChange={(e) => set("waybill_prefix", e.target.value)} maxLength={10} />
              </FormGroup>
            </div>
            <HelperText>The waybill code is your shop's short name on courier labels: "{form.waybill_prefix || waybillPrefix()} X FDR".</HelperText>
            <HelperText>Printed documents can only draw letters, numbers and . $ £ € ¥ in the currency sign.</HelperText>
            {error && <ErrorText>{error}</ErrorText>}
            <div className="mt-3 flex justify-end gap-2">
              <Button onClick={() => setEditing(false)} disabled={saving}>
                Cancel
              </Button>
              <Button variant="primary" onClick={save} disabled={saving}>
                {saving ? "Saving..." : "Save"}
              </Button>
            </div>
          </div>
        )}
      </Card>

      <Card className="max-w-2xl mt-4">
        <h2 className="flex items-center gap-1.5 text-base font-semibold text-gray-900">
          <ImageIcon size={16} className="text-gray-400" />
          Logo
        </h2>
        <p className="mt-1 text-xs text-gray-500">Printed at the top of receipts, slips, reports and waybills. Without one, the shop's name is printed instead.</p>
        <div className="mt-3 flex items-center gap-4">
          <div className="flex h-16 w-48 items-center justify-center rounded-xl border border-gray-100 bg-white p-2">
            {profile.logo ? <img src={profile.logo.data_url} alt="Logo" className="max-h-12 max-w-full object-contain" /> : <span className="text-xs text-gray-400">No logo yet</span>}
          </div>
          <div className="flex gap-2">
            <input ref={fileRef} type="file" accept="image/png,image/jpeg" className="hidden" onChange={chooseLogo} />
            <Button onClick={() => fileRef.current?.click()} disabled={logoBusy}>
              {logoBusy ? "Saving..." : profile.logo ? "Change logo" : "Upload logo"}
            </Button>
            {profile.logo && (
              <Button onClick={removeLogo} disabled={logoBusy}>
                Remove
              </Button>
            )}
          </div>
        </div>
        {logoError && <ErrorText>{logoError}</ErrorText>}
      </Card>

      <Card className="max-w-2xl mt-4">
        <h2 className="flex items-center gap-1.5 text-base font-semibold text-gray-900">
          <Info size={16} className="text-gray-400" />
          About Kash
        </h2>
        <div className="mt-3 grid grid-cols-1 gap-3 text-sm md:grid-cols-2">
          <div>
            <p className="text-xs text-gray-500">Version</p>
            <p className="text-gray-900">{profile.version ?? "—"}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500">Need help?</p>
            <p className="text-gray-900">{profile.support_contact ?? "Ask whoever set Kash up for you."}</p>
          </div>
        </div>
        <p className="mt-3 text-xs text-gray-500">
          If something is wrong, support may ask you for a report: on the computer Kash runs on, open Terminal and type <span className="rounded bg-gray-100 px-1 font-mono">~/Kash/kash support</span>. It holds no customer details and no passwords.
        </p>
      </Card>
    </>
  );
}
