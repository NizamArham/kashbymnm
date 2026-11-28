import { useEffect, useState, useRef } from "react";
import { Calendar, Check, Search, UserRound, Wallet } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { Customer } from "../lib/types";
import { CASHIER_SEARCH_MIN_CHARS } from "../lib/customerSearch";
import { normalizePhone } from "../lib/phone";
import { formatDateTime } from "../lib/dates";
import { cur } from "../lib/shop";
import { useAdminApproval } from "./AdminApproval";
import { Button, ErrorText, FormGroup, Input, Label, Modal, TabToggle } from "./ui";
import { NewCustomerFields, useNewCustomerForm } from "./NewCustomerForm";
import { PhoneOwner } from "./PhoneOwnerNotice";

// Gives a sale that was rung up as a walk-in its customer afterwards. The same size as the till's "New customer" popup, with two ways in:
//   Existing customer — type a name or phone number and pick them. The search is the private one the till gives a cashier, for everyone: 3 characters
//                       or more, a few people back, phone numbers hidden unless typed in full — there is no list to browse.
//   New customer      — the very same intake form the till uses; the customer is saved, then given the sale.
// Only the customer changes (the invoice, items and money stay as they were) and the customer is given the loyalty points the sale earned. An admin does
// it straight away; a cashier is asked for an admin's password, as for a void.
export interface AssignableSale {
  id: number;
  invoice: string;
  loyalty_points_earned: number;
  is_wholesale?: number | boolean;
  date?: string;
  total?: number;
}

// A finished, fully paid, in-store sale with no customer (and not one whose customer was deleted) can be given one — the same rule the server enforces.
export function canAssignCustomer(sale: {
  customer_id: number | null;
  deleted_customer_snapshot?: string | null;
  is_voided?: number | boolean;
  status?: string;
  sale_type: string;
  payment_status: string;
}): boolean {
  return !sale.customer_id && !sale.deleted_customer_snapshot && !sale.is_voided && sale.status !== "quotation" && sale.sale_type === "in_store" && sale.payment_status === "paid";
}

// An admin can give a plain in-store sale back to Walk-in (the undo of the above). Whether it really can — no return, exchange, store credit or balance
// tied to the customer — is checked by the server, which says why not.
export function canRemoveCustomer(
  sale: { customer_id: number | null; is_voided?: number | boolean; status?: string; sale_type: string; payment_status: string },
  isAdmin: boolean
): boolean {
  return isAdmin && !!sale.customer_id && !sale.is_voided && sale.status !== "quotation" && sale.sale_type === "in_store" && sale.payment_status === "paid";
}

type Mode = "existing" | "new";

export default function AssignCustomerModal({ sale, onClose, onDone }: { sale: AssignableSale; onClose: () => void; onDone: () => void }) {
  const { runWithApproval } = useAdminApproval();

  const [mode, setMode] = useState<Mode>("existing");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Customer[]>([]);
  const [searching, setSearching] = useState(false);
  const [picked, setPicked] = useState<Customer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const searchSeq = useRef(0);
  // A new customer is saved once, even if the admin's password has to be asked for before the sale is given to them.
  const saved = useRef<Customer | null>(null);
  const newForm = useNewCustomerForm(mode === "new");

  const text = query.trim();
  const searchable = text.length >= CASHIER_SEARCH_MIN_CHARS;

  useEffect(() => {
    const seq = ++searchSeq.current;
    if (!searchable) {
      setFound([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      api
        .get<Customer[]>(`/customers/lookup?find=${encodeURIComponent(text)}`)
        .then((rows) => {
          if (seq === searchSeq.current) setFound(rows.filter((c) => !c.is_suspended));
        })
        .catch(() => {
          if (seq === searchSeq.current) setFound([]);
        })
        .finally(() => {
          if (seq === searchSeq.current) setSearching(false);
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [text, searchable]);

  // Moving to "New customer" starts the form from what was typed: digits are a phone number, anything else a name.
  function switchMode(next: Mode) {
    setError(null);
    setNote(null);
    if (next === "new" && !saved.current) {
      const looksLikePhone = text !== "" && !isNaN(Number(text));
      newForm.reset(looksLikePhone ? "" : text, looksLikePhone ? normalizePhone(text) : "");
    }
    setMode(next);
  }

  // The number typed for a new customer already belongs to someone: carry on with them instead.
  async function useExisting(owner: PhoneOwner) {
    try {
      const full = await api.get<Customer>(`/customers/${owner.id}`);
      setPicked(full);
      setQuery(full.name);
      setMode("existing");
    } catch {
      newForm.setError("Couldn't open that customer — search for them by name or number instead.");
    }
  }

  async function assign() {
    setError(null);
    setNote(null);
    if (mode === "existing" && !picked) return;
    setBusy(true);
    try {
      let stopped = false;
      await runWithApproval(async (approval) => {
        let target = mode === "existing" ? picked : saved.current;
        if (!target) {
          target = await newForm.submit();
          if (!target) {
            stopped = true; // the form says why
            return;
          }
          saved.current = target;
        }
        await api.put(`/sales/${sale.id}/customer`, { customer_id: target.id }, { approval });
      });
      if (!stopped) onDone();
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === "needs_approval") {
        // A cancelled password prompt leaves things as they were — except that a new customer, already saved, is now one to pick.
        if (saved.current) {
          setPicked(saved.current);
          setQuery(saved.current.name);
          setMode("existing");
          setNote(`${saved.current.name} is saved. Press Assign to give them this sale.`);
        }
      } else {
        const message = err instanceof ApiRequestError ? err.message : "Couldn't add the customer to this sale";
        if (mode === "new") newForm.setError(message);
        else setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  const canAssign = mode === "existing" ? !!picked : !newForm.blocked;

  return (
    <Modal
      size="lg"
      height="h-[min(38rem,calc(100dvh-2rem))]"
      onClose={onClose}
      title="Assign customer"
      subtitle={`${sale.invoice} · rung up as a walk-in`}
      tabs={
        <TabToggle
          value={mode}
          onChange={switchMode}
          options={[
            { value: "existing", label: "Existing customer" },
            { value: "new", label: "New customer" },
          ]}
        />
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={assign} disabled={busy || !canAssign}>
            {busy ? "Saving..." : mode === "existing" ? "Assign" : "Save & assign"}
          </Button>
        </>
      }
    >
      {mode === "new" ? (
        <NewCustomerFields form={newForm} onUseExisting={useExisting} />
      ) : (
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-[1.5fr_1fr]">
          <div>
            <FormGroup>
              <Label>Name or phone number</Label>
              <div className="relative">
                <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <Input
                  id="assign-customer-search"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setPicked(null);
                    setNote(null);
                  }}
                  className="pl-9"
                  autoFocus
                  autoComplete="off"
                />
              </div>
            </FormGroup>

            {!searchable && <p className="text-sm text-gray-500">Type at least {CASHIER_SEARCH_MIN_CHARS} letters or digits.</p>}
            {searchable && !searching && found.length === 0 && <p className="text-sm text-gray-500">No customer found.</p>}
            {found.length > 0 && (
              <div className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200">
                {found.map((c) => {
                  const selected = picked?.id === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setPicked(c)}
                      className={`flex w-full items-center gap-3 px-3.5 py-3 text-left transition ${selected ? "bg-gray-50" : "hover:bg-gray-50"}`}
                    >
                      <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-gray-100 text-sm font-medium text-gray-600">
                        {c.name.trim().charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-gray-900">{c.name}</span>
                        <span className="block truncate text-xs text-gray-500">{[c.customer_code, c.phone].filter(Boolean).join(" · ")}</span>
                      </span>
                      {selected && <Check size={16} className="flex-shrink-0 text-gray-900" />}
                    </button>
                  );
                })}
              </div>
            )}
            {note && <p className="mt-3 text-sm text-gray-600">{note}</p>}
            {error && <ErrorText>{error}</ErrorText>}
          </div>

          {/* What is being assigned, and what the customer gets — the same kind of card as the new customer preview. */}
          <div className="h-fit rounded-xl border border-gray-100 bg-gray-50 p-4">
            <h4 className="mb-4 flex items-center gap-2 text-sm font-semibold text-gray-900">
              <UserRound size={16} className="text-gray-600" />
              This sale
            </h4>
            <div className="mb-4 border-b border-gray-200 pb-4">
              <p className="text-base font-semibold text-gray-900">{picked ? picked.name : "No customer chosen"}</p>
              <p className="mt-1 text-xs text-gray-500">{picked ? picked.customer_code : "Pick someone from the list"}</p>
            </div>
            <div className="space-y-3 text-sm">
              {sale.date && (
                <div className="flex items-center gap-2">
                  <Calendar size={14} className="text-gray-400" />
                  <span className="text-gray-700">
                    {sale.invoice} · {formatDateTime(sale.date)}
                  </span>
                </div>
              )}
              {sale.total !== undefined && (
                <div className="flex items-center gap-2">
                  <Wallet size={14} className="text-gray-400" />
                  <span className="text-gray-700">
                    {cur()}
                    {sale.total.toLocaleString()}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
