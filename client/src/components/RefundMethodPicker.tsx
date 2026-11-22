import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { BankDetails } from "./AddBankAccountForm";
import BankDetailsSlide from "./BankDetailsSlide";
import { Button, FormGroup, Label, Modal } from "./ui";

export interface BankAccount {
  id: number;
  bank_name: string;
  account_name: string;
  account_number: string;
  branch?: string | null;
  is_default: number;
}

// The customer's saved bank accounts, for a refund by bank transfer. Loaded once there is a customer and `enabled` (nothing is fetched
// for a cash refund or a walk-in). `defaultId` is their default account, or the first, as a string ready for the radio buttons.
// `reload` reads them again (after one was added).
export function useCustomerBankAccounts(customerId: number | null | undefined, enabled = true) {
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!enabled || !customerId) {
      setAccounts([]);
      return;
    }
    let live = true;
    api
      .get<{ bank_accounts?: BankAccount[] }>(`/customers/${customerId}`)
      .then((c) => live && setAccounts(c.bank_accounts ?? []))
      .catch(() => live && setAccounts([])); // the picker just shows "no account on file"
    return () => {
      live = false;
    };
  }, [customerId, enabled, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const defaultId = String(accounts.find((a) => a.is_default === 1)?.id ?? accounts[0]?.id ?? "");
  return { accounts, defaultId, reload };
}

// How a refund is paid: cash from the till, or a transfer to one of the customer's saved accounts (which the shop makes itself) — or to account
// details typed in for this one refund only (`oneTime`, picked with the radio value "once"; kept on the refund, not on the customer).
// With a `customerId` the details can be added right here: "+ Add account details" opens the Account details slide — inside the host's own
// popup when it passes `onAddDetails`, otherwise in a popup of its own.
export default function RefundMethodPicker({
  method,
  onMethod,
  accounts,
  accountId,
  onAccount,
  name,
  customerId,
  onAdded,
  oneTime,
  onOneTime,
  onAddDetails,
  summary,
}: {
  method: "cash" | "bank_transfer";
  onMethod: (m: "cash" | "bank_transfer") => void;
  accounts: BankAccount[];
  accountId: string;
  onAccount: (id: string) => void;
  // Radio group name — unique per picker on the page.
  name: string;
  // Lets the bank details be added here; `onAdded` is told which account was saved (so the list can be re-read and it picked).
  customerId?: number | null;
  onAdded?: (account: BankAccount) => void;
  // Details for this refund only: what was typed (null = none), and how the host is told it changed.
  oneTime?: BankDetails | null;
  onOneTime?: (details: BankDetails | null) => void;
  // The host shows the Account details slide itself (inside its own popup).
  onAddDetails?: () => void;
  // What the slide's summary card shows: who is being refunded, and a line or two about it.
  summary?: { name: string; lines: string[] };
}) {
  const [slideOpen, setSlideOpen] = useState(false);
  const noAccounts = accounts.length === 0;
  const canAdd = !!customerId && !!onAdded;
  return (
    <FormGroup>
      <Label>Refund by</Label>
      <div className="mb-2 flex gap-2">
        {(["cash", "bank_transfer"] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => onMethod(m)}
            className={`flex-1 rounded-xl border py-2 text-sm font-medium transition ${
              method === m ? "border-black bg-black text-white" : "border-gray-200 bg-white text-gray-600 hover:border-gray-400"
            }`}
          >
            {m === "cash" ? "Cash" : "Bank transfer"}
          </button>
        ))}
      </div>
      {method === "bank_transfer" && (
        <>
          {noAccounts && !canAdd && (
            <p className="text-xs text-amber-600">No bank account on file for this customer — add one on the Customers page, or refund in cash.</p>
          )}
          {noAccounts && canAdd && !oneTime && <p className="mb-1.5 text-xs text-gray-500">No bank accounts saved</p>}
          <div className="space-y-1.5">
            {accounts.map((a) => (
              <label
                key={a.id}
                className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm transition ${
                  String(a.id) === accountId ? "border-black bg-gray-50" : "border-gray-200 hover:border-gray-300"
                }`}
              >
                <input type="radio" name={name} checked={String(a.id) === accountId} onChange={() => onAccount(String(a.id))} className="mt-0.5" />
                <span>
                  <span className="font-medium text-gray-900">
                    {a.bank_name} {a.is_default === 1 && <span className="text-xs font-normal text-green-600">(default)</span>}
                  </span>
                  <span className="block text-xs text-gray-500">
                    {a.account_name} — {a.account_number}
                    {a.branch ? ` — ${a.branch}` : ""}
                  </span>
                </span>
              </label>
            ))}
            {oneTime && (
              <label
                className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm transition ${
                  accountId === "once" ? "border-black bg-gray-50" : "border-gray-200 hover:border-gray-300"
                }`}
              >
                <input type="radio" name={name} checked={accountId === "once"} onChange={() => onAccount("once")} className="mt-0.5" />
                <span className="flex-1">
                  <span className="font-medium text-gray-900">
                    {oneTime.bank_name} <span className="text-xs font-normal text-amber-700">(this refund only)</span>
                  </span>
                  <span className="block text-xs text-gray-500">
                    {oneTime.account_name ? `${oneTime.account_name} — ` : ""}
                    {oneTime.account_number}
                    {oneTime.branch ? ` — ${oneTime.branch}` : ""}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    onOneTime?.(null);
                    if (accountId === "once") onAccount("");
                  }}
                  className="text-xs text-gray-500 underline hover:text-gray-800"
                >
                  Remove
                </button>
              </label>
            )}
          </div>
          {canAdd && (
            <button
              type="button"
              onClick={() => (onAddDetails ? onAddDetails() : setSlideOpen(true))}
              className="mt-2 text-xs font-medium text-gray-700 underline hover:text-gray-900"
            >
              + Add account details
            </button>
          )}
        </>
      )}
      {slideOpen && canAdd && (
        <Modal size="md" stacked flush title="Account details" onClose={() => setSlideOpen(false)} footer={<Button onClick={() => setSlideOpen(false)}>Cancel</Button>}>
          <BankDetailsSlide
            endpoint={`/customers/${customerId}/bank-accounts`}
            makeDefault={noAccounts}
            who="customer"
            what="refund"
            summary={summary ?? { name: "Refund", lines: ["By bank transfer"] }}
            onSaved={(account) => {
              setSlideOpen(false);
              onAdded!(account);
            }}
            onUseOnce={(details) => {
              setSlideOpen(false);
              onOneTime?.(details);
              onAccount("once");
            }}
          />
        </Modal>
      )}
    </FormGroup>
  );
}
