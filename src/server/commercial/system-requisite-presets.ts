import type { RequisitePreset } from "./types";

type Field = RequisitePreset["fields"][number];
const text = (code: string, label: string, required = false, helpText?: string): Field => ({
  code, label, type: "TEXT", required, helpText, protected: true,
  validation: { pattern: "^.{1,200}$", hint: "up to 200 characters" },
});
const identifier = (code: string, label: string, pattern: string, hint: string, required = false, checksum?: "LUHN"): Field => ({
  ...text(code, label, required),
  validation: { pattern, hint, normalize: "COMPACT", checksum },
});
const digits = (code: string, label: string, length: number, required = false) =>
  identifier(code, label, `^[0-9]{${length}}$`, `${length} digits`, required);
const registration = (label = "Commercial registration (CR) number") => text("registrationNumber", label, true, "Enter the number shown on the registration certificate.");
const tradeName = text("tradeName", "Trade name", false, "Enter the registered trading name if it differs from the legal name.");
const egyTax = digits("taxId", "Tax registration number", 9);
const saTax = digits("taxId", "ZATCA tax identification number", 10);
const saVat = identifier("vatNumber", "VAT registration number", "^3[0-9]{13}3$", "15 digits, beginning and ending with 3");
const aeVat = digits("vatNumber", "VAT tax registration number (TRN)", 15);
const aeTax = digits("taxId", "Federal Tax Authority tax identification number (TIN)", 10);
const joTax = text("taxId", "Income and Sales Tax Department tax number");
const kwTax = text("taxId", "Tax registration number");
const qaTax = digits("taxId", "Tax identification number (TIN)", 11);
const bhVat = digits("vatNumber", "VAT account number", 15);
const omVat = identifier("vatNumber", "VAT identification number (VATIN)", "^OM[0-9]{10}$", "OM followed by 10 digits");
const omTax = text("taxId", "Tax card number");
const ein = identifier("taxId", "Employer identification number (EIN)", "^[0-9]{2}-[0-9]{7}$", "12-3456789");
const gbVat = identifier("vatNumber", "VAT registration number", "^(?:GB)?[0-9]{9}(?:[0-9]{3})?$", "9 digits, or 12 for a branch. GB prefix optional.");
const deVat = identifier("vatNumber", "VAT identification number (USt-IdNr.)", "^DE[0-9]{9}$", "DE followed by 9 digits");
const deTax = identifier("taxId", "Tax number (Steuernummer)", "^(?:[0-9]{10,13}|[0-9]{2,4}/[0-9]{3}/[0-9]{4,5})$", "regional format or 13-digit ELSTER format");
const frSiren = identifier("registrationNumber", "SIREN", "^[0-9]{9}$", "9 digits with a valid check digit", true, "LUHN");
const frSiret = identifier("siret", "SIRET", "^[0-9]{14}$", "14 digits with a valid check digit", false, "LUHN");
const frVat = identifier("vatNumber", "Intra-community VAT number", "^FR[0-9A-HJ-NP-Z]{2}[0-9]{9}$", "FR, a two-character key and 9 SIREN digits");

// VAT and other registrations that apply only to registered persons are optional.
const definitions: Array<[string, string, Field[], Field[]]> = [
  ["EG", "Egypt", [registration(), { ...egyTax, required: true }], [egyTax]],
  ["SA", "Saudi Arabia", [digits("registrationNumber", "Commercial registration (CR) number", 10, true), saTax, saVat], [saTax, saVat]],
  ["AE", "United Arab Emirates", [registration("Trade licence number"), aeTax, aeVat], [aeTax, aeVat]],
  ["JO", "Jordan", [registration("Company registration number"), joTax], [joTax]],
  ["KW", "Kuwait", [registration(), kwTax], [kwTax]],
  ["QA", "Qatar", [registration(), qaTax], [qaTax]],
  ["BH", "Bahrain", [registration(), bhVat], [bhVat]],
  ["OM", "Oman", [registration(), omTax, omVat], [omTax, omVat]],
  ["US", "United States", [text("registrationNumber", "State business registration number"), { ...ein, required: true }], [ein]],
  ["GB", "United Kingdom", [identifier("registrationNumber", "Companies House company number", "^(?:[0-9]{8}|[A-Z]{2}[0-9]{6}|[A-Z]{2}[0-9]{5}[A-Z])$", "8 characters including any leading zeroes", true), gbVat], [gbVat]],
  ["DE", "Germany", [text("registryCourt", "Register court (Registergericht)"), text("registrationNumber", "Commercial register number (HRA/HRB)"), deTax, deVat], [deTax, deVat]],
  ["FR", "France", [frSiren, frSiret, frVat], [{ ...frSiren, required: false }, frSiret, frVat]],
];

export const systemRequisitePresets: RequisitePreset[] = definitions.flatMap(([countryCode, name, company, individual], index) =>
  (["COMPANY", "INDIVIDUAL"] as const).map((entityTypeCode, typeIndex) => ({
    id: `f80b196d-448d-47c2-a2c9-${String(index * 2 + typeIndex + 1).padStart(12, "0")}`,
    workspaceId: null, countryCode, entityTypeCode, active: true, version: 1,
    name: `${name} · ${entityTypeCode === "COMPANY" ? "Legal entity" : "Individual"}`,
    fields: [
      text("legalName", entityTypeCode === "COMPANY" ? "Legal name" : "Full legal name", true),
      tradeName,
      ...(entityTypeCode === "COMPANY" ? company : individual),
    ],
  })),
);
