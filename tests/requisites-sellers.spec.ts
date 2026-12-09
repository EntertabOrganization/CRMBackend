import { NextRequest } from "next/server";
import { GET as readEstimateSnapshot } from "@/app/api/v1/estimates/[id]/party-snapshots/route";
import { GET as readInvoiceSnapshot } from "@/app/api/v1/invoices/[id]/party-snapshots/route";
import { GET as listBankAccountsRoute } from "@/app/api/v1/requisites/[id]/bank-accounts/route";
import { POST as createCompanyRequisite } from "@/app/api/v1/crm/companies/[id]/requisites/route";
import { POST as setSellerDefault } from "@/app/api/v1/seller-companies/[id]/set-default/route";
import * as context from "@/src/server/app-context";
import * as persistence from "@/src/server/persistence";
import { actorOf, addMember, expectAppError, fullApp, otherTenant } from "./support/domain";

afterEach(() => jest.restoreAllMocks());

async function fixture() {
  const fx = await fullApp();
  const { app, workspace, user } = fx;
  const actor = actorOf(app, user, workspace.id);
  const { requisites, commerce } = app.commercialPack;
  const company = (name: string) => app.crmCore.createCompany(user, workspace.id, { name });
  const seller = company("Old Seller Ltd");
  const buyer = company("Buyer Ltd");
  const findPreset = (country: string, entityTypeCode = "COMPANY") => requisites.listPresets(actor)
    .find(item => item.countryCode === country && item.entityTypeCode === entityTypeCode)!;
  const create = (id: string, country: string, values: Record<string, unknown>, isDefault?: boolean) => requisites.create(actor, "COMPANY", id, {
    presetId: findPreset(country).id, name: "Legal identity", values, isDefault,
  });
  const sellerReq = create(seller.id, "GB", { legalName: "Old Seller Ltd", registrationNumber: "SC123456", vatNumber: "GB123456789" });
  const buyerReq = create(buyer.id, "EG", { legalName: "Buyer Ltd", registrationNumber: "321", taxId: "123456789" });
  const binding = requisites.configureSeller(actor, { companyId: seller.id });
  const bankInput = { name: "Operating account", countryCode: "GB", accountNumber: "gb82 west 1234 5698 7654 32", currencyCode: " gbp ", swiftBic: " nwbk gb 2l " };
  const makeReady = () => ({
    address: requisites.addAddress(actor, sellerReq.id, { type: "LEGAL", countryCode: "gb", line1: "1 King Street", postalCode: "sw1a1aa" }),
    bank: requisites.addBank(actor, sellerReq.id, bankInput),
  });
  const lines = [{ description: "Service", quantity: 1, unitPrice: 10 }];
  const document = { sellerCompanyId: seller.id, customerCompanyId: buyer.id, currencyCode: "GBP", lines };
  const parties = {
    seller: { ownerType: "COMPANY" as const, ownerId: seller.id, requisiteId: sellerReq.id },
    buyer: { ownerType: "COMPANY" as const, ownerId: buyer.id, requisiteId: buyerReq.id },
  };
  function routeFixture() {
    jest.replaceProperty(context, "appContext", app);
    jest.spyOn(app, "ready").mockResolvedValue(undefined);
    jest.spyOn(persistence, "hydrateState").mockImplementation(async () => app.store.cloneState());
    jest.spyOn(persistence, "persistState").mockResolvedValue(undefined);
    return (path: string, method = "GET", body?: unknown, session = fx.session) =>
      new NextRequest(`http://localhost/api/v1/${path}`, {
        method, headers: { authorization: `Bearer ${session.accessToken}`, "x-workspace-id": session.workspace!.id },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
  }
  return { ...fx, actor, requisites, commerce, company, seller, buyer, sellerReq, buyerReq, binding, create, findPreset, makeReady, bankInput, document, parties, routeFixture };
}

describe("requisites, sellers and frozen party details", () => {
  it("seeds 24 stable global presets once and prevents editing them or using another workspace's preset", async () => {
    const f = await fixture();
    const rows = f.requisites.listPresets(f.actor);
    expect(rows).toHaveLength(24);
    expect(rows.every(row => row.workspaceId === null && row.fields.every(field => field.validation))).toBe(true);
    expect(new Set(rows.map(row => `${row.countryCode}:${row.entityTypeCode}`)).size).toBe(24);
    const tenant = await otherTenant(f.app);
    const tenantActor = actorOf(f.app, tenant.user, tenant.workspace.id);
    expect(f.requisites.listPresets(tenantActor).map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(f.app.store.state.requisitePresets).toHaveLength(24);
    await expectAppError(() => f.requisites.updatePreset(f.actor, rows[0].id, { name: "Overridden" }), "REQUISITE_PRESET_NOT_FOUND");
    const custom = f.requisites.createPreset(tenantActor, { name: "Tenant preset", countryCode: "EG", entityTypeCode: "COMPANY", fields: [] });
    await expectAppError(() => f.requisites.create(f.actor, "COMPANY", f.buyer.id, { presetId: custom.id, name: "Out of scope" }), "CROSS_WORKSPACE_REFERENCE");
  });

  it("normalizes and validates Saudi VAT, UAE TRN, Egyptian tax registration, and French check digits", async () => {
    const f = await fixture();
    const sa = f.create(f.buyer.id, "SA", { legalName: " Gulf LLC ", registrationNumber: "1010123456", vatNumber: "3 1234567890123 3" });
    expect(sa.values).toMatchObject({ legalName: "Gulf LLC", vatNumber: "312345678901233" });
    const ae = f.create(f.buyer.id, "AE", { legalName: "Gulf LLC", registrationNumber: "DL-321", vatNumber: "100 123456700003" });
    expect(ae.values.vatNumber).toBe("100123456700003");
    const previous = structuredClone(ae);
    const invalid = await expectAppError(() => f.requisites.update(f.actor, ae.id, {
      name: "Partial write", values: { legalName: "  ", registrationNumber: "DL-321", vatNumber: "123" },
    }), "REQUISITE_INVALID");
    expect(invalid.details.fields).toEqual([
      expect.objectContaining({ field: "legalName", code: "REQUIRED", message: expect.any(String) }),
      expect.objectContaining({ field: "vatNumber", code: "INVALID_FORMAT", message: expect.any(String) }),
    ]);
    expect(ae).toEqual(previous);
    await expectAppError(() => f.create(f.buyer.id, "SA", { legalName: "Gulf LLC", registrationNumber: "1010123456", vatNumber: "312345678901234" }), "REQUISITE_INVALID");
    await expectAppError(() => f.create(f.buyer.id, "EG", { legalName: "Cairo LLC", registrationNumber: "123", taxId: "12345678" }), "REQUISITE_INVALID");
    expect(f.create(f.buyer.id, "FR", { legalName: "Paris SAS", registrationNumber: "732 829 320", siret: "732 829 320 00074" }).values.siret).toBe("73282932000074");
    await expectAppError(() => f.create(f.buyer.id, "FR", { legalName: "Paris SAS", registrationNumber: "732829320", siret: "73282932000075" }), "REQUISITE_INVALID");
    expect(f.create(f.buyer.id, "US", { legalName: "Acme Inc", taxId: "12-3456789" }).values.taxId).toBe("12-3456789");
    await expectAppError(() => f.create(f.buyer.id, "US", { legalName: "Acme Inc", taxId: "123456789" }), "REQUISITE_INVALID");
    expect(f.create(f.buyer.id, "DE", { legalName: "Berlin GmbH", vatNumber: "de 123456789" }).values.vatNumber).toBe("DE123456789");
    await expectAppError(() => f.create(f.buyer.id, "DE", { legalName: "Berlin GmbH", vatNumber: "DE12345" }), "REQUISITE_INVALID");
    const req = f.routeFixture();
    const response = await createCompanyRequisite(req("crm/companies/test/requisites", "POST", {
      presetId: f.findPreset("AE").id, countryCode: "EG", name: "Mismatch", values: {},
    }), { params: Promise.resolve({ id: f.buyer.id }) });
    expect(response.status).toBe(400);
    expect((await response.json()).error.details.fields[0].field).toBe("presetId");
  });

  it("validates both bank write paths and keeps numbers out of masked lists and audits", async () => {
    const f = await fixture();
    const { bank } = f.makeReady();
    expect(bank).toMatchObject({ accountNumber: "GB82WEST12345698765432", accountKind: "IBAN", swiftBic: "NWBKGB2L", currencyCode: "GBP" });
    for (const [overrides, field] of [
      [{ accountNumber: "GB82WEST12345698765433" }, "accountNumber"],
      [{ accountNumber: "GB82WEST1234569876" }, "accountNumber"],
      [{ accountNumber: "DE89370400440532013000" }, "accountNumber"],
      [{ swiftBic: "NWB1GB2L" }, "swiftBic"],
      [{ swiftBic: "NWBKXX2L" }, "swiftBic"],
      [{ currencyCode: "ZZZ" }, "currencyCode"],
    ] as const) {
      const result = await expectAppError(() => f.requisites.addBank(f.actor, f.sellerReq.id, { ...f.bankInput, ...overrides }), "BANK_DATA_INVALID");
      expect(result.details.fields[0].field).toBe(field);
      await expectAppError(() => f.requisites.updateBank(f.actor, f.sellerReq.id, bank.id, overrides), "BANK_DATA_INVALID");
    }
    expect(f.requisites.updateBank(f.actor, f.sellerReq.id, bank.id, { swiftBic: "nwbk gb 2l xxx" }).swiftBic).toBe("NWBKGB2LXXX");
    expect(f.requisites.listBanks(f.actor, f.sellerReq.id, true)[0].accountNumber).toBe("****5432");
    const member = await addMember(f.app, f.user, f.workspace.id, "legal-reader", [["requisite.read", "WORKSPACE"]]);
    const reader = actorOf(f.app, member.user, f.workspace.id);
    expect(f.requisites.listBanks(reader, f.sellerReq.id, true)[0]).toMatchObject({ accountNumber: "****", swiftBic: null, canReveal: false });
    await expectAppError(() => f.requisites.getBank(reader, f.sellerReq.id, bank.id), "BANK_DATA_PERMISSION_DENIED");
    const req = f.routeFixture();
    const maskedRes = await listBankAccountsRoute(req(`requisites/${f.sellerReq.id}/bank-accounts?masked=true`), { params: Promise.resolve({ id: f.sellerReq.id }) });
    expect(maskedRes.status).toBe(200);
    expect((await maskedRes.json()).data[0]).toMatchObject({ accountNumber: "****5432", canReveal: true });
    const fullRes = await listBankAccountsRoute(req(`requisites/${f.sellerReq.id}/bank-accounts`), { params: Promise.resolve({ id: f.sellerReq.id }) });
    expect(fullRes.status).toBe(200);
    expect((await fullRes.json()).data[0]).toMatchObject({ accountNumber: "GB82WEST12345698765432", swiftBic: "NWBKGB2LXXX" });
    expect(JSON.stringify(f.app.store.state.auditLogs)).not.toContain("GB82WEST12345698765432");
  });

  it("keeps owner, address type, and bank currency defaults independent across moves and archives", async () => {
    const f = await fixture();
    const { address, bank } = f.makeReady();
    const otherLegal = f.requisites.addAddress(f.actor, f.sellerReq.id, { type: "LEGAL", countryCode: "GB", line1: "2 King Street" });
    const billing = f.requisites.addAddress(f.actor, f.sellerReq.id, { type: "BILLING", countryCode: "GB", line1: "3 King Street" });
    await expectAppError(() => f.requisites.addAddress(f.actor, f.sellerReq.id, { type: "SHIPPING", countryCode: "GB", line1: "X", postalCode: "invalid" }), "POSTAL_CODE_INVALID");
    expect(address.postalCode).toBe("SW1A 1AA");
    expect([address.isDefaultForType, otherLegal.isDefaultForType, billing.isDefaultForType]).toEqual([true, false, true]);
    f.requisites.setAddressDefault(f.actor, f.sellerReq.id, otherLegal.id);
    f.requisites.updateAddress(f.actor, f.sellerReq.id, otherLegal.id, { type: "BILLING" });
    expect([address.isDefaultForType, otherLegal.isDefaultForType, billing.isDefaultForType]).toEqual([true, false, true]);
    f.requisites.archiveAddress(f.actor, f.sellerReq.id, billing.id);
    expect(otherLegal.isDefaultForType).toBe(true);
    await expectAppError(() => f.requisites.setAddressDefault(f.actor, f.sellerReq.id, billing.id), "REQUISITE_ADDRESS_INACTIVE");
    const euroBank = f.requisites.addBank(f.actor, f.sellerReq.id, { ...f.bankInput, name: "Euro account", currencyCode: "eur" });
    const otherPoundBank = f.requisites.addBank(f.actor, f.sellerReq.id, { ...f.bankInput, name: "Other pound account" });
    expect([bank.isDefault, euroBank.isDefault, otherPoundBank.isDefault]).toEqual([true, true, false]);
    f.requisites.setBankDefault(f.actor, f.sellerReq.id, otherPoundBank.id);
    expect([bank, euroBank, otherPoundBank].map(item =>
      f.requisites.getBank(f.actor, f.sellerReq.id, item.id).isDefault)).toEqual([false, true, true]);
    const next = f.create(f.seller.id, "GB", { legalName: "Another seller detail", registrationNumber: "00000001" }, true);
    expect([f.sellerReq.isDefault, next.isDefault, f.buyerReq.isDefault]).toEqual([false, true, true]);
    f.requisites.archive(f.actor, next.id);
    expect(f.sellerReq.isDefault).toBe(true);
    expect(f.requisites.restore(f.actor, next.id).isDefault).toBe(false);
  });

  it("rejects incomplete sellers on send and issue, then freezes document details through edits and archive/restore", async () => {
    const f = await fixture();
    const estimate = f.commerce.createEstimate(f.actor, { ...f.document, subject: "Project quote" });
    const invoice = f.commerce.createInvoice(f.actor, f.document);
    expect(f.requisites.listSellers(f.actor)[0]).toMatchObject({ isWorkspaceDefault: true, ready: false, missing: ["BILLING_OR_LEGAL_ADDRESS", "DEFAULT_BANK_ACCOUNT"] });
    await expectAppError(() => f.commerce.sendEstimate(f.actor, estimate.id, f.parties), "SELLER_NOT_READY", 409);
    await expectAppError(() => f.commerce.issueInvoice(f.actor, invoice.id, f.parties), "SELLER_NOT_READY", 409);
    expect(f.app.store.state.commercialSnapshots).toHaveLength(0);
    const { address, bank } = f.makeReady();
    expect(f.requisites.listSellers(f.actor)[0]).toMatchObject({ ready: true, missing: [] });
    f.commerce.sendEstimate(f.actor, estimate.id, f.parties);
    f.commerce.issueInvoice(f.actor, invoice.id, f.parties);
    const original = f.commerce.invoicePartySnapshots(f.actor, invoice.id).seller;
    expect(original).toMatchObject({ legalName: "Old Seller Ltd", address: { line1: "1 King Street" }, bank: { accountNumber: "GB82WEST12345698765432" }, liveRequisiteChanged: false });
    f.requisites.updateAddress(f.actor, f.sellerReq.id, address.id, { line1: "New Street" });
    expect(f.commerce.invoicePartySnapshots(f.actor, invoice.id).seller).toMatchObject({ address: { line1: "1 King Street" }, liveRequisiteChanged: true });
    f.requisites.update(f.actor, f.sellerReq.id, { values: { ...f.sellerReq.values, legalName: "New Seller Ltd" } });
    f.requisites.archiveBank(f.actor, f.sellerReq.id, bank.id);
    expect(f.requisites.archive(f.actor, f.sellerReq.id)).toMatchObject({ active: false, referenced: true, isDefault: false });
    await expectAppError(() => f.requisites.createSnapshot(f.actor, "SELLER", f.parties.seller), "REQUISITE_INACTIVE");
    expect(f.requisites.get(f.actor, f.sellerReq.id).referenced).toBe(true);
    expect(f.requisites.restore(f.actor, f.sellerReq.id)).toMatchObject({ isDefault: true, referenced: true });
    const request = f.routeFixture();
    const invoiceResponse = await readInvoiceSnapshot(request(`invoices/${invoice.id}/party-snapshots`), { params: Promise.resolve({ id: invoice.id }) });
    expect(invoiceResponse.status).toBe(200);
    expect((await invoiceResponse.json()).data.seller).toEqual({ ...JSON.parse(JSON.stringify(original)), liveRequisiteChanged: true });
    const estimateResponse = await readEstimateSnapshot(request(`estimates/${estimate.id}/party-snapshots?revision=1`), { params: Promise.resolve({ id: estimate.id }) });
    expect(estimateResponse.status).toBe(200);
    expect((await estimateResponse.json()).data).toMatchObject({ revisionNumber: 1, seller: { legalName: "Old Seller Ltd", liveRequisiteChanged: true } });
    const tenant = await otherTenant(f.app);
    const denied = await readInvoiceSnapshot(request("invoices/test/party-snapshots", "GET", undefined, tenant.session), { params: Promise.resolve({ id: invoice.id }) });
    expect(denied.status).toBe(404);
  });

  it("uses seller permissions and refuses explicit unavailable sellers instead of falling back", async () => {
    const f = await fixture();
    const other = f.company("Secondary seller");
    const secondary = f.requisites.configureSeller(f.actor, { companyId: other.id });
    await expectAppError(() => f.requisites.updateSeller(f.actor, secondary.id, { preferredRequisiteId: f.sellerReq.id }), "CROSS_WORKSPACE_REFERENCE");
    const request = f.routeFixture();
    const response = await setSellerDefault(request("seller-companies/test/set-default", "POST"), { params: Promise.resolve({ id: secondary.id }) });
    expect(response.status).toBe(200);
    expect(f.requisites.resolveSeller(f.workspace.id).companyId).toBe(other.id);
    f.requisites.deactivateSeller(f.actor, secondary.id);
    expect(f.requisites.resolveSeller(f.workspace.id).companyId).toBe(f.seller.id);
    await expectAppError(() => f.commerce.createInvoice(f.actor, { ...f.document, sellerCompanyId: other.id }), "SELLER_REQUIRED");
    const reader = await addMember(f.app, f.user, f.workspace.id, "requisite-reader", [["requisite.read", "WORKSPACE"]]);
    await expectAppError(() => f.requisites.listSellers(actorOf(f.app, reader.user, f.workspace.id)), "PERMISSION_DENIED");
  });
});
