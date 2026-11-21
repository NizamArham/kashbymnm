import { useState } from "react";
import { COUNTRY_NAMES, HOME_COUNTRY, isInternational } from "../lib/address";
import { CityPicker } from "./CityPicker";
import { Dropdown, FormGroup, Input, Label } from "./ui";

const OTHER = "__other__";

// The Country and City boxes of an address form. Sri Lanka (the default) picks the city from the list of post offices; anywhere else the
// city is typed in, and a country that isn't in the list can be typed too. `country` is "" for Sri Lanka, otherwise the country's name.
// Renders two form groups, so it sits inside whatever grid the form already uses.
export function CountryCityFields({
  country,
  onCountry,
  city,
  onCity,
}: {
  country: string;
  onCountry: (country: string) => void;
  city: string;
  onCity: (city: string) => void;
}) {
  const [typingOther, setTypingOther] = useState(() => isInternational(country) && !COUNTRY_NAMES.includes(country));
  const abroad = typingOther || isInternational(country);
  const selected = typingOther ? OTHER : country || HOME_COUNTRY;

  function choose(value: string) {
    // The city of one country means nothing in another, so it starts again.
    onCity("");
    if (value === OTHER) {
      setTypingOther(true);
      onCountry("");
      return;
    }
    setTypingOther(false);
    onCountry(value === HOME_COUNTRY ? "" : value);
  }

  return (
    <>
      <FormGroup>
        <Label>Country</Label>
        <Dropdown
          value={selected}
          onChange={choose}
          searchable
          options={[...COUNTRY_NAMES.map((name) => ({ value: name, label: name })), { value: OTHER, label: "Other country…" }]}
        />
        {typingOther && (
          <Input className="mt-2" placeholder="Country name" value={country} onChange={(e) => onCountry(e.target.value)} />
        )}
      </FormGroup>
      <FormGroup>
        <Label>{abroad ? "City / town" : "City"}</Label>
        {abroad ? <Input placeholder="City or town" value={city} onChange={(e) => onCity(e.target.value)} /> : <CityPicker value={city} onChange={onCity} />}
      </FormGroup>
    </>
  );
}
