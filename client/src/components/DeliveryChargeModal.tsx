import { useState } from "react";
import { api, ApiRequestError } from "../lib/api";
import { Delivery } from "../lib/types";
import { partnerLabel } from "../lib/delivery";
import { Button, ErrorText, FormGroup, Label, Modal, MoneyInput } from "./ui";
import { useAdminApproval } from "./AdminApproval";

// Enter the delivery charge of a parcel going abroad. Checkout doesn't price those — a Sri Lankan tariff means nothing overseas — so the
// order was made with no delivery charge, and the courier's real charge is typed in here once it is known. Saving works out what is to be
// collected on delivery again, like checkout would have. Also the place to correct a charge that was entered wrongly, until the parcel
// is delivered.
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
  // A charge already on the order is being corrected; otherwise it is being added.
  const editing = !delivery.charge_pending;
  const [paidBy, setPaidBy] = useState<"customer" | "shop">(editing && delivery.is_free_delivery ? "shop" : "customer");
  const [charge, setCharge] = useState(editing && !delivery.is_free_delivery && delivery.delivery_fee > 0 ? String(delivery.delivery_fee) : "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const name = delivery.delivery_partner ? partnerLabel(delivery.delivery_partner) : "the courier";
  const where = delivery.country?.trim();

  async function handleSave() {
    const amount = parseFloat(charge);
    if (paidBy === "customer" && !(amount > 0)) {
      setError("Enter the delivery charge.");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      // The charge is money: a cashier gets an admin-password prompt here.
      await runWithApproval((approval) =>
        api.put(`/deliveries/${delivery.id}/charge`, { paid_by: paidBy, ...(paidBy === "customer" ? { delivery_charge: amount } : {}) }, { approval })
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
            {saving ? "Saving..." : "Save charge"}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-xs text-gray-500">
        This parcel is going abroad, so the delivery wasn't priced at checkout. Enter what {name} charges for it.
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
      {paidBy === "customer" ? (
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
