import { useState } from "react";
import AddBankAccountForm, { BankDetails, SavedBankAccount } from "./AddBankAccountForm";

// The "Account details" slide of a payment or refund dialog: a labelled form on the left, and on the right a summary of what is being paid and
// a live preview of the account being typed. Two ways out: save the account to the person (so it is there next time), or use it for this one
// payment / refund only (it is kept on that transaction and nowhere else).
export default function BankDetailsSlide({
  endpoint,
  makeDefault,
  who,
  what,
  summary,
  onSaved,
  onUseOnce,
}: {
  endpoint: string;
  makeDefault: boolean;
  // "supplier" / "customer" — what the account is saved to.
  who: string;
  // "payment" / "refund" — what a one-time account is used for.
  what: string;
  summary: { name: string; lines: string[] };
  onSaved: (account: SavedBankAccount) => void;
  onUseOnce: (details: BankDetails) => void;
}) {
  const [draft, setDraft] = useState<BankDetails>({ bank_name: "", account_name: "", account_number: "", branch: "" });
  const typed = [draft.account_name.trim(), draft.account_number.trim(), draft.branch.trim()].filter(Boolean).join(" — ");
  return (
    <div className="grid h-full grid-cols-1 sm:grid-cols-5">
      <div className="overflow-y-auto border-gray-100 px-6 py-5 sm:col-span-3 sm:border-r">
        <AddBankAccountForm
          variant="page"
          endpoint={endpoint}
          makeDefault={makeDefault}
          saveLabel={`Save to ${who}`}
          useOnceLabel={`Use for this ${what} only`}
          onDraftChange={setDraft}
          onUseOnce={onUseOnce}
          onSaved={onSaved}
        />
      </div>
      <div className="space-y-4 overflow-y-auto bg-gray-50/50 px-5 py-5 sm:col-span-2">
        <div>
          <h3 className="mb-3 text-sm font-semibold text-gray-900">Summary</h3>
          <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
            <p className="text-sm font-medium text-gray-900">{summary.name}</p>
            {summary.lines.map((l) => (
              <p key={l} className="mt-1 text-xs text-gray-500">
                {l}
              </p>
            ))}
          </div>
        </div>
        <div>
          <h3 className="mb-3 text-sm font-semibold text-gray-900">Account</h3>
          <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
            <p className={`text-sm ${draft.bank_name.trim() ? "font-medium text-gray-900" : "text-gray-400"}`}>{draft.bank_name.trim() || "Bank"}</p>
            <p className={`mt-1 text-xs ${typed ? "text-gray-500" : "text-gray-400"}`}>{typed || "Account holder — number"}</p>
          </div>
        </div>
        <div className="space-y-1.5 text-xs text-gray-500">
          <p>
            <span className="font-medium text-gray-700">Save to {who}</span> — kept for next time.
          </p>
          <p>
            <span className="font-medium text-gray-700">Use for this {what} only</span> — noted on this {what}, not saved.
          </p>
        </div>
      </div>
    </div>
  );
}
