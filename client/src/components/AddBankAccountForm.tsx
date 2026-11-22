import { useEffect, useState } from "react";
import { api, ApiRequestError } from "../lib/api";
import { Button, ErrorText, FormGroup, HelpHint, Input, Label } from "./ui";

export interface BankDetails {
  bank_name: string;
  account_name: string;
  account_number: string;
  branch: string;
}

// The one-time details as a request body field (`one_time_account`) — only the parts that were filled in.
export const oneTimeBody = (d: BankDetails) => ({
  bank_name: d.bank_name,
  account_number: d.account_number,
  ...(d.account_name ? { account_name: d.account_name } : {}),
  ...(d.branch ? { branch: d.branch } : {}),
});

export interface SavedBankAccount {
  id: number;
  bank_name: string;
  account_name: string;
  account_number: string;
  branch?: string | null;
  is_default: number;
}

// Bank details typed in right where they are needed (a supplier payment, a customer refund) instead of on another page. They are saved to
// the person's record, so they are there next time too. `endpoint` is where the account is saved, e.g. /suppliers/7/bank-accounts.
export default function AddBankAccountForm({
  endpoint,
  makeDefault,
  onSaved,
  onCancel,
  onUseOnce,
  saveLabel = "Save & use",
  variant = "inline",
  onDraftChange,
  useOnceLabel = "One-time payment",
  useOnceHint,
}: {
  endpoint: string;
  // The first account a person has becomes their default.
  makeDefault: boolean;
  onSaved: (account: SavedBankAccount) => void;
  // Left out when there is nothing to go back to (no account exists yet).
  onCancel?: () => void;
  // Adds a second choice: use these details for this one payment without saving them anywhere.
  onUseOnce?: (details: BankDetails) => void;
  saveLabel?: string;
  // "page" lays the form out with labels, for a slide of its own; "inline" is the small boxed form that sits inside another form.
  variant?: "inline" | "page";
  // Told what is typed so far (a preview beside the form can follow it).
  onDraftChange?: (details: BankDetails) => void;
  useOnceLabel?: string;
  // A short tip, shown behind a "?" next to the one-time link.
  useOnceHint?: string;
}) {
  const [bank, setBank] = useState("");
  const [holder, setHolder] = useState("");
  const [number, setNumber] = useState("");
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [bank, holder, number]);
  useEffect(() => {
    onDraftChange?.({ bank_name: bank, account_name: holder, account_number: number, branch });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bank, holder, number, branch]);

  function useOnce() {
    if (!bank.trim() || !number.trim()) {
      setError("Bank and account number are needed.");
      return;
    }
    onUseOnce?.({ bank_name: bank.trim(), account_name: holder.trim(), account_number: number.trim(), branch: branch.trim() });
  }

  async function save() {
    if (!bank.trim() || !holder.trim() || !number.trim()) {
      setError("Bank, account holder and account number are needed.");
      return;
    }
    setBusy(true);
    try {
      const created = await api.post<SavedBankAccount>(endpoint, {
        bank_name: bank.trim(),
        account_name: holder.trim(),
        account_number: number.trim(),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        is_default: makeDefault,
      });
      onSaved(created);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't save the bank details");
    } finally {
      setBusy(false);
    }
  }

  if (variant === "page") {
    return (
      <div>
        <div className="grid grid-cols-2 gap-4">
          <FormGroup>
            <Label>Bank</Label>
            <Input value={bank} onChange={(e) => setBank(e.target.value)} autoFocus />
          </FormGroup>
          <FormGroup>
            <Label>Branch (optional)</Label>
            <Input value={branch} onChange={(e) => setBranch(e.target.value)} />
          </FormGroup>
        </div>
        <FormGroup>
          <Label>Account holder name</Label>
          <Input value={holder} onChange={(e) => setHolder(e.target.value)} />
        </FormGroup>
        <FormGroup>
          <Label>Account number</Label>
          <Input value={number} onChange={(e) => setNumber(e.target.value)} />
        </FormGroup>
        {error && <ErrorText>{error}</ErrorText>}
        <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-2">
          <Button variant="primary" onClick={save} disabled={busy}>
            {busy ? "Saving…" : saveLabel}
          </Button>
          {onUseOnce && (
            <span className="inline-flex items-center">
              <button type="button" onClick={useOnce} disabled={busy} className="text-sm text-gray-600 underline hover:text-gray-900 disabled:opacity-50">
                {useOnceLabel}
              </button>
              {useOnceHint && <HelpHint text={useOnceHint} />}
            </span>
          )}
          {onCancel && (
            <Button onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-xl border border-gray-200 bg-gray-50/70 p-3">
      <div className="grid grid-cols-2 gap-2">
        <Input placeholder="Bank" value={bank} onChange={(e) => setBank(e.target.value)} />
        <Input placeholder="Branch (optional)" value={branch} onChange={(e) => setBranch(e.target.value)} />
      </div>
      <Input placeholder="Account holder name" value={holder} onChange={(e) => setHolder(e.target.value)} />
      <Input placeholder="Account number" value={number} onChange={(e) => setNumber(e.target.value)} />
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button size="sm" variant="primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : saveLabel}
        </Button>
        {onUseOnce && (
          <button type="button" onClick={useOnce} disabled={busy} className="text-xs text-gray-600 underline hover:text-gray-900 disabled:opacity-50">
            {useOnceLabel}
          </button>
        )}
        {onCancel && (
          <Button size="sm" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
