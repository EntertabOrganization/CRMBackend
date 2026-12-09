import { actorOf, addMember, expectAppError, fullApp, otherTenant } from "./support/domain";

async function fixture() {
  const { app, user, workspace } = await fullApp();
  const actor = actorOf(app, user, workspace.id);
  const { commerce, requisites } = app.commercialPack;
  const seller = app.crmCore.createCompany(user, workspace.id, { name: "Studio Seller" });
  const buyer = app.crmCore.createCompany(user, workspace.id, { name: "Client Buyer" });
  const preset = requisites.createPreset(actor, {
    countryCode: "EG", entityTypeCode: "COMPANY", name: "Billing identity",
    fields: [{ code: "legalName", label: "Legal name", type: "TEXT", required: true }],
  });
  const party = (ownerId: string, legalName: string) => {
    const requisite = requisites.create(actor, "COMPANY", ownerId, {
      presetId: preset.id, name: legalName, values: { legalName },
    });
    return { ownerType: "COMPANY" as const, ownerId, requisiteId: requisite.id };
  };
  const parties = { seller: party(seller.id, "Studio Seller"), buyer: party(buyer.id, "Client Buyer") };
  requisites.addAddress(actor, parties.seller.requisiteId, { type: "LEGAL", countryCode: "EG", line1: "1 Studio Street" });
  requisites.addBank(actor, parties.seller.requisiteId, { name: "Operating account", countryCode: "EG", accountNumber: "1234567890", currencyCode: "USD" });
  requisites.configureSeller(actor, { companyId: seller.id, isWorkspaceDefault: true });
  const deal = app.crm.createDeal(user, workspace.id, { title: "Website redesign", companyId: buyer.id, currencyCode: "USD" });
  const lines = [{ description: "Design", quantity: "2", unitPrice: "50" }];
  function makeInvoice() {
    return commerce.createInvoice(actor, { dealId: deal.id, lines });
  }
  return { app, actor, workspace, user, commerce, parties, deal, buyer, lines, makeInvoice };
}

describe("invoice pipelines", () => {
  it("lazily seeds the ordered default stages once and backfills earlier invoices", async () => {
    const f = await fixture();
    expect(f.app.store.state.crmPipelines.some((row) => row.entityType === "INVOICE")).toBe(false);
    const pipeline = f.app.crm.listPipelines(f.user, f.workspace.id, "INVOICE")[0];
    expect(pipeline).toMatchObject({ isDefault: true, workspaceId: f.workspace.id });
    const stages = f.app.store.state.crmStages.filter((stage) => stage.pipelineId === pipeline.id);
    expect(stages.map(({ name, semanticType }) => [name, semanticType])).toEqual([
      ["Draft", "PROGRESS"], ["Sent", "PROGRESS"], ["Partially Paid", "PROGRESS"],
      ["Paid", "SUCCESS"], ["Overdue", "PROGRESS"], ["Void", "FAILURE"],
    ]);
    expect(f.app.crm.listPipelines(f.user, f.workspace.id, "INVOICE")).toEqual([pipeline]);
    const invoice = f.makeInvoice();
    expect(invoice).toMatchObject({ pipelineId: pipeline.id, stageId: stages[0].id, dealId: f.deal.id });
    delete invoice.pipelineId;
    delete invoice.stageId;
    expect(f.commerce.listInvoices(f.actor)).toEqual([
      expect.objectContaining({ pipelineId: pipeline.id, stageId: stages[0].id, deal: { id: f.deal.id, title: f.deal.title } }),
    ]);
    expect(invoice.stageId).toBe(stages[0].id);
    const other = await otherTenant(f.app);
    expect(f.app.crm.listPipelines(other.user, other.workspace.id, "INVOICE")[0].id).not.toBe(pipeline.id);
  });

  it("validates stage placement and checks role access without altering financial status", async () => {
    const f = await fixture();
    const invoice = f.makeInvoice();
    const stages = f.app.store.state.crmStages.filter((stage) => stage.pipelineId === invoice.pipelineId);
    const paid = stages.find((stage) => stage.semanticType === "SUCCESS")!;
    const voidStage = stages.find((stage) => stage.semanticType === "FAILURE")!;
    const draft = stages.find((stage) => stage.isDefault)!;
    const member = await addMember(f.app, f.user, f.workspace.id, "billing-editor", [
      ["invoice.read", "WORKSPACE"], ["invoice.transition", "WORKSPACE"],
    ]);
    const editor = actorOf(f.app, member.user, f.workspace.id);
    f.app.crm.setPipelineAccess(f.user, f.workspace.id, invoice.pipelineId!, member.role.id, { transition: "NONE" });
    await expectAppError(() => f.commerce.moveInvoiceStage(editor, invoice.id, { stageId: paid.id }), "PERMISSION_DENIED");
    f.app.crm.setPipelineAccess(f.user, f.workspace.id, invoice.pipelineId!, member.role.id, { transition: "WORKSPACE" });
    f.app.crm.setStagePermission(f.user, f.workspace.id, member.role.id, paid.id, { canEnter: false });
    await expectAppError(() => f.commerce.moveInvoiceStage(editor, invoice.id, { stageId: paid.id }), "PERMISSION_DENIED");
    f.app.crm.setStagePermission(f.user, f.workspace.id, member.role.id, paid.id, { canEnter: true });
    const moved = f.commerce.moveInvoiceStage(editor, invoice.id, { stageId: paid.id });
    expect(moved).toMatchObject({ stageId: paid.id, semanticStatus: "DRAFT", paidAmount: "0", outstandingBalance: "100" });
    expect(f.commerce.moveInvoiceStage(f.actor, invoice.id, { stageId: voidStage.id }).semanticStatus).toBe("DRAFT");
    expect(f.app.store.state.crmStageHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "INVOICE", recordId: invoice.id, fromStageId: draft.id, toStageId: paid.id }),
    ]));
    const another = f.app.crm.createPipeline(f.user, f.workspace.id, {
      entityType: "INVOICE", name: "Renewals", stages: [
        { name: "Queue", semanticType: "PROGRESS", isDefault: true },
        { name: "Settled", semanticType: "SUCCESS" }, { name: "Closed", semanticType: "FAILURE" },
      ],
    });
    await expectAppError(() => f.commerce.moveInvoiceStage(f.actor, invoice.id, {
      stageId: another.stages[0].id,
    }), "CRM_STAGE_WRONG_PIPELINE");
    const migrated = f.commerce.moveInvoiceStage(f.actor, invoice.id, {
      pipelineId: another.pipeline.id, stageId: another.stages[0].id,
    });
    expect(migrated).toMatchObject({ pipelineId: another.pipeline.id, stageId: another.stages[0].id });
  });

  it("copies accepted and current revision totals exactly and inherits the linked deal", async () => {
    const f = await fixture();
    const estimate = f.commerce.createEstimate(f.actor, {
      dealId: f.deal.id, currencyCode: "USD", stageId: "draft", subject: "Design estimate",
      lines: [
        { description: "Design", quantity: "3", unitPrice: "49.95", discountType: "PERCENT", discountValue: "12.5", taxRate: "14" },
        { description: "Review", quantity: "2", unitPrice: "19.99", discountType: "FIXED", discountValue: "5", taxRate: "10", taxIncluded: true },
      ],
    });
    f.commerce.sendEstimate(f.actor, estimate.id, f.parties);
    f.commerce.acceptEstimate(f.actor, estimate.id, 1);
    const revision = estimate.revisions[0];
    const invoice = f.commerce.convertEstimate(f.actor, estimate.id, { idempotencyKey: "estimate-accepted" });
    expect(invoice).toMatchObject({
      dealId: f.deal.id, sourceEstimateId: estimate.id, sourceEstimateRevisionId: revision.id,
      customerCompanyId: f.buyer.id, currencyCode: revision.currencyCode,
      subtotal: revision.subtotal, discountTotal: revision.discountTotal, taxTotal: revision.taxTotal,
      grandTotal: revision.grandTotal, outstandingBalance: revision.grandTotal, lines: revision.lines,
    });
    expect(f.commerce.getInvoice(f.actor, invoice.id)).toMatchObject({
      estimateNumber: estimate.number, deal: { id: f.deal.id, title: f.deal.title },
    });
    const draft = f.commerce.createEstimate(f.actor, {
      dealId: f.deal.id, currencyCode: "USD", stageId: "draft", subject: "Current draft", lines: f.lines,
    });
    expect(f.commerce.createInvoice(f.actor, { sourceEstimateId: draft.id })).toMatchObject({
      dealId: f.deal.id, sourceEstimateRevisionId: draft.revisions[0].id, grandTotal: draft.revisions[0].grandTotal,
    });
    const other = await otherTenant(f.app);
    await expectAppError(() => f.commerce.createInvoice(actorOf(f.app, other.user, other.workspace.id), {
      dealId: f.deal.id, currencyCode: "USD", lines: f.lines,
    }), "CROSS_WORKSPACE_REFERENCE");
  });

  it("moves stages as payments settle, refunds, and reverse allocations recompute the balance", async () => {
    const f = await fixture();
    const invoice = f.makeInvoice();
    f.commerce.issueInvoice(f.actor, invoice.id, f.parties);
    const state = () => f.commerce.getInvoice(f.actor, invoice.id);
    expect(state().stage?.name).toBe("Sent");
    await expectAppError(() => f.commerce.recordManualPayment(f.actor, {
      invoiceId: invoice.id, currencyCode: "EUR", amount: "30",
    }), "PAYMENT_CURRENCY_MISMATCH");
    await expectAppError(() => f.commerce.recordManualPayment(f.actor, {
      invoiceId: invoice.id, currencyCode: "USD", amount: "101",
    }), "PAYMENT_ALLOCATION_EXCEEDS_INVOICE_BALANCE");
    expect(f.commerce.listInvoicePayments(f.actor, invoice.id)).toHaveLength(0);
    const first = f.commerce.recordManualPayment(f.actor, { invoiceId: invoice.id, currencyCode: "USD", amount: "30" });
    expect(state()).toMatchObject({ semanticStatus: "PARTIALLY_PAID", stage: { name: "Partially Paid" }, paidAmount: "30", outstandingBalance: "70" });
    const second = f.commerce.recordManualPayment(f.actor, { invoiceId: invoice.id, currencyCode: "USD", amount: "70" });
    expect(state()).toMatchObject({ semanticStatus: "PAID", stage: { semanticType: "SUCCESS" }, paidAmount: "100", outstandingBalance: "0" });
    const allocations = f.commerce.listInvoicePayments(f.actor, invoice.id);
    expect(allocations.map((item) => item.payment.id)).toEqual([first.id, second.id]);
    expect(f.commerce.requestRefund(f.actor, second.id, {
      amount: "10", currencyCode: "USD", allocationId: allocations[1].id, idempotencyKey: "partial-refund",
    })).toMatchObject({ status: "SUCCEEDED", amount: "10" });
    expect(state()).toMatchObject({ semanticStatus: "PARTIALLY_PAID", stage: { name: "Partially Paid" }, paidAmount: "90", outstandingBalance: "10" });
    const remainder = f.commerce.listInvoicePayments(f.actor, invoice.id).find((item) => item.payment.id === second.id && item.status === "ACTIVE")!;
    f.commerce.reverseAllocation(f.actor, second.id, remainder.id, "Payment recorded in error");
    f.commerce.reverseAllocation(f.actor, first.id, allocations[0].id, "Payment recorded in error");
    expect(state()).toMatchObject({ semanticStatus: "ISSUED", stage: { name: "Sent" }, paidAmount: "0", outstandingBalance: "100" });
  });

  it("voids to the first failure stage and clears the collectible balance", async () => {
    const f = await fixture();
    const invoice = f.makeInvoice();
    f.commerce.issueInvoice(f.actor, invoice.id, f.parties);
    f.commerce.voidInvoice(f.actor, invoice.id, "Duplicate invoice");
    expect(f.commerce.getInvoice(f.actor, invoice.id)).toMatchObject({
      semanticStatus: "VOID", outstandingBalance: "0", stage: { name: "Void", semanticType: "FAILURE" },
    });
  });
});
