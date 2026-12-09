import { NextRequest } from "next/server";
import { GET as listEstimates } from "@/app/api/v1/estimates/route";
import { PATCH as moveStage } from "@/app/api/v1/estimates/[id]/stage/route";
import { GET as previewFromDeal, POST as createFromDeal } from "@/app/api/v1/deals/[id]/estimates/route";
import * as context from "@/src/server/app-context";
import * as persistence from "@/src/server/persistence";
import { actorOf, addMember, expectAppError, fullApp, otherTenant } from "./support/domain";

afterEach(() => jest.restoreAllMocks());

async function fixture() {
  const { app, workspace, user, session } = await fullApp();
  // Run the real route handlers with a disposable in-memory store at the persistence boundary.
  jest.replaceProperty(context, "appContext", app);
  jest.spyOn(app, "ready").mockResolvedValue(undefined);
  jest.spyOn(persistence, "hydrateState").mockImplementation(async () => app.store.cloneState());
  jest.spyOn(persistence, "persistState").mockResolvedValue(undefined);
  const actor = actorOf(app, user, workspace.id);
  const { commerce, requisites } = app.commercialPack;
  const seller = app.crmCore.createCompany(user, workspace.id, { name: "Studio Seller" });
  const buyer = app.crmCore.createCompany(user, workspace.id, { name: "Client Buyer" });
  const preset = requisites.createPreset(actor, {
    countryCode: "EG", entityTypeCode: "COMPANY", name: "Billing identity",
    fields: [{ code: "legalName", label: "Legal name", type: "TEXT", required: true }],
  });
  function party(company: typeof buyer) {
    const requisite = requisites.create(actor, "COMPANY", company.id, {
      presetId: preset.id, name: company.name, values: { legalName: company.name },
    });
    return { ownerType: "COMPANY" as const, ownerId: company.id, requisiteId: requisite.id };
  }
  const parties = { seller: party(seller), buyer: party(buyer) };
  requisites.addAddress(actor, parties.seller.requisiteId, { type: "LEGAL", countryCode: "EG", line1: "1 Studio Street" });
  requisites.addBank(actor, parties.seller.requisiteId, { name: "Operating account", countryCode: "EG", accountNumber: "1234567890", currencyCode: "EUR" });
  requisites.configureSeller(actor, { companyId: seller.id, isWorkspaceDefault: true });
  const deal = app.crm.createDeal(user, workspace.id, { title: "Studio redesign", companyId: buyer.id, currencyCode: "EUR" });
  const lines = [{ description: "Design", quantity: "2", unitPrice: "50" }];
  function makeEstimate(overrides: Partial<Parameters<typeof commerce.createEstimate>[1]> = {}) {
    return commerce.createEstimate(actor, {
      dealId: deal.id, currencyCode: "EUR", subject: "Design proposal", lines, ...overrides,
    });
  }
  function request(path: string, method = "GET", body?: unknown, key?: string) {
    return new NextRequest(`http://localhost/api/v1/${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        authorization: `Bearer ${session.accessToken}`, "x-workspace-id": workspace.id,
        ...(key ? { "idempotency-key": key } : {}),
      },
    });
  }
  return { app, workspace, user, actor, commerce, seller, buyer, deal, parties, makeEstimate, request };
}

describe("estimate pipelines", () => {
  it("lazily seeds the six ordered default stages exactly once per workspace", async () => {
    const f = await fixture();
    expect(f.app.store.state.crmPipelines.some((pipeline) => pipeline.entityType === "ESTIMATE")).toBe(false);
    const [pipeline] = f.app.crm.listPipelines(f.user, f.workspace.id, "ESTIMATE");
    expect(pipeline).toMatchObject({ isDefault: true, workspaceId: f.workspace.id });
    const stages = f.app.store.state.crmStages.filter((item) => item.pipelineId === pipeline.id);
    expect(stages.map(({ name, semanticType }) => [name, semanticType])).toEqual([
      ["Draft", "PROGRESS"], ["Sent", "PROGRESS"], ["Negotiation", "PROGRESS"],
      ["Accepted", "SUCCESS"], ["Declined", "FAILURE"], ["Expired", "FAILURE"],
    ]);
    const estimate = f.makeEstimate();
    expect(estimate).toMatchObject({ pipelineId: pipeline.id, stageId: stages[0].id });
    expect(f.app.crm.listPipelines(f.user, f.workspace.id, "ESTIMATE")).toEqual([pipeline]);
    const tenant = await otherTenant(f.app);
    expect(f.app.crm.listPipelines(tenant.user, tenant.workspace.id, "ESTIMATE")[0].id).not.toBe(pipeline.id);
  });

  it.each([
    ["DRAFT", "Draft"], ["ACTIVE", "Sent"], ["ACCEPTED", "Accepted"],
    ["DECLINED", "Declined"], ["EXPIRED", "Expired"], ["CONVERTED", "Accepted"],
  ] as const)("backfills %s from the legacy stage to %s on read", async (status, name) => {
    const f = await fixture();
    const estimate = f.makeEstimate();
    const legacy = f.commerce.createEstimateStage(f.actor, { semanticStatus: status, name: "Legacy stage" });
    delete estimate.pipelineId;
    estimate.stageId = legacy.id;
    estimate.semanticStatus = status;
    const view = f.commerce.getEstimate(f.actor, estimate.id);
    expect(view).toMatchObject({ semanticStatus: status, stage: { name }, legacyStageId: legacy.id, grandTotal: "100" });
    expect(view.stageId).toBe(view.stage?.id);
    expect(estimate.pipelineId).toBe(view.stage?.pipelineId);
    expect(estimate.stageId).not.toBe(legacy.id);
  });

  it("moves stages through the record endpoint with version and role checks, preserving the draft status", async () => {
    const f = await fixture();
    const estimate = f.makeEstimate();
    const accepted = f.app.store.state.crmStages.find((item) => item.pipelineId === estimate.pipelineId && item.name === "Accepted")!;
    const member = await addMember(f.app, f.user, f.workspace.id, "estimate-editor", [
      ["estimate.read", "WORKSPACE"], ["estimate.transition", "WORKSPACE"],
    ]);
    const editor = actorOf(f.app, member.user, f.workspace.id);
    f.app.crm.setStagePermission(f.user, f.workspace.id, member.role.id, accepted.id, { canEnter: false });
    await expectAppError(() => f.commerce.moveEstimateStage(editor, estimate.id, { stageId: accepted.id }), "PERMISSION_DENIED");
    const path = `estimates/${estimate.id}/stage`;
    const params = { params: Promise.resolve({ id: estimate.id }) };
    const response = await moveStage(f.request(path, "PATCH", { stageId: accepted.id, expectedVersion: 1 }), params);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { stageId: accepted.id, semanticStatus: "DRAFT", version: 2 } });
    expect(f.app.store.state.crmStageHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "ESTIMATE", recordId: estimate.id, toStageId: accepted.id }),
    ]));
    const stale = await moveStage(f.request(path, "PATCH", { stageId: accepted.id, expectedVersion: 1 }), params);
    expect(stale.status).toBe(409);
  });

  it("auto-moves on send, accept, decline and expiry and keeps the accepted stage on conversion", async () => {
    const f = await fixture();
    const accepted = f.makeEstimate();
    const declined = f.makeEstimate();
    const expired = f.makeEstimate({ validUntil: "2026-01-01" });
    const sent = f.app.store.state.crmStages.find((stage) => stage.pipelineId === accepted.pipelineId && stage.name === "Sent")!;
    f.app.crm.updateStage(f.user, f.workspace.id, sent.id, { name: "With customer" });
    f.commerce.sendEstimate(f.actor, accepted.id, f.parties);
    expect(f.commerce.getEstimate(f.actor, accepted.id)).toMatchObject({ semanticStatus: "ACTIVE", stage: { name: "With customer" } });
    f.commerce.acceptEstimate(f.actor, accepted.id, 1);
    expect(f.commerce.getEstimate(f.actor, accepted.id)).toMatchObject({ semanticStatus: "ACCEPTED", stage: { name: "Accepted" } });
    f.commerce.sendEstimate(f.actor, declined.id, f.parties);
    f.commerce.declineEstimate(f.actor, declined.id, 1);
    expect(f.commerce.getEstimate(f.actor, declined.id)).toMatchObject({ semanticStatus: "DECLINED", stage: { name: "Declined" } });
    f.commerce.expireDueEstimates(new Date("2026-01-02T00:00:00Z"));
    expect(f.commerce.getEstimate(f.actor, expired.id)).toMatchObject({ semanticStatus: "EXPIRED", stage: { name: "Expired" } });
    const invoice = f.commerce.convertEstimate(f.actor, accepted.id, {});
    f.commerce.issueInvoice(f.actor, invoice.id, f.parties);
    expect(f.commerce.getEstimate(f.actor, accepted.id)).toMatchObject({
      semanticStatus: "CONVERTED", stage: { name: "Accepted" }, invoices: [{ id: invoice.id, invoiceNumber: invoice.invoiceNumber }],
    });
  });

  it("previews and creates from the saved deal rows with server-owned defaults and idempotency", async () => {
    const f = await fixture();
    const owner = await addMember(f.app, f.user, f.workspace.id, "deal-owner", []);
    const contact = f.app.crmCore.createContact(f.user, f.workspace.id, { firstName: "Nora", lastName: "Ibrahim" });
    const deal = f.app.crm.createDeal(f.user, f.workspace.id, {
      title: "Installation", contactIds: [contact.id], currencyCode: "EGP", responsibleUserId: owner.user.id,
    });
    const rows = f.app.catalog.rows.replace(f.user, f.workspace.id, "deals", deal.id, {
      rows: [
        { name: "Installation", quantity: "2", unitPrice: "125", discount: { type: "AMOUNT", value: "25" }, tax: { taxable: true, rate: "14", included: true } },
        { name: "Support", quantity: "3", unitPrice: "80" },
      ],
    });
    const path = `deals/${deal.id}/estimates`;
    const params = { params: Promise.resolve({ id: deal.id }) };
    const preview = await previewFromDeal(f.request(path), params);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ data: { currencyCode: "EGP", lines: [{ description: "Installation" }, { description: "Support" }] } });
    const create = () => createFromDeal(f.request(path, "POST", { validUntil: "2027-01-01" }, "deal-estimate-1"), params);
    const response = await create();
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toMatchObject({
      subject: "Estimate for Installation", deal: { id: deal.id, title: deal.title }, customerContactId: contact.id,
      currencyCode: "EGP", sellerCompanyId: f.seller.id, responsibleUserId: owner.user.id,
      validUntil: "2027-01-01", semanticStatus: "DRAFT", stage: { name: "Draft" }, grandTotal: rows.totals.total,
      revisions: [{ lines: [{ description: "Installation", discountType: "FIXED", discountValue: "25", taxIncluded: true }, { description: "Support" }] }],
    });
    expect((await (await create()).json()).data.id).toBe(data.id);
    const member = await addMember(f.app, f.user, f.workspace.id, "estimate-only", [["estimate.create", "WORKSPACE"]]);
    await expectAppError(() => f.commerce.createEstimateFromDeal(actorOf(f.app, member.user, f.workspace.id), deal.id, {}), "PERMISSION_DENIED");
    const tenant = await otherTenant(f.app);
    await expectAppError(() => f.commerce.createEstimateFromDeal(actorOf(f.app, tenant.user, tenant.workspace.id), deal.id, {}), "CROSS_WORKSPACE_REFERENCE");
  });

  it("filters the list endpoint by deal, pipeline, stage, status and search", async () => {
    const f = await fixture();
    const match = f.makeEstimate();
    f.makeEstimate({ subject: "Different proposal" });
    const other = f.app.crm.createDeal(f.user, f.workspace.id, { title: "Other", companyId: f.buyer.id });
    const differentDeal = f.makeEstimate({ dealId: other.id });
    const response = await listEstimates(f.request(`estimates?dealId=${f.deal.id}`));
    expect(response.status).toBe(200);
    const linkedIds = (await response.json()).data.map((estimate: { id: string }) => estimate.id);
    expect(linkedIds).toHaveLength(2);
    expect(linkedIds).toContain(match.id);
    expect(linkedIds).not.toContain(differentDeal.id);
    const filtered = await listEstimates(f.request(`estimates?dealId=${f.deal.id}&pipelineId=${match.pipelineId}&stageId=${match.stageId}&status=draft&q=DESIGN%20PROPOSAL`));
    expect((await filtered.json()).data).toEqual([expect.objectContaining({ id: match.id, grandTotal: "100", deal: { id: f.deal.id, title: f.deal.title } })]);
  });
});
