import { badRequest } from "../errors";
import type { RequisitePreset } from "./types";

const countries = new Set(("AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW").split(" "));

// SWIFT ISO 13616 registry. Some nationally registered formats cover dependent territories.
export const ibanLengths: Readonly<Record<string, number>> = Object.fromEntries(
  ("AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30").split(" ").map(entry => [entry.slice(0, 2), Number(entry.slice(2))]),
);

// UPU postal addressing formats. The UAE and Qatar have no national postcode format.
export const postalRules: Readonly<Record<string, { pattern: string; hint: string }>> = {
  EG: { pattern: "^(?:[0-9]{5}|[0-9]{7})$", hint: "5 or 7 digits" },
  SA: { pattern: "^[0-9]{5}$", hint: "5 digits" },
  JO: { pattern: "^[0-9]{5}$", hint: "5 digits" },
  KW: { pattern: "^[0-9]{5}$", hint: "5 digits" },
  BH: { pattern: "^[0-9]{3,4}$", hint: "3 or 4 digits" },
  OM: { pattern: "^[0-9]{3}$", hint: "3 digits" },
  US: { pattern: "^[0-9]{5}(?:-[0-9]{4})?$", hint: "12345 or 12345-6789" },
  GB: { pattern: "^(?:GIR 0AA|[A-Z]{1,2}[0-9][0-9A-Z]? [0-9][ABD-HJLNP-UW-Z]{2})$", hint: "SW1A 1AA" },
  DE: { pattern: "^[0-9]{5}$", hint: "5 digits" },
  FR: { pattern: "^[0-9]{5}$", hint: "5 digits" },
};

export const compact = (value: string) => value.toUpperCase().replace(/\s/g, "");
export const validCountry = (country: string) => countries.has(country);
export const countryCodes = [...countries];

// ISO 4217 currency, fund and precious metal codes used for denominations.
export const currencyCodes = "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CLF CLP CNY COP COU CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYI UYU UYW UZS VED VES VND VUV WST XAF XAG XAU XBA XBB XBC XBD XCD XCG XDR XOF XPD XPF XPT XSU XUA YER ZAR ZMW ZWG".split(" ");
const currencies = new Set(currencyCodes);

export function validIban(value: string, country: string) {
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(value) ||
      value.slice(0, 2) !== country || value.length !== ibanLengths[country]) return false;
  let remainder = 0;
  for (const character of value.slice(4) + value.slice(0, 4)) {
    const code = character.charCodeAt(0);
    remainder = code >= 65 ? (remainder * 100 + code - 55) % 97 : (remainder * 10 + code - 48) % 97;
  }
  return remainder === 1;
}

export function validBic(value: string) {
  return /^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/.test(value) && validCountry(value.slice(4, 6));
}

export function validLuhn(value: string) {
  let sum = 0;
  for (let index = value.length - 1; index >= 0; index--) {
    const digit = Number(value[index]);
    const term = (value.length - index) % 2 === 0 ? digit * 2 : digit;
    sum += term > 9 ? term - 9 : term;
  }
  return sum % 10 === 0;
}

type Field = RequisitePreset["fields"][number];
type FieldError = { field: string; code: string; message: string };

export function invalidFields(code: string, fields: FieldError[]): never {
  throw badRequest(code, fields[0].message, { field: fields[0].field, fields });
}

export function invalidField(code: string, field: string, message: string): never {
  return invalidFields(code, [{ field, code, message }]);
}

export function countryCode(value: unknown) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!validCountry(code)) invalidField("COUNTRY_INVALID", "countryCode", "Choose a valid ISO country code.");
  return code;
}

export function currencyCode(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!currencies.has(code)) invalidField("BANK_DATA_INVALID", "currencyCode", "Choose a valid ISO currency code.");
  return code;
}

export function postalCode(value: string | null | undefined, country: string) {
  if (!value?.trim()) return null;
  const normalized = country === "GB" ? compact(value).replace(/(.{3})$/, " $1") : value.trim();
  const rule = postalRules[country];
  if (rule && !new RegExp(rule.pattern).test(normalized)) {
    invalidField("POSTAL_CODE_INVALID", "postalCode", `Enter a valid postal code (${rule.hint}).`);
  }
  return normalized;
}

export function bankIdentifier(value: unknown, country: string, kind?: "IBAN" | "LOCAL") {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const normalized = compact(trimmed);
  // Keep the existing accountNumber API and infer an IBAN for clients that predate accountKind.
  const iban = kind === "IBAN" || (kind !== "LOCAL" && /^[A-Z]{2}[0-9]{2}/.test(normalized));
  if (iban ? !validIban(normalized, country) : !/^[A-Za-z0-9][A-Za-z0-9 -]{3,63}$/.test(trimmed)) {
    invalidField("BANK_DATA_INVALID", "accountNumber", iban
      ? "Enter an IBAN with the bank country's prefix, registered length and valid check digits."
      : "Enter a local account number with 4 to 64 letters, digits, spaces or hyphens.");
  }
  return { accountNumber: iban ? normalized : trimmed, accountKind: iban ? "IBAN" as const : "LOCAL" as const };
}

export function validateValues(preset: RequisitePreset, values: Record<string, unknown>) {
  const fields: FieldError[] = [];
  const output: Record<string, unknown> = {};
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    invalidField("REQUISITE_INVALID", "values", "Enter the legal identity fields.");
  }
  for (const field of preset.fields) {
    const raw = Object.hasOwn(values, field.code) ? values[field.code] : undefined;
    const normalizeText = (text: string) =>
      field.validation?.normalize === "COMPACT" ? compact(text)
        : field.validation?.normalize === "UPPERCASE" ? text.trim().toUpperCase() : text.trim();
    const value = typeof raw === "string"
      ? normalizeText(raw)
      : field.multiple && Array.isArray(raw)
        ? raw.map(item => typeof item === "string" ? normalizeText(item) : item)
        : raw;
    const empty = value === undefined || value === null || value === "" || (field.multiple && Array.isArray(value) && value.length === 0);
    if (empty && !field.required) continue;
    if (empty || !validValue(field, value)) {
      fields.push({ field: field.code, code: empty ? "REQUIRED" : "INVALID_FORMAT", message: empty
        ? `${field.label} is required.`
        : `Enter a valid ${field.label.toLowerCase()}${field.validation?.hint ? ` (${field.validation.hint})` : ""}.` });
    } else output[field.code] = value;
  }
  for (const field of Object.keys(values)) {
    if (!preset.fields.some(item => item.code === field)) fields.push({ field, code: "UNKNOWN_FIELD", message: "This field is outside the selected preset." });
  }
  if (preset.workspaceId === null && preset.countryCode === "FR" &&
      typeof output.siret === "string" && typeof output.registrationNumber === "string" &&
      !output.siret.startsWith(output.registrationNumber)) {
    fields.push({ field: "siret", code: "INVALID_FORMAT", message: "The first nine digits of the SIRET must match the SIREN." });
  }
  if (fields.length) invalidFields("REQUISITE_INVALID", fields);
  return output;
}

function validValue(field: Field, value: unknown): boolean {
  if (field.multiple) return Array.isArray(value) && value.length > 0 && value.every(item => validValue({ ...field, multiple: false }, item));
  const string = typeof value === "string" ? value : "";
  switch (field.type.toUpperCase()) {
    case "TEXT": if (!string) return false; break;
    case "INTEGER": if (!Number.isInteger(value) && !/^-?[0-9]+$/.test(string)) return false; break;
    case "DECIMAL": if (!Number.isFinite(value) && !/^-?[0-9]+(?:\.[0-9]+)?$/.test(string)) return false; break;
    case "BOOLEAN": if (typeof value !== "boolean") return false; break;
    case "EMAIL": if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(string)) return false; break;
    case "DATE": {
      const date = new Date(string);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(string) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== string) return false;
      break;
    }
    default: return false;
  }
  const rule = field.validation;
  if (rule?.pattern && !new RegExp(rule.pattern, "u").test(String(value))) return false;
  if (rule?.checksum === "LUHN" && !validLuhn(string)) {
    // INSEE assigns La Poste SIRETs using an exception to standard Luhn.
    return string.length === 14 && string.startsWith("356000000") &&
      [...string].reduce((sum, digit) => sum + Number(digit), 0) % 5 === 0;
  }
  return true;
}
