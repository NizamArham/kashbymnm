import { useState } from "react";
import { countryNames, homeCountry, isInternational } from "../lib/address";
import { CityPicker } from "./CityPicker";
import { Dropdown, FormGroup, Input, Label } from "./ui";

const OTHER = "__other__";

// The Country and City boxes of an address form. The shop's own country (the default) picks the city from the list of post offices when that
// is Sri Lanka (the one list built in); anywhere else the city is typed in, and a country that isn't in the list can be typed too.
// `country` is "" for the shop's own country, otherwise the country's name.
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
  const [typingOther, setTypingOther] = useState(() => isInternational(country) && !countryNames().includes(country));
  const abroad = typingOther || isInternational(country);
  const selected = typingOther ? OTHER : country || homeCountry();

  function choose(value: string) {
    // The city of one country means nothing in another, so it starts again.
    onCity("");
    if (value === OTHER) {
      setTypingOther(true);
      onCountry("");
      return;
    }
    setTypingOther(false);
    onCountry(value === homeCountry() ? "" : value);
  }

  return (
    <>
      <FormGroup>
        <Label>Country</Label>
        <Dropdown
          value={selected}
          onChange={choose}
          searchable
          options={[...countryNames().map((name) => ({ value: name, label: name })), { value: OTHER, label: "Other country…" }]}
        />
        {typingOther && (
          <Input className="mt-2" placeholder="Country name" value={country} onChange={(e) => onCountry(e.target.value)} />
        )}
      </FormGroup>
      <FormGroup>
        <Label>{abroad || homeCountry() !== "Sri Lanka" ? "City / town" : "City"}</Label>
        {abroad || homeCountry() !== "Sri Lanka" ? <Input placeholder="City or town" value={city} onChange={(e) => onCity(e.target.value)} /> : <CityPicker value={city} onChange={onCity} />}
      </FormGroup>
    </>
  );
}
