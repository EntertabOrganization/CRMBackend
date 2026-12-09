import type { ActorContext } from "../access-service";
import {
  calculateRow,
  fitsCurrency,
  fromScaled,
  isValidCurrency,
  sumScaled,
  toScaled,
} from "../catalog/money";
import { AppError, badRequest, conflict, forbidden } from "../errors";
import { CrmPipelineService } from "../crm-pipeline-service";
import { assertPipelineAccess, canAccessPipeline, type PipelineAction } from "../crm-pipeline-access";
import type { InMemoryStore } from "../store";
import type { FieldEngine } from "../fields/field-engine";
import type {
  Estimate,
  EstimateRevision,
  EstimateStage,
  EstimateStatus,
  Invoice,
  MoneyLine,
  Payment,
  RecurringRule,
} from "./types";
import { CommercialSupport, stableHash } from "./support";
import type { RequisiteService } from "./requisite-service";
import type {
  PaymentProviderRegistry,
  VerifiedProviderEvent,
} from "./payment-providers";

type Access = {
  requireScope(actor: ActorContext, key: string): unknown;
  scopeFor?(actor: ActorContext, key: string): unknown;
  crmRecord(workspaceId: string, type: string, id: string): any;
  isActiveMember(workspaceId: string, userId: string): boolean;
  canAccessCrmRecord?(actor: ActorContext, entityType: string, id: string, action: "read" | "update"): boolean;
};
type LineInput = {
  productId?: string | null;
  description: string;
  quantity: string | number;
  unitCode?: string | null;
  unitPrice: string | number;
  discountType?: "NONE" | "PERCENT" | "FIXED";
  discountValue?: string | number;
  taxCode?: string | null;
  taxRate?: string | number;
  taxIncluded?: boolean;
  sortOrder?: number;
};
type PartyInput = {
  ownerType: "CONTACT" | "COMPANY";
  ownerId: string;
  requisiteId: string;
  addressId?: string | null;
  bankAccountId?: string | null;
};

type InvoicePlacement = { pipelineId?: string | null; stageId?: string | null };
type InvoiceTotals = Pick<Invoice, "subtotal" | "discountTotal" | "taxTotal" | "grandTotal">;

function estimateNumber(estimate: Pick<Estimate, "id" | "number">) {
  return estimate.number ?? "EST-" + estimate.id.replace(/-/g, "").slice(0, 12).toUpperCase();
}

export class CommerceService {
  readonly support: CommercialSupport;
  constructor(
    private readonly store: InMemoryStore,
    private readonly access: Access,
    private readonly requisites: RequisiteService,
    readonly providers: PaymentProviderRegistry,
    private readonly fields?: FieldEngine,
    private readonly pipelines = new CrmPipelineService(store),
  ) {
    this.support = new CommercialSupport(store, access);
  }

  listEstimateStages(actor: ActorContext) {
    this.support.require(actor, "estimate.read");
    this.ensureEstimateStages(actor.workspaceId);
    return this.store.state.estimateStages
      .filter((x) => x.workspaceId === actor.workspaceId)
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }
  createEstimateStage(
    actor: ActorContext,
    input: {
      name: string;
      semanticStatus: EstimateStatus;
      position?: number;
      isDefault?: boolean;
    },
  ) {
    if (this.access.requireScope(actor, "estimate.update") !== "WORKSPACE")
      throw new AppError(
        "PERMISSION_DENIED",
        "Estimate stage configuration requires workspace scope.",
        403,
      );
    if (
      ![
        "DRAFT",
        "ACTIVE",
        "ACCEPTED",
        "DECLINED",
        "EXPIRED",
        "CONVERTED",
      ].includes(input.semanticStatus)
    )
      throw badRequest(
        "ESTIMATE_STAGE_INVALID",
        "Estimate semantic status is invalid.",
      );
    this.ensureEstimateStages(actor.workspaceId);
    if (input.isDefault)
      this.store.state.estimateStages
        .filter((x) => x.workspaceId === actor.workspaceId)
        .forEach((x) => (x.isDefault = false));
    const row: EstimateStage = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      name: this.support.text(input.name, "name"),
      semanticStatus: input.semanticStatus,
      position:
        input.position ??
        this.store.state.estimateStages.filter(
          (x) => x.workspaceId === actor.workspaceId,
        ).length,
      active: true,
      isDefault: Boolean(input.isDefault),
      version: 1,
    };
    this.store.state.estimateStages.push(row);
    this.support.audit(
      actor,
      "ESTIMATE_STAGE.CREATED",
      "EstimateStage",
      row.id,
      null,
      row,
    );
    return row;
  }
  updateEstimateStage(
    actor: ActorContext,
    id: string,
    input: Partial<
      Pick<EstimateStage, "name" | "position" | "active" | "isDefault">
    >,
  ) {
    if (this.access.requireScope(actor, "estimate.update") !== "WORKSPACE")
      throw new AppError(
        "PERMISSION_DENIED",
        "Estimate stage configuration requires workspace scope.",
        403,
      );
    const stage = this.store.state.estimateStages.find(
      (x) => x.id === id && x.workspaceId === actor.workspaceId,
    );
    if (!stage)
      throw new AppError(
        "ESTIMATE_STAGE_INVALID",
        "Estimate stage was not found.",
        404,
      );
    if (input.name !== undefined)
      stage.name = this.support.text(input.name, "name");
    if (input.position !== undefined) {
      if (!Number.isInteger(input.position) || input.position < 0)
        throw badRequest(
          "ESTIMATE_STAGE_INVALID",
          "Stage position is invalid.",
        );
      stage.position = input.position;
    }
    if (input.active !== undefined) {
      if (
        !input.active &&
        this.store.state.estimates.some(
          (x) =>
            x.workspaceId === actor.workspaceId &&
            (x.legacyStageId ?? x.stageId) === stage.id &&
            !x.archived,
        )
      )
        throw conflict(
          "ESTIMATE_STAGE_INVALID",
          "A stage used by active Estimates cannot be disabled.",
        );
      stage.active = input.active;
    }
    if (input.isDefault) {
      this.store.state.estimateStages
        .filter((x) => x.workspaceId === actor.workspaceId)
        .forEach((x) => (x.isDefault = false));
      stage.isDefault = true;
    }
    stage.version++;
    this.support.audit(
      actor,
      "ESTIMATE_STAGE.UPDATED",
      "EstimateStage",
      stage.id,
      null,
      input,
    );
    return stage;
  }

  createEstimate(
    actor: ActorContext,
    input: {
      subject: string;
      stageId?: string;
      pipelineId?: string;
      sellerCompanyId?: string;
      customerContactId?: string | null;
      customerCompanyId?: string | null;
      dealId?: string | null;
      currencyCode: string;
      validUntil?: string | null;
      responsibleUserId?: string | null;
      lines: LineInput[];
      customFields?: Record<string, unknown>;
    },
  ) {
    this.support.require(actor, "estimate.create");
    if (
      input.responsibleUserId &&
      !this.access.isActiveMember(actor.workspaceId, input.responsibleUserId)
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Responsible user is not an active workspace member.",
        404,
      );
    const deal = input.dealId ? this.documentDeal(actor.workspaceId, input.dealId) : null;
    const { customerContactId, customerCompanyId } = this.documentCustomer(actor.workspaceId, input, deal);
    if (input.validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(input.validUntil))
      throw badRequest(
        "ESTIMATE_REQUIRED_DATA_MISSING",
        "validUntil must be a date.",
      );
    const legacy = input.stageId && !input.pipelineId && !this.store.state.crmStages.some(
      (stage) => stage.workspaceId === actor.workspaceId && stage.id === input.stageId,
    ) ? this.resolveEstimateStage(actor.workspaceId, input.stageId) : undefined;
    const semanticStatus = legacy?.semanticStatus ?? "DRAFT";
    if (!["DRAFT", "ACTIVE"].includes(semanticStatus))
      throw badRequest(
        "ESTIMATE_STAGE_INVALID",
        "New Estimate must begin in a draft or active stage.",
      );
    const { pipeline, stage: initialStage } = this.pipelines.estimatePlacement(
      actor.workspaceId, input.pipelineId, legacy ? undefined : input.stageId,
    );
    const stage = legacy ? this.pipelines.estimateLifecycleStage(pipeline.id, semanticStatus) : initialStage;
    const responsibleUserId = input.responsibleUserId ?? actor.user.id;
    assertPipelineAccess(this.store, actor.user.id, actor.workspaceId, pipeline.id, responsibleUserId, "create");
    this.pipelines.assertBillingCreateStage(actor.user, stage);
    const seller = this.requisites.resolveSeller(
      actor.workspaceId,
      pipeline.id,
      input.sellerCompanyId,
      actor,
    );
    this.validateCustomer(actor.workspaceId, customerContactId, customerCompanyId);
    const lines = this.lines(
      actor.workspaceId,
      input.currencyCode,
      input.lines,
    );
    const totals = this.totals(lines);
    const revision: EstimateRevision = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      estimateId: "",
      revisionNumber: 1,
      status: "DRAFT",
      currencyCode: input.currencyCode.toUpperCase(),
      ...totals,
      lines,
    };
    const row: Estimate = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      number: null,
      subject: this.support.text(input.subject, "subject"),
      semanticStatus,
      pipelineId: pipeline.id,
      stageId: stage.id,
      legacyStageId: legacy?.id ?? null,
      customerContactId: customerContactId ?? null,
      customerCompanyId: customerCompanyId ?? null,
      dealId: input.dealId ?? null,
      sellerCompanyId: seller.companyId,
      sellerBindingId: seller.id,
      currencyCode: input.currencyCode.toUpperCase(),
      currentRevisionNumber: 1,
      acceptedRevisionNumber: null,
      validUntil: input.validUntil ?? null,
      responsibleUserId,
      sourceFormSubmissionId: null,
      archived: false,
      version: 1,
      revisions: [revision],
    };
    row.number = estimateNumber(row);
    revision.estimateId = row.id;
    const prepared = this.fields?.validateWrite({ actor, entityType: "ESTIMATE", entityId: null, isCreate: true, supplied: input.customFields,
      systemState: { subject: row.subject, currencyCode: row.currencyCode, validUntil: row.validUntil } });
    this.store.state.estimates.push(row);
    if (prepared) this.fields!.commit(prepared, row.id);
    this.support.audit(actor, "ESTIMATE.CREATED", "Estimate", row.id, null, {
      subject: row.subject,
      total: totals.grandTotal,
    });
    this.support.event(actor, "ESTIMATE_CREATED", "ESTIMATE", row.id, {
      revisionNumber: 1,
    });
    return row;
  }
  estimateFromDealDefaults(actor: ActorContext, dealId: string) {
    this.support.require(actor, "estimate.create");
    const deal = this.documentDeal(actor.workspaceId, dealId);
    if (!this.access.canAccessCrmRecord?.(actor, "DEAL", deal.id, "read") ||
        !this.pipelines.canViewRecordStage(actor.user, deal)) {
      throw forbidden("Read access to the linked deal is required.");
    }
    const rows = this.store.state.commercialProductRows
      .filter((row) => row.workspaceId === actor.workspaceId && row.ownerType === "DEAL" && row.ownerId === deal.id)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const lines: LineInput[] = rows.map((row) => ({
      productId: row.productId,
      description: row.nameSnapshot,
      quantity: row.quantity,
      unitCode: row.unitCodeSnapshot,
      unitPrice: row.unitPrice,
      discountType: row.discountType === "AMOUNT" ? "FIXED" : row.discountType,
      discountValue: row.discountValue,
      taxRate: row.taxable ? row.taxRate : "0",
      taxCode: row.taxCodeSnapshot,
      taxIncluded: row.taxable && row.taxIncluded,
      sortOrder: row.sortOrder,
    }));
    return {
      subject: `Estimate for ${deal.title}`,
      dealId: deal.id,
      ...this.documentCustomer(actor.workspaceId, {}, deal),
      currencyCode: rows[0]?.currency ?? deal.currencyCode ?? "USD",
      responsibleUserId: deal.responsibleUserId,
      lines,
    };
  }

  createEstimateFromDeal(actor: ActorContext, dealId: string, input: {
    validUntil?: string | null; lines?: LineInput[]; idempotencyKey?: string;
  }) {
    return this.store.atomicSync(() => {
      const defaults = this.estimateFromDealDefaults(actor, dealId);
      const operation = `estimate.create-from-deal:${dealId}`;
      const key = input.idempotencyKey;
      const existing = key ? this.idempotent(actor, operation, key, input) : null;
      if (existing) return this.estimate(actor.workspaceId, String(existing.estimateId));
      const estimate = this.createEstimate(actor, {
        ...defaults,
        validUntil: input.validUntil,
        lines: input.lines ?? defaults.lines,
      });
      if (key) this.remember(actor, operation, key, input, { estimateId: estimate.id });
      return estimate;
    });
  }

  getEstimate(actor: ActorContext, id: string) {
    const estimate = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, estimate, "estimate.read", "read");
    return { ...this.estimateView(actor, estimate), timeline: this.documentTimeline(estimate, "Estimate") };
  }

  estimatePartySnapshots(actor: ActorContext, id: string, revisionNumber?: number) {
    const estimate = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, estimate, "estimate.read", "read");
    const revision = revisionNumber === undefined
      ? [...estimate.revisions].reverse().find(item => item.sellerSnapshotId || item.buyerSnapshotId)
      : estimate.revisions.find(item => item.revisionNumber === revisionNumber);
    return {
      documentNumber: estimateNumber(estimate), revisionNumber: revision?.revisionNumber ?? null,
      buyer: this.requisites.snapshotForDocument(actor.workspaceId, revision?.buyerSnapshotId),
      seller: this.requisites.snapshotForDocument(actor.workspaceId, revision?.sellerSnapshotId),
    };
  }

  listEstimates(actor: ActorContext, filters: {
    dealId?: string; pipelineId?: string; stageId?: string; status?: string; q?: string;
  } = {}) {
    this.support.require(actor, "estimate.read");
    this.pipelines.ensureEstimatePipeline(actor.workspaceId);
    const query = filters.q?.trim().toLowerCase();
    return this.store.state.estimates
      .filter((estimate) => estimate.workspaceId === actor.workspaceId &&
        (!filters.dealId || estimate.dealId === filters.dealId) &&
        (!filters.status || estimate.semanticStatus === filters.status) &&
        this.support.canReadRecord(actor, "estimate.read", estimate.responsibleUserId))
      .filter((estimate) => {
        this.pipelines.ensureEstimatePlacement(estimate);
        return (!filters.pipelineId || estimate.pipelineId === filters.pipelineId) &&
          (!filters.stageId || estimate.stageId === filters.stageId || estimate.legacyStageId === filters.stageId) &&
          canAccessPipeline(this.store, actor.user.id, actor.workspaceId, estimate.pipelineId, estimate.responsibleUserId, "read") &&
          this.pipelines.canViewRecordStage(actor.user, estimate);
      })
      .map((estimate) => this.estimateView(actor, estimate))
      .filter((estimate) => !query || [estimate.subject, estimate.number, estimate.deal?.title, estimate.customerName]
        .some((value) => value?.toLowerCase().includes(query)));
  }

  estimateView(actor: ActorContext, estimate: Estimate) {
    this.pipelines.ensureEstimatePlacement(estimate);
    const { workspaceId } = estimate;
    const stage = this.store.state.crmStages.find((row) => row.workspaceId === workspaceId && row.id === estimate.stageId);
    const deal = this.store.state.crmDeals.find((row) => row.workspaceId === workspaceId && row.id === estimate.dealId && !row.isDeleted);
    const company = this.store.state.crmCompanies.find((row) => row.workspaceId === workspaceId && row.id === estimate.customerCompanyId);
    const contact = this.store.state.crmContacts.find((row) => row.workspaceId === workspaceId && row.id === estimate.customerContactId);
    const { subtotal, discountTotal, grandTotal, taxTotal } = this.currentRevision(estimate);
    const invoices = this.access.scopeFor?.(actor, "invoice.read") ? this.store.state.invoices
      .filter((invoice) => invoice.workspaceId === workspaceId && invoice.sourceEstimateId === estimate.id && this.canReadInvoice(actor, invoice))
      .map((invoice) => ({ id: invoice.id, invoiceNumber: invoice.invoiceNumber ?? null })) : [];
    return {
      ...estimate,
      number: estimateNumber(estimate),
      deal: deal ? { id: deal.id, title: deal.title } : null,
      customerName: company?.name ?? contact?.displayName ?? null,
      stage: stage ?? null,
      subtotal, discountTotal, taxTotal, grandTotal,
      invoices,
    };
  }

  moveEstimateStage(actor: ActorContext, id: string, input: { stageId: string; pipelineId?: string; expectedVersion?: number }) {
    return this.store.atomicSync(() => {
      const estimate = this.estimate(actor.workspaceId, id);
      this.requireEstimateAction(actor, estimate, "estimate.transition", "transition");
      if (estimate.archived) throw conflict("ESTIMATE_STATE_INVALID", "Restore the estimate before moving it.");
      if (input.expectedVersion !== undefined && input.expectedVersion !== estimate.version) {
        throw conflict("CRM_VERSION_CONFLICT", "The estimate changed. Reload it and try again.");
      }
      this.pipelines.moveEstimateStage(actor.user, estimate, input.stageId, input.pipelineId);
      return this.estimateView(actor, estimate);
    });
  }

  canAccessEstimateRecord(actor: ActorContext, id: string, action: "read" | "update") {
    const estimate = this.findEstimate(actor.workspaceId, id);
    const permission = `estimate.${action}`;
    if (!estimate || !this.access.scopeFor?.(actor, permission) ||
        !this.support.canReadRecord(actor, permission, estimate.responsibleUserId)) return false;
    this.pipelines.ensureEstimatePlacement(estimate);
    return canAccessPipeline(this.store, actor.user.id, actor.workspaceId, estimate.pipelineId, estimate.responsibleUserId, action) &&
      this.pipelines.canViewRecordStage(actor.user, estimate);
  }

  private requireEstimateAction(actor: ActorContext, estimate: Estimate, permission: string, action: PipelineAction) {
    this.support.requireRecord(actor, permission, estimate.responsibleUserId);
    this.pipelines.ensureEstimatePlacement(estimate);
    assertPipelineAccess(this.store, actor.user.id, actor.workspaceId, estimate.pipelineId, estimate.responsibleUserId, action);
    if (!this.pipelines.canViewRecordStage(actor.user, estimate)) throw forbidden("Estimate stage access is required.");
  }

  updateEstimate(
    actor: ActorContext,
    id: string,
    input: {
      subject?: string;
      stageId?: string;
      validUntil?: string | null;
      lines?: LineInput[];
      customFields?: Record<string, unknown>;
    },
  ) {
    const e = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, e, "estimate.update", "update");
    const legacy = input.stageId ? this.resolveEstimateStage(actor.workspaceId, input.stageId) : undefined;
    if (legacy && (!["DRAFT", "ACTIVE"].includes(legacy.semanticStatus) ||
        !["DRAFT", "ACTIVE"].includes(e.semanticStatus))) {
      throw conflict("ESTIMATE_STATE_INVALID", "Estimate cannot transition to the requested stage.");
    }
    const prepared = this.fields?.validateWrite({ actor, entityType: "ESTIMATE", entityId: id, isCreate: false, supplied: input.customFields,
      systemState: { subject: input.subject ?? e.subject, currencyCode: e.currencyCode, validUntil: input.validUntil === undefined ? e.validUntil : input.validUntil } });
    let rev = this.currentRevision(e);
    if (rev.status !== "DRAFT") {
      rev = {
        ...structuredClone(rev),
        id: this.store.id(),
        revisionNumber: e.currentRevisionNumber + 1,
        status: "DRAFT",
        sentAt: null,
        acceptedAt: null,
        declinedAt: null,
        buyerSnapshotId: null,
        sellerSnapshotId: null,
      };
      e.revisions.push(rev);
      e.currentRevisionNumber = rev.revisionNumber;
      this.support.event(actor, "ESTIMATE_REVISION_CREATED", "ESTIMATE", e.id, {
        revisionNumber: rev.revisionNumber,
      });
    }
    if (input.subject) e.subject = this.support.text(input.subject, "subject");
    if (input.validUntil !== undefined) {
      if (input.validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(input.validUntil))
        throw badRequest(
          "ESTIMATE_REQUIRED_DATA_MISSING",
          "validUntil must be a date.",
        );
      e.validUntil = input.validUntil;
    }
    if (legacy) {
      const stage = this.pipelines.estimateLifecycleStage(e.pipelineId!, legacy.semanticStatus);
      this.pipelines.moveEstimateStage(actor.user, e, stage.id);
      e.legacyStageId = legacy.id;
    }
    if (input.lines) {
      rev.lines = this.lines(actor.workspaceId, e.currencyCode, input.lines);
      Object.assign(rev, this.totals(rev.lines));
    }
    e.version++;
    if (prepared) this.fields!.commit(prepared, e.id);
    this.support.audit(actor, "ESTIMATE.UPDATED", "Estimate", e.id, null, {
      version: e.version,
      revisionNumber: rev.revisionNumber,
    });
    this.support.event(actor, "ESTIMATE_UPDATED", "ESTIMATE", e.id, {
      version: e.version,
    });
    return e;
  }
  expireDueEstimates(now = new Date()) {
    const today = now.toISOString().slice(0, 10),
      expired: Estimate[] = [];
    for (const estimate of this.store.state.estimates) {
      if (
        !estimate.validUntil ||
        estimate.validUntil >= today ||
        !["DRAFT", "ACTIVE"].includes(estimate.semanticStatus)
      )
        continue;
      const revision = this.currentRevision(estimate);
      if (revision.status === "SENT" || revision.status === "DRAFT")
        revision.status = "EXPIRED";
      this.support.auditService.write({ workspaceId: estimate.workspaceId, action: "ESTIMATE.EXPIRED", entityType: "Estimate", entityId: estimate.id });
      this.setEstimateSemantic(estimate, "EXPIRED");
      this.support.serviceEvent(
        estimate.workspaceId,
        "ESTIMATE_EXPIRED",
        "ESTIMATE",
        estimate.id,
        { validUntil: estimate.validUntil },
        `${estimate.id}:${estimate.validUntil}`,
      );
      expired.push(estimate);
    }
    return expired;
  }
  sendEstimate(
    actor: ActorContext,
    id: string,
    parties: { buyer: PartyInput; seller: PartyInput },
  ) {
    return this.store.atomicSync(() => {
      const e = this.estimate(actor.workspaceId, id);
      this.requireEstimateAction(actor, e, "estimate.send", "update");
      const rev = this.currentRevision(e);
      if (
        rev.status !== "DRAFT" ||
        !["DRAFT", "ACTIVE"].includes(e.semanticStatus)
      )
        throw conflict(
          "ESTIMATE_STATE_INVALID",
          "Only a draft/active Estimate revision can be sent.",
        );
      this.assertDocumentParties(e, parties);
      const selling = this.requisites.selectSellerParty(actor, parties.seller, e.pipelineId, e.currencyCode, e.sellerBindingId);
      const buyer = this.requisites.createSnapshot(
        actor,
        "BUYER",
        parties.buyer,
      );
      const seller = this.requisites.createSnapshot(
        actor,
        "SELLER",
        selling,
      );
      rev.buyerSnapshotId = buyer.id;
      rev.sellerSnapshotId = seller.id;
      rev.status = "SENT";
      rev.sentAt = new Date();
      this.setEstimateSemantic(e, "ACTIVE", actor.user.id);
      this.support.audit(actor, "ESTIMATE.SENT", "Estimate", e.id, null, {
        revisionNumber: rev.revisionNumber,
        total: rev.grandTotal,
      });
      this.support.event(actor, "ESTIMATE_SENT", "ESTIMATE", e.id, {
        revisionNumber: rev.revisionNumber,
        total: rev.grandTotal,
      });
      return e;
    });
  }
  acceptEstimate(actor: ActorContext, id: string, revisionNumber: number) {
    const e = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, e, "estimate.accept", "update");
    const r = e.revisions.find((x) => x.revisionNumber === revisionNumber);
    if (!r || r !== this.currentRevision(e))
      throw conflict(
        "ESTIMATE_REVISION_NOT_CURRENT",
        "Estimate revision is not current.",
      );
    if (r.status !== "SENT")
      throw conflict(
        "ESTIMATE_STATE_INVALID",
        "Only a sent revision can be accepted.",
      );
    r.status = "ACCEPTED";
    r.acceptedAt = new Date();
    e.acceptedRevisionNumber = revisionNumber;
    this.setEstimateSemantic(e, "ACCEPTED", actor.user.id);
    this.support.audit(actor, "ESTIMATE.ACCEPTED", "Estimate", e.id, null, {
      revisionNumber,
    });
    this.support.event(actor, "ESTIMATE_ACCEPTED", "ESTIMATE", e.id, {
      revisionNumber,
    });
    return e;
  }
  declineEstimate(actor: ActorContext, id: string, revisionNumber: number) {
    const e = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, e, "estimate.decline", "update");
    const r = e.revisions.find((x) => x.revisionNumber === revisionNumber);
    if (!r || r !== this.currentRevision(e))
      throw conflict(
        "ESTIMATE_REVISION_NOT_CURRENT",
        "Estimate revision is not current.",
      );
    if (r.status !== "SENT")
      throw conflict(
        "ESTIMATE_STATE_INVALID",
        "Only a sent revision can be declined.",
      );
    r.status = "DECLINED";
    r.declinedAt = new Date();
    this.setEstimateSemantic(e, "DECLINED", actor.user.id);
    this.support.audit(actor, "ESTIMATE.DECLINED", "Estimate", e.id, null, {
      revisionNumber,
    });
    this.support.event(actor, "ESTIMATE_DECLINED", "ESTIMATE", e.id, {
      revisionNumber,
    });
    return e;
  }
  archiveEstimate(actor: ActorContext, id: string) {
    const e = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, e, "estimate.archive", "delete");
    e.archived = true;
    this.support.audit(actor, "ESTIMATE.ARCHIVED", "Estimate", e.id);
    this.support.event(actor, "ESTIMATE_ARCHIVED", "ESTIMATE", e.id);
    return e;
  }
  restoreEstimate(actor: ActorContext, id: string) {
    const e = this.estimate(actor.workspaceId, id);
    this.requireEstimateAction(actor, e, "estimate.restore", "update");
    e.archived = false;
    this.support.audit(actor, "ESTIMATE.RESTORED", "Estimate", e.id);
    this.support.event(actor, "ESTIMATE_RESTORED", "ESTIMATE", e.id);
    return e;
  }
  convertEstimate(
    actor: ActorContext,
    id: string,
    input: InvoicePlacement & { idempotencyKey?: string; dueDate?: string | null; dealId?: string | null },
  ) {
    return this.store.atomicSync(() => {
      const e = this.estimate(actor.workspaceId, id);
      this.requireEstimateAction(actor, e, "estimate.convert", "convert");
      this.support.require(actor, "invoice.create");
      const operation = "estimate.convert:" + e.id;
      const key = input.idempotencyKey;
      const existing = key ? this.idempotent(actor, operation, key, input) : null;
      if (existing) return this.invoice(actor.workspaceId, String(existing.invoiceId));
      if (e.archived) throw conflict("ESTIMATE_STATE_INVALID", "Restore the estimate before converting it.");
      if (input.dealId && e.dealId && input.dealId !== e.dealId) {
        throw conflict("INVOICE_ESTIMATE_DEAL_MISMATCH", "The source estimate belongs to a different deal.");
      }
      const dealId = e.dealId ?? input.dealId;
      // An estimate's existing deal association remains valid for historical documents.
      if (input.dealId) this.documentDeal(actor.workspaceId, input.dealId);
      const revision = e.revisions.find((item) => item.revisionNumber === e.acceptedRevisionNumber)
        ?? this.currentRevision(e);
      const { subtotal, discountTotal, taxTotal, grandTotal } = revision;
      const invoice = this.createInvoiceInternal(actor, {
        ...input,
        sellerCompanyId: e.sellerCompanyId,
        sellerBindingId: e.sellerBindingId,
        customerContactId: e.customerContactId,
        customerCompanyId: e.customerCompanyId,
        currencyCode: revision.currencyCode,
        lines: revision.lines,
        totals: { subtotal, discountTotal, taxTotal, grandTotal },
        sourceEstimateId: e.id,
        sourceEstimateRevisionId: revision.id,
        dealId,
      });
      this.setEstimateSemantic(e, "CONVERTED", actor.user.id);
      if (key) this.remember(actor, operation, key, input, { invoiceId: invoice.id });
      const changes = { revisionNumber: revision.revisionNumber, invoiceId: invoice.id };
      this.support.audit(actor, "ESTIMATE.INVOICE_CREATED", "Estimate", e.id, null, changes);
      this.support.event(actor, "ESTIMATE_INVOICE_CREATED", "ESTIMATE", e.id, changes, key);
      return invoice;
    });
  }

  createInvoice(
    actor: ActorContext,
    input: InvoicePlacement & {
      sellerCompanyId?: string;
      customerContactId?: string | null;
      customerCompanyId?: string | null;
      currencyCode?: string;
      lines?: LineInput[];
      dueDate?: string | null;
      responsibleUserId?: string | null;
      dealId?: string | null;
      sourceEstimateId?: string | null;
      idempotencyKey?: string;
    },
  ) {
    this.support.require(actor, "invoice.create");
    if (input.sourceEstimateId) {
      const { idempotencyKey, dueDate, dealId, pipelineId, stageId } = input;
      return this.convertEstimate(actor, input.sourceEstimateId, { idempotencyKey, dueDate, dealId, pipelineId, stageId });
    }
    return this.store.atomicSync(() => {
      const operation = "invoice.create:" + actor.user.id;
      const key = input.idempotencyKey;
      const existing = key ? this.idempotent(actor, operation, key, input) : null;
      if (existing) return this.invoice(actor.workspaceId, String(existing.invoiceId));
      if (input.responsibleUserId && !this.access.isActiveMember(actor.workspaceId, input.responsibleUserId)) {
        throw new AppError("CROSS_WORKSPACE_REFERENCE", "Responsible user is not an active workspace member.", 404);
      }
      const deal = input.dealId ? this.documentDeal(actor.workspaceId, input.dealId) : null;
      const { customerContactId, customerCompanyId } = this.documentCustomer(actor.workspaceId, input, deal);
      this.validateCustomer(actor.workspaceId, customerContactId, customerCompanyId);
      const { pipeline } = this.pipelines.invoicePlacement(actor.workspaceId, input.pipelineId, input.stageId);
      const seller = this.requisites.resolveSeller(actor.workspaceId, pipeline.id, input.sellerCompanyId, actor);
      const currencyCode = input.currencyCode ?? deal?.currencyCode ?? "";
      const invoice = this.createInvoiceInternal(actor, {
        ...input,
        customerContactId,
        customerCompanyId,
        currencyCode,
        sellerCompanyId: seller.companyId,
        sellerBindingId: seller.id,
        lines: this.lines(actor.workspaceId, currencyCode, input.lines ?? []),
      });
      if (key) this.remember(actor, operation, key, input, { invoiceId: invoice.id });
      return invoice;
    });
  }

  private documentCustomer(
    workspaceId: string,
    input: { customerCompanyId?: string | null; customerContactId?: string | null },
    deal: { id: string; companyId?: string | null } | null,
  ) {
    if (input.customerCompanyId || input.customerContactId || !deal) return input;
    if (deal.companyId) return { customerCompanyId: deal.companyId, customerContactId: null };
    const contact = this.store.state.crmDealContacts
      .filter((item) => item.workspaceId === workspaceId && item.dealId === deal.id)
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.sortOrder - b.sortOrder)[0];
    return { customerContactId: contact?.contactId, customerCompanyId: null };
  }

  private documentDeal(workspaceId: string, id: string) {
    const deal = this.store.state.crmDeals.find((item) => item.id === id && item.workspaceId === workspaceId && !item.isDeleted);
    if (!deal) throw new AppError("CROSS_WORKSPACE_REFERENCE", "Deal was not found in this workspace.", 404);
    return deal;
  }

  private createInvoiceInternal(
    actor: ActorContext,
    input: InvoicePlacement & {
      sellerCompanyId: string;
      sellerBindingId?: string;
      customerContactId?: string | null;
      customerCompanyId?: string | null;
      currencyCode: string;
      lines: MoneyLine[];
      totals?: InvoiceTotals;
      dueDate?: string | null;
      responsibleUserId?: string | null;
      sourceEstimateId?: string | null;
      sourceEstimateRevisionId?: string | null;
      dealId?: string | null;
    },
  ) {
    const responsibleUserId = input.responsibleUserId ?? actor.user.id;
    const { pipeline, stage } = this.pipelines.invoicePlacement(actor.workspaceId, input.pipelineId, input.stageId);
    assertPipelineAccess(this.store, actor.user.id, actor.workspaceId, pipeline.id, responsibleUserId, "create");
    this.pipelines.assertBillingCreateStage(actor.user, stage);
    const totals = input.totals ?? this.totals(input.lines);
    this.validateInvoiceDate(input.dueDate, "dueDate");
    const row: Invoice = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      invoiceNumber: null,
      semanticStatus: "DRAFT",
      pipelineId: pipeline.id,
      stageId: stage.id,
      sourceEstimateId: input.sourceEstimateId ?? null,
      sourceEstimateRevisionId: input.sourceEstimateRevisionId ?? null,
      dealId: input.dealId ?? null,
      customerContactId: input.customerContactId ?? null,
      customerCompanyId: input.customerCompanyId ?? null,
      sellerCompanyId: input.sellerCompanyId,
      sellerBindingId: input.sellerBindingId,
      buyerSnapshotId: null,
      sellerSnapshotId: null,
      currencyCode: input.currencyCode.toUpperCase(),
      issueDate: null,
      dueDate: input.dueDate ?? null,
      ...totals,
      paidAmount: "0",
      outstandingBalance: totals.grandTotal,
      lines: structuredClone(input.lines),
      responsibleUserId,
      voidReason: null,
      issuedAt: null,
      voidedAt: null,
      archived: false,
      version: 1,
    };
    this.store.state.invoices.push(row);
    this.support.audit(actor, "INVOICE.CREATED", "Invoice", row.id, null, {
      total: row.grandTotal,
    });
    this.support.event(actor, "INVOICE_CREATED", "INVOICE", row.id, {
      total: row.grandTotal,
    });
    return row;
  }
  updateInvoiceDraft(
    actor: ActorContext,
    id: string,
    input: {
      dueDate?: string | null;
      lines?: LineInput[];
      responsibleUserId?: string | null;
    },
  ) {
    const i = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, i, "invoice.update_draft", "update");
    if (i.semanticStatus !== "DRAFT")
      throw conflict(
        "INVOICE_IMMUTABLE_AFTER_ISSUE",
        "Only draft invoices can be edited.",
      );
    this.validateInvoiceDate(input.dueDate, "dueDate");
    if (input.lines) {
      if (i.sourceEstimateRevisionId) throw conflict("INVOICE_ESTIMATE_LINES_LOCKED", "Lines are fixed to the source estimate revision.");
      i.lines = this.lines(actor.workspaceId, i.currencyCode, input.lines);
      Object.assign(i, this.totals(i.lines));
      i.outstandingBalance = i.grandTotal;
    }
    if (input.dueDate !== undefined) i.dueDate = input.dueDate;
    if (input.responsibleUserId !== undefined) {
      if (
        input.responsibleUserId &&
        !this.access.isActiveMember(actor.workspaceId, input.responsibleUserId)
      )
        throw new AppError(
          "CROSS_WORKSPACE_REFERENCE",
          "Responsible user is not an active workspace member.",
          404,
        );
      i.responsibleUserId = input.responsibleUserId;
    }
    i.version++;
    this.support.audit(actor, "INVOICE.UPDATED", "Invoice", i.id, null, {
      version: i.version,
      total: i.grandTotal,
    });
    this.support.event(actor, "INVOICE_UPDATED", "INVOICE", i.id, {
      version: i.version,
      total: i.grandTotal,
    });
    return i;
  }
  moveInvoiceStage(actor: ActorContext, id: string, input: { stageId: string; pipelineId?: string; expectedVersion?: number }) {
    return this.store.atomicSync(() => {
      const invoice = this.invoice(actor.workspaceId, id);
      this.requireInvoiceAction(actor, invoice, "invoice.transition", "transition");
      if (input.expectedVersion !== undefined && input.expectedVersion !== invoice.version) {
        throw conflict("CRM_VERSION_CONFLICT", "The invoice changed. Reload it and try again.");
      }
      this.pipelines.moveInvoiceStage(actor.user, invoice, input.stageId, input.pipelineId);
      return this.invoiceView(invoice, new Date());
    });
  }

  private requireInvoiceAction(actor: ActorContext, invoice: Invoice, permission: string, action: PipelineAction) {
    this.support.requireRecord(actor, permission, invoice.responsibleUserId);
    this.pipelines.ensureInvoicePlacement(invoice);
    assertPipelineAccess(this.store, actor.user.id, actor.workspaceId, invoice.pipelineId, invoice.responsibleUserId, action);
    if (!this.pipelines.canViewRecordStage(actor.user, invoice)) throw forbidden("Invoice stage access is required.");
  }

  getInvoice(actor: ActorContext, id: string, now = new Date()) {
    const invoice = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, invoice, "invoice.read", "read");
    return { ...this.invoiceView(invoice, now, true), timeline: this.documentTimeline(invoice, "Invoice") };
  }

  invoicePartySnapshots(actor: ActorContext, id: string) {
    const invoice = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, invoice, "invoice.read", "read");
    return {
      documentNumber: invoice.invoiceNumber, revisionNumber: null,
      buyer: this.requisites.snapshotForDocument(actor.workspaceId, invoice.buyerSnapshotId),
      seller: this.requisites.snapshotForDocument(actor.workspaceId, invoice.sellerSnapshotId),
    };
  }

  private documentTimeline(document: Estimate | Invoice, type: "Estimate" | "Invoice") {
    return this.store.state.auditLogs
      .filter((entry) => entry.workspaceId === document.workspaceId && entry.entityType === type && entry.entityId === document.id)
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
      .slice(0, 50)
      .map(({ id, action, actorUserId, occurredAt, afterData }) => {
        const stageId = (afterData as { stageId?: string } | null)?.stageId;
        const stage = stageId && this.store.state.crmStages.find((item) => item.id === stageId && item.workspaceId === document.workspaceId);
        return { id, action, actorUserId, occurredAt, stageName: stage ? stage.name : null };
      });
  }

  listInvoices(actor: ActorContext, now = new Date()) {
    this.support.require(actor, "invoice.read");
    this.pipelines.ensureInvoicePipeline(actor.workspaceId);
    return this.store.state.invoices
      .filter((invoice) => invoice.workspaceId === actor.workspaceId && this.canReadInvoice(actor, invoice))
      .map((invoice) => this.invoiceView(invoice, now));
  }

  canAccessInvoiceRecord(actor: ActorContext, id: string, action: "read" | "update") {
    const invoice = this.findInvoice(actor.workspaceId, id);
    const permission = action === "read" ? "invoice.read" : "invoice.update_draft";
    return !!invoice && !!this.access.scopeFor?.(actor, permission) &&
      (action === "read" || invoice.semanticStatus === "DRAFT") &&
      this.canAccessInvoice(actor, invoice, permission, action);
  }

  private canReadInvoice(actor: ActorContext, invoice: Invoice) {
    return this.canAccessInvoice(actor, invoice, "invoice.read", "read");
  }

  private canAccessInvoice(actor: ActorContext, invoice: Invoice, permission: string, action: PipelineAction) {
    this.pipelines.ensureInvoicePlacement(invoice);
    return this.support.canReadRecord(actor, permission, invoice.responsibleUserId) &&
      canAccessPipeline(this.store, actor.user.id, actor.workspaceId, invoice.pipelineId, invoice.responsibleUserId, action) &&
      this.pipelines.canViewRecordStage(actor.user, invoice);
  }

  private invoiceView(invoice: Invoice, now: Date, includeSettlement = false) {
    const { workspaceId } = invoice;
    const deal = this.store.state.crmDeals.find((item) => item.workspaceId === workspaceId && item.id === invoice.dealId && !item.isDeleted);
    const estimate = this.store.state.estimates.find((item) => item.workspaceId === workspaceId && item.id === invoice.sourceEstimateId);
    const stage = this.store.state.crmStages.find((item) => item.workspaceId === workspaceId && item.id === invoice.stageId && item.isActive);
    const snapshotOf = (id?: string | null) => {
      if (includeSettlement) return this.requisites.snapshotForDocument(workspaceId, id);
      const frozen = this.store.state.commercialSnapshots.find(item => item.workspaceId === workspaceId && item.id === id);
      return frozen ? { legalName: frozen.legalName, address: frozen.address, taxId: frozen.legalValues.vatNumber ?? frozen.legalValues.taxId ?? null } : null;
    };
    const buyerSnapshot = snapshotOf(invoice.buyerSnapshotId);
    const sellerSnapshot = snapshotOf(invoice.sellerSnapshotId);
    const companyName = (id?: string | null) => this.store.state.crmCompanies.find((item) => item.workspaceId === workspaceId && item.id === id)?.name;
    const contactName = this.store.state.crmContacts.find((item) => item.workspaceId === workspaceId && item.id === invoice.customerContactId)?.displayName;
    return {
      ...invoice,
      outstandingBalance: ["VOID", "CANCELLED"].includes(invoice.semanticStatus) ? "0" : invoice.outstandingBalance,
      dealId: invoice.dealId ?? null,
      deal: deal ? { id: deal.id, title: deal.title } : null,
      sourceEstimateId: invoice.sourceEstimateId ?? null,
      estimateNumber: estimate ? estimateNumber(estimate) : null,
      title: deal ? `Invoice for ${deal.title}` : estimate?.subject ?? "Invoice",
      stage: stage ?? null,
      isOverdue: this.isOverdue(invoice, now),
      customerName: buyerSnapshot?.legalName ?? companyName(invoice.customerCompanyId) ?? contactName ?? null,
      sellerName: sellerSnapshot?.legalName ?? companyName(invoice.sellerCompanyId) ?? null,
      buyerSnapshot,
      sellerSnapshot,
    };
  }

  listInvoicePayments(actor: ActorContext, id: string) {
    const invoice = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, invoice, "invoice.read", "read");
    this.support.requireRecord(actor, "invoice.read_payments", invoice.responsibleUserId);
    return this.store.state.paymentAllocations
      .filter((allocation) => allocation.workspaceId === actor.workspaceId && allocation.invoiceId === id)
      .map((allocation) => ({
        id: allocation.id, allocation,
        payment: this.paymentView(this.payment(actor.workspaceId, allocation.paymentId)),
        status: allocation.status, amount: allocation.amount,
      }));
  }

  listInvoiceSequences(actor: ActorContext) {
    this.support.require(actor, "seller_company.manage");
    return this.store.state.invoiceSequences
      .filter((x) => x.workspaceId === actor.workspaceId)
      .sort(
        (a, b) =>
          (a.sellerCompanyId ?? "").localeCompare(b.sellerCompanyId ?? "") ||
          a.id.localeCompare(b.id),
      );
  }
  configureInvoiceSequence(
    actor: ActorContext,
    input: {
      sellerCompanyId?: string | null;
      prefix: string;
      nextValue?: number;
      padding?: number;
    },
  ) {
    this.support.require(actor, "seller_company.manage");
    if (
      input.sellerCompanyId &&
      !this.store.state.crmCompanies.some(
        (x) =>
          x.id === input.sellerCompanyId &&
          x.workspaceId === actor.workspaceId &&
          !x.isDeleted,
      )
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Seller company was not found.",
        404,
      );
    const prefix = this.support.text(input.prefix, "prefix", 40);
    if (!/^[A-Za-z0-9._\/-]+$/.test(prefix))
      throw badRequest(
        "INVOICE_SEQUENCE_INVALID",
        "prefix contains unsupported characters.",
      );
    const nextValue = input.nextValue ?? 1,
      padding = input.padding ?? 6;
    if (
      !Number.isSafeInteger(nextValue) ||
      nextValue < 1 ||
      !Number.isInteger(padding) ||
      padding < 1 ||
      padding > 18
    )
      throw badRequest(
        "INVOICE_SEQUENCE_INVALID",
        "nextValue and padding are invalid.",
      );
    let sequence = this.store.state.invoiceSequences.find(
      (x) =>
        x.workspaceId === actor.workspaceId &&
        (x.sellerCompanyId ?? null) === (input.sellerCompanyId ?? null),
    );
    const before = sequence ? structuredClone(sequence) : null;
    if (sequence) {
      if (nextValue < sequence.nextValue)
        throw conflict(
          "INVOICE_SEQUENCE_INVALID",
          "nextValue cannot move backwards.",
        );
      sequence.prefix = prefix;
      sequence.nextValue = nextValue;
      sequence.padding = padding;
    } else {
      sequence = {
        id: this.store.id(),
        workspaceId: actor.workspaceId,
        sellerCompanyId: input.sellerCompanyId ?? null,
        prefix,
        nextValue,
        padding,
      };
      this.store.state.invoiceSequences.push(sequence);
    }
    this.support.audit(
      actor,
      "INVOICE.SEQUENCE_CONFIGURED",
      "InvoiceSequence",
      sequence.id,
      before,
      sequence,
    );
    this.support.event(
      actor,
      "INVOICE_SEQUENCE_CONFIGURED",
      "INVOICE_SEQUENCE",
      sequence.id,
      {
        sellerCompanyId: sequence.sellerCompanyId ?? null,
        prefix: sequence.prefix,
        nextValue: sequence.nextValue,
        padding: sequence.padding,
      },
    );
    return sequence;
  }
  issueInvoice(
    actor: ActorContext,
    id: string,
    parties: { buyer: PartyInput; seller: PartyInput; issueDate?: string },
  ) {
    return this.store.atomicSync(() => {
      const i = this.invoice(actor.workspaceId, id);
      this.requireInvoiceAction(actor, i, "invoice.issue", "update");
      if (i.semanticStatus !== "DRAFT")
        throw conflict("INVOICE_ALREADY_ISSUED", "Invoice is already issued.");
      if (i.lines.length === 0)
        throw badRequest(
          "INVOICE_REQUIRED_DATA_MISSING",
          "Invoice requires lines.",
        );
      this.assertDocumentParties(i, parties);
      const selling = this.requisites.selectSellerParty(actor, parties.seller, i.pipelineId, i.currencyCode, i.sellerBindingId);
      const buyer = this.requisites.createSnapshot(
        actor,
        "BUYER",
        parties.buyer,
      );
      const seller = this.requisites.createSnapshot(
        actor,
        "SELLER",
        selling,
      );
      const sequence = this.sequence(actor.workspaceId, i.sellerCompanyId);
      const number = `${sequence.prefix}${String(sequence.nextValue++).padStart(sequence.padding ?? 6, "0")}`;
      if (
        this.store.state.invoices.some(
          (x) =>
            x.workspaceId === actor.workspaceId && x.invoiceNumber === number,
        )
      )
        throw conflict("INVOICE_NUMBER_CONFLICT", "Invoice number conflict.");
      i.buyerSnapshotId = buyer.id;
      i.sellerSnapshotId = seller.id;
      i.invoiceNumber = number;
      this.validateInvoiceDate(parties.issueDate, "issueDate");
      i.issueDate = parties.issueDate ?? new Date().toISOString().slice(0, 10);
      if (i.dueDate && i.dueDate < i.issueDate)
        throw badRequest(
          "INVOICE_REQUIRED_DATA_MISSING",
          "dueDate cannot precede issueDate.",
        );
      i.semanticStatus = "ISSUED";
      i.issuedAt = new Date();
      i.version++;
      this.pipelines.syncInvoiceFinancialStage(i, actor.user.id);
      this.support.audit(actor, "INVOICE.ISSUED", "Invoice", i.id, null, {
        invoiceNumber: number,
        total: i.grandTotal,
      });
      this.support.event(actor, "INVOICE_ISSUED", "INVOICE", i.id, {
        invoiceNumber: number,
        total: i.grandTotal,
      });
      return i;
    });
  }
  voidInvoice(actor: ActorContext, id: string, reason: string) {
    const i = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, i, "invoice.void", "update");
    if (toScaled(i.paidAmount)! > 0n)
      throw conflict(
        "INVOICE_HAS_SETTLED_PAYMENT",
        "Refund or reverse settled allocations before voiding.",
      );
    if (i.semanticStatus !== "ISSUED")
      throw conflict(
        "INVOICE_CANNOT_VOID",
        "Invoice cannot be voided in this state.",
      );
    i.voidReason = this.support.text(reason, "reason");
    i.semanticStatus = "VOID";
    i.voidedAt = new Date();
    i.outstandingBalance = "0";
    i.version++;
    this.pipelines.syncInvoiceFinancialStage(i, actor.user.id);
    this.support.audit(actor, "INVOICE.VOIDED", "Invoice", i.id, null, {
      reason: i.voidReason,
    });
    this.support.event(actor, "INVOICE_VOIDED", "INVOICE", i.id);
    return i;
  }
  cancelInvoice(actor: ActorContext, id: string, reason: string) {
    const i = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, i, "invoice.cancel", "update");
    if (toScaled(i.paidAmount)! > 0n)
      throw conflict(
        "INVOICE_HAS_SETTLED_PAYMENT",
        "Settled invoice cannot be cancelled.",
      );
    if (!["DRAFT", "ISSUED"].includes(i.semanticStatus))
      throw conflict(
        "INVOICE_STATE_INVALID",
        "Invoice cannot be cancelled in this state.",
      );
    i.voidReason = this.support.text(reason, "reason");
    i.semanticStatus = "CANCELLED";
    i.outstandingBalance = "0";
    i.version++;
    this.pipelines.syncInvoiceFinancialStage(i, actor.user.id);
    this.support.audit(actor, "INVOICE.CANCELLED", "Invoice", i.id, null, {
      reason: i.voidReason,
    });
    this.support.event(actor, "INVOICE_CANCELLED", "INVOICE", i.id);
    return i;
  }
  archiveInvoice(actor: ActorContext, id: string) {
    const i = this.invoice(actor.workspaceId, id);
    this.requireInvoiceAction(actor, i, "invoice.archive", "delete");
    i.archived = true;
    this.support.audit(actor, "INVOICE.ARCHIVED", "Invoice", i.id);
    this.support.event(actor, "INVOICE_ARCHIVED", "INVOICE", i.id);
    return i;
  }
  isOverdue(i: Invoice, now = new Date()) {
    return (
      ["ISSUED", "PARTIALLY_PAID"].includes(i.semanticStatus) &&
      toScaled(i.outstandingBalance)! > 0n &&
      !!i.dueDate &&
      i.dueDate < now.toISOString().slice(0, 10)
    );
  }

  recordManualPayment(
    actor: ActorContext,
    input: {
      customerContactId?: string | null;
      customerCompanyId?: string | null;
      amount: string | number;
      currencyCode: string;
      externalReference?: string | null;
      invoiceId?: string;
      idempotencyKey?: string;
      allocations?: Array<{ invoiceId: string; amount: string | number }>;
    },
  ) {
    this.support.require(actor, "payment.record");
    return this.store.atomicSync(() => {
      const operation = "payment.manual:" + actor.user.id;
      const key = input.idempotencyKey;
      const previous = key ? this.idempotent(actor, operation, key, input) : null;
      if (previous) return this.paymentView(this.payment(actor.workspaceId, String(previous.paymentId)));
      if (input.invoiceId && input.allocations?.length) {
        throw badRequest("VALIDATION_ERROR", "Send invoiceId or allocations.");
      }
      const invoice = input.invoiceId ? this.invoice(actor.workspaceId, input.invoiceId) : null;
      const customerContactId = invoice ? invoice.customerContactId : input.customerContactId;
      const customerCompanyId = invoice ? invoice.customerCompanyId : input.customerCompanyId;
      this.validateCustomer(actor.workspaceId, customerContactId, customerCompanyId);
      const amount = this.money(input.amount, "amount", true);
      const currencyCode = typeof input.currencyCode === "string" ? input.currencyCode.toUpperCase() : "";
      if (!isValidCurrency(currencyCode) || !fitsCurrency(toScaled(amount)!, currencyCode)) {
        throw badRequest("PAYMENT_AMOUNT_INVALID", "Use a valid currency and its supported precision.");
      }
      const p: Payment = {
        id: this.store.id(),
        workspaceId: actor.workspaceId,
        customerContactId: customerContactId ?? null,
        customerCompanyId: customerCompanyId ?? null,
        currencyCode,
        amount,
        settlementStatus: "SUCCEEDED",
        methodType: "MANUAL",
        providerKey: null,
        externalReference: input.externalReference ?? null,
        receivedAt: new Date(),
        memo: null,
        responsibleUserId: actor.user.id,
      };
      this.store.state.payments.push(p);
      const allocations = invoice ? [{ invoiceId: invoice.id, amount }] : input.allocations ?? [];
      for (const a of allocations) this.allocateInternal(actor, p, a.invoiceId, a.amount, "payment.record");
      if (key) this.remember(actor, operation, key, input, { paymentId: p.id });
      this.support.audit(actor, "PAYMENT.RECORDED", "Payment", p.id, null, {
        amount,
        currencyCode: p.currencyCode,
      });
      this.support.event(actor, "PAYMENT_CREATED", "PAYMENT", p.id, { amount });
      this.support.event(actor, "PAYMENT_SUCCEEDED", "PAYMENT", p.id, {
        amount,
      });
      return this.paymentView(p);
    });
  }
  allocate(
    actor: ActorContext,
    paymentId: string,
    invoiceId: string,
    amount: string | number,
  ) {
    const p = this.payment(actor.workspaceId, paymentId);
    this.support.requireRecord(actor, "payment.allocate", p.responsibleUserId);
    return this.store.atomicSync(() =>
      this.allocateInternal(actor, p, invoiceId, amount),
    );
  }
  private allocateInternal(
    actor: ActorContext,
    p: Payment,
    invoiceId: string,
    amountRaw: string | number,
    permission = "payment.allocate",
  ) {
    if (p.settlementStatus !== "SUCCEEDED")
      throw conflict("PAYMENT_NOT_SETTLED", "Payment is not settled.");
    const i = this.invoice(actor.workspaceId, invoiceId);
    this.requireInvoiceAction(actor, i, permission, "update");
    if (!["ISSUED", "PARTIALLY_PAID"].includes(i.semanticStatus))
      throw conflict(
        "INVOICE_STATE_INVALID",
        "Invoice is not eligible for allocation.",
      );
    if (i.currencyCode !== p.currencyCode)
      throw conflict(
        "PAYMENT_CURRENCY_MISMATCH",
        "Payment and invoice currency differ.",
      );
    if (
      (p.customerContactId && p.customerContactId !== i.customerContactId) ||
      (p.customerCompanyId && p.customerCompanyId !== i.customerCompanyId)
    )
      throw conflict(
        "PAYMENT_CUSTOMER_MISMATCH",
        "Payment and invoice customers differ.",
      );
    const amount = this.money(amountRaw, "amount", true);
    if (!fitsCurrency(toScaled(amount)!, p.currencyCode)) {
      throw badRequest("PAYMENT_AMOUNT_INVALID", "Allocation exceeds currency precision.");
    }
    if (toScaled(amount)! > this.refundableScaled(p))
      throw conflict(
        "PAYMENT_INSUFFICIENT_UNAPPLIED_AMOUNT",
        "Allocation exceeds unapplied payment amount.",
      );
    if (toScaled(amount)! > toScaled(i.outstandingBalance)!)
      throw conflict(
        "PAYMENT_ALLOCATION_EXCEEDS_INVOICE_BALANCE",
        "Allocation exceeds invoice balance.",
      );
    const row = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      paymentId: p.id,
      invoiceId: i.id,
      amount,
      status: "ACTIVE" as const,
      createdByUserId: actor.user.id,
      reversedAt: null,
      reversalReason: null,
    };
    this.store.state.paymentAllocations.push(row);
    this.recomputeInvoice(i, actor.user.id);
    this.support.audit(
      actor,
      "PAYMENT.ALLOCATED",
      "PaymentAllocation",
      row.id,
      null,
      { paymentId: p.id, invoiceId: i.id, amount },
    );
    this.support.event(actor, "PAYMENT_ALLOCATION_CREATED", "PAYMENT", p.id, {
      allocationId: row.id,
      invoiceId: i.id,
      amount,
    });
    this.support.event(
      actor,
      "PAYMENT_UNAPPLIED_BALANCE_CHANGED",
      "PAYMENT",
      p.id,
      { unappliedAmount: this.paymentView(p).unappliedAmount },
    );
    return row;
  }
  reverseAllocation(
    actor: ActorContext,
    paymentId: string,
    allocationId: string,
    reason: string,
  ) {
    return this.store.atomicSync(() =>
      this.reverseAllocationInternal(actor, this.payment(actor.workspaceId, paymentId), allocationId, reason),
    );
  }

  private reverseAllocationInternal(actor: ActorContext, p: Payment, allocationId: string, reason: string, partialAmount?: bigint) {
    this.support.requireRecord(actor, "payment.reverse_allocation", p.responsibleUserId);
    const a = this.store.state.paymentAllocations.find(
      (x) =>
        x.id === allocationId &&
        x.paymentId === p.id &&
        x.workspaceId === actor.workspaceId,
    );
    if (!a)
      throw new AppError(
        "ALLOCATION_NOT_FOUND",
        "Allocation was not found.",
        404,
      );
    if (a.status === "REVERSED")
      throw conflict(
        "ALLOCATION_CANNOT_REVERSE",
        "Allocation is already reversed.",
      );
    const invoice = this.invoice(actor.workspaceId, a.invoiceId);
    this.requireInvoiceAction(actor, invoice, "payment.reverse_allocation", "update");
    const original = toScaled(a.amount)!;
    const reversedAmount = partialAmount ?? original;
    if (reversedAmount > original) throw conflict("REFUND_EXCEEDS_AVAILABLE", "Refund exceeds the selected allocation.");
    a.reversalReason = this.support.text(reason, "reason");
    a.status = "REVERSED";
    a.reversedAt = new Date();
    if (reversedAmount < original) {
      this.store.state.paymentAllocations.push({
        ...a, id: this.store.id(), amount: fromScaled(original - reversedAmount),
        status: "ACTIVE", createdByUserId: actor.user.id, reversedAt: null, reversalReason: null,
      });
    }
    this.recomputeInvoice(invoice, actor.user.id);
    this.support.audit(
      actor,
      "PAYMENT.ALLOCATION_REVERSED",
      "PaymentAllocation",
      a.id,
      null,
      { reason: a.reversalReason, reversedAmount: fromScaled(reversedAmount) },
    );
    this.support.event(actor, "PAYMENT_ALLOCATION_REVERSED", "PAYMENT", p.id, {
      allocationId, reversedAmount: fromScaled(reversedAmount),
    });
    return a;
  }
  paymentView(p: Payment) {
    const allocated = sumScaled(
      this.store.state.paymentAllocations
        .filter((x) => x.paymentId === p.id && x.status === "ACTIVE")
        .map((x) => toScaled(x.amount)!),
    );
    const refunded = sumScaled(
      this.store.state.refunds
        .filter((x) => x.paymentId === p.id && x.status === "SUCCEEDED")
        .map((x) => toScaled(x.amount)!),
    );
    return {
      ...p,
      allocatedAmount: fromScaled(allocated),
      refundedAmount: fromScaled(refunded),
      unappliedAmount: fromScaled(toScaled(p.amount)! - allocated - refunded),
      refundableAmount: fromScaled(this.refundableScaled(p)),
    };
  }
  getPayment(actor: ActorContext, id: string) {
    const p = this.payment(actor.workspaceId, id);
    this.support.requireRecord(actor, "payment.read", p.responsibleUserId);
    return this.paymentView(p);
  }
  listAllocations(actor: ActorContext, paymentId: string) {
    const p = this.payment(actor.workspaceId, paymentId);
    this.support.requireRecord(actor, "payment.read", p.responsibleUserId);
    return this.store.state.paymentAllocations.filter(
      (x) => x.workspaceId === actor.workspaceId && x.paymentId === p.id,
    );
  }
  listRefunds(actor: ActorContext, paymentId: string) {
    const p = this.payment(actor.workspaceId, paymentId);
    this.support.requireRecord(actor, "payment.read", p.responsibleUserId);
    return this.store.state.refunds.filter(
      (x) => x.workspaceId === actor.workspaceId && x.paymentId === p.id,
    );
  }
  listPayments(actor: ActorContext) {
    return this.store.state.payments
      .filter(
        (x) =>
          x.workspaceId === actor.workspaceId &&
          this.support.canReadRecord(
            actor,
            "payment.read",
            x.responsibleUserId,
          ),
      )
      .map((payment) => ({
        ...this.paymentView(payment),
        invoiceLinks: this.access.scopeFor?.(actor, "invoice.read") ? this.paymentInvoiceLinks(actor, payment) : [],
      }));
  }

  private paymentInvoiceLinks(actor: ActorContext, payment: Payment) {
    return this.store.state.paymentAllocations
      .filter((allocation) => allocation.workspaceId === actor.workspaceId && allocation.paymentId === payment.id)
      .flatMap((allocation) => {
        const invoice = this.store.state.invoices.find((item) => item.workspaceId === actor.workspaceId && item.id === allocation.invoiceId);
        if (!invoice || !this.canReadInvoice(actor, invoice)) return [];
        const deal = this.store.state.crmDeals.find((item) => item.workspaceId === actor.workspaceId && item.id === invoice.dealId && !item.isDeleted);
        return [{
          allocationId: allocation.id, amount: allocation.amount, status: allocation.status,
          id: invoice.id, invoiceNumber: invoice.invoiceNumber ?? null,
          deal: deal ? { id: deal.id, title: deal.title } : null,
        }];
      });
  }

  async createProviderAttempt(
    actor: ActorContext,
    input: {
      providerKey: string;
      invoiceIds: string[];
      idempotencyKey: string;
      merchantId?: string;
    },
  ) {
    if (!input.invoiceIds.length)
      throw badRequest(
        "PAYMENT_AMOUNT_INVALID",
        "At least one invoice is required.",
      );
    const invoices = input.invoiceIds.map((id) =>
      this.invoice(actor.workspaceId, id),
    );
    for (const invoice of invoices)
      this.support.requireRecord(
        actor,
        "payment.create_attempt",
        invoice.responsibleUserId,
      );
    if (
      invoices.some(
        (i) =>
          !["ISSUED", "PARTIALLY_PAID"].includes(i.semanticStatus) ||
          toScaled(i.outstandingBalance)! <= 0n,
      )
    )
      throw conflict(
        "INVOICE_STATE_INVALID",
        "Only unpaid issued invoices are eligible.",
      );
    const customerKey = [
      invoices[0].customerContactId ?? "",
      invoices[0].customerCompanyId ?? "",
    ].join(":");
    if (
      invoices.some(
        (i) =>
          [i.customerContactId ?? "", i.customerCompanyId ?? ""].join(":") !==
          customerKey,
      )
    )
      throw conflict(
        "PAYMENT_CUSTOMER_MISMATCH",
        "Invoices belong to different customers.",
      );
    const currency = invoices[0].currencyCode;
    if (invoices.some((i) => i.currencyCode !== currency))
      throw conflict(
        "PAYMENT_CURRENCY_MISMATCH",
        "Invoices use different currencies.",
      );
    const amount = fromScaled(
      sumScaled(invoices.map((i) => toScaled(i.outstandingBalance)!)),
    );
    const requestIdentity = {
      providerKey: input.providerKey,
      invoiceIds: input.invoiceIds,
      idempotencyKey: input.idempotencyKey,
    };
    const old = this.idempotent(
      actor,
      "payment.attempt",
      input.idempotencyKey,
      requestIdentity,
    );
    if (old)
      return this.store.state.paymentAttempts.find(
        (x) => x.id === old.attemptId,
      )!;
    const adapter = this.providers.get(input.providerKey);
    const merchantId = adapter.merchantIdentity();
    const result = await adapter.createPaymentAttempt({
      amount,
      currencyCode: currency,
      idempotencyKey: input.idempotencyKey,
    });
    const p: Payment = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      customerContactId: invoices[0].customerContactId,
      customerCompanyId: invoices[0].customerCompanyId,
      currencyCode: currency,
      amount,
      settlementStatus: "PENDING",
      methodType: "PROVIDER",
      providerKey: input.providerKey,
      externalReference: null,
      receivedAt: null,
      memo: null,
      responsibleUserId: actor.user.id,
    };
    this.store.state.payments.push(p);
    const attempt = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      paymentId: p.id,
      providerKey: input.providerKey,
      providerTransactionId: result.transactionId,
      idempotencyKey: input.idempotencyKey,
      status: "PENDING" as const,
      requestedAmount: amount,
      currencyCode: currency,
      merchantId,
      failureCode: null,
      invoiceIds: invoices.map((i) => i.id),
    };
    this.store.state.paymentAttempts.push(attempt);
    this.remember(
      actor,
      "payment.attempt",
      input.idempotencyKey,
      requestIdentity,
      { attemptId: attempt.id },
    );
    this.support.event(actor, "PAYMENT_CREATED", "PAYMENT", p.id, {
      providerKey: input.providerKey,
      attemptId: attempt.id,
    });
    return {
      ...attempt,
      checkoutUrl: result.checkoutUrl,
      publicData: result.publicData,
    };
  }
  async handleProviderWebhook(
    providerKey: string,
    connectionKey: string,
    headers: Record<string, string>,
    rawBody: string,
  ) {
    const adapter = this.providers.get(providerKey);
    const event = await adapter.verifyAndParseWebhook(headers, rawBody);
    return this.store.atomicSync(() => {
      const attempt = this.store.state.paymentAttempts.find(
        (x) =>
          x.providerKey === providerKey &&
          !x.lifecycleControlled &&
          x.providerTransactionId === event.transactionId,
      );
      if (!attempt)
        throw new AppError(
          "PAYMENT_PROVIDER_TRANSACTION_MISMATCH",
          "Internal attempt was not found.",
          409,
        );
      const existing = this.store.state.paymentProviderEvents.find(
        (x) =>
          x.providerKey === providerKey &&
          x.connectionKey === connectionKey &&
          x.externalEventId === event.eventId,
      );
      if (existing)
        return {
          duplicate: true,
          payment: this.paymentView(
            this.payment(attempt.workspaceId, attempt.paymentId),
          ),
        };
      if (
        event.eventType === "REFUND_SUCCEEDED" ||
        event.eventType === "REFUND_FAILED"
      ) {
        if (event.transactionId !== attempt.providerTransactionId)
          throw conflict(
            "PAYMENT_PROVIDER_TRANSACTION_MISMATCH",
            "Provider transaction mismatch.",
          );
        if (event.currencyCode !== attempt.currencyCode)
          throw conflict(
            "PAYMENT_PROVIDER_CURRENCY_MISMATCH",
            "Provider currency mismatch.",
          );
        if (attempt.merchantId && event.merchantId !== attempt.merchantId)
          throw conflict(
            "PAYMENT_PROVIDER_MERCHANT_MISMATCH",
            "Provider merchant mismatch.",
          );
        const refund = this.store.state.refunds.find(
          (x) =>
            x.providerAttemptId === attempt.id &&
            (!event.refundId || x.providerRefundId === event.refundId),
        );
        if (!refund)
          throw conflict(
            "REFUND_PROVIDER_FAILED",
            "Internal refund was not found.",
          );
        if (toScaled(event.amount) !== toScaled(refund.amount)!)
          throw conflict(
            "PAYMENT_PROVIDER_AMOUNT_MISMATCH",
            "Provider refund amount mismatch.",
          );
        refund.status =
          event.eventType === "REFUND_SUCCEEDED" ? "SUCCEEDED" : "FAILED";
        refund.settledAt = refund.status === "SUCCEEDED" ? new Date() : null;
        this.store.state.paymentProviderEvents.push({
          id: this.store.id(),
          workspaceId: attempt.workspaceId,
          providerKey,
          connectionKey,
          externalEventId: event.eventId,
          eventType: event.eventType,
          receivedAt: new Date(),
          processedAt: new Date(),
        });
        this.support.serviceEvent(
          refund.workspaceId,
          event.eventType,
          "REFUND",
          refund.id,
          { paymentId: refund.paymentId, amount: refund.amount },
          event.eventId,
        );
        return {
          duplicate: false,
          refund,
          payment: this.paymentView(
            this.payment(attempt.workspaceId, attempt.paymentId),
          ),
        };
      }
      this.validateProviderEvent(attempt, event);
      const p = this.payment(attempt.workspaceId, attempt.paymentId);
      this.store.state.paymentProviderEvents.push({
        id: this.store.id(),
        workspaceId: attempt.workspaceId,
        providerKey,
        connectionKey,
        externalEventId: event.eventId,
        eventType: event.eventType,
        receivedAt: new Date(),
        processedAt: new Date(),
      });
      if (event.eventType === "PAYMENT_SUCCEEDED") {
        if (attempt.status !== "SUCCEEDED") {
          attempt.status = "SUCCEEDED";
          p.settlementStatus = "SUCCEEDED";
          p.receivedAt = new Date();
          for (const invoiceId of attempt.invoiceIds ?? []) {
            const invoice = this.invoice(attempt.workspaceId, invoiceId);
            if (!["ISSUED", "PARTIALLY_PAID"].includes(invoice.semanticStatus)) continue;
            const amount = invoice.outstandingBalance;
            if (toScaled(amount)! <= 0n) continue;
            if (toScaled(amount)! > this.unappliedScaled(p)) break;
            this.store.state.paymentAllocations.push({
              id: this.store.id(),
              workspaceId: p.workspaceId,
              paymentId: p.id,
              invoiceId: invoice.id,
              amount,
              status: "ACTIVE",
              createdByUserId: null,
              reversedAt: null,
              reversalReason: null,
            });
            this.recomputeInvoice(invoice);
            this.support.serviceEvent(
              p.workspaceId,
              "PAYMENT_ALLOCATION_CREATED",
              "PAYMENT",
              p.id,
              { invoiceId: invoice.id, amount },
            );
          }
          this.support.serviceEvent(
            p.workspaceId,
            "PAYMENT_SUCCEEDED",
            "PAYMENT",
            p.id,
            { attemptId: attempt.id },
          );
        }
      } else if (
        event.eventType === "PAYMENT_FAILED" &&
        attempt.status !== "SUCCEEDED"
      ) {
        attempt.status = "FAILED";
        p.settlementStatus = "FAILED";
        this.support.serviceEvent(
          p.workspaceId,
          "PAYMENT_FAILED",
          "PAYMENT",
          p.id,
          { attemptId: attempt.id },
        );
      }
      return { duplicate: false, payment: this.paymentView(p) };
    });
  }
  browserReturn() {
    return { settled: false, status: "PENDING" };
  }

  requestRefund(
    actor: ActorContext,
    paymentId: string,
    input: {
      amount: string | number;
      currencyCode: string;
      idempotencyKey: string;
      reason?: string;
      allocationId?: string;
    },
  ) {
    this.support.require(actor, "payment.refund");
    return this.store.atomicSync(() => {
      const p = this.payment(actor.workspaceId, paymentId);
      this.support.requireRecord(actor, "payment.refund", p.responsibleUserId);
      if ((p as Payment & {flow?:string}).flow === "COMMERCE")
        throw conflict("REFUND_APPROVAL_REQUIRED", "Use the Commerce approval and provider refund lifecycle.");
      if (p.settlementStatus !== "SUCCEEDED")
        throw conflict("REFUND_PAYMENT_NOT_SETTLED", "Payment is not settled.");
      if (typeof input.currencyCode !== "string" || !input.currencyCode.trim())
        throw badRequest("VALIDATION_ERROR", "currencyCode is required.");
      if (input.currencyCode.toUpperCase() !== p.currencyCode)
        throw conflict("REFUND_CURRENCY_MISMATCH", "Refund currency differs.");
      const old = this.idempotent(
        actor,
        `refund:${p.id}`,
        input.idempotencyKey,
        input,
      );
      if (old)
        return this.store.state.refunds.find((x) => x.id === old.refundId)!;
      const amount = this.money(input.amount, "amount", true);
      if (!fitsCurrency(toScaled(amount)!, p.currencyCode)) {
        throw badRequest("PAYMENT_AMOUNT_INVALID", "Refund exceeds currency precision.");
      }
      if (input.allocationId) {
        if (p.methodType !== "MANUAL") throw conflict("REFUND_REQUIRES_ALLOCATION_ADJUSTMENT", "Reverse the invoice allocation before requesting a provider refund.");
        this.reverseAllocationInternal(actor, p, input.allocationId, input.reason ?? "Manual payment refund", toScaled(amount)!);
      }
      if (toScaled(amount)! > this.refundableScaled(p))
        throw conflict(
          this.activeAllocated(p) > 0n
            ? "REFUND_REQUIRES_ALLOCATION_ADJUSTMENT"
            : "REFUND_EXCEEDS_AVAILABLE",
          "Refund exceeds available unapplied amount.",
        );
      const row = {
        id: this.store.id(),
        workspaceId: actor.workspaceId,
        paymentId: p.id,
        providerAttemptId: null,
        amount,
        currencyCode: p.currencyCode,
        status: (p.methodType === "MANUAL" ? "SUCCEEDED" : "PENDING") as
          "SUCCEEDED" | "PENDING",
        providerRefundId: null,
        reasonText: input.reason ?? null,
        requestedByUserId: actor.user.id,
        requestedAt: new Date(),
        settledAt: p.methodType === "MANUAL" ? new Date() : null,
        idempotencyKey: input.idempotencyKey,
      };
      this.store.state.refunds.push(row);
      if (p.methodType === "PROVIDER")
        this.store.state.backgroundJobs.push({
          id: this.store.id(),
          workspaceId: p.workspaceId,
          type: "PROVIDER_REFUND",
          key: `refund:${row.id}`,
          status: "PENDING",
          attempts: 0,
          maxAttempts: 5,
          runAt: new Date(),
          payload: { refundId: row.id },
          lastError: null,
        });
      this.remember(actor, `refund:${p.id}`, input.idempotencyKey, input, {
        refundId: row.id,
      });
      this.support.audit(actor, "REFUND.REQUESTED", "Refund", row.id, null, {
        paymentId: p.id,
        amount,
      });
      this.support.event(
        actor,
        "REFUND_REQUESTED",
        "REFUND",
        row.id,
        { paymentId: p.id, amount },
        input.idempotencyKey,
      );
      if (row.status === "SUCCEEDED")
        this.support.event(actor, "REFUND_SUCCEEDED", "REFUND", row.id, {
          paymentId: p.id,
          amount,
        });
      return row;
    });
  }

  async processProviderRefund(refundId: string) {
    const refund = this.store.state.refunds.find((x) => x.id === refundId);
    if (!refund)
      throw new AppError("REFUND_NOT_FOUND", "Refund was not found.", 404);
    if ((refund as typeof refund & {flow?:string}).flow === "COMMERCE")
      throw conflict("REFUND_APPROVAL_REQUIRED", "Use the durable Commerce refund worker.");
    if (refund.status === "SUCCEEDED") return refund;
    const payment = this.payment(refund.workspaceId, refund.paymentId);
    const attempt = [...this.store.state.paymentAttempts]
      .reverse()
      .find((x) => x.paymentId === payment.id && x.status === "SUCCEEDED");
    if (!attempt?.providerTransactionId)
      throw conflict(
        "REFUND_PROVIDER_FAILED",
        "Settled provider attempt was not found.",
      );
    const result = await this.providers
      .get(attempt.providerKey)
      .refund({
        transactionId: attempt.providerTransactionId,
        amount: refund.amount,
        currencyCode: refund.currencyCode,
        idempotencyKey: refund.idempotencyKey ?? refund.id,
      });
    refund.providerAttemptId = attempt.id;
    refund.providerRefundId = result.refundId;
    refund.status = result.status;
    if (result.status === "SUCCEEDED") {
      refund.settledAt = new Date();
      this.support.serviceEvent(
        refund.workspaceId,
        "REFUND_SUCCEEDED",
        "REFUND",
        refund.id,
        { paymentId: payment.id, amount: refund.amount },
        refund.idempotencyKey ?? refund.id,
      );
    } else if (result.status === "FAILED")
      this.support.serviceEvent(
        refund.workspaceId,
        "REFUND_FAILED",
        "REFUND",
        refund.id,
        { paymentId: payment.id, amount: refund.amount },
        refund.idempotencyKey ?? refund.id,
      );
    return refund;
  }
  createRecurringRule(
    actor: ActorContext,
    input: Omit<RecurringRule, "id" | "workspaceId" | "version">,
  ) {
    this.support.require(actor, "recurring_invoice.create");
    this.requisites.resolveSeller(
      actor.workspaceId,
      null,
      input.sellerCompanyId,
    );
    this.validateCustomer(
      actor.workspaceId,
      input.customerContactId,
      input.customerCompanyId,
    );
    this.validateRecurring(input);
    const row = {
      ...structuredClone(input),
      responsibleUserId: input.responsibleUserId ?? actor.user.id,
      recurrence: input.recurrence ?? {
        frequency: "MONTHLY" as const,
        interval: 1,
      },
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      version: 1,
    };
    this.store.state.recurringRules.push(row);
    this.support.audit(
      actor,
      "RECURRING_INVOICE.CREATED",
      "RecurringRule",
      row.id,
      null,
      { name: row.name, nextRunAt: row.nextRunAt },
    );
    this.support.event(
      actor,
      "RECURRING_RULE_CREATED",
      "RECURRING_RULE",
      row.id,
      { nextRunAt: row.nextRunAt },
    );
    return row;
  }
  listRecurringRules(actor: ActorContext) {
    this.support.require(actor, "recurring_invoice.read");
    return this.store.state.recurringRules.filter(
      (x) =>
        x.workspaceId === actor.workspaceId &&
        this.support.canReadRecord(
          actor,
          "recurring_invoice.read",
          x.responsibleUserId,
        ),
    );
  }
  getRecurringRule(actor: ActorContext, id: string) {
    const rule = this.recurringRule(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "recurring_invoice.read",
      rule.responsibleUserId,
    );
    return {
      ...rule,
      occurrences: this.store.state.recurringOccurrences.filter(
        (x) => x.ruleId === id,
      ),
    };
  }
  updateRecurringRule(
    actor: ActorContext,
    id: string,
    input: Partial<
      Omit<RecurringRule, "id" | "workspaceId" | "version" | "active">
    >,
  ) {
    const rule = this.recurringRule(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "recurring_invoice.update",
      rule.responsibleUserId,
    );
    const candidate = { ...rule, ...structuredClone(input) };
    this.requisites.resolveSeller(
      actor.workspaceId,
      null,
      candidate.sellerCompanyId,
    );
    this.validateCustomer(
      actor.workspaceId,
      candidate.customerContactId,
      candidate.customerCompanyId,
    );
    this.validateRecurring(candidate);
    Object.assign(rule, structuredClone(input));
    rule.version++;
    this.support.audit(
      actor,
      "RECURRING_INVOICE.UPDATED",
      "RecurringRule",
      rule.id,
      null,
      { version: rule.version },
    );
    this.support.event(
      actor,
      "RECURRING_RULE_UPDATED",
      "RECURRING_RULE",
      rule.id,
      { version: rule.version },
    );
    return rule;
  }
  setRecurringActive(actor: ActorContext, id: string, active: boolean) {
    const rule = this.recurringRule(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      active ? "recurring_invoice.activate" : "recurring_invoice.deactivate",
      rule.responsibleUserId,
    );
    rule.active = active;
    rule.version++;
    this.support.audit(
      actor,
      active ? "RECURRING_INVOICE.ACTIVATED" : "RECURRING_INVOICE.DEACTIVATED",
      "RecurringRule",
      rule.id,
    );
    this.support.event(
      actor,
      active ? "RECURRING_RULE_ACTIVATED" : "RECURRING_RULE_DEACTIVATED",
      "RECURRING_RULE",
      rule.id,
    );
    return rule;
  }
  enqueueDueRecurring(actor: ActorContext, now = new Date()) {
    this.support.require(actor, "recurring_invoice.update");
    const jobs = [];
    for (const rule of this.store.state.recurringRules.filter(
      (x) =>
        x.workspaceId === actor.workspaceId &&
        x.active &&
        x.nextRunAt <= now &&
        this.support.canReadRecord(
          actor,
          "recurring_invoice.update",
          x.responsibleUserId,
        ),
    )) {
      if (
        rule.endOn &&
        rule.nextRunAt.toISOString().slice(0, 10) > rule.endOn
      ) {
        rule.active = false;
        continue;
      }
      const occurrenceKey = rule.nextRunAt.toISOString();
      const key = `recurring:${rule.id}:${occurrenceKey}`;
      let job = this.store.state.backgroundJobs.find(
        (x) => x.workspaceId === actor.workspaceId && x.key === key,
      );
      if (!job) {
        job = {
          id: this.store.id(),
          workspaceId: actor.workspaceId,
          type: "RECURRING_INVOICE",
          key,
          status: "PENDING",
          attempts: 0,
          maxAttempts: 5,
          runAt: new Date(),
          payload: {
            ruleId: rule.id,
            occurrenceKey,
            scheduledFor: occurrenceKey,
            actorUserId: actor.user.id,
          },
          lastError: null,
        };
        this.store.state.backgroundJobs.push(job);
      }
      jobs.push(job);
    }
    return jobs;
  }
  runRecurring(
    actor: ActorContext,
    ruleId: string,
    occurrenceKey: string,
    scheduledFor: Date,
  ) {
    const rule = this.recurringRule(actor.workspaceId, ruleId);
    if (!rule.active)
      throw conflict("RECURRING_RULE_INVALID", "Recurring rule is inactive.");
    let occurrence = this.store.state.recurringOccurrences.find(
      (x) => x.ruleId === rule.id && x.occurrenceKey === occurrenceKey,
    );
    if (occurrence?.invoiceId)
      return this.invoice(actor.workspaceId, occurrence.invoiceId);
    if (!occurrence) {
      occurrence = {
        id: this.store.id(),
        workspaceId: actor.workspaceId,
        ruleId: rule.id,
        occurrenceKey,
        scheduledFor,
        status: "PENDING",
        invoiceId: null,
        failureCode: null,
      };
      this.store.state.recurringOccurrences.push(occurrence);
    }
    try {
      const invoice = this.store.atomicSync(() => {
        const tpl = rule.template as any;
        const created = this.createInvoice(actor, {
          sellerCompanyId: rule.sellerCompanyId,
          customerContactId: rule.customerContactId,
          customerCompanyId: rule.customerCompanyId,
          currencyCode: rule.currencyCode,
          lines: tpl.lines ?? [],
          dueDate: tpl.dueDate ?? null,
          responsibleUserId: rule.responsibleUserId,
        });
        if (rule.issueMode === "AUTO_ISSUE_SEND")
          this.issueInvoice(actor, created.id, tpl.parties);
        occurrence!.invoiceId = created.id;
        occurrence!.status = "CREATED";
        occurrence!.failureCode = null;
        return created;
      });
      rule.nextRunAt = this.nextRecurringRun(rule, scheduledFor);
      rule.version++;
      this.support.event(
        actor,
        "RECURRING_INVOICE_CREATED",
        "RECURRING_RULE",
        rule.id,
        { occurrenceKey, invoiceId: invoice.id },
        occurrenceKey,
      );
      return invoice;
    } catch (error) {
      occurrence.status = "FAILED";
      occurrence.failureCode =
        (error as { code?: string }).code ?? "RECURRING_OCCURRENCE_FAILED";
      this.support.serviceEvent(
        rule.workspaceId,
        "RECURRING_INVOICE_FAILED",
        "RECURRING_RULE",
        rule.id,
        { occurrenceKey, failureCode: occurrence.failureCode },
        occurrenceKey,
      );
      throw error;
    }
  }

  private lines(
    workspaceId: string,
    currencyRaw: string,
    inputs: LineInput[],
  ): MoneyLine[] {
    const currency = typeof currencyRaw === "string" ? currencyRaw.toUpperCase() : "";
    if (
      !isValidCurrency(currency) ||
      !Array.isArray(inputs) ||
      inputs.length === 0
    )
      throw badRequest(
        "ESTIMATE_TOTAL_INVALID",
        "Valid currency and at least one line are required.",
      );
    return inputs.map((x, index) => {
      if (
        x.productId &&
        !this.store.state.catalogProducts.some(
          (p) => p.id === x.productId && p.workspaceId === workspaceId,
        )
      )
        throw new AppError(
          "CROSS_WORKSPACE_REFERENCE",
          "Product was not found in this workspace.",
          404,
        );
      const quantity = toScaled(x.quantity),
        unitPrice = toScaled(x.unitPrice),
        discount = toScaled(x.discountValue ?? 0),
        tax = toScaled(x.taxRate ?? 0);
      if (
        quantity === null ||
        quantity <= 0n ||
        unitPrice === null ||
        unitPrice < 0n ||
        discount === null ||
        discount < 0n ||
        tax === null ||
        tax < 0n
      )
        throw badRequest(
          "ESTIMATE_TOTAL_INVALID",
          "Line contains invalid decimal values.",
        );
      const dt = x.discountType ?? "NONE";
      if (dt === "PERCENT" && discount > toScaled("100")!)
        throw badRequest(
          "ESTIMATE_TOTAL_INVALID",
          "Percentage discount cannot exceed 100.",
        );
      if (dt === "FIXED" && !fitsCurrency(discount, currency))
        throw badRequest(
          "ESTIMATE_TOTAL_INVALID",
          "Fixed discount exceeds currency precision.",
        );
      let amounts;
      try {
        amounts = calculateRow(
          quantity,
          unitPrice,
          { type: dt === "FIXED" ? "AMOUNT" : dt, value: discount },
          { taxable: tax > 0n, rate: tax, included: x.taxIncluded === true },
          currency,
        );
      } catch {
        throw badRequest(
          "ESTIMATE_TOTAL_INVALID",
          "Discount exceeds the line amount.",
        );
      }
      return {
        id: this.store.id(),
        productId: x.productId ?? null,
        description: this.support.text(x.description, "description"),
        quantity: fromScaled(quantity),
        unitCode: x.unitCode ?? null,
        unitPrice: fromScaled(unitPrice),
        discountType: dt,
        discountValue: fromScaled(discount),
        taxCode: x.taxCode ?? null,
        taxRate: fromScaled(tax),
        ...(x.taxIncluded === true ? { taxIncluded: true } : {}),
        netAmount: fromScaled(amounts.subtotal),
        discountAmount: fromScaled(amounts.discountAmount),
        taxAmount: fromScaled(amounts.taxAmount),
        totalAmount: fromScaled(amounts.total),
        sortOrder: x.sortOrder ?? index,
      };
    });
  }
  private totals(lines: MoneyLine[]) {
    return {
      subtotal: fromScaled(sumScaled(lines.map((x) => toScaled(x.netAmount)!))),
      discountTotal: fromScaled(
        sumScaled(lines.map((x) => toScaled(x.discountAmount)!)),
      ),
      taxTotal: fromScaled(sumScaled(lines.map((x) => toScaled(x.taxAmount)!))),
      grandTotal: fromScaled(
        sumScaled(lines.map((x) => toScaled(x.totalAmount)!)),
      ),
    };
  }
  findEstimate(workspaceId: string, id: string) {
    return this.store.state.estimates.find((row) => row.id === id && row.workspaceId === workspaceId);
  }

  private estimate(workspaceId: string, id: string) {
    const e = this.findEstimate(workspaceId, id);
    if (!e)
      throw new AppError("ESTIMATE_NOT_FOUND", "Estimate was not found.", 404);
    return e;
  }
  private ensureEstimateStages(workspaceId: string) {
    if (
      this.store.state.estimateStages.some((x) => x.workspaceId === workspaceId)
    )
      return;
    (
      [
        "DRAFT",
        "ACTIVE",
        "ACCEPTED",
        "DECLINED",
        "EXPIRED",
        "CONVERTED",
      ] as EstimateStatus[]
    ).forEach((semanticStatus, position) =>
      this.store.state.estimateStages.push({
        id: this.store.id(),
        workspaceId,
        name: semanticStatus[0] + semanticStatus.slice(1).toLowerCase(),
        semanticStatus,
        position,
        active: true,
        isDefault: semanticStatus === "DRAFT",
        version: 1,
      }),
    );
  }
  private resolveEstimateStage(workspaceId: string, value: string) {
    this.ensureEstimateStages(workspaceId);
    const normalized = value.trim().toLowerCase();
    const stage = this.store.state.estimateStages.find(
      (x) =>
        x.workspaceId === workspaceId &&
        x.active &&
        (x.id === value ||
          x.name.toLowerCase() === normalized ||
          x.semanticStatus.toLowerCase() === normalized),
    );
    if (!stage)
      throw new AppError(
        "ESTIMATE_STAGE_INVALID",
        "Estimate stage is invalid.",
        409,
      );
    return stage;
  }
  private setEstimateSemantic(estimate: Estimate, status: EstimateStatus, actorUserId?: string) {
    this.pipelines.ensureEstimatePlacement(estimate);
    estimate.semanticStatus = status;
    if (estimate.legacyStageId) {
      estimate.legacyStageId = this.store.state.estimateStages
        .filter((stage) => stage.workspaceId === estimate.workspaceId && stage.active && stage.semanticStatus === status)
        .sort((a, b) => a.position - b.position)[0]?.id ?? null;
    }
    const version = estimate.version;
    this.pipelines.syncEstimateLifecycleStage(estimate, actorUserId);
    if (estimate.version === version) estimate.version++;
  }
  findInvoice(workspaceId: string, id: string) {
    return this.store.state.invoices.find((row) => row.id === id && row.workspaceId === workspaceId);
  }

  private invoice(workspaceId: string, id: string) {
    const i = this.findInvoice(workspaceId, id);
    if (!i)
      throw new AppError("INVOICE_NOT_FOUND", "Invoice was not found.", 404);
    return i;
  }
  private payment(workspaceId: string, id: string) {
    const p = this.store.state.payments.find(
      (x) => x.id === id && x.workspaceId === workspaceId,
    );
    if (!p)
      throw new AppError("PAYMENT_NOT_FOUND", "Payment was not found.", 404);
    return p;
  }
  private recurringRule(workspaceId: string, id: string) {
    const rule = this.store.state.recurringRules.find(
      (x) => x.id === id && x.workspaceId === workspaceId,
    );
    if (!rule)
      throw new AppError(
        "RECURRING_RULE_NOT_FOUND",
        "Recurring rule was not found.",
        404,
      );
    return rule;
  }
  private validateRecurring(
    input: Pick<
      RecurringRule,
      "ianaTimezone" | "startOn" | "endOn" | "nextRunAt" | "recurrence"
    >,
  ) {
    try {
      Intl.DateTimeFormat("en", { timeZone: input.ianaTimezone }).format(
        new Date(),
      );
    } catch {
      throw badRequest("RECURRING_RULE_INVALID", "ianaTimezone is invalid.");
    }
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(input.startOn) ||
      (input.endOn && !/^\d{4}-\d{2}-\d{2}$/.test(input.endOn)) ||
      Number.isNaN(new Date(input.nextRunAt).getTime())
    )
      throw badRequest(
        "RECURRING_RULE_INVALID",
        "Recurring dates are invalid.",
      );
    if (input.endOn && input.endOn < input.startOn)
      throw badRequest(
        "RECURRING_RULE_INVALID",
        "endOn cannot precede startOn.",
      );
    if (
      input.recurrence &&
      (!["DAILY", "WEEKLY", "MONTHLY"].includes(input.recurrence.frequency) ||
        !Number.isInteger(input.recurrence.interval) ||
        input.recurrence.interval < 1 ||
        input.recurrence.interval > 120)
    )
      throw badRequest("RECURRING_RULE_INVALID", "Recurrence is invalid.");
  }
  private nextRecurringRun(rule: RecurringRule, from: Date) {
    const recurrence = rule.recurrence ?? {
      frequency: "MONTHLY" as const,
      interval: 1,
    };
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: rule.ianaTimezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(from);
    const get = (key: string) =>
      Number(parts.find((x) => x.type === key)?.value);
    const local = new Date(
      Date.UTC(
        get("year"),
        get("month") - 1,
        get("day"),
        get("hour"),
        get("minute"),
        get("second"),
      ),
    );
    if (recurrence.frequency === "DAILY")
      local.setUTCDate(local.getUTCDate() + recurrence.interval);
    else if (recurrence.frequency === "WEEKLY")
      local.setUTCDate(local.getUTCDate() + 7 * recurrence.interval);
    else local.setUTCMonth(local.getUTCMonth() + recurrence.interval);
    const desired = [
      local.getUTCFullYear(),
      local.getUTCMonth() + 1,
      local.getUTCDate(),
      local.getUTCHours(),
      local.getUTCMinutes(),
      local.getUTCSeconds(),
    ];
    let guess = new Date(
      Date.UTC(
        desired[0],
        desired[1] - 1,
        desired[2],
        desired[3],
        desired[4],
        desired[5],
      ),
    );
    for (let n = 0; n < 3; n++) {
      const actual = formatter.formatToParts(guess);
      const value = (key: string) =>
        Number(actual.find((x) => x.type === key)?.value);
      const rendered = Date.UTC(
        value("year"),
        value("month") - 1,
        value("day"),
        value("hour"),
        value("minute"),
        value("second"),
      );
      const wanted = Date.UTC(
        desired[0],
        desired[1] - 1,
        desired[2],
        desired[3],
        desired[4],
        desired[5],
      );
      guess = new Date(guess.getTime() + wanted - rendered);
    }
    return guess;
  }
  private currentRevision(e: Estimate) {
    return e.revisions.find(
      (x) => x.revisionNumber === e.currentRevisionNumber,
    )!;
  }
  private sequence(workspaceId: string, sellerCompanyId: string) {
    let s =
      this.store.state.invoiceSequences.find(
        (x) =>
          x.workspaceId === workspaceId &&
          x.sellerCompanyId === sellerCompanyId,
      ) ??
      this.store.state.invoiceSequences.find(
        (x) => x.workspaceId === workspaceId && !x.sellerCompanyId,
      );
    if (!s) {
      s = {
        id: this.store.id(),
        workspaceId,
        sellerCompanyId: null,
        prefix: "INV-",
        nextValue: 1,
        padding: 6,
      };
      this.store.state.invoiceSequences.push(s);
    }
    return s;
  }
  private validateInvoiceDate(value: string | null | undefined, field: string) {
    if (value == null) return;
    const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw badRequest("INVOICE_REQUIRED_DATA_MISSING", field + " must be a valid date.");
    }
  }

  private assertDocumentParties(
    document: Pick<Invoice, "customerCompanyId" | "customerContactId" | "sellerCompanyId">,
    parties: { buyer: PartyInput; seller: PartyInput },
  ) {
    const buyer = parties?.buyer;
    const seller = parties?.seller;
    const linkedBuyer = buyer?.ownerType === "COMPANY" ? document.customerCompanyId : document.customerContactId;
    if (!buyer || !seller || buyer.ownerId !== linkedBuyer || seller.ownerType !== "COMPANY" || seller.ownerId !== document.sellerCompanyId) {
      throw badRequest("COMMERCIAL_PARTY_MISMATCH", "Buyer and seller legal details must match the document parties.");
    }
  }

  private validateCustomer(
    workspaceId: string,
    contactId?: string | null,
    companyId?: string | null,
  ) {
    if (!contactId && !companyId)
      throw badRequest(
        "INVOICE_REQUIRED_DATA_MISSING",
        "A customer is required.",
      );
    if (
      contactId &&
      !this.store.state.crmContacts.some(
        (x) =>
          x.id === contactId && x.workspaceId === workspaceId && !x.isDeleted,
      )
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Customer contact was not found.",
        404,
      );
    if (
      companyId &&
      !this.store.state.crmCompanies.some(
        (x) =>
          x.id === companyId && x.workspaceId === workspaceId && !x.isDeleted,
      )
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Customer company was not found.",
        404,
      );
  }
  private recomputeInvoice(i: Invoice, actorUserId?: string) {
    const previous = i.semanticStatus;
    const paid = sumScaled(
      this.store.state.paymentAllocations
        .filter((a) => a.invoiceId === i.id && a.status === "ACTIVE")
        .filter((a) =>
          this.store.state.payments.some(
            (p) => p.id === a.paymentId && p.settlementStatus === "SUCCEEDED",
          ),
        )
        .map((a) => toScaled(a.amount)!),
    );
    const total = toScaled(i.grandTotal)!;
    i.paidAmount = fromScaled(paid);
    if (["VOID", "CANCELLED"].includes(i.semanticStatus)) {
      i.outstandingBalance = "0";
      return;
    }
    i.outstandingBalance = fromScaled(total > paid ? total - paid : 0n);
    if (i.semanticStatus !== "DRAFT") {
      i.semanticStatus = paid >= total ? "PAID" : paid > 0n ? "PARTIALLY_PAID" : "ISSUED";
      if (i.semanticStatus !== previous || i.semanticStatus === "PARTIALLY_PAID" || i.semanticStatus === "PAID") {
        this.pipelines.syncInvoiceFinancialStage(i, actorUserId, i.semanticStatus === "ISSUED");
      }
    }
    i.version++;
    if (
      i.semanticStatus !== previous &&
      (i.semanticStatus === "PARTIALLY_PAID" || i.semanticStatus === "PAID")
    )
      this.support.serviceEvent(
        i.workspaceId,
        i.semanticStatus === "PAID" ? "INVOICE_PAID" : "INVOICE_PARTIALLY_PAID",
        "INVOICE",
        i.id,
        { paidAmount: i.paidAmount, outstandingBalance: i.outstandingBalance },
      );
  }
  private activeAllocated(p: Payment) {
    return sumScaled(
      this.store.state.paymentAllocations
        .filter((x) => x.paymentId === p.id && x.status === "ACTIVE")
        .map((x) => toScaled(x.amount)!),
    );
  }
  private unappliedScaled(p: Payment) {
    const refunded = sumScaled(
      this.store.state.refunds
        .filter((x) => x.paymentId === p.id && x.status === "SUCCEEDED")
        .map((x) => toScaled(x.amount)!),
    );
    return toScaled(p.amount)! - this.activeAllocated(p) - refunded;
  }
  private refundableScaled(p: Payment) {
    const reserved = sumScaled(
      this.store.state.refunds
        .filter(
          (x) =>
            x.paymentId === p.id &&
            (x.status === "PENDING" || x.status === "SUCCEEDED"),
        )
        .map((x) => toScaled(x.amount)!),
    );
    return toScaled(p.amount)! - this.activeAllocated(p) - reserved;
  }
  private money(v: unknown, field: string, positive = false) {
    const n = toScaled(v);
    if (n === null || (positive ? n <= 0n : n < 0n))
      throw badRequest("PAYMENT_AMOUNT_INVALID", `${field} is invalid.`);
    return fromScaled(n);
  }
  private validateProviderEvent(
    attempt: {
      requestedAmount: string;
      currencyCode: string;
      merchantId?: string | null;
      providerTransactionId?: string | null;
    },
    event: VerifiedProviderEvent,
  ) {
    if (event.transactionId !== attempt.providerTransactionId)
      throw conflict(
        "PAYMENT_PROVIDER_TRANSACTION_MISMATCH",
        "Provider transaction mismatch.",
      );
    if (toScaled(event.amount) !== toScaled(attempt.requestedAmount)!)
      throw conflict(
        "PAYMENT_PROVIDER_AMOUNT_MISMATCH",
        "Provider amount mismatch.",
      );
    if (event.currencyCode !== attempt.currencyCode)
      throw conflict(
        "PAYMENT_PROVIDER_CURRENCY_MISMATCH",
        "Provider currency mismatch.",
      );
    if (attempt.merchantId && event.merchantId !== attempt.merchantId)
      throw conflict(
        "PAYMENT_PROVIDER_MERCHANT_MISMATCH",
        "Provider merchant mismatch.",
      );
  }
  private idempotent(
    actor: ActorContext,
    operation: string,
    key: string,
    payload: unknown,
  ) {
    const found = this.store.state.idempotencyRecords.find(
      (x) =>
        x.workspaceId === actor.workspaceId &&
        x.operation === operation &&
        x.idempotencyKey === key,
    );
    if (!found) return null;
    if (found.requestHash !== stableHash(payload))
      throw conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "Idempotency key was reused with a different request.",
      );
    return found.response;
  }
  private remember(
    actor: ActorContext,
    operation: string,
    key: string,
    payload: unknown,
    response: Record<string, unknown>,
  ) {
    this.store.state.idempotencyRecords.push({
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      actorUserId: actor.user.id,
      operation,
      idempotencyKey: key,
      requestHash: stableHash(payload),
      response,
      expiresAt: new Date(Date.now() + 86400000),
      createdAt: new Date(),
    });
  }
}
