import { useState } from "react";
import { Phone, MapPin, UserRound } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { Customer, CustomerGender } from "../lib/types";
import { normalizePhone, phoneError } from "../lib/phone";
import { addressText } from "../lib/address";
import { Dropdown, ErrorText, FormGroup, Input, Label } from "./ui";
import PhoneInput from "./PhoneInput";
import { PhoneOwner, PhoneOwnerNotice, usePhoneOwner } from "./PhoneOwnerNotice";
import { CountryCityFields } from "./CountryCityFields";

// The "New customer" intake form, one for the whole system: the till and the assign-a-customer popup both use it, so a customer is added the same way
// wherever it happens. Name and one phone number are required; a second number, gender and an address are optional. A phone number belongs to one
// customer, so while it is being typed the form says whose it already is (and lets you carry on with them instead).
//
// `useNewCustomerForm` holds the fields and does the saving; `NewCustomerFields` draws them (with a live preview card on the right). The screen that
// uses them owns the popup, its buttons and what happens with the saved customer.
export function useNewCustomerForm(active: boolean) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [phone2, setPhone2] = useState("");
  const [gender, setGender] = useState<CustomerGender>("unspecified");
  const [addr1, setAddr1] = useState("");
  const [addr2, setAddr2] = useState("");
  const [city, setCity] = useState("");
  const [country, setCountry] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const phoneOwner = usePhoneOwner(active ? phone : "");
  const phone2Owner = usePhoneOwner(active ? phone2 : "");

  // A fresh form, optionally starting from what was typed in a search.
  function reset(startName = "", startPhone = "") {
    setName(startName);
    setPhone(startPhone);
    setPhone2("");
    setGender("unspecified");
    setAddr1("");
    setAddr2("");
    setCity("");
    setCountry("");
    setError(null);
  }

  // Saves the customer (and their address, if one was typed). Returns them, or null with the reason in `error`.
  async function submit(): Promise<Customer | null> {
    setError(null);
    if (!name.trim()) {
      setError("Name is required");
      return null;
    }
    if (!phone.trim()) {
      setError("At least one phone number is required");
      return null;
    }
    const badPhone = phoneError(phone) ?? phoneError(phone2);
    if (badPhone) {
      setError(badPhone);
      return null;
    }
    setSubmitting(true);
    try {
      const created = await api.post<Customer>("/customers", {
        name: name.trim(),
        phone: normalizePhone(phone),
        phone2: normalizePhone(phone2) || undefined,
        gender,
      });
      if (addr1.trim() || city.trim()) {
        await api.post(`/customers/${created.id}/addresses`, {
          address_line1: addr1.trim() || undefined,
          address_line2: addr2.trim() || undefined,
          city: city.trim() || undefined,
          country: country.trim() || undefined,
          is_default: true,
        });
      }
      return created;
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to add customer");
      return null;
    } finally {
      setSubmitting(false);
    }
  }

  return {
    name, setName, phone, setPhone, phone2, setPhone2, gender, setGender, addr1, setAddr1, addr2, setAddr2, city, setCity, country, setCountry,
    error, setError, submitting, phoneOwner, phone2Owner,
    // Saving would clash with an existing customer's number.
    blocked: !!phoneOwner || !!phone2Owner,
    reset,
    submit,
  };
}

export type NewCustomerForm = ReturnType<typeof useNewCustomerForm>;

export function NewCustomerFields({ form, onUseExisting }: { form: NewCustomerForm; onUseExisting: (owner: PhoneOwner) => void }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-[1.5fr_1fr] gap-5">
      <div className="space-y-3">
        <FormGroup>
          <Label>Name</Label>
          <Input value={form.name} onChange={(e) => form.setName(e.target.value)} autoFocus />
        </FormGroup>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FormGroup>
            <Label>Phone</Label>
            <PhoneInput value={form.phone} onChange={form.setPhone} />
          </FormGroup>
          <FormGroup>
            <Label>Phone 2 (optional)</Label>
            <PhoneInput value={form.phone2} onChange={form.setPhone2} />
          </FormGroup>
        </div>
        {form.phoneOwner && <PhoneOwnerNotice owner={form.phoneOwner} onUse={onUseExisting} />}
        {form.phone2Owner && <PhoneOwnerNotice owner={form.phone2Owner} onUse={onUseExisting} />}
        <FormGroup>
          <Label>Gender</Label>
          <Dropdown
            value={form.gender}
            onChange={(v) => form.setGender(v as CustomerGender)}
            options={[
              { value: "unspecified", label: "Unspecified" },
              { value: "male", label: "Male" },
              { value: "female", label: "Female" },
            ]}
          />
        </FormGroup>
        <FormGroup>
          <Label>Address line 1</Label>
          <Input value={form.addr1} onChange={(e) => form.setAddr1(e.target.value)} />
        </FormGroup>
        <FormGroup>
          <Label>Address line 2</Label>
          <Input value={form.addr2} onChange={(e) => form.setAddr2(e.target.value)} />
        </FormGroup>
        {form.error && <ErrorText>{form.error}</ErrorText>}
      </div>

      <div>
        <div className="bg-gray-50 border border-gray-100 rounded-xl p-4 h-fit">
          <h4 className="text-sm font-semibold text-gray-900 mb-4 flex items-center gap-2">
            <UserRound size={16} className="text-gray-600" />
            Customer Preview
          </h4>
          <div className="mb-4 pb-4 border-b border-gray-200">
            <p className="text-base font-semibold text-gray-900">{form.name.trim() || "New customer"}</p>
            <p className="text-xs text-gray-500 mt-1">Preview updates as you type</p>
          </div>
          <div className="space-y-3 text-sm">
            <div className="flex items-center gap-2">
              <Phone size={14} className="text-gray-400" />
              <span className="text-gray-700">{form.phone.trim() || "No primary phone"}</span>
            </div>
            {form.phone2.trim() && (
              <div className="flex items-center gap-2">
                <Phone size={14} className="text-gray-400" />
                <span className="text-gray-700">{form.phone2.trim()}</span>
              </div>
            )}
            <div className="flex items-start gap-2">
              <MapPin size={14} className="text-gray-400 mt-0.5" />
              <span className="text-gray-700">
                {addressText({ address_line1: form.addr1.trim(), address_line2: form.addr2.trim(), city: form.city.trim(), country: form.country }) || "No address added"}
              </span>
            </div>
          </div>
        </div>

        {/* City sits below the preview card, not in the field list on the left — it's the last field there, so opening its ~2,100-option dropdown gets
            cramped against the modal's edge. This column stretches to match the taller left column, so there's already clear room below for that
            dropdown to open into without extra spacing. */}
        <div className="mt-4 space-y-4">
          <CountryCityFields country={form.country} onCountry={form.setCountry} city={form.city} onCity={form.setCity} />
        </div>
      </div>
    </div>
  );
}
