import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { BankDetails, SavedBankAccount, oneTimeBody } from "./AddBankAccountForm";
import BankDetailsSlide from "./BankDetailsSlide";
import { Button, Modal } from "./ui";

// What the server wants to be told about where a transfer goes: a saved account, or details for this one payout only.
export type PayoutAccountBody = { bank_account_id: number } | { one_time_account: ReturnType<typeof oneTimeBody> };

// Where a bank transfer goes — the same box as in the supplier payment and refund dialogs, for the other payout screens: the person's saved
// accounts, an account typed in for this payout only ("one-time"), and "+ Add account details", which opens the Account details slide in a
// popup of its own on top of the current one. The host is told the choice (`null` while none is picked) and sends it with the request.
export default function AccountChooser({
  owner,
  ownerId,
  what,
  summary,
  onChange,
  label = "Send to",
}: {
  owner: "customer" | "supplier";
  ownerId: number | null | undefined;
  // "payment" / "refund" — what a one-time account is used for.
  what: "payment" | "refund";
  // What the slide's summary card shows: who is paid, and a line or two about it.
  summary: { name: string; lines: string[] };
  onChange: (pick: PayoutAccountBody | null) => void;
  label?: string;
}) {
  const [accounts, setAccounts] = useState<SavedBankAccount[]>([]);
  const [picked, setPicked] = useState(""); // an account id, "once", or "" for none
  const [oneTime, setOneTime] = useState<BankDetails | null>(null);
  const [slideOpen, setSlideOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);
  const forced = useRef<string | null>(null); // an account to pick once the list has been read again

  useEffect(() => {
    setLoaded(false);
    if (!ownerId) {
      setAccounts([]);
      setPicked("");
      return;
    }
    let live = true;
    api
      .get<{ bank_accounts?: SavedBankAccount[] }>(`/${owner}s/${ownerId}`)
      .then((full) => {
        if (!live) return;
        const list = full.bank_accounts ?? [];
        setAccounts(list);
        setPicked((cur) => {
          if (forced.current) {
            const f = forced.current;
            forced.current = null;
            return f;
          }
          if (cur === "once" || list.some((a) => String(a.id) === cur)) return cur;
          return String(list.find((a) => a.is_default === 1)?.id ?? list[0]?.id ?? "");
        });
      })
      .catch(() => live && setAccounts([])) // the box just shows "No bank accounts saved"; the server checks for real
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [owner, ownerId, version]);

  // Tell the host what is picked.
  useEffect(() => {
    if (picked === "once" && oneTime) onChange({ one_time_account: oneTimeBody(oneTime) });
    else if (picked && picked !== "once") onChange({ bank_account_id: Number(picked) });
    else onChange(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, oneTime]);

  const rowClass = (on: boolean) =>
    `flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm transition ${on ? "border-black bg-gray-50" : "border-gray-200 hover:border-gray-300"}`;

  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-gray-700">{label}</p>
      {loaded && accounts.length === 0 && !oneTime && <p className="mb-1.5 text-xs text-gray-500">No bank accounts saved</p>}
      <div className="space-y-1.5">
        {accounts.map((a) => (
          <label key={a.id} className={rowClass(picked === String(a.id))}>
            <input type="radio" name={`payout-${owner}-${ownerId}`} checked={picked === String(a.id)} onChange={() => setPicked(String(a.id))} className="mt-0.5" />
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
          <label className={rowClass(picked === "once")}>
            <input type="radio" name={`payout-${owner}-${ownerId}`} checked={picked === "once"} onChange={() => setPicked("once")} className="mt-0.5" />
            <span className="flex-1">
              <span className="font-medium text-gray-900">
                {oneTime.bank_name} <span className="text-xs font-normal text-amber-700">(one-time)</span>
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
                setOneTime(null);
                if (picked === "once") setPicked(String(accounts.find((a) => a.is_default === 1)?.id ?? accounts[0]?.id ?? ""));
              }}
              className="text-xs text-gray-500 underline hover:text-gray-800"
            >
              Remove
            </button>
          </label>
        )}
      </div>
      {!!ownerId && (
        <button type="button" onClick={() => setSlideOpen(true)} className="mt-2 text-xs font-medium text-gray-700 underline hover:text-gray-900">
          + Add account details
        </button>
      )}
      {slideOpen && !!ownerId && (
        <Modal size="md" stacked flush title="Account details" onClose={() => setSlideOpen(false)} footer={<Button onClick={() => setSlideOpen(false)}>Cancel</Button>}>
          <BankDetailsSlide
            endpoint={`/${owner}s/${ownerId}/bank-accounts`}
            makeDefault={accounts.length === 0}
            who={owner}
            what={what}
            summary={summary}
            onSaved={(account) => {
              setSlideOpen(false);
              forced.current = String(account.id);
              setVersion((v) => v + 1);
            }}
            onUseOnce={(details) => {
              setSlideOpen(false);
              setOneTime(details);
              setPicked("once");
            }}
          />
        </Modal>
      )}
    </div>
  );
}
