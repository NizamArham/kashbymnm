import { useState } from "react";
import { api, ApiRequestError } from "../lib/api";
import { Delivery } from "../lib/types";
import { partnerLabel, partnerTakesNoCod, useDeliveryPartners } from "../lib/delivery";
import { Button, ErrorText, FormGroup, Label, Modal, MoneyInput } from "./ui";
import { useAdminApproval } from "./AdminApproval";

const money = (n: number) => `Rs. ${n.toLocaleString()}`;

// Enter the delivery charge of a parcel going abroad. Checkout doesn't price those — a Sri Lankan tariff means nothing overseas — so the
// order was made with no delivery charge, and the courier's real fare is typed in here once it is known. Also the place to correct a fare
// that was entered wrongly, until the parcel is delivered.
//
// Where the courier collects cash at the door, saving works out what is to be collected on delivery again, like checkout would have.
// A courier that takes no COD (EMS) collects nothing: the customer settles the charge with us directly, so this also records what they
// have already paid us toward it — and shows what is still owed, or left over, once the exact fare is set against it.
export default function DeliveryChargeModal({
  delivery,
  onClose,
  onSaved,
}: {
  delivery: Delivery;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const { runWithApproval } = useAdminApproval();
  const { partners } = useDeliveryPartners();
  const noCod = partnerTakesNoCod(partners.find((p) => p.code === delivery.delivery_partner));
  // A charge already on the order is being corrected; otherwise it is being added.
  const editing = !delivery.charge_pending;
  const [paidBy, setPaidBy] = useState<"customer" | "shop">(editing && delivery.is_free_delivery ? "shop" : "customer");
  const knownFare = delivery.actual_fare ?? (delivery.delivery_fee > 0 ? delivery.delivery_fee : null);
  const [charge, setCharge] = useState(editing && knownFare ? String(knownFare) : "");
  const [advance, setAdvance] = useState(delivery.charge_advance ? String(delivery.charge_advance) : "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const name = delivery.delivery_partner ? partnerLabel(delivery.delivery_partner) : "the courier";
  const where = delivery.country?.trim();

  const fare = parseFloat(charge) || 0;
  const paid = parseFloat(advance) || 0;
  const billed = paidBy === "customer" ? fare : 0;
  const balance = billed - paid;

  async function handleSave() {
    if (paidBy === "customer" && !(fare > 0)) {
      setError(noCod ? "Enter the exact fare." : "Enter the delivery charge.");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      // The charge is money: a cashier gets an admin-password prompt here.
      await runWithApproval((approval) =>
        api.put(
          `/deliveries/${delivery.id}/charge`,
          { paid_by: paidBy, ...(fare > 0 ? { delivery_charge: fare } : {}), ...(noCod ? { charge_advance: paid } : {}) },
          { approval }
        )
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to save the delivery charge");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      size="md"
      stacked
      onClose={onClose}
      title={editing ? "Change delivery charge" : "Add delivery charge"}
      subtitle={`${delivery.invoice} · ${name}${where ? ` · to ${where}` : ""}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={handleSave} disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-xs text-gray-500">
        {noCod
          ? `This parcel is going abroad, so the delivery wasn't priced at checkout. ${name} doesn't collect cash on delivery, so nothing is collected at the door — the charge is settled between you and the customer. Enter the exact fare once you know it, and what they have paid you toward it so far.`
          : `This parcel is going abroad, so the delivery wasn't priced at checkout. Enter what ${name} charges for it.`}
      </p>
      <FormGroup>
        <Label>Who pays for the delivery?</Label>
        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              { value: "customer", label: "Charge the customer" },
              { value: "shop", label: "Free — we pay" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setPaidBy(opt.value)}
              className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${
                paidBy === opt.value ? "border-black bg-black text-white" : "border-gray-300 text-gray-700 hover:border-gray-400"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </FormGroup>

      {noCod ? (
        <>
          <FormGroup>
            <Label>{paidBy === "customer" ? "Exact fare (Rs.)" : "Exact fare we pay (Rs., optional)"}</Label>
            <MoneyInput value={charge} onChange={setCharge} placeholder="0" />
            <p className="mt-1.5 text-xs text-gray-500">
              {paidBy === "customer"
                ? "What the courier actually charged — checked at the counter after shipping. This is what the customer is charged."
                : "Kept as your cost on this order. The customer isn't charged anything."}
            </p>
          </FormGroup>
          <FormGroup>
            <Label>Customer has paid you toward delivery so far (Rs.)</Label>
            <MoneyInput value={advance} onChange={setAdvance} placeholder="0" />
          </FormGroup>
          {(fare > 0 || paid > 0) && (
            <div className="mb-3 space-y-1 rounded-lg bg-gray-50 px-3 py-2 text-sm">
              <div className="flex justify-between">
                <span className="text-gray-600">Charged to the customer</span>
                <span className="font-medium tabular-nums">{money(billed)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">Paid by them so far</span>
                <span className="font-medium tabular-nums">{money(paid)}</span>
              </div>
              <div className="flex justify-between border-t border-gray-200 pt-1">
                <span className="font-medium text-gray-900">{balance > 0 ? "Still to collect from them" : balance < 0 ? "Left over — give back" : "Settled"}</span>
                <span className={`font-semibold tabular-nums ${balance > 0 ? "text-amber-700" : "text-gray-900"}`}>{balance === 0 ? "Rs. 0" : money(Math.abs(balance))}</span>
              </div>
            </div>
          )}
          <p className="mb-3 text-xs text-gray-500">This only records the figures on the order — it doesn't touch the Cash book. Add the cash you take or hand back there.</p>
        </>
      ) : paidBy === "customer" ? (
        <FormGroup>
          <Label>Delivery charge (Rs.)</Label>
          <MoneyInput value={charge} onChange={setCharge} placeholder="0" />
          <p className="mt-1.5 text-xs text-gray-500">
            Added to what the customer owes on this order{delivery.delivery_fee > 0 ? ` (currently Rs. ${delivery.delivery_fee.toLocaleString()})` : ""}, so it
            is part of what's collected on delivery.
          </p>
        </FormGroup>
      ) : (
        <p className="mb-3 text-xs text-gray-500">Nothing is charged to the customer for delivery. An admin's password is asked for this at the till.</p>
      )}
      {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}
