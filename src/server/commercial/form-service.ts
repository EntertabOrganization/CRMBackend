import { createHash } from "crypto";
import type { ActorContext } from "../access-service";
import { AppError, badRequest, conflict } from "../errors";
import type { InMemoryStore } from "../store";
import type { CrmCoreService } from "../crm-core-service";
import type { CrmPipelineService } from "../crm-pipeline-service";
import type { CommerceService } from "./commerce-service";
import type {
  BackgroundJob,
  CaptureStep,
  CrmForm,
  FormBranding,
  FormField,
  FormPage,
  FormSubmission,
  FormUpload,
  FormVersion,
} from "./types";
import { CommercialSupport, stableHash } from "./support";
import type { FormProtectionRegistry } from "./form-protection";
import {
  DEFAULT_MAX_FORM_UPLOAD_BYTES,
  MAX_PLATFORM_FORM_UPLOAD_BYTES,
  normalizeMimeType,
  sanitizeOriginalFilename,
  type FormFileAdapter,
} from "./form-files";

type Access = {
  requireScope(actor: ActorContext, key: string): unknown;
  actor(user: any, workspaceId: string): ActorContext;
  isActiveMember(workspaceId: string, userId: string): boolean;
};

export class FormService {
  readonly support: CommercialSupport;
  constructor(
    private readonly store: InMemoryStore,
    private readonly access: Access,
    private readonly crmCore: CrmCoreService,
    private readonly crm: CrmPipelineService,
    private readonly commerce: CommerceService,
    private readonly protection: FormProtectionRegistry,
    private files: FormFileAdapter,
  ) {
    this.support = new CommercialSupport(store, access);
  }

  setFileAdapter(adapter: FormFileAdapter) {
    this.files = adapter;
  }

  create(
    actor: ActorContext,
    input: {
      name: string;
      description?: string | null;
      mode: "SUBMISSION_ONLY" | "CRM_CAPTURE";
      accessMode: "PUBLIC" | "AUTHENTICATED" | "RESTRICTED_TOKEN";
      successAction?: "MESSAGE" | "REDIRECT";
      successMessage?: string;
      redirectUrl?: string;
      branding?: FormBranding;
      limitOneResponsePerEmail?: boolean;
      previewLanguage?: "en" | "ar";
      responsibleUserId?: string;
      restrictedToken?: string;
      restrictedTokenExpiresAt?: string | Date;
      spamPolicy?: {
        adapterKey: string;
        config?: Record<string, unknown>;
      } | null;
      fields?: FormField[];
      pages?: FormPage[];
      rules?: Array<Record<string, unknown>>;
      captureRecipe?: CaptureStep[];
    },
  ) {
    this.support.require(actor, "form.create");
    if (
      input.responsibleUserId &&
      !this.access.isActiveMember(actor.workspaceId, input.responsibleUserId)
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Responsible user is not an active workspace member.",
        404,
      );
    if (input.accessMode === "RESTRICTED_TOKEN" && !input.restrictedToken)
      throw badRequest(
        "FORM_ACCESS_CONFIGURATION_INVALID",
        "Restricted forms require a token.",
      );
    if (
      input.restrictedTokenExpiresAt &&
      Number.isNaN(new Date(input.restrictedTokenExpiresAt).getTime())
    )
      throw badRequest(
        "FORM_ACCESS_CONFIGURATION_INVALID",
        "Restricted token expiry is invalid.",
      );
    if (input.spamPolicy) this.protection.get(input.spamPolicy.adapterKey);
    if (input.successAction === "REDIRECT")
      this.safeRedirect(input.redirectUrl);
    if (input.captureRecipe?.length)
      this.validateCapturePipelines(actor.workspaceId, input.captureRecipe);
    const now = new Date();
    const row: CrmForm = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      name: this.support.text(input.name, "name"),
      description: input.description ?? null,
      publicKey: crypto.randomUUID(),
      mode: input.mode,
      accessMode: input.accessMode,
      status: "DRAFT",
      currentDraftVersionId: null,
      publishedVersionId: null,
      successAction: input.successAction ?? "MESSAGE",
      successMessage: input.successMessage ?? null,
      redirectUrl: input.redirectUrl ?? null,
      branding: input.branding
        ? {
            logoUrl: input.branding.logoUrl ?? null,
            primaryColor: input.branding.primaryColor ?? "#4F7A6A",
            secondaryColor: input.branding.secondaryColor ?? "#94B3A7",
          }
        : {
            logoUrl: null,
            primaryColor: "#4F7A6A",
            secondaryColor: "#94B3A7",
          },
      limitOneResponsePerEmail: Boolean(input.limitOneResponsePerEmail),
      previewLanguage: input.previewLanguage ?? "en",
      restrictedTokenHash: input.restrictedToken
        ? hash(input.restrictedToken)
        : null,
      restrictedTokenExpiresAt: input.restrictedTokenExpiresAt
        ? new Date(input.restrictedTokenExpiresAt)
        : null,
      spamPolicy: input.spamPolicy
        ? {
            adapterKey: input.spamPolicy.adapterKey,
            config: structuredClone(input.spamPolicy.config ?? {}),
          }
        : null,
      responsibleUserId: input.responsibleUserId ?? actor.user.id,
      createdAt: now,
      updatedAt: now,
    };
    const version: FormVersion = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      formId: row.id,
      versionNumber: 1,
      status: "DRAFT",
      fields: structuredClone(input.fields ?? []),
      pages: structuredClone(input.pages ?? []),
      rules: structuredClone(input.rules ?? []),
      captureRecipe: structuredClone(input.captureRecipe ?? []),
      createdAt: now,
      publishedAt: null,
    };
    row.currentDraftVersionId = version.id;
    this.store.state.crmForms.push(row);
    this.store.state.crmFormVersions.push(version);
    this.support.audit(actor, "FORM.CREATED", "CrmForm", row.id, null, {
      name: row.name,
      mode: row.mode,
      accessMode: row.accessMode,
      spamAdapter: row.spamPolicy?.adapterKey,
    });
    this.support.event(actor, "FORM_CREATED", "FORM", row.id, {
      mode: row.mode,
    });
    return this.safeForm(row, true);
  }
  get(actor: ActorContext, id: string) {
    const f = this.form(actor.workspaceId, id);
    this.support.requireRecord(actor, "form.read", f.responsibleUserId);
    return this.safeForm(f, true);
  }
  list(actor: ActorContext) {
    return this.store.state.crmForms
      .filter(
        (x) =>
          x.workspaceId === actor.workspaceId &&
          this.support.canReadRecord(actor, "form.read", x.responsibleUserId),
      )
      .map((x) => this.safeForm(x, false));
  }
  updateDraft(
    actor: ActorContext,
    id: string,
    input: {
      fields?: FormField[];
      pages?: FormPage[];
      rules?: Array<Record<string, unknown>>;
      captureRecipe?: CaptureStep[];
      name?: string;
      description?: string | null;
      mode?: CrmForm["mode"];
      accessMode?: CrmForm["accessMode"];
      successAction?: CrmForm["successAction"];
      successMessage?: string | null;
      redirectUrl?: string | null;
      branding?: FormBranding;
      limitOneResponsePerEmail?: boolean;
      previewLanguage?: "en" | "ar";
      responsibleUserId?: string | null;
      restrictedToken?: string;
      restrictedTokenExpiresAt?: string | Date | null;
      spamPolicy?: CrmForm["spamPolicy"];
    },
  ) {
    const f = this.form(actor.workspaceId, id);
    this.support.requireRecord(actor, "form.update", f.responsibleUserId);
    const before = structuredClone(f);
    if (input.captureRecipe !== undefined || input.mode !== undefined)
      this.support.requireRecord(
        actor,
        "form.manage_capture",
        f.responsibleUserId,
      );
    if (
      input.accessMode !== undefined ||
      input.restrictedToken !== undefined ||
      input.restrictedTokenExpiresAt !== undefined ||
      input.spamPolicy !== undefined
    )
      this.support.requireRecord(
        actor,
        "form.manage_security",
        f.responsibleUserId,
      );
    if (
      input.responsibleUserId &&
      !this.access.isActiveMember(actor.workspaceId, input.responsibleUserId)
    )
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Responsible user is not an active workspace member.",
        404,
      );
    if (input.spamPolicy) this.protection.get(input.spamPolicy.adapterKey);
    if (input.successAction === "REDIRECT" || input.redirectUrl !== undefined)
      this.safeRedirect(input.redirectUrl);
    if (input.captureRecipe !== undefined)
      this.validateCapturePipelines(actor.workspaceId, input.captureRecipe);
    let draft = f.currentDraftVersionId
      ? this.version(actor.workspaceId, f.currentDraftVersionId)
      : null;
    if (!draft || draft.status !== "DRAFT") {
      const published = f.publishedVersionId
        ? this.version(actor.workspaceId, f.publishedVersionId)
        : null;
      if (!published)
        throw conflict("FORM_VALIDATION_FAILED", "Form has no source version.");
      draft = {
        ...structuredClone(published),
        id: this.store.id(),
        versionNumber: published.versionNumber + 1,
        status: "DRAFT",
        createdAt: new Date(),
        publishedAt: null,
      };
      this.store.state.crmFormVersions.push(draft);
      f.currentDraftVersionId = draft.id;
    }
    if (input.name) f.name = this.support.text(input.name, "name");
    if (input.description !== undefined) f.description = input.description;
    if (input.mode) f.mode = input.mode;
    if (input.accessMode) f.accessMode = input.accessMode;
    if (input.successAction) f.successAction = input.successAction;
    if (input.successMessage !== undefined)
      f.successMessage = input.successMessage;
    if (input.redirectUrl !== undefined) f.redirectUrl = input.redirectUrl;
    if (input.branding !== undefined) {
      f.branding = {
        logoUrl:
          input.branding.logoUrl !== undefined
            ? input.branding.logoUrl
            : (f.branding?.logoUrl ?? null),
        primaryColor:
          input.branding.primaryColor ?? f.branding?.primaryColor ?? "#4F7A6A",
        secondaryColor:
          input.branding.secondaryColor ??
          f.branding?.secondaryColor ??
          "#94B3A7",
      };
    }
    if (input.limitOneResponsePerEmail !== undefined)
      f.limitOneResponsePerEmail = Boolean(input.limitOneResponsePerEmail);
    if (input.previewLanguage !== undefined)
      f.previewLanguage = input.previewLanguage;
    if (input.responsibleUserId !== undefined)
      f.responsibleUserId = input.responsibleUserId;
    if (input.restrictedToken !== undefined)
      f.restrictedTokenHash = hash(input.restrictedToken);
    if (input.restrictedTokenExpiresAt !== undefined)
      f.restrictedTokenExpiresAt = input.restrictedTokenExpiresAt
        ? new Date(input.restrictedTokenExpiresAt)
        : null;
    if (input.spamPolicy !== undefined)
      f.spamPolicy = input.spamPolicy
        ? {
            adapterKey: input.spamPolicy.adapterKey,
            config: structuredClone(input.spamPolicy.config ?? {}),
          }
        : null;
    if (f.accessMode === "RESTRICTED_TOKEN" && !f.restrictedTokenHash)
      throw badRequest(
        "FORM_ACCESS_CONFIGURATION_INVALID",
        "Restricted forms require a token.",
      );
    if (
      f.restrictedTokenExpiresAt &&
      Number.isNaN(f.restrictedTokenExpiresAt.getTime())
    )
      throw badRequest(
        "FORM_ACCESS_CONFIGURATION_INVALID",
        "Restricted token expiry is invalid.",
      );
    if (input.fields) draft.fields = structuredClone(input.fields);
    if (input.pages) draft.pages = structuredClone(input.pages);
    if (input.rules) draft.rules = structuredClone(input.rules);
    if (input.captureRecipe)
      draft.captureRecipe = structuredClone(input.captureRecipe);
    f.updatedAt = new Date();
    this.support.audit(actor, "FORM.UPDATED", "CrmForm", f.id, before, {
      ...f,
      restrictedTokenHash: f.restrictedTokenHash ? "[REDACTED]" : null,
      draftVersion: draft.versionNumber,
    });
    this.support.event(actor, "FORM_UPDATED", "FORM", f.id, {
      draftVersion: draft.versionNumber,
    });
    return draft;
  }
  publish(actor: ActorContext, id: string) {
    return this.store.atomicSync(() => {
      const f = this.form(actor.workspaceId, id);
      this.support.requireRecord(actor, "form.publish", f.responsibleUserId);
      const draft = f.currentDraftVersionId
        ? this.version(actor.workspaceId, f.currentDraftVersionId)
        : null;
      if (draft && draft.status === "DRAFT") {
        this.validateVersion(f, draft);
        this.validateCaptureTargets(f, draft);
        this.validateCapturePipelines(f.workspaceId, draft.captureRecipe);
        if (f.publishedVersionId) {
          const old = this.version(actor.workspaceId, f.publishedVersionId);
          old.status = "SUPERSEDED";
        }
        draft.status = "PUBLISHED";
        draft.publishedAt = new Date();
        f.publishedVersionId = draft.id;
        f.currentDraftVersionId = null;
        f.status = "PUBLISHED";
        f.updatedAt = new Date();
        this.support.audit(actor, "FORM.PUBLISHED", "CrmForm", f.id, null, {
          version: draft.versionNumber,
        });
        this.support.event(actor, "FORM_PUBLISHED", "FORM", f.id, {
          version: draft.versionNumber,
        });
        return this.safeForm(f, true);
      }
      if (f.publishedVersionId && f.status !== "PUBLISHED") {
        const existingPublished = this.version(
          actor.workspaceId,
          f.publishedVersionId,
        );
        this.validateVersion(f, existingPublished);
        this.validateCaptureTargets(f, existingPublished);
        this.validateCapturePipelines(
          f.workspaceId,
          existingPublished.captureRecipe,
        );
        f.status = "PUBLISHED";
        f.updatedAt = new Date();
        this.support.audit(actor, "FORM.PUBLISHED", "CrmForm", f.id, null, {
          version: existingPublished.versionNumber,
        });
        this.support.event(actor, "FORM_PUBLISHED", "FORM", f.id, {
          version: existingPublished.versionNumber,
        });
        return this.safeForm(f, true);
      }
      throw conflict("FORM_VALIDATION_FAILED", "No draft version exists.");
    });
  }
  unpublish(actor: ActorContext, id: string) {
    const f = this.form(actor.workspaceId, id);
    this.support.requireRecord(actor, "form.unpublish", f.responsibleUserId);
    f.status = "UNPUBLISHED";
    f.updatedAt = new Date();
    this.support.audit(actor, "FORM.UNPUBLISHED", "CrmForm", f.id);
    this.support.event(actor, "FORM_UNPUBLISHED", "FORM", f.id);
    return this.safeForm(f, false);
  }
  archive(actor: ActorContext, id: string) {
    const f = this.form(actor.workspaceId, id);
    this.support.requireRecord(actor, "form.archive", f.responsibleUserId);
    f.status = "ARCHIVED";
    f.updatedAt = new Date();
    this.support.audit(actor, "FORM.ARCHIVED", "CrmForm", f.id);
    this.support.event(actor, "FORM_ARCHIVED", "FORM", f.id);
    return this.safeForm(f, false);
  }
  listSubmissions(actor: ActorContext, formId: string) {
    const f = this.form(actor.workspaceId, formId);
    this.support.requireRecord(
      actor,
      "form.read_submission",
      f.responsibleUserId,
    );
    return this.store.state.crmFormSubmissions
      .filter((x) => x.workspaceId === actor.workspaceId && x.formId === formId)
      .map((x) => this.enrichSubmission(x));
  }
  getSubmission(actor: ActorContext, formId: string, submissionId: string) {
    const f = this.form(actor.workspaceId, formId);
    this.support.requireRecord(
      actor,
      "form.read_submission",
      f.responsibleUserId,
    );
    const s = this.store.state.crmFormSubmissions.find(
      (x) =>
        x.id === submissionId &&
        x.formId === formId &&
        x.workspaceId === actor.workspaceId,
    );
    if (!s)
      throw new AppError(
        "FORM_SUBMISSION_NOT_FOUND",
        "Submission was not found.",
        404,
      );
    return this.enrichSubmission(s);
  }
  publicSchema(
    publicKey: string,
    sessionUserId?: string,
    restrictedToken?: string,
  ) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    this.verifyAccess(f, sessionUserId, restrictedToken);
    const v = this.version(f.workspaceId, f.publishedVersionId!);
    const sessionUser = sessionUserId
      ? this.store.state.users.find(
          (u) => u.id === sessionUserId && !u.isDeleted,
        )
      : undefined;
    return {
      publicKey: f.publicKey,
      name: f.name,
      description: f.description ?? null,
      mode: f.mode,
      accessMode: f.accessMode,
      branding: f.branding ?? {
        logoUrl: null,
        primaryColor: "#4F7A6A",
        secondaryColor: "#94B3A7",
      },
      limitOneResponsePerEmail: Boolean(f.limitOneResponsePerEmail),
      previewLanguage: f.previewLanguage ?? "en",
      prefilledEmail: sessionUser?.email ?? null,
      version: v.versionNumber,
      fields: structuredClone(v.fields),
      pages: structuredClone(v.pages ?? []),
      rules: structuredClone(v.rules),
      successAction: f.successAction,
      successMessage: f.successMessage,
      redirectUrl: f.successAction === "REDIRECT" ? f.redirectUrl : null,
    };
  }
  submit(
    publicKey: string,
    payload: Record<string, unknown>,
    options: {
      idempotencyKey?: string;
      sessionUserId?: string;
      respondentEmail?: string;
      restrictedToken?: string;
      fileIds?: string[];
      uploadOwnerToken?: string;
      uploadOwnerTokens?: string[] | Record<string, string>;
      protectionToken?: string;
      attribution?: Record<string, unknown>;
      processImmediately?: boolean;
    } = {},
  ) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    this.verifyAccess(f, options.sessionUserId, options.restrictedToken);
    if (f.spamPolicy)
      this.protection.get(f.spamPolicy.adapterKey).verify({
        token: options.protectionToken,
        publicKey: f.publicKey,
        payload,
        config: f.spamPolicy.config,
      });
    const v = this.version(f.workspaceId, f.publishedVersionId!);
    const sessionUser = options.sessionUserId
      ? this.store.state.users.find(
          (u) => u.id === options.sessionUserId && !u.isDeleted,
        )
      : undefined;
    const sessionEmail = sessionUser?.email?.trim() ?? "";
    const rawRespondentEmail = sessionEmail
      ? sessionEmail
      : typeof options.respondentEmail === "string" &&
          options.respondentEmail.trim()
        ? options.respondentEmail.trim()
        : typeof payload.respondentEmail === "string" &&
            payload.respondentEmail.trim()
          ? payload.respondentEmail.trim()
          : "";
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (
      f.accessMode === "AUTHENTICATED" &&
      (!rawRespondentEmail || !emailPattern.test(rawRespondentEmail))
    ) {
      throw badRequest(
        "FORM_EMAIL_REQUIRED",
        "A valid respondent email address is required for this form.",
      );
    }
    const normalizedRespondentEmail =
      rawRespondentEmail && emailPattern.test(rawRespondentEmail)
        ? rawRespondentEmail.toLowerCase()
        : null;
    const hasExplicitRespondentEmailField = v.fields.some(
      (field) => field.key === "respondentEmail",
    );
    const fieldPayload: Record<string, unknown> = { ...payload };
    if (!hasExplicitRespondentEmailField) {
      delete fieldPayload.respondentEmail;
    }
    const clean = this.validatePayload(v, fieldPayload);
    const attribution = this.cleanAttribution(options.attribution);
    const fileIds = [...new Set((options.fileIds ?? []).filter(Boolean))];
    const ownerTokenHashes = new Set<string>();
    if (options.uploadOwnerToken) {
      for (const part of options.uploadOwnerToken.split(",")) {
        const trimmed = part.trim();
        if (trimmed) ownerTokenHashes.add(hash(trimmed));
      }
    }
    const tokenMap =
      options.uploadOwnerTokens && !Array.isArray(options.uploadOwnerTokens)
        ? options.uploadOwnerTokens
        : null;
    if (Array.isArray(options.uploadOwnerTokens)) {
      for (const tok of options.uploadOwnerTokens) {
        if (typeof tok === "string" && tok.trim())
          ownerTokenHashes.add(hash(tok.trim()));
      }
    }
    for (const fileId of fileIds) {
      const file = this.store.state.crmFormUploads.find(
        (x) =>
          x.id === fileId &&
          x.workspaceId === f.workspaceId &&
          x.formId === f.id &&
          x.expiresAt > new Date(),
      );
      if (!file)
        throw new AppError(
          "CROSS_WORKSPACE_REFERENCE",
          "Upload does not belong to this form.",
          404,
        );
      if (file.status !== "CLEAN")
        throw conflict(
          "FORM_UPLOAD_NOT_CLEAN",
          "Only clean uploads can be submitted.",
        );
      const mappedToken = tokenMap?.[fileId];
      const owned = mappedToken
        ? file.ownerTokenHash === hash(mappedToken.trim())
        : ownerTokenHashes.has(file.ownerTokenHash);
      if (!owned)
        throw new AppError(
          "FORM_UPLOAD_OWNERSHIP_INVALID",
          "Upload does not belong to this submission session.",
          403,
        );
    }
    const requestHash = stableHash({
      payload: clean,
      respondentEmail: normalizedRespondentEmail,
      fileIds,
      attribution,
    });
    if (options.idempotencyKey) {
      const existing = this.store.state.crmFormSubmissions.find(
        (x) =>
          x.formId === f.id &&
          x.formVersionId === v.id &&
          x.idempotencyKey === options.idempotencyKey,
      );
      if (existing) {
        if (existing.requestHash !== requestHash)
          throw conflict(
            "IDEMPOTENCY_KEY_REUSED",
            "Idempotency key was reused with a different payload.",
          );
        return existing;
      }
    }
    const effectiveEmail =
      normalizedRespondentEmail ??
      this.extractEmailFromValues(v.fields, clean);
    if (f.limitOneResponsePerEmail && effectiveEmail) {
      const duplicate = this.store.state.crmFormSubmissions.some(
        (x) =>
          x.workspaceId === f.workspaceId &&
          x.formId === f.id &&
          x.submissionState === "SUBMITTED" &&
          this.submissionEmail(x, v.fields) === effectiveEmail,
      );
      if (duplicate)
        throw conflict(
          "FORM_DUPLICATE_SUBMISSION",
          "This email address has already submitted a response to this form.",
        );
    }
    const consentEvidence = v.fields
      .filter((x) => x.type === "CONSENT" && clean[x.key] === true)
      .map((x) => ({
        fieldKey: x.key,
        agreementId: x.agreement?.id,
        agreementVersion: x.agreement?.version,
        accepted: true,
        acceptedAt: new Date().toISOString(),
        source: {
          referrer: attribution.referrer ?? null,
          visitorId: attribution.visitorId ?? null,
        },
      }));
    const row: FormSubmission = {
      id: this.store.id(),
      workspaceId: f.workspaceId,
      formId: f.id,
      formVersionId: v.id,
      submissionState: "SUBMITTED",
      processingStatus: f.mode === "CRM_CAPTURE" ? "PENDING" : "NOT_REQUIRED",
      respondentEmail: normalizedRespondentEmail,
      values: structuredClone(clean),
      consentEvidence,
      attribution,
      fileIds: [...fileIds],
      idempotencyKey: options.idempotencyKey ?? null,
      requestHash,
      submittedAt: new Date(),
      resumeTokenHash: null,
      resumeExpiresAt: null,
      stepOutcomes: {},
    };
    this.store.state.crmFormSubmissions.push(row);
    this.support.serviceEvent(
      f.workspaceId,
      "FORM_SUBMITTED",
      "FORM_SUBMISSION",
      row.id,
      { formId: f.id, formVersionId: v.id },
    );
    if (f.mode === "CRM_CAPTURE") {
      const job: BackgroundJob = {
        id: this.store.id(),
        workspaceId: f.workspaceId,
        type: "FORM_PROCESS_SUBMISSION",
        key: `form:${row.id}`,
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        runAt: new Date(),
        payload: { submissionId: row.id },
        lastError: null,
      };
      this.store.state.backgroundJobs.push(job);
      if (options.processImmediately) {
        this.processSubmissionSafely(row, job);
      }
    }
    return row;
  }
  createDraft(
    publicKey: string,
    ttlMs = 3600000,
    options: { sessionUserId?: string; restrictedToken?: string } = {},
  ) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    this.verifyAccess(f, options.sessionUserId, options.restrictedToken);
    const sessionUser = options.sessionUserId
      ? this.store.state.users.find(
          (u) => u.id === options.sessionUserId && !u.isDeleted,
        )
      : undefined;
    const token = crypto.randomUUID() + crypto.randomUUID();
    const row: FormSubmission = {
      id: this.store.id(),
      workspaceId: f.workspaceId,
      formId: f.id,
      formVersionId: f.publishedVersionId!,
      submissionState: "DRAFT",
      processingStatus: "NOT_REQUIRED",
      respondentEmail: sessionUser?.email?.trim()
        ? sessionUser.email.trim().toLowerCase()
        : null,
      values: {},
      consentEvidence: [],
      fileIds: [],
      idempotencyKey: null,
      requestHash: null,
      submittedAt: null,
      resumeTokenHash: hash(token),
      resumeExpiresAt: new Date(Date.now() + ttlMs),
      stepOutcomes: {},
    };
    this.store.state.crmFormSubmissions.push(row);
    return { submission: row, resumeToken: token };
  }
  updateDraftSubmission(
    id: string,
    token: string,
    values: Record<string, unknown>,
  ) {
    const s = this.store.state.crmFormSubmissions.find((x) => x.id === id);
    if (
      !s ||
      s.resumeTokenHash !== hash(token) ||
      !s.resumeExpiresAt ||
      s.resumeExpiresAt < new Date()
    )
      throw new AppError(
        "FORM_TOKEN_INVALID_OR_EXPIRED",
        "Resume token is invalid or expired.",
        403,
      );
    if (s.submissionState !== "DRAFT")
      throw conflict(
        "FORM_SUBMISSION_CONFLICT",
        "Submitted draft cannot be edited.",
      );
    s.values = { ...s.values, ...structuredClone(values) };
    return s;
  }
  finalizeDraft(
    id: string,
    token: string,
    options: { processImmediately?: boolean; sessionUserId?: string } = {},
  ) {
    const s = this.updateDraftSubmission(id, token, {});
    const f = this.form(s.workspaceId, s.formId);
    const v = this.version(s.workspaceId, s.formVersionId);
    const sessionUser = options.sessionUserId
      ? this.store.state.users.find(
          (u) => u.id === options.sessionUserId && !u.isDeleted,
        )
      : undefined;
    const sessionEmail = sessionUser?.email?.trim() ?? "";
    const rawEmail = sessionEmail
      ? sessionEmail
      : typeof s.respondentEmail === "string" && s.respondentEmail.trim()
        ? s.respondentEmail.trim()
        : typeof s.values.respondentEmail === "string" &&
            s.values.respondentEmail.trim()
          ? s.values.respondentEmail.trim()
          : "";
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (
      f.accessMode === "AUTHENTICATED" &&
      (!rawEmail || !emailPattern.test(rawEmail))
    ) {
      throw badRequest(
        "FORM_EMAIL_REQUIRED",
        "A valid respondent email address is required for this form.",
      );
    }
    s.respondentEmail =
      rawEmail && emailPattern.test(rawEmail) ? rawEmail.toLowerCase() : null;
    const fieldValues = { ...s.values };
    if (!v.fields.some((field) => field.key === "respondentEmail")) {
      delete fieldValues.respondentEmail;
    }
    s.values = this.validatePayload(v, fieldValues);
    s.consentEvidence = v.fields
      .filter((x) => x.type === "CONSENT" && s.values[x.key] === true)
      .map((x) => ({
        fieldKey: x.key,
        agreementId: x.agreement?.id,
        agreementVersion: x.agreement?.version,
        accepted: true,
        acceptedAt: new Date().toISOString(),
      }));
    s.submissionState = "SUBMITTED";
    s.submittedAt = new Date();
    s.resumeTokenHash = null;
    s.resumeExpiresAt = null;
    s.processingStatus = f.mode === "CRM_CAPTURE" ? "PENDING" : "NOT_REQUIRED";
    this.support.serviceEvent(
      f.workspaceId,
      "FORM_SUBMITTED",
      "FORM_SUBMISSION",
      s.id,
      { formId: f.id, formVersionId: v.id },
    );
    if (f.mode === "CRM_CAPTURE") {
      let job = this.store.state.backgroundJobs.find(
        (x) => x.key === `form:${s.id}`,
      );
      if (!job) {
        job = {
          id: this.store.id(),
          workspaceId: f.workspaceId,
          type: "FORM_PROCESS_SUBMISSION",
          key: `form:${s.id}`,
          status: "PENDING",
          attempts: 0,
          maxAttempts: 5,
          runAt: new Date(),
          payload: { submissionId: s.id },
          lastError: null,
        };
        this.store.state.backgroundJobs.push(job);
      }
      if (options.processImmediately) {
        this.processSubmissionSafely(s, job);
      }
    }
    return s;
  }
  initiateUpload(
    publicKey: string,
    input: {
      fieldKey: string;
      mimeType: string;
      size: number;
      originalName?: string;
      fileName?: string;
      name?: string;
    },
    options: { sessionUserId?: string; restrictedToken?: string } = {},
  ) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    this.verifyAccess(f, options.sessionUserId, options.restrictedToken);
    const version = this.version(f.workspaceId, f.publishedVersionId!);
    const field = version.fields.find(
      (x) =>
        x.key === input.fieldKey &&
        ["FILE", "FILES"].includes(x.type.toUpperCase()),
    );
    if (!field)
      throw badRequest(
        "FORM_UPLOAD_INVALID",
        "Upload field is not part of the published form.",
      );
    const maximum = this.resolveMaxUploadBytes(field);
    if (
      !Number.isInteger(input.size) ||
      input.size <= 0 ||
      input.size > maximum
    )
      throw badRequest("FORM_UPLOAD_INVALID", "Upload size is invalid.");
    const mimeType =
      normalizeMimeType(input.mimeType) || "application/octet-stream";
    const originalName = sanitizeOriginalFilename(
      input.originalName ?? input.fileName ?? input.name,
    );
    const accepted = this.resolveAcceptedTypes(field);
    if (accepted.length && !this.matchesAcceptedTypes(mimeType, originalName, accepted))
      throw badRequest(
        "FORM_UPLOAD_INVALID",
        "Upload MIME type is not allowed.",
      );
    const token = crypto.randomUUID() + crypto.randomUUID(),
      id = this.store.id();
    const target = this.files.begin({
      workspaceId: f.workspaceId,
      formId: f.id,
      publicKey: f.publicKey,
      uploadId: id,
      mimeType,
      size: input.size,
    });
    const row: FormUpload = {
      id,
      workspaceId: f.workspaceId,
      formId: f.id,
      fieldKey: field.key,
      status: "UPLOADING",
      mimeType,
      size: input.size,
      originalName,
      contentStored: false,
      ownerTokenHash: hash(token),
      expiresAt: new Date(Date.now() + 3600000),
      storageReference: target.storageReference,
    };
    this.store.state.crmFormUploads.push(row);
    return {
      uploadId: id,
      ownerToken: token,
      uploadUrl: target.uploadUrl,
      originalName,
      expiresAt: row.expiresAt,
    };
  }
  async uploadContent(
    publicKey: string,
    uploadId: string,
    ownerToken: string,
    bytes: Buffer,
    contentType?: string,
  ) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    const row = this.store.state.crmFormUploads.find(
      (x) =>
        x.id === uploadId &&
        x.formId === f.id &&
        x.workspaceId === f.workspaceId,
    );
    if (
      !row ||
      !ownerToken ||
      row.ownerTokenHash !== hash(ownerToken) ||
      row.expiresAt <= new Date()
    )
      throw new AppError(
        "FORM_UPLOAD_OWNERSHIP_INVALID",
        "Upload token is invalid or expired.",
        403,
      );
    if (row.status !== "UPLOADING")
      throw conflict("FORM_UPLOAD_INVALID", "Upload is no longer accepting content.");
    if (!row.storageReference)
      throw conflict("FORM_UPLOAD_INVALID", "Upload storage reference is missing.");
    const version = f.publishedVersionId
      ? this.version(f.workspaceId, f.publishedVersionId)
      : null;
    const field = version?.fields.find((x) => x.key === row.fieldKey);
    const maximum = this.resolveMaxUploadBytes(field);
    if (bytes.length <= 0 || bytes.length > maximum)
      throw new AppError(
        "FORM_UPLOAD_TOO_LARGE",
        `Upload size exceeds allowed limit (${maximum} bytes).`,
        413,
      );
    if (bytes.length !== row.size)
      throw badRequest(
        "FORM_UPLOAD_SIZE_MISMATCH",
        `Uploaded content length (${bytes.length}) does not match declared size (${row.size}).`,
      );
    if (contentType) {
      const normalized = normalizeMimeType(contentType);
      if (
        normalized &&
        normalized !== "application/octet-stream" &&
        normalized !== normalizeMimeType(row.mimeType)
      ) {
        throw badRequest(
          "FORM_UPLOAD_INVALID",
          "Content-Type does not match declared upload MIME type.",
        );
      }
    }
    const accepted = this.resolveAcceptedTypes(field);
    if (
      accepted.length &&
      !this.matchesAcceptedTypes(
        normalizeMimeType(row.mimeType),
        row.originalName ?? "file",
        accepted,
      )
    ) {
      throw badRequest("FORM_UPLOAD_INVALID", "Upload file type is not allowed.");
    }
    await this.files.store({
      storageReference: row.storageReference,
      bytes,
      mimeType: row.mimeType,
    });
    row.contentStored = true;
    return {
      uploadId: row.id,
      status: row.status,
      size: row.size,
      mimeType: row.mimeType,
      originalName: row.originalName ?? null,
    };
  }
  async downloadSubmissionFile(
    actor: ActorContext,
    formId: string,
    submissionId: string,
    uploadId: string,
  ) {
    const f = this.form(actor.workspaceId, formId);
    this.support.requireRecord(
      actor,
      "form.read_submission",
      f.responsibleUserId,
    );
    const s = this.store.state.crmFormSubmissions.find(
      (x) =>
        x.id === submissionId &&
        x.formId === formId &&
        x.workspaceId === actor.workspaceId,
    );
    if (!s)
      throw new AppError(
        "FORM_SUBMISSION_NOT_FOUND",
        "Submission was not found.",
        404,
      );
    if (!s.fileIds.includes(uploadId))
      throw new AppError(
        "FORM_UPLOAD_NOT_FOUND",
        "Upload is not attached to this submission.",
        404,
      );
    const upload = this.store.state.crmFormUploads.find(
      (x) =>
        x.id === uploadId &&
        x.formId === formId &&
        x.workspaceId === actor.workspaceId,
    );
    if (!upload || !upload.storageReference)
      throw new AppError("FORM_UPLOAD_NOT_FOUND", "Upload was not found.", 404);
    if (upload.status !== "CLEAN")
      throw conflict(
        "FORM_UPLOAD_NOT_CLEAN",
        "Only clean uploads can be downloaded.",
      );
    const bytes = await this.files.read(upload.storageReference);
    return {
      bytes,
      mimeType: upload.mimeType || "application/octet-stream",
      originalName: sanitizeOriginalFilename(upload.originalName),
      size: bytes.length,
    };
  }
  finalizeUpload(publicKey: string, uploadId: string, ownerToken: string) {
    const f = this.store.state.crmForms.find(
      (x) => x.publicKey === publicKey && x.status === "PUBLISHED",
    );
    if (!f)
      throw new AppError("FORM_NOT_PUBLISHED", "Form is not published.", 404);
    const row = this.store.state.crmFormUploads.find(
      (x) =>
        x.id === uploadId &&
        x.formId === f.id &&
        x.workspaceId === f.workspaceId,
    );
    if (
      !row ||
      row.ownerTokenHash !== hash(ownerToken) ||
      row.expiresAt <= new Date()
    )
      throw new AppError(
        "FORM_UPLOAD_OWNERSHIP_INVALID",
        "Upload token is invalid or expired.",
        403,
      );
    if (row.status === "CLEAN" || row.status === "INFECTED") return row;
    if (row.status !== "UPLOADING" && row.status !== "FAILED")
      throw conflict("FORM_UPLOAD_INVALID", "Upload is not finalizable.");
    row.status = "QUARANTINED";
    const key = `form-upload:${row.id}`;
    if (!this.store.state.backgroundJobs.some((x) => x.key === key))
      this.store.state.backgroundJobs.push({
        id: this.store.id(),
        workspaceId: row.workspaceId,
        type: "FORM_SCAN_UPLOAD",
        key,
        status: "PENDING",
        attempts: 0,
        maxAttempts: 3,
        runAt: new Date(),
        payload: { uploadId: row.id },
        lastError: null,
      });
    return row;
  }
  async scanUpload(uploadId: string) {
    const row = this.store.state.crmFormUploads.find((x) => x.id === uploadId);
    if (!row)
      throw new AppError("FORM_UPLOAD_NOT_FOUND", "Upload was not found.", 404);
    if (row.status === "CLEAN" || row.status === "INFECTED") return row;
    if (row.status !== "QUARANTINED" || !row.storageReference)
      throw conflict(
        "FORM_UPLOAD_INVALID",
        "Upload is not ready for scanning.",
      );
    row.status = await this.files.scan({
      storageReference: row.storageReference,
      mimeType: row.mimeType,
      size: row.size,
    });
    this.support.serviceEvent(
      row.workspaceId,
      row.status === "CLEAN" ? "FORM_UPLOAD_CLEAN" : "FORM_UPLOAD_REJECTED",
      "FORM_UPLOAD",
      row.id,
      { formId: row.formId, status: row.status },
    );
    const pendingJob = this.store.state.backgroundJobs.find(
      (x) => x.key === `form-upload:${row.id}` && x.status === "PENDING",
    );
    if (pendingJob) {
      pendingJob.status = "SUCCEEDED";
      pendingJob.lastError = null;
    }
    return row;
  }
  registerUpload(
    workspaceId: string,
    formId: string,
    input: {
      mimeType: string;
      size: number;
      ownerToken: string;
      status?: "QUARANTINED" | "CLEAN" | "INFECTED" | "FAILED";
    },
  ) {
    if (input.size <= 0 || input.size > 25_000_000)
      throw badRequest("FORM_UPLOAD_INVALID", "Upload size is invalid.");
    const row: FormUpload = {
      id: this.store.id(),
      workspaceId,
      formId,
      fieldKey: null,
      status: input.status ?? "QUARANTINED",
      mimeType: input.mimeType,
      size: input.size,
      ownerTokenHash: hash(input.ownerToken),
      expiresAt: new Date(Date.now() + 3600000),
      storageReference: `legacy/${this.store.id()}`,
    };
    this.store.state.crmFormUploads.push(row);
    return row;
  }

  processSubmission(submissionId: string) {
    const s = this.store.state.crmFormSubmissions.find(
      (x) => x.id === submissionId,
    );
    if (!s)
      throw new AppError(
        "FORM_SUBMISSION_NOT_FOUND",
        "Submission was not found.",
        404,
      );
    if (s.processingStatus === "SUCCEEDED") return s;
    const f = this.form(s.workspaceId, s.formId);
    const v = this.version(s.workspaceId, s.formVersionId);
    const user = this.store.state.users.find(
      (x) => x.id === f.responsibleUserId && !x.isDeleted,
    );
    if (!user || !this.access.isActiveMember(s.workspaceId, user.id))
      throw new AppError(
        "FORM_ASSIGNMENT_UNRESOLVED",
        "Form service identity is unavailable.",
        409,
      );
    const actor = this.access.actor(user, s.workspaceId);
    s.processingStatus = "PROCESSING";
    let failed = false;
    for (const step of v.captureRecipe) {
      if (
        this.store.state.crmFormEntityBindings.some(
          (x) => x.submissionId === s.id && x.recipeStepKey === step.key,
        )
      ) {
        s.stepOutcomes[step.key] = { status: "SUCCEEDED" };
        continue;
      }
      try {
        if (step.failOnce && s.stepOutcomes[step.key] === undefined) {
          s.stepOutcomes[step.key] = {
            status: "FAILED",
            error: "FORM_CAPTURE_STEP_FAILED",
          };
          failed = true;
          break;
        }
        const result = this.executeStep(actor, s, step);
        this.store.state.crmFormEntityBindings.push({
          id: this.store.id(),
          workspaceId: s.workspaceId,
          submissionId: s.id,
          recipeStepKey: step.key,
          entityType: step.entityType,
          entityId: result.entityId,
          action: result.action,
          createdAt: new Date(),
        });
        s.stepOutcomes[step.key] = { status: "SUCCEEDED" };
        this.support.serviceEvent(
          s.workspaceId,
          "FORM_ENTITY_BOUND",
          "FORM_SUBMISSION",
          s.id,
          {
            stepKey: step.key,
            entityType: step.entityType,
            entityId: result.entityId,
            action: result.action,
          },
        );
      } catch (error) {
        s.stepOutcomes[step.key] = {
          status: "FAILED",
          error:
            (error as { code?: string }).code ?? "FORM_CAPTURE_STEP_FAILED",
        };
        failed = true;
        break;
      }
    }
    s.processingStatus = failed
      ? this.store.state.crmFormEntityBindings.some(
          (x) => x.submissionId === s.id,
        )
        ? "PARTIALLY_FAILED"
        : "FAILED"
      : "SUCCEEDED";
    this.support.serviceEvent(
      s.workspaceId,
      failed
        ? s.processingStatus === "PARTIALLY_FAILED"
          ? "FORM_PROCESSING_PARTIALLY_FAILED"
          : "FORM_PROCESSING_FAILED"
        : "FORM_PROCESSING_SUCCEEDED",
      "FORM_SUBMISSION",
      s.id,
      { processingStatus: s.processingStatus },
    );
    return s;
  }
  retry(
    actor: ActorContext,
    formId: string,
    submissionId: string,
    options: { processImmediately?: boolean } = {},
  ) {
    const f = this.form(actor.workspaceId, formId);
    this.support.requireRecord(
      actor,
      "form.manage_capture",
      f.responsibleUserId,
    );
    const s = this.store.state.crmFormSubmissions.find(
      (x) =>
        x.id === submissionId &&
        x.formId === formId &&
        x.workspaceId === actor.workspaceId,
    );
    if (!s)
      throw new AppError(
        "FORM_SUBMISSION_NOT_FOUND",
        "Submission was not found.",
        404,
      );
    if (!["FAILED", "PARTIALLY_FAILED"].includes(s.processingStatus))
      throw conflict(
        "FORM_PROCESSING_NOT_RETRYABLE",
        "Submission processing is not retryable.",
      );
    for (const outcome of Object.values(s.stepOutcomes))
      if (outcome.status === "FAILED") delete outcome.error;
    s.processingStatus = "PENDING";
    let job = this.store.state.backgroundJobs.find(
      (x) =>
        x.key === `form:${s.id}` && ["PENDING", "RUNNING"].includes(x.status),
    );
    if (!job) {
      job = {
        id: this.store.id(),
        workspaceId: s.workspaceId,
        type: "FORM_PROCESS_SUBMISSION",
        key: `form:${s.id}:retry:${this.store.id()}`,
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
        runAt: new Date(),
        payload: { submissionId: s.id },
        lastError: null,
      };
      this.store.state.backgroundJobs.push(job);
    }
    if (options.processImmediately) {
      this.processSubmissionSafely(s, job);
    }
    return s;
  }

  private executeStep(
    actor: ActorContext,
    s: FormSubmission,
    step: CaptureStep,
  ): { entityId: string; action: "CREATED" | "MATCHED" | "UPDATED" } {
    const resolveSource = (source: string): unknown =>
      source === "respondentEmail"
        ? (s.respondentEmail ?? s.values.respondentEmail)
        : s.values[source];
    const mapped = Object.fromEntries(
      Object.entries(step.mappings).map(([target, source]) => [
        target,
        resolveSource(source),
      ]),
    );
    const customFields = Object.fromEntries(
      Object.entries(mapped)
        .filter(([key, value]) => key.startsWith("custom.") && value !== undefined && value !== "")
        .map(([key, value]) => [key.slice(7), value]),
    );
    const responsibleUserId = this.resolveAssignee(
      actor.workspaceId,
      s,
      step,
      actor.user.id,
    );
    const cleanString = (v: unknown) =>
      typeof v === "string"
        ? v.trim()
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : "";
    const splitName = (full: string) => {
      const parts = full.trim().split(/\s+/).filter(Boolean);
      return {
        firstName: parts[0] ?? "",
        lastName: parts.slice(1).join(" "),
      };
    };
    const parseAmount = (v: unknown): number | undefined => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim()) {
        const parsed = Number(v.replace(/[^0-9.-]/g, ""));
        if (Number.isFinite(parsed)) return parsed;
      }
      return undefined;
    };
    if (step.entityType === "CONTACT") {
      const email = cleanString(mapped.email).toLowerCase() || null;
      const phoneRaw = cleanString(mapped.phone);
      const phone = phoneRaw ? phoneRaw.replace(/\D/g, "") : null;
      const matches = new Set<string>();
      for (const c of this.store.state.crmContactCommunications)
        if (
          c.workspaceId === actor.workspaceId &&
          ((email && c.type === "EMAIL" && c.normalizedValue === email) ||
            (phone &&
              c.type === "PHONE" &&
              c.normalizedValue.replace(/\D/g, "") === phone))
        )
          matches.add(c.contactId);
      if (matches.size > 1)
        throw conflict(
          "FORM_DUPLICATE_AMBIGUOUS",
          "Multiple Contacts match submission.",
        );
      const existing =
        matches.size === 1
          ? this.store.state.crmContacts.find((x) => x.id === [...matches][0])
          : null;
      const nameParts = splitName(cleanString(mapped.name));
      const firstName =
        cleanString(mapped.firstName) || nameParts.firstName || "Form";
      const lastName =
        cleanString(mapped.lastName) || nameParts.lastName || "Submitter";
      if (existing && step.duplicateStrategy === "UPDATE_MATCHED") {
        this.crmCore.updateRecord(
          actor.user,
          actor.workspaceId,
          "CONTACT",
          existing.id,
          {
            expectedVersion: existing.version,
            firstName: cleanString(mapped.firstName) || nameParts.firstName || existing.firstName,
            lastName: cleanString(mapped.lastName) || nameParts.lastName || existing.lastName,
            customFields,
          },
          `${s.id}:${step.key}:update`,
        );
        return { entityId: existing.id, action: "UPDATED" };
      }
      if (existing && step.duplicateStrategy !== "ALWAYS_CREATE_NEW")
        return { entityId: existing.id, action: "MATCHED" };
      if (
        !existing &&
        (step.duplicateStrategy === "USE_EXISTING" ||
          step.duplicateStrategy === "UPDATE_MATCHED")
      )
        throw conflict(
          "FORM_MATCH_NOT_FOUND",
          "No Contact matched submission.",
        );
      const contact = this.crmCore.createContact(
        actor.user,
        actor.workspaceId,
        {
          firstName,
          lastName,
          responsibleUserId,
          communications: [
            ...(email ? [{ type: "EMAIL" as const, value: email, isPrimary: true }] : []),
            ...(phoneRaw ? [{ type: "PHONE" as const, value: phoneRaw, isPrimary: true }] : []),
          ],
          forceCreate: step.duplicateStrategy === "ALWAYS_CREATE_NEW",
          customFields,
        },
      );
      return { entityId: contact.id, action: "CREATED" };
    }
    if (step.entityType === "COMPANY") {
      const name =
        cleanString(mapped.name) ||
        cleanString(mapped.companyName) ||
        "Form Company";
      const existing = this.store.state.crmCompanies.find(
        (x) =>
          x.workspaceId === actor.workspaceId &&
          x.name.toLowerCase() === name.toLowerCase() &&
          !x.isDeleted,
      );
      if (existing && step.duplicateStrategy === "UPDATE_MATCHED") {
        this.crmCore.updateRecord(
          actor.user,
          actor.workspaceId,
          "COMPANY",
          existing.id,
          { expectedVersion: existing.version, name, customFields },
          `${s.id}:${step.key}:update`,
        );
        return { entityId: existing.id, action: "UPDATED" };
      }
      if (existing && step.duplicateStrategy !== "ALWAYS_CREATE_NEW")
        return { entityId: existing.id, action: "MATCHED" };
      if (
        !existing &&
        (step.duplicateStrategy === "USE_EXISTING" ||
          step.duplicateStrategy === "UPDATE_MATCHED")
      )
        throw conflict(
          "FORM_MATCH_NOT_FOUND",
          "No Company matched submission.",
        );
      return {
        entityId: this.crmCore.createCompany(actor.user, actor.workspaceId, {
          name,
          responsibleUserId,
          forceCreate: true,
          customFields,
        }).id,
        action: "CREATED",
      };
    }
    if (step.entityType === "DEAL") {
      if (
        step.pipelineId &&
        !this.store.state.crmPipelines.some(
          (x) =>
            x.id === step.pipelineId &&
            x.workspaceId === actor.workspaceId &&
            x.entityType === "DEAL" &&
            x.isActive,
        )
      )
        throw conflict(
          "FORM_PIPELINE_STAGE_INVALID",
          "Deal pipeline is invalid.",
        );
      if (
        step.stageId &&
        !this.store.state.crmStages.some(
          (x) =>
            x.id === step.stageId &&
            x.workspaceId === actor.workspaceId &&
            x.isActive &&
            (!step.pipelineId || x.pipelineId === step.pipelineId),
        )
      )
        throw conflict("FORM_PIPELINE_STAGE_INVALID", "Deal stage is invalid.");
      const dealTitle =
        cleanString(mapped.title) ||
        cleanString(mapped.companyName) ||
        cleanString(mapped.company) ||
        cleanString(mapped.name) ||
        "Form inquiry";
      if (step.duplicateStrategy !== "ALWAYS_CREATE_NEW") {
        const existingDeal = this.store.state.crmDeals.find(
          (x) =>
            x.workspaceId === actor.workspaceId &&
            !x.isDeleted &&
            (!step.pipelineId || x.pipelineId === step.pipelineId) &&
            x.title.toLowerCase() === dealTitle.toLowerCase(),
        );
        if (existingDeal && step.duplicateStrategy === "UPDATE_MATCHED") {
          const amount = parseAmount(mapped.amount);
          this.crmCore.updateRecord(
            actor.user,
            actor.workspaceId,
            "DEAL",
            existingDeal.id,
            {
              expectedVersion: existingDeal.version,
              title: dealTitle,
              ...(amount !== undefined ? { amount } : {}),
              ...(cleanString(mapped.currencyCode)
                ? { currencyCode: cleanString(mapped.currencyCode).toUpperCase() }
                : {}),
              ...(cleanString(mapped.sourceDescription) || cleanString(mapped.comments)
                ? {
                    sourceDescription:
                      cleanString(mapped.sourceDescription) ||
                      cleanString(mapped.comments),
                  }
                : {}),
              ...(Object.keys(customFields).length ? { customFields } : {}),
            },
            `${s.id}:${step.key}:update`,
          );
          return { entityId: existingDeal.id, action: "UPDATED" };
        }
        if (existingDeal) {
          return { entityId: existingDeal.id, action: "MATCHED" };
        }
        if (
          step.duplicateStrategy === "USE_EXISTING" ||
          step.duplicateStrategy === "UPDATE_MATCHED"
        ) {
          throw conflict("FORM_MATCH_NOT_FOUND", "No Deal matched submission.");
        }
      }
      const contactBinding = [...this.store.state.crmFormEntityBindings]
        .reverse()
        .find((x) => x.submissionId === s.id && x.entityType === "CONTACT");
      const companyBinding = [...this.store.state.crmFormEntityBindings]
        .reverse()
        .find((x) => x.submissionId === s.id && x.entityType === "COMPANY");
      let contactIds = contactBinding ? [contactBinding.entityId] : [];
      let companyId = companyBinding?.entityId ?? null;
      if (!companyId && contactIds.length === 0) {
        const companyName =
          cleanString(mapped.companyName) || cleanString(mapped.company);
        if (companyName) {
          const existingCompany = this.store.state.crmCompanies.find(
            (x) =>
              x.workspaceId === actor.workspaceId &&
              !x.isDeleted &&
              x.name.toLowerCase() === companyName.toLowerCase(),
          );
          if (existingCompany) {
            companyId = existingCompany.id;
          } else {
            companyId = this.crmCore.createCompany(actor.user, actor.workspaceId, {
              name: companyName,
              responsibleUserId,
              forceCreate: true,
            }).id;
          }
        }
        const email =
          (cleanString(mapped.email) || s.respondentEmail || "").toLowerCase() ||
          null;
        const phoneRaw = cleanString(mapped.phone);
        const phoneDigits = phoneRaw ? phoneRaw.replace(/\D/g, "") : null;
        const nameParts = splitName(cleanString(mapped.name));
        const hasContactDetails = Boolean(
          email ||
            phoneRaw ||
            cleanString(mapped.firstName) ||
            cleanString(mapped.lastName) ||
            nameParts.firstName,
        );
        if (hasContactDetails || !companyId) {
          let matchedContactId: string | null = null;
          if (email || phoneDigits) {
            for (const c of this.store.state.crmContactCommunications) {
              if (
                c.workspaceId === actor.workspaceId &&
                ((email && c.type === "EMAIL" && c.normalizedValue === email) ||
                  (phoneDigits &&
                    c.type === "PHONE" &&
                    c.normalizedValue.replace(/\D/g, "") === phoneDigits))
              ) {
                matchedContactId = c.contactId;
                break;
              }
            }
          }
          if (matchedContactId) {
            contactIds = [matchedContactId];
          } else {
            const firstName =
              cleanString(mapped.firstName) ||
              nameParts.firstName ||
              (email ? email.split("@")[0] : "") ||
              "Form";
            const lastName =
              cleanString(mapped.lastName) || nameParts.lastName || "Respondent";
            const createdContact = this.crmCore.createContact(
              actor.user,
              actor.workspaceId,
              {
                firstName,
                lastName,
                responsibleUserId,
                communications: [
                  ...(email
                    ? [{ type: "EMAIL" as const, value: email, isPrimary: true }]
                    : []),
                  ...(phoneRaw
                    ? [{ type: "PHONE" as const, value: phoneRaw, isPrimary: true }]
                    : []),
                ],
                forceCreate: true,
              },
            );
            contactIds = [createdContact.id];
          }
        }
      }
      const amount = parseAmount(mapped.amount);
      const currencyCode = cleanString(mapped.currencyCode).toUpperCase();
      const sourceDescription =
        cleanString(mapped.sourceDescription) || cleanString(mapped.comments);
      const deal = this.crm.createDeal(
        actor.user,
        actor.workspaceId,
        {
          title: dealTitle,
          responsibleUserId,
          pipelineId: step.pipelineId,
          stageId: step.stageId,
          ...(amount !== undefined ? { amount } : {}),
          ...(currencyCode ? { currencyCode } : {}),
          ...(sourceDescription ? { sourceDescription } : {}),
          ...(cleanString(mapped.utmSource) || s.attribution?.utmSource
            ? { utmSource: cleanString(mapped.utmSource) || s.attribution?.utmSource }
            : {}),
          ...(cleanString(mapped.utmMedium) || s.attribution?.utmMedium
            ? { utmMedium: cleanString(mapped.utmMedium) || s.attribution?.utmMedium }
            : {}),
          ...(cleanString(mapped.utmCampaign) || s.attribution?.utmCampaign
            ? {
                utmCampaign:
                  cleanString(mapped.utmCampaign) || s.attribution?.utmCampaign,
              }
            : {}),
          contactIds,
          companyId,
          ...(Object.keys(customFields).length ? { customFields } : {}),
        },
        `${s.id}:${step.key}`,
      );
      return { entityId: deal.id, action: "CREATED" };
    }
    if (step.entityType === "LEAD") {
      if (
        step.pipelineId &&
        !this.store.state.crmPipelines.some(
          (x) =>
            x.id === step.pipelineId &&
            x.workspaceId === actor.workspaceId &&
            x.entityType === "LEAD" &&
            x.isActive,
        )
      )
        throw conflict(
          "FORM_PIPELINE_STAGE_INVALID",
          "Lead pipeline is invalid.",
        );
      if (
        step.stageId &&
        !this.store.state.crmStages.some(
          (x) =>
            x.id === step.stageId &&
            x.workspaceId === actor.workspaceId &&
            x.isActive &&
            (!step.pipelineId || x.pipelineId === step.pipelineId),
        )
      )
        throw conflict("FORM_PIPELINE_STAGE_INVALID", "Lead stage is invalid.");
      const email = cleanString(mapped.email).toLowerCase() || null;
      const phoneRaw = cleanString(mapped.phone);
      const phoneDigits = phoneRaw ? phoneRaw.replace(/\D/g, "") : null;
      const nameParts = splitName(cleanString(mapped.name));
      const firstName = cleanString(mapped.firstName) || nameParts.firstName;
      const lastName = cleanString(mapped.lastName) || nameParts.lastName;
      const companyName =
        cleanString(mapped.companyName) || cleanString(mapped.company) || null;
      const sourceDescription =
        cleanString(mapped.sourceDescription) ||
        cleanString(mapped.comments) ||
        null;
      const estimatedAmount = parseAmount(
        mapped.estimatedAmount ?? mapped.amount,
      );
      const currencyCode = cleanString(mapped.currencyCode).toUpperCase() || null;
      const leadTitle =
        cleanString(mapped.title) ||
        cleanString(mapped.name) ||
        [firstName, lastName].filter(Boolean).join(" ") ||
        companyName ||
        email ||
        "Form lead";
      if (step.duplicateStrategy !== "ALWAYS_CREATE_NEW" && (email || phoneDigits)) {
        const matchedIds = new Set<string>();
        for (const c of this.store.state.crmLeadCommunications) {
          if (
            c.workspaceId === actor.workspaceId &&
            ((email && c.type === "EMAIL" && c.normalizedValue === email) ||
              (phoneDigits &&
                c.type === "PHONE" &&
                c.normalizedValue.replace(/\D/g, "") === phoneDigits))
          ) {
            matchedIds.add(c.leadId);
          }
        }
        const existingLead = [...matchedIds]
          .map((leadId) =>
            this.store.state.crmLeads.find(
              (x) =>
                x.id === leadId &&
                x.workspaceId === actor.workspaceId &&
                !x.isDeleted,
            ),
          )
          .find(Boolean);
        if (existingLead && step.duplicateStrategy === "UPDATE_MATCHED") {
          this.crmCore.updateRecord(
            actor.user,
            actor.workspaceId,
            "LEAD",
            existingLead.id,
            {
              expectedVersion: existingLead.version,
              title: leadTitle,
              ...(firstName ? { firstName } : {}),
              ...(lastName ? { lastName } : {}),
              ...(companyName ? { companyName } : {}),
              ...(sourceDescription ? { sourceDescription } : {}),
              ...(estimatedAmount !== undefined ? { estimatedAmount } : {}),
              ...(currencyCode ? { currencyCode } : {}),
              ...(Object.keys(customFields).length ? { customFields } : {}),
            },
            `${s.id}:${step.key}:update`,
          );
          return { entityId: existingLead.id, action: "UPDATED" };
        }
        if (existingLead) {
          return { entityId: existingLead.id, action: "MATCHED" };
        }
        if (
          step.duplicateStrategy === "USE_EXISTING" ||
          step.duplicateStrategy === "UPDATE_MATCHED"
        ) {
          throw conflict("FORM_MATCH_NOT_FOUND", "No Lead matched submission.");
        }
      } else if (
        step.duplicateStrategy === "USE_EXISTING" ||
        step.duplicateStrategy === "UPDATE_MATCHED"
      ) {
        throw conflict("FORM_MATCH_NOT_FOUND", "No Lead matched submission.");
      }
      const communications = [
        ...(email
          ? [{ type: "EMAIL" as const, value: email, isPrimary: true }]
          : []),
        ...(phoneRaw
          ? [{ type: "PHONE" as const, value: phoneRaw, isPrimary: true }]
          : []),
      ];
      const lead = this.crm.createLead(
        actor.user,
        actor.workspaceId,
        {
          title: leadTitle,
          firstName,
          lastName,
          companyName,
          sourceDescription,
          ...(estimatedAmount !== undefined ? { estimatedAmount } : {}),
          ...(currencyCode ? { currencyCode } : {}),
          ...(cleanString(mapped.addressLine1)
            ? { addressLine1: cleanString(mapped.addressLine1) }
            : {}),
          ...(cleanString(mapped.addressLine2)
            ? { addressLine2: cleanString(mapped.addressLine2) }
            : {}),
          ...(cleanString(mapped.city) ? { city: cleanString(mapped.city) } : {}),
          ...(cleanString(mapped.stateOrProvince)
            ? { stateOrProvince: cleanString(mapped.stateOrProvince) }
            : {}),
          ...(cleanString(mapped.postalCode)
            ? { postalCode: cleanString(mapped.postalCode) }
            : {}),
          ...(cleanString(mapped.countryCode)
            ? { countryCode: cleanString(mapped.countryCode) }
            : {}),
          ...(cleanString(mapped.utmSource) || s.attribution?.utmSource
            ? { utmSource: cleanString(mapped.utmSource) || s.attribution?.utmSource }
            : {}),
          ...(cleanString(mapped.utmMedium) || s.attribution?.utmMedium
            ? { utmMedium: cleanString(mapped.utmMedium) || s.attribution?.utmMedium }
            : {}),
          ...(cleanString(mapped.utmCampaign) || s.attribution?.utmCampaign
            ? {
                utmCampaign:
                  cleanString(mapped.utmCampaign) || s.attribution?.utmCampaign,
              }
            : {}),
          responsibleUserId,
          pipelineId: step.pipelineId,
          stageId: step.stageId,
          communications,
          forceCreate: true,
          ...(Object.keys(customFields).length ? { customFields } : {}),
        },
        `${s.id}:${step.key}`,
      );
      return { entityId: lead.id, action: "CREATED" };
    }
    if (step.entityType === "ESTIMATE") {
      const config = step.config ?? {};
      const contactBinding = [...this.store.state.crmFormEntityBindings]
        .reverse()
        .find((x) => x.submissionId === s.id && x.entityType === "CONTACT");
      const companyBinding = [...this.store.state.crmFormEntityBindings]
        .reverse()
        .find((x) => x.submissionId === s.id && x.entityType === "COMPANY");
      const lines = Array.isArray(config.lines) ? config.lines : [];
      if (
        !config.sellerCompanyId ||
        !config.stageId ||
        !config.currencyCode ||
        !lines.length
      )
        throw conflict(
          "FORM_CAPTURE_RECIPE_INVALID",
          "Estimate recipe requires configured seller, stage, currency and lines.",
        );
      const estimate = this.commerce.createEstimate(actor, {
        subject: String(mapped.subject ?? config.subject ?? "Form estimate"),
        stageId: String(config.stageId),
        sellerCompanyId: String(config.sellerCompanyId),
        customerContactId: contactBinding?.entityId ?? null,
        customerCompanyId: companyBinding?.entityId ?? null,
        currencyCode: String(config.currencyCode),
        responsibleUserId,
        lines: lines as never,
      });
      estimate.sourceFormSubmissionId = s.id;
      return { entityId: estimate.id, action: "CREATED" };
    }
    throw new AppError(
      "FORM_CAPTURE_RECIPE_INVALID",
      `${step.entityType} capture requires configured commercial data.`,
      409,
    );
  }
  private resolveAssignee(
    workspaceId: string,
    s: FormSubmission,
    step: CaptureStep,
    fallback: string,
  ) {
    const a = step.assignment ?? {};
    const active = (value: unknown) => {
      const id = String(value ?? "");
      if (!this.access.isActiveMember(workspaceId, id))
        throw conflict(
          "FORM_ASSIGNMENT_UNRESOLVED",
          "Configured assignee is unavailable.",
        );
      return id;
    };
    if (a.mode === "FIXED") return active(a.userId);
    if (a.mode === "ROUND_ROBIN") {
      const ids = Array.isArray(a.userIds)
        ? a.userIds
            .map(String)
            .filter((id) => this.access.isActiveMember(workspaceId, id))
        : [];
      if (!ids.length)
        throw conflict(
          "FORM_ASSIGNMENT_UNRESOLVED",
          "No round-robin assignee is available.",
        );
      const counter = this.store.state.idempotencyRecords.filter(
        (x) =>
          x.workspaceId === workspaceId &&
          x.operation === `form.rr:${step.key}`,
      ).length;
      const id = ids[counter % ids.length];
      this.store.state.idempotencyRecords.push({
        id: this.store.id(),
        workspaceId,
        actorUserId: fallback,
        operation: `form.rr:${step.key}`,
        idempotencyKey: this.store.id(),
        requestHash: "",
        response: { userId: id },
        expiresAt: new Date(Date.now() + 31536000000),
        createdAt: new Date(),
      });
      return id;
    }
    if (a.mode === "DEPARTMENT") {
      const departmentId = String(a.departmentId ?? "");
      const ids = this.store.state.departmentMembers
        .filter(
          (x) =>
            x.workspaceId === workspaceId &&
            x.departmentId === departmentId &&
            !x.isDeleted &&
            this.access.isActiveMember(workspaceId, x.userId),
        )
        .map((x) => x.userId)
        .sort();
      if (!ids.length)
        throw conflict(
          "FORM_ASSIGNMENT_UNRESOLVED",
          "Department has no available assignee.",
        );
      return ids[0];
    }
    if (a.mode === "CUSTOMER_OWNER") {
      const bindings = this.store.state.crmFormEntityBindings.filter(
        (x) => x.submissionId === s.id,
      );
      for (const binding of [...bindings].reverse()) {
        const record =
          binding.entityType === "CONTACT"
            ? this.store.state.crmContacts.find(
                (x) => x.id === binding.entityId,
              )
            : binding.entityType === "COMPANY"
              ? this.store.state.crmCompanies.find(
                  (x) => x.id === binding.entityId,
                )
              : undefined;
        if (
          record?.responsibleUserId &&
          this.access.isActiveMember(workspaceId, record.responsibleUserId)
        )
          return record.responsibleUserId;
      }
      throw conflict(
        "FORM_ASSIGNMENT_UNRESOLVED",
        "Customer owner could not be resolved.",
      );
    }
    if (a.mode === "SOURCE_RULE") {
      const value = String(s.values[String(a.fieldKey ?? "")] ?? "");
      const rules =
        a.rules && typeof a.rules === "object"
          ? (a.rules as Record<string, unknown>)
          : {};
      return active(rules[value] ?? a.defaultUserId);
    }
    if (a.mode === "AUTOMATION_RESOLVER") return active(a.resolvedUserId);
    return fallback;
  }
  private validateCapturePipelines(workspaceId: string, steps: CaptureStep[]) {
    for (const step of steps) {
      if (step.entityType !== "LEAD" && step.entityType !== "DEAL") continue;
      if (step.pipelineId) {
        const pipeline = this.store.state.crmPipelines.find(
          (x) =>
            x.id === step.pipelineId &&
            x.workspaceId === workspaceId &&
            x.entityType === step.entityType &&
            x.isActive,
        );
        if (!pipeline)
          throw badRequest(
            "FORM_PIPELINE_STAGE_INVALID",
            `${step.entityType} pipeline is invalid or does not belong to this workspace.`,
          );
      }
      if (step.stageId) {
        const stage = this.store.state.crmStages.find(
          (x) =>
            x.id === step.stageId &&
            x.workspaceId === workspaceId &&
            x.isActive,
        );
        if (!stage)
          throw badRequest(
            "FORM_PIPELINE_STAGE_INVALID",
            `${step.entityType} stage is invalid or does not belong to this workspace.`,
          );
        if (step.pipelineId && stage.pipelineId !== step.pipelineId)
          throw badRequest(
            "FORM_PIPELINE_STAGE_INVALID",
            `${step.entityType} stage does not belong to the chosen pipeline.`,
          );
        const stagePipeline = this.store.state.crmPipelines.find(
          (x) =>
            x.id === stage.pipelineId &&
            x.workspaceId === workspaceId &&
            x.entityType === step.entityType &&
            x.isActive,
        );
        if (!stagePipeline)
          throw badRequest(
            "FORM_PIPELINE_STAGE_INVALID",
            `${step.entityType} stage does not match target entity type.`,
          );
      }
    }
  }
  private validateCaptureTargets(f: CrmForm, v: FormVersion) {
    const standard: Record<CaptureStep["entityType"], Set<string>> = {
      CONTACT: new Set([
        "firstName",
        "lastName",
        "name",
        "email",
        "phone",
        "addressLine1",
        "addressLine2",
        "city",
        "stateOrProvince",
        "postalCode",
        "countryCode",
      ]),
      COMPANY: new Set([
        "name",
        "companyName",
        "email",
        "phone",
        "addressLine1",
        "addressLine2",
        "city",
        "stateOrProvince",
        "postalCode",
        "countryCode",
      ]),
      LEAD: new Set([
        "title",
        "name",
        "firstName",
        "lastName",
        "email",
        "phone",
        "company",
        "companyName",
        "comments",
        "sourceDescription",
        "estimatedAmount",
        "amount",
        "currencyCode",
        "sourceId",
        "addressLine1",
        "addressLine2",
        "city",
        "stateOrProvince",
        "postalCode",
        "countryCode",
        "utmSource",
        "utmMedium",
        "utmCampaign",
        "utmContent",
        "utmTerm",
      ]),
      DEAL: new Set([
        "title",
        "name",
        "firstName",
        "lastName",
        "email",
        "phone",
        "company",
        "companyName",
        "comments",
        "sourceDescription",
        "amount",
        "currencyCode",
        "sourceId",
        "utmSource",
        "utmMedium",
        "utmCampaign",
        "utmContent",
        "utmTerm",
      ]),
      ESTIMATE: new Set(["subject"]),
    };
    for (const step of v.captureRecipe)
      for (const target of Object.keys(step.mappings)) {
        if (standard[step.entityType].has(target)) continue;
        if (target.startsWith("custom.") && step.entityType !== "ESTIMATE") {
          const code = target.slice(7),
            field = this.store.state.crmCustomFields.find(
              (x) =>
                x.workspaceId === f.workspaceId &&
                x.entityType === step.entityType &&
                x.code === code &&
                x.isActive &&
                x.availableInForms,
            );
          if (field) continue;
        }
        throw badRequest(
          "FORM_CAPTURE_MAPPING_INVALID",
          `Capture target ${target} is not an allowed active ${step.entityType} field.`,
        );
      }
  }
  private validateVersion(f: CrmForm, v: FormVersion) {
    if (
      f.accessMode === "RESTRICTED_TOKEN" &&
      (!f.restrictedTokenHash ||
        !f.restrictedTokenExpiresAt ||
        f.restrictedTokenExpiresAt <= new Date())
    )
      throw badRequest(
        "FORM_ACCESS_CONFIGURATION_INVALID",
        "Restricted Form token must be configured and unexpired.",
      );
    if (f.successAction === "REDIRECT" && !f.redirectUrl)
      throw badRequest(
        "FORM_VALIDATION_FAILED",
        "Redirect success action requires a URL.",
      );
    if (f.spamPolicy) this.protection.get(f.spamPolicy.adapterKey);
    if (v.fields.length === 0)
      throw badRequest(
        "FORM_VALIDATION_FAILED",
        "Form requires at least one field.",
      );
    const keys = new Set<string>();
    for (const field of v.fields) {
      if (!field.key || keys.has(field.key))
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Field keys must be unique.",
        );
      keys.add(field.key);
      if (
        [
          "workspaceId",
          "ownerId",
          "pipelineId",
          "stageId",
          "sellerCompanyId",
          "responsibleUserId",
        ].includes(field.key)
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          `${field.key} is forbidden public input.`,
        );
      if (
        field.mapping &&
        !["LEAD", "CONTACT", "COMPANY", "DEAL", "ESTIMATE"].includes(
          field.mapping.entityType,
        )
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Field mapping entity is invalid.",
        );
      if (
        ["FILE", "FILES"].includes(field.type.toUpperCase()) &&
        ((typeof field.validation?.maxSize === "number" &&
          (field.validation.maxSize <= 0 ||
            field.validation.maxSize > MAX_PLATFORM_FORM_UPLOAD_BYTES)) ||
          (typeof field.validation?.maxSizeMb === "number" &&
            (field.validation.maxSizeMb <= 0 ||
              field.validation.maxSizeMb * 1024 * 1024 >
                MAX_PLATFORM_FORM_UPLOAD_BYTES)))
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "File size limit is outside platform bounds.",
        );
      if (
        field.type.toUpperCase() === "CONSENT" &&
        field.required &&
        (!field.agreement?.id || !field.agreement.version)
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Required consent needs an agreement id and version.",
        );
    }
    const graph = new Map<string, string[]>();
    for (const rule of v.rules) {
      const target = String(rule.fieldKey ?? ""),
        source = String(rule.dependsOn ?? ""),
        action = String(rule.action ?? ""),
        operator = String(rule.operator ?? "EQ");
      if (!keys.has(target) || !keys.has(source))
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Conditional rule references an unknown field.",
        );
      if (
        target === source ||
        !["SHOW", "HIDE", "REQUIRE", "OPTIONAL"].includes(action) ||
        !["EQ", "NEQ", "IN", "NOT_IN", "TRUTHY", "FALSY"].includes(operator)
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Conditional rule is invalid.",
        );
      if (["IN", "NOT_IN"].includes(operator) && !Array.isArray(rule.value))
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Conditional IN rule requires an array value.",
        );
      graph.set(target, [...(graph.get(target) ?? []), source]);
    }
    const visiting = new Set<string>(),
      visited = new Set<string>();
    const visit = (key: string) => {
      if (visiting.has(key))
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "Conditional rules contain a dependency cycle.",
        );
      if (visited.has(key)) return;
      visiting.add(key);
      for (const next of graph.get(key) ?? []) visit(next);
      visiting.delete(key);
      visited.add(key);
    };
    for (const key of graph.keys()) visit(key);
    for (const field of v.fields)
      if (
        field.hidden &&
        field.required &&
        field.type.toUpperCase() !== "HIDDEN" &&
        !v.rules.some((r) => r.fieldKey === field.key && r.action === "SHOW")
      )
        throw badRequest(
          "FORM_VALIDATION_FAILED",
          "A required hidden field must have a satisfiable SHOW rule.",
        );
    if (f.mode === "CRM_CAPTURE" && v.captureRecipe.length === 0)
      throw badRequest(
        "FORM_CAPTURE_RECIPE_INVALID",
        "CRM_CAPTURE requires a recipe.",
      );
    const stepKeys = new Set<string>();
    for (const step of v.captureRecipe) {
      if (!step.key || stepKeys.has(step.key))
        throw badRequest(
          "FORM_CAPTURE_RECIPE_INVALID",
          "Capture step keys must be unique.",
        );
      stepKeys.add(step.key);
      for (const source of Object.values(step.mappings))
        if (!keys.has(source) && source !== "respondentEmail")
          throw badRequest(
            "FORM_CAPTURE_MAPPING_INVALID",
            "Capture mapping references an unknown form field.",
          );
      if (step.entityType === "ESTIMATE") {
        const config = step.config ?? {};
        if (
          !config.sellerCompanyId ||
          !config.stageId ||
          !config.currencyCode ||
          !Array.isArray(config.lines) ||
          !config.lines.length
        )
          throw badRequest(
            "FORM_CAPTURE_RECIPE_INVALID",
            "Estimate recipe requires configured seller, stage, currency and lines.",
          );
        if (
          !this.store.state.crmCompanies.some(
            (x) =>
              x.id === String(config.sellerCompanyId) &&
              x.workspaceId === f.workspaceId &&
              !x.isDeleted,
          )
        )
          throw badRequest(
            "FORM_CAPTURE_RECIPE_INVALID",
            "Estimate seller is outside the form workspace.",
          );
      }
    }
    this.safeRedirect(f.redirectUrl);
  }
  private validatePayload(v: FormVersion, payload: Record<string, unknown>) {
    const allowed = new Map(v.fields.map((x) => [x.key, x]));
    const errors: Record<string, Array<{ code: string; message: string }>> = {};
    const visible = new Map(v.fields.map((x) => [x.key, !x.hidden])),
      required = new Map(v.fields.map((x) => [x.key, x.required]));
    for (const rule of v.rules) {
      if (!this.conditionalMatches(rule, payload)) continue;
      const key = String(rule.fieldKey);
      if (rule.action === "SHOW") visible.set(key, true);
      else if (rule.action === "HIDE") visible.set(key, false);
      else if (rule.action === "REQUIRE") required.set(key, true);
      else if (rule.action === "OPTIONAL") required.set(key, false);
    }
    const add = (key: string, code: string, message: string) => {
      (errors[key] ??= []).push({ code, message });
    };
    for (const key of Object.keys(payload))
      if (!allowed.has(key))
        add(key, "UNKNOWN_FIELD", "Field is not part of the published form.");
      else if (
        !visible.get(key) &&
        allowed.get(key)?.type.toUpperCase() !== "HIDDEN"
      )
        add(
          key,
          "FIELD_NOT_ACTIVE",
          "Field is not active for this submission.",
        );
    for (const field of v.fields) {
      const upperType = field.type.toUpperCase();
      if (upperType === "SECTION_HEADER" || upperType === "PAGE_BREAK")
        continue;
      const value = payload[field.key];
      const missing =
        value === undefined ||
        value === null ||
        value === "" ||
        (Array.isArray(value) && value.length === 0);
      if (!visible.get(field.key) && upperType !== "HIDDEN") continue;
      if (required.get(field.key) && missing) {
        add(field.key, "REQUIRED", "Field is required.");
        continue;
      }
      if (missing) continue;
      const isMulti = Boolean(field.multiple) || upperType === "CHECKBOXES";
      if (isMulti && !Array.isArray(value)) {
        add(field.key, "TYPE", "Field must be an array.");
        continue;
      }
      const values = isMulti && Array.isArray(value) ? value : [value];
      for (const item of values)
        this.validateFieldValue(
          field,
          item,
          (code, message) => add(field.key, code, message),
          Boolean(required.get(field.key)),
        );
    }
    if (Object.keys(errors).length)
      throw badRequest(
        "FORM_VALIDATION_FAILED",
        "Submission contains invalid fields.",
        { fields: errors },
      );
    return Object.fromEntries(
      [...allowed.keys()]
        .filter((k) => k in payload)
        .map((k) => [k, structuredClone(payload[k])]),
    );
  }
  private validateFieldValue(
    field: FormField,
    value: unknown,
    add: (code: string, message: string) => void,
    required = field.required,
  ) {
    const type = field.type.toUpperCase();
    const rules = field.validation ?? {};
    if (type === "SECTION_HEADER" || type === "PAGE_BREAK" || type === "HIDDEN")
      return;
    if (
      [
        "TEXT",
        "TEXTAREA",
        "PHONE",
        "EMAIL",
        "URL",
        "DATE",
        "DATETIME",
        "TIME",
        "COLOR",
        "LIST",
        "DROPDOWN",
        "RADIO",
        "CHECKBOXES",
        "MONEY",
      ].includes(type) &&
      typeof value !== "string"
    ) {
      add("TYPE", "Field must be a string.");
      return;
    }
    if (
      ["INTEGER", "DECIMAL", "NUMBER", "LINEAR_SCALE", "RATING"].includes(
        type,
      ) &&
      typeof value !== "number" &&
      typeof value !== "string"
    ) {
      add("TYPE", "Field must be numeric.");
      return;
    }
    if (["BOOLEAN", "CONSENT"].includes(type) && typeof value !== "boolean") {
      add("TYPE", "Field must be boolean.");
      return;
    }
    if (type === "FILE" || type === "FILES") {
      const checkFileEntry = (entry: unknown) => {
        if (typeof entry === "string") return true;
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          return typeof rec.uploadId === "string" && rec.uploadId.length > 0;
        }
        return false;
      };
      if (Array.isArray(value)) {
        if (!field.multiple && type !== "FILES" && value.length > 1) {
          add("MULTIPLE_NOT_ALLOWED", "Only one file is allowed for this field.");
          return;
        }
        if (!value.every(checkFileEntry)) {
          add("TYPE", "File entry is invalid.");
          return;
        }
      } else if (!checkFileEntry(value)) {
        add("TYPE", "File value is invalid.");
        return;
      }
      return;
    }
    if (
      type === "EMAIL" &&
      typeof value === "string" &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    )
      add("EMAIL", "Email is invalid.");
    if (type === "URL" && typeof value === "string") {
      try {
        const u = new URL(value);
        if (!["http:", "https:"].includes(u.protocol)) throw new Error();
      } catch {
        add("URL", "URL is invalid.");
      }
    }
    if (
      type === "PHONE" &&
      typeof value === "string" &&
      !/^\+?[0-9 ()-]{5,30}$/.test(value)
    )
      add("PHONE", "Phone is invalid.");
    if (
      type === "DATE" &&
      typeof value === "string" &&
      !/^\d{4}-\d{2}-\d{2}$/.test(value)
    )
      add("DATE", "Date is invalid.");
    if (
      type === "DATETIME" &&
      typeof value === "string" &&
      Number.isNaN(Date.parse(value))
    )
      add("DATETIME", "Datetime is invalid.");
    if (
      type === "TIME" &&
      typeof value === "string" &&
      !/^\d{2}:\d{2}(:\d{2})?$/.test(value)
    )
      add("TIME", "Time is invalid.");
    if (
      type === "COLOR" &&
      typeof value === "string" &&
      !/^#[0-9a-fA-F]{3,8}$/.test(value)
    )
      add("COLOR", "Color hex value is invalid.");
    if (
      ["INTEGER", "DECIMAL", "NUMBER", "MONEY", "LINEAR_SCALE", "RATING"].includes(
        type,
      )
    ) {
      const raw = String(value);
      if (
        !/^-?\d+(\.\d+)?$/.test(raw) ||
        (["INTEGER", "LINEAR_SCALE", "RATING"].includes(type) &&
          !/^-?\d+$/.test(raw))
      )
        add("NUMBER", "Number is invalid.");
      else {
        const n = Number(raw);
        const minBound =
          typeof rules.min === "number"
            ? rules.min
            : type === "LINEAR_SCALE" && typeof field.scaleMin === "number"
              ? field.scaleMin
              : type === "RATING"
                ? 1
                : undefined;
        const maxBound =
          typeof rules.max === "number"
            ? rules.max
            : type === "LINEAR_SCALE" && typeof field.scaleMax === "number"
              ? field.scaleMax
              : type === "RATING" && typeof field.ratingMax === "number"
                ? field.ratingMax
                : undefined;
        if (typeof minBound === "number" && n < minBound)
          add("MIN", "Value is below minimum.");
        if (typeof maxBound === "number" && n > maxBound)
          add("MAX", "Value is above maximum.");
      }
    }
    if (typeof value === "string") {
      if (typeof rules.minLength === "number" && value.length < rules.minLength)
        add("MIN_LENGTH", "Value is too short.");
      if (typeof rules.maxLength === "number" && value.length > rules.maxLength)
        add("MAX_LENGTH", "Value is too long.");
      if (typeof rules.pattern === "string") {
        try {
          if (!new RegExp(rules.pattern, "u").test(value))
            add("PATTERN", "Value format is invalid.");
        } catch {
          add("PATTERN", "Configured pattern is invalid.");
        }
      }
    }
    if (type === "CONSENT" && required && value !== true)
      add("CONSENT_REQUIRED", "Consent must be accepted.");
  }
  private conditionalMatches(
    rule: Record<string, unknown>,
    payload: Record<string, unknown>,
  ) {
    const actual = payload[String(rule.dependsOn)],
      operator = String(rule.operator ?? "EQ"),
      expected = rule.value;
    if (operator === "TRUTHY") return Boolean(actual);
    if (operator === "FALSY") return !actual;
    if (operator === "EQ") return actual === expected;
    if (operator === "NEQ") return actual !== expected;
    if (operator === "IN")
      return Array.isArray(expected) && expected.includes(actual);
    if (operator === "NOT_IN")
      return Array.isArray(expected) && !expected.includes(actual);
    return false;
  }
  private cleanAttribution(input?: Record<string, unknown>) {
    const allowed = [
      "utmSource",
      "utmMedium",
      "utmCampaign",
      "utmTerm",
      "utmContent",
      "referrer",
      "visitorId",
      "sessionId",
      "source",
    ];
    const result: Record<string, string> = {};
    for (const key of allowed) {
      const value = input?.[key];
      if (typeof value === "string" && value.trim())
        result[key] = value.trim().slice(0, 500);
    }
    return result;
  }
  private verifyAccess(f: CrmForm, _userId?: string, token?: string) {
    if (
      f.accessMode === "RESTRICTED_TOKEN" &&
      (!token ||
        hash(token) !== f.restrictedTokenHash ||
        !f.restrictedTokenExpiresAt ||
        f.restrictedTokenExpiresAt <= new Date())
    )
      throw new AppError(
        "FORM_TOKEN_INVALID_OR_EXPIRED",
        "Form token is invalid or expired.",
        403,
      );
  }
  private extractEmailFromValues(
    fields: FormField[],
    values: Record<string, unknown>,
  ) {
    for (const field of fields) {
      if (field.type.toUpperCase() !== "EMAIL") continue;
      const value = values[field.key];
      if (typeof value === "string" && value.trim())
        return value.trim().toLowerCase();
    }
    return null;
  }
  private submissionEmail(s: FormSubmission, fields: FormField[]) {
    if (s.respondentEmail) return s.respondentEmail.toLowerCase();
    return this.extractEmailFromValues(fields, s.values);
  }
  private processSubmissionSafely(row: FormSubmission, job: BackgroundJob) {
    job.attempts += 1;
    try {
      this.processSubmission(row.id);
      if (row.processingStatus === "SUCCEEDED") {
        job.status = "SUCCEEDED";
        job.lastError = null;
      } else {
        job.status = "FAILED";
        const firstError = Object.values(row.stepOutcomes).find(
          (o) => o.status === "FAILED",
        )?.error;
        job.lastError = firstError ?? "FORM_CAPTURE_STEP_FAILED";
      }
    } catch (error) {
      row.processingStatus = "FAILED";
      job.status = "FAILED";
      job.lastError =
        error instanceof Error ? error.message : "FORM_CAPTURE_STEP_FAILED";
    }
  }
  enrichSubmission(s: FormSubmission) {
    const bindings = this.store.state.crmFormEntityBindings
      .filter(
        (b) => b.workspaceId === s.workspaceId && b.submissionId === s.id,
      )
      .map((b) => ({
        id: b.id,
        recipeStepKey: b.recipeStepKey,
        entityType: b.entityType,
        entityId: b.entityId,
        action: b.action,
        createdAt: b.createdAt,
      }));
    const files = (s.fileIds ?? [])
      .map((fileId) =>
        this.store.state.crmFormUploads.find(
          (u) =>
            u.id === fileId &&
            u.workspaceId === s.workspaceId &&
            u.formId === s.formId,
        ),
      )
      .filter((u): u is FormUpload => Boolean(u))
      .map((u) => ({
        id: u.id,
        fieldKey: u.fieldKey ?? null,
        originalName: sanitizeOriginalFilename(u.originalName),
        mimeType: u.mimeType,
        size: u.size,
        status: u.status,
      }));
    return {
      ...s,
      bindings,
      files,
    };
  }
  private resolveMaxUploadBytes(field?: FormField | null): number {
    const validation = field?.validation;
    if (
      typeof validation?.maxSize === "number" &&
      Number.isFinite(validation.maxSize) &&
      validation.maxSize > 0
    ) {
      return Math.min(Math.floor(validation.maxSize), MAX_PLATFORM_FORM_UPLOAD_BYTES);
    }
    if (
      typeof validation?.maxSizeMb === "number" &&
      Number.isFinite(validation.maxSizeMb) &&
      validation.maxSizeMb > 0
    ) {
      return Math.min(
        Math.floor(validation.maxSizeMb * 1024 * 1024),
        MAX_PLATFORM_FORM_UPLOAD_BYTES,
      );
    }
    return DEFAULT_MAX_FORM_UPLOAD_BYTES;
  }
  private resolveAcceptedTypes(field?: FormField | null): string[] {
    const raw =
      field?.validation?.mimeTypes ?? field?.validation?.acceptedTypes;
    if (Array.isArray(raw)) {
      return raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    }
    if (typeof raw === "string" && raw.trim()) {
      return raw
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
    }
    return [];
  }
  private matchesAcceptedTypes(
    mimeType: string,
    originalName: string,
    accepted: string[],
  ): boolean {
    const normMime = normalizeMimeType(mimeType);
    const lowerName = originalName.toLowerCase();
    return accepted.some((rule) => {
      if (rule === "*" || rule === "*/*") return true;
      if (rule.startsWith(".")) return lowerName.endsWith(rule);
      if (rule.endsWith("/*")) {
        const prefix = rule.slice(0, -1);
        return normMime.startsWith(prefix);
      }
      return normMime === rule;
    });
  }
  private safeRedirect(url?: string | null) {
    if (!url) return;
    if (!/^https:\/\//i.test(url) || /^https:\/\/(localhost|127\.)/i.test(url))
      throw badRequest(
        "FORM_VALIDATION_FAILED",
        "Redirect URL must be a safe HTTPS URL.",
      );
  }
  private form(workspaceId: string, id: string) {
    const f = this.store.state.crmForms.find(
      (x) => x.id === id && x.workspaceId === workspaceId,
    );
    if (!f) throw new AppError("FORM_NOT_FOUND", "Form was not found.", 404);
    return f;
  }
  private safeForm(form: CrmForm, includeVersions = false) {
    const responsesCount = this.store.state.crmFormSubmissions.filter(
      (x) =>
        x.workspaceId === form.workspaceId &&
        x.formId === form.id &&
        x.submissionState === "SUBMITTED",
    ).length;
    const draftVersion = form.currentDraftVersionId
      ? (this.store.state.crmFormVersions.find(
          (v) =>
            v.id === form.currentDraftVersionId &&
            v.workspaceId === form.workspaceId,
        ) ?? null)
      : null;
    const publishedVersion = form.publishedVersionId
      ? (this.store.state.crmFormVersions.find(
          (v) =>
            v.id === form.publishedVersionId &&
            v.workspaceId === form.workspaceId,
        ) ?? null)
      : null;
    const activeVersion = draftVersion ?? publishedVersion;
    const fallbackDate =
      activeVersion?.publishedAt ?? activeVersion?.createdAt ?? new Date();
    return {
      ...form,
      branding: form.branding ?? {
        logoUrl: null,
        primaryColor: "#4F7A6A",
        secondaryColor: "#94B3A7",
      },
      limitOneResponsePerEmail: Boolean(form.limitOneResponsePerEmail),
      previewLanguage: form.previewLanguage ?? "en",
      createdAt: form.createdAt ?? fallbackDate,
      updatedAt: form.updatedAt ?? fallbackDate,
      responsesCount,
      restrictedTokenHash: form.restrictedTokenHash ? "[REDACTED]" : null,
      ...(includeVersions
        ? {
            draftVersion: draftVersion ? structuredClone(draftVersion) : null,
            publishedVersion: publishedVersion
              ? structuredClone(publishedVersion)
              : null,
            activeVersion: activeVersion
              ? structuredClone(activeVersion)
              : null,
          }
        : {}),
    };
  }
  private version(workspaceId: string, id: string) {
    const v = this.store.state.crmFormVersions.find(
      (x) => x.id === id && x.workspaceId === workspaceId,
    );
    if (!v)
      throw new AppError(
        "FORM_VERSION_NOT_FOUND",
        "Form version was not found.",
        404,
      );
    return v;
  }
}
function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
