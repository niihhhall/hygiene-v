/**
 * Country name/alias → ISO 3166-1 alpha-2. Keys are lowercase with punctuation removed
 * (see `countryKey`). Covers the markets fractional-CFO leads realistically come from;
 * anything unmapped is kept uppercase and flagged by the normalizer.
 */
export const COUNTRY_ALIASES: Readonly<Record<string, string>> = {
  us: "US",
  usa: "US",
  "united states": "US",
  "united states of america": "US",
  america: "US",
  ca: "CA",
  canada: "CA",
  gb: "GB",
  uk: "GB",
  "united kingdom": "GB",
  "great britain": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  ie: "IE",
  ireland: "IE",
  au: "AU",
  australia: "AU",
  nz: "NZ",
  "new zealand": "NZ",
  in: "IN",
  india: "IN",
  sg: "SG",
  singapore: "SG",
  ae: "AE",
  uae: "AE",
  "united arab emirates": "AE",
  za: "ZA",
  "south africa": "ZA",
  de: "DE",
  germany: "DE",
  fr: "FR",
  france: "FR",
  nl: "NL",
  netherlands: "NL",
  es: "ES",
  spain: "ES",
  mx: "MX",
  mexico: "MX",
  ph: "PH",
  philippines: "PH",
};

export function countryKey(value: string): string {
  return value.toLowerCase().replace(/[.,]/g, "").replace(/\s+/g, " ").trim();
}
