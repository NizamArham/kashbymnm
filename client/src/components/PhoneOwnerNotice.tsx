import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle } from "lucide-react";
import { api } from "../lib/api";

export interface PhoneOwner {
  id: number;
  name: string;
  customer_code: string;
}

// Who already has this phone number (null while it's free, half typed, or empty). A number belongs to one customer — it is how a person is
// recognised at the till — so a form that is about to add or change a customer can say so while the number is being typed, before saving
// ever fails. `exceptId` leaves out the customer being edited. The server enforces the same rule when it saves.
export function usePhoneOwner(value: string, exceptId?: number): PhoneOwner | null {
  const [owner, setOwner] = useState<PhoneOwner | null>(null);
  useEffect(() => {
    const trimmed = value.trim();
    if (!trimmed) {
      setOwner(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.get<{ exists: boolean; customer: PhoneOwner | null }>(
          `/customers/check-phone?phone=${encodeURIComponent(trimmed)}${exceptId ? `&except=${exceptId}` : ""}`
        );
        if (!cancelled) setOwner(result.exists && result.customer ? result.customer : null);
      } catch {
        // a courtesy check — saving is checked again by the server
      }
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [value, exceptId]);
  return owner;
}

// The notice under a phone box when the number already belongs to someone: who it is, and a way to carry on with them instead of
// adding a second record — "Use them" where a customer is being picked for a sale, otherwise a link to their page.
export function PhoneOwnerNotice({ owner, onUse }: { owner: PhoneOwner; onUse?: (owner: PhoneOwner) => void }) {
  const navigate = useNavigate();
  return (
    <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
      <AlertTriangle size={14} className="mt-0.5 flex-shrink-0 text-amber-600" />
      <div className="text-xs text-amber-800">
        <p>
          This number already belongs to <strong>{owner.name}</strong> ({owner.customer_code}). A number can only belong to one customer.
        </p>
        <button
          type="button"
          onClick={() => (onUse ? onUse(owner) : navigate(`/customers/${owner.id}`))}
          className="mt-1 font-medium underline hover:text-amber-950"
        >
          {onUse ? `Use ${owner.name} for this sale` : `Open ${owner.name}`}
        </button>
      </div>
    </div>
  );
}
