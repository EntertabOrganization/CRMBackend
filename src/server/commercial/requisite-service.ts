import type { ActorContext } from "../access-service";
import { AppError, badRequest, conflict, isAppError } from "../errors";
import type { InMemoryStore } from "../store";
import type {
  BankAccount,
  BankAccountView,
  CommercialRole,
  CommercialSnapshot,
  MaskedBankAccount,
  Requisite,
  RequisiteAddress,
  RequisitePreset,
  SellerCompanyBinding,
} from "./types";
import { CommercialSupport } from "./support";
import { bankIdentifier, compact, countryCode, countryCodes, currencyCode, currencyCodes, invalidField, ibanLengths, postalCode, postalRules, validBic, validateValues } from "./requisite-rules";
import { systemRequisitePresets } from "./system-requisite-presets";

type Access = {
  requireScope(actor: ActorContext, key: string): unknown;
  scopeFor(actor: ActorContext, key: string): unknown;
  crmRecord(workspaceId: string, type: string, id: string): unknown;
  scopeCoversUser?: ConstructorParameters<typeof CommercialSupport>[1]["scopeCoversUser"];
};

type AddressInput = Pick<RequisiteAddress, "type" | "countryCode" | "region" | "city" | "postalCode" | "line1" | "line2">;
type BankInput = Pick<BankAccount, "name" | "countryCode" | "currencyCode" | "bankName" | "accountHolderName" | "accountNumber" | "accountKind" | "swiftBic" | "routingData">;
type Owner = { responsibleUserId?: string | null; name?: string; displayName?: string };
type SellerPreferences = Pick<SellerCompanyBinding, "preferredRequisiteId" | "preferredBankAccountId">;
const addressTypes = new Set(["LEGAL", "REGISTERED", "BILLING", "SHIPPING", "MAILING", "OTHER"]);
const documentAddressTypes = ["BILLING", "LEGAL", "REGISTERED"] as const;
const bankContext = (code?: string | null) => code?.trim().toUpperCase() || null;
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

export class RequisiteService {
  readonly support: CommercialSupport;
  constructor(
    private readonly store: InMemoryStore,
    private readonly access: Access,
  ) {
    this.support = new CommercialSupport(store, access);
  }

  createPreset(actor: ActorContext, input: Partial<RequisitePreset>) {
    this.support.require(actor, "requisite_preset.manage");
    const fields = structuredClone(input.fields ?? []);
    this.validatePresetDefinition(fields);
    const preset: RequisitePreset = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      countryCode: countryCode(input.countryCode),
      entityTypeCode: this.support
        .text(input.entityTypeCode, "entityTypeCode", 40)
        .toUpperCase(),
      name: this.support.text(input.name, "name"),
      active: true,
      version: 1,
      fields,
    };
    this.store.state.requisitePresets.push(preset);
    this.support.audit(
      actor,
      "REQUISITE_PRESET.CREATED",
      "RequisitePreset",
      preset.id,
      null,
      preset,
    );
    return preset;
  }
  listPresets(actor: ActorContext) {
    this.support.require(actor, "requisite.read");
    this.seedPresets();
    return this.store.state.requisitePresets.filter(
      (x) =>
        x.active &&
        (x.workspaceId === null || x.workspaceId === actor.workspaceId),
    );
  }
  getPreset(actor: ActorContext, id: string) {
    this.support.require(actor, "requisite.read");
    return this.preset(actor.workspaceId, id, true);
  }
  bankAndAddressRules(actor: ActorContext) {
    this.support.require(actor, "requisite.read");
    return { countries: countryCodes, currencies: currencyCodes, ibanLengths, postalRules };
  }
  updatePreset(
    actor: ActorContext,
    id: string,
    input: Partial<Pick<RequisitePreset, "name" | "active" | "fields">>,
  ) {
    this.support.require(actor, "requisite_preset.manage");
    const preset = this.store.state.requisitePresets.find(
      (x) => x.id === id && x.workspaceId === actor.workspaceId,
    );
    if (!preset)
      throw new AppError(
        "REQUISITE_PRESET_NOT_FOUND",
        "Workspace preset was not found.",
        404,
      );
    const name = input.name === undefined ? preset.name : this.support.text(input.name, "name");
    const active = this.boolean(input.active, "active") ?? preset.active;
    if (input.fields !== undefined) {
      this.validatePresetDefinition(input.fields);
      for (const row of this.store.state.requisites.filter(item => item.workspaceId === actor.workspaceId && item.presetId === id)) {
        try {
          validateValues({ ...preset, fields: input.fields }, row.values);
        } catch (error) {
          if (!isAppError(error) || error.code !== "REQUISITE_INVALID") throw error;
          throw conflict("REQUISITE_PRESET_MIGRATION_REQUIRED", "Existing requisites require a backfill for this schema change.", error.details);
        }
      }
      preset.fields = structuredClone(input.fields);
    }
    preset.name = name;
    preset.active = active;
    preset.version++;
    this.support.audit(
      actor,
      "REQUISITE_PRESET.UPDATED",
      "RequisitePreset",
      preset.id,
      null,
      { version: preset.version, active: preset.active },
    );
    return preset;
  }

  create(
    actor: ActorContext,
    ownerType: "CONTACT" | "COMPANY",
    ownerId: string,
    input: {
      presetId: string;
      name: string;
      values?: Record<string, unknown>;
      isDefault?: boolean;
      countryCode?: string;
      entityTypeCode?: string;
    },
  ) {
    const owner = this.owner(actor.workspaceId, ownerType, ownerId);
    if (!owner)
      throw new AppError(
        "CROSS_WORKSPACE_REFERENCE",
        "Owner was not found in this workspace.",
        404,
      );
    this.support.requireRecord(
      actor,
      "requisite.create",
      owner.responsibleUserId,
    );
    const preset = this.preset(actor.workspaceId, input.presetId);
    this.assertPresetSelection(preset, input);
    const values = validateValues(preset, input.values === undefined ? {} : input.values);
    const name = this.support.text(input.name, "name");
    const requestedDefault = this.boolean(input.isDefault, "isDefault");
    const existing = this.defaultRequisite(actor.workspaceId, ownerType, ownerId);
    if (requestedDefault && existing) this.support.requireRecord(actor, "requisite.set_default", owner.responsibleUserId);
    const now = new Date();
    const makeDefault =
      requestedDefault === true || !existing;
    if (makeDefault)
      this.clearRequisiteDefaults(actor.workspaceId, ownerType, ownerId);
    const row: Requisite = {
      id: this.store.id(),
      workspaceId: actor.workspaceId,
      ownerType,
      ownerId,
      presetId: preset.id,
      name,
      countryCode: preset.countryCode,
      entityTypeCode: preset.entityTypeCode,
      values,
      isDefault: makeDefault,
      active: true,
      referenced: false,
      createdAt: now,
      updatedAt: now,
      version: 1,
      presetVersion: preset.version,
    };
    this.store.state.requisites.push(row);
    this.support.audit(actor, "REQUISITE.CREATED", "Requisite", row.id, null, {
      ...row,
      values,
    });
    this.support.event(actor, "REQUISITE_CREATED", "REQUISITE", row.id, {
      ownerType,
      ownerId,
    });
    if (makeDefault) this.auditDefault(actor, row);
    return row;
  }

  list(actor: ActorContext) {
    this.support.require(actor, "requisite.read");
    return this.store.state.requisites.filter(
      (r) =>
        r.workspaceId === actor.workspaceId &&
        this.support.canReadRecord(
          actor,
          "requisite.read",
          this.ownerResponsible(r),
        ),
    ).map(row => this.requisiteView(row));
  }
  get(actor: ActorContext, id: string) {
    const r = this.find(actor.workspaceId, id);
    if (!r)
      throw new AppError(
        "REQUISITE_NOT_FOUND",
        "Requisite was not found.",
        404,
      );
    this.support.requireRecord(
      actor,
      "requisite.read",
      this.ownerResponsible(r),
    );
    return this.requisiteView(r);
  }
  update(
    actor: ActorContext,
    id: string,
    input: { name?: string; values?: Record<string, unknown>; presetId?: string; countryCode?: string; entityTypeCode?: string; isDefault?: boolean },
  ) {
    const r = this.getInternal(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "requisite.update",
      this.ownerResponsible(r),
    );
    this.requireActive(r);
    const before = structuredClone(r);
    const name = input.name === undefined ? r.name : this.support.text(input.name, "name");
    const nextPreset = input.presetId === undefined || input.presetId === r.presetId
      ? this.preset(actor.workspaceId, r.presetId, true) : this.preset(actor.workspaceId, input.presetId);
    this.assertPresetSelection(nextPreset, input);
    const schemaChanged = nextPreset.id !== r.presetId;
    const values = input.values !== undefined || schemaChanged ? validateValues(nextPreset, input.values === undefined ? {} : input.values) : r.values;
    const requestedDefault = this.boolean(input.isDefault, "isDefault");
    if (requestedDefault !== undefined && requestedDefault !== r.isDefault) {
      this.support.requireRecord(actor, "requisite.set_default", this.ownerResponsible(r));
      if (!requestedDefault && !this.ownerRequisites(r.workspaceId, r.ownerType, r.ownerId).some(item => item.id !== r.id)) {
        throw conflict("REQUISITE_DEFAULT_REQUIRED", "Add another active requisite before clearing this default.");
      }
    }
    Object.assign(r, { name, values, presetId: nextPreset.id, presetVersion: nextPreset.version, countryCode: nextPreset.countryCode, entityTypeCode: nextPreset.entityTypeCode });
    r.version++;
    r.updatedAt = new Date();
    this.support.audit(actor, "REQUISITE.UPDATED", "Requisite", id, before, r);
    this.support.event(actor, "REQUISITE_UPDATED", "REQUISITE", id, {
      version: r.version,
    });
    if (requestedDefault && !r.isDefault) this.makeDefault(actor, r);
    if (requestedDefault === false && r.isDefault) {
      r.isDefault = false;
      this.promoteRequisite(actor, r);
    }
    return this.requisiteView(r);
  }
  setDefault(actor: ActorContext, id: string) {
    const r = this.getInternal(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "requisite.set_default",
      this.ownerResponsible(r),
    );
    this.requireActive(r);
    this.makeDefault(actor, r);
    return r;
  }
  archive(actor: ActorContext, id: string) {
    const r = this.getInternal(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "requisite.archive",
      this.ownerResponsible(r),
    );
    if (!r.active) return r;
    const wasDefault = r.isDefault;
    r.active = false;
    r.isDefault = false;
    r.updatedAt = new Date();
    r.version++;
    this.support.audit(actor, "REQUISITE.ARCHIVED", "Requisite", id, null, {
      active: false,
      referenced: r.referenced,
    });
    this.support.event(actor, "REQUISITE_ARCHIVED", "REQUISITE", id);
    if (wasDefault) this.promoteRequisite(actor, r);
    return r;
  }
  restore(actor: ActorContext, id: string) {
    const r = this.getInternal(actor.workspaceId, id);
    this.support.requireRecord(
      actor,
      "requisite.restore",
      this.ownerResponsible(r),
    );
    if (r.active) return r;
    if (!this.owner(r.workspaceId, r.ownerType, r.ownerId)) throw conflict("REQUISITE_OWNER_INACTIVE", "Restore the owning CRM record first.");
    const preset = this.preset(r.workspaceId, r.presetId, true);
    validateValues(preset, r.values);
    if (!preset.active) throw conflict("REQUISITE_PRESET_INACTIVE", "Restore the preset before restoring this requisite.");
    r.active = true;
    r.updatedAt = new Date();
    r.version++;
    this.support.audit(actor, "REQUISITE.RESTORED", "Requisite", id, null, {
      active: true,
    });
    this.support.event(actor, "REQUISITE_RESTORED", "REQUISITE", id);
    if (!this.defaultRequisite(r.workspaceId, r.ownerType, r.ownerId)) this.makeDefault(actor, r);
    return r;
  }

  addAddress(actor: ActorContext, requisiteId: string, input: AddressInput & { isDefaultForType?: boolean }) {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireAddressWrite(actor, requisite);
    const details = this.normalizeAddress(input);
    const now = new Date();
    const makeDefault = this.boolean(input.isDefaultForType, "isDefaultForType") === true ||
      !this.addresses(requisite).some(row => row.type === details.type && row.active && row.isDefaultForType);
    const row: RequisiteAddress = {
      ...details, id: this.store.id(), workspaceId: actor.workspaceId, requisiteId,
      isDefaultForType: false, active: true, createdAt: now, updatedAt: now,
    };
    this.store.state.requisiteAddresses.push(row);
    this.support.audit(actor, "REQUISITE_ADDRESS.CREATED", "RequisiteAddress", row.id, null, row);
    if (makeDefault) this.makeAddressDefault(actor, requisite, row);
    return row;
  }

  setAddressDefault(actor: ActorContext, requisiteId: string, addressId: string) {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireAddressWrite(actor, requisite);
    const row = this.address(requisite, addressId);
    if (!row.active) throw conflict("REQUISITE_ADDRESS_INACTIVE", "An archived address cannot become the default.");
    this.makeAddressDefault(actor, requisite, row);
    return row;
  }

  listAddresses(actor: ActorContext, requisiteId: string) {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.support.requireRecord(actor, "requisite.read", this.ownerResponsible(requisite));
    return this.addresses(requisite);
  }

  /** Other modules bind an Address through its owning Requisite authority. */
  getAddress(actor: ActorContext, addressId: string) {
    const address = this.store.state.requisiteAddresses.find(row => row.id === addressId &&
      row.workspaceId === actor.workspaceId && row.active);
    if (!address) throw new AppError("CROSS_WORKSPACE_REFERENCE", "Address was not found.", 404);
    const requisite = this.get(actor, address.requisiteId);
    if (!requisite.active || !this.owner(actor.workspaceId, requisite.ownerType, requisite.ownerId)) {
      throw new AppError("CROSS_WORKSPACE_REFERENCE", "Address was not found.", 404);
    }
    return address;
  }

  updateAddress(actor: ActorContext, requisiteId: string, addressId: string, input: Partial<AddressInput>) {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireAddressWrite(actor, requisite);
    const row = this.address(requisite, addressId);
    if (!row.active) throw conflict("REQUISITE_ADDRESS_INACTIVE", "This address is archived.");
    const before = structuredClone(row);
    const details = this.normalizeAddress({ ...row, ...input });
    const moved = details.type !== row.type;
    Object.assign(row, details, { updatedAt: new Date(), isDefaultForType: row.isDefaultForType && !moved });
    this.support.audit(actor, "REQUISITE_ADDRESS.UPDATED", "RequisiteAddress", row.id, before, row);
    if (moved) {
      if (before.isDefaultForType) this.promoteAddress(actor, requisite, before.type);
      this.promoteAddress(actor, requisite, row.type);
    }
    return row;
  }

  archiveAddress(actor: ActorContext, requisiteId: string, addressId: string) {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireAddressWrite(actor, requisite);
    const row = this.address(requisite, addressId);
    if (!row.active) return row;
    const wasDefault = row.isDefaultForType;
    Object.assign(row, { active: false, isDefaultForType: false, updatedAt: new Date() });
    this.support.audit(actor, "REQUISITE_ADDRESS.ARCHIVED", "RequisiteAddress", row.id, null, { active: false });
    if (wasDefault) this.promoteAddress(actor, requisite, row.type);
    return row;
  }

  private normalizeAddress(input: AddressInput): AddressInput {
    if (!addressTypes.has(input.type)) invalidField("REQUISITE_ADDRESS_INVALID", "type", "Choose an address type.");
    const country = countryCode(input.countryCode);
    return {
      type: input.type, countryCode: country,
      line1: this.requiredText(input.line1, "line1", "Address line 1"),
      line2: this.optionalText(input.line2, "line2"),
      city: this.optionalText(input.city, "city"),
      region: this.optionalText(input.region, "region"),
      postalCode: postalCode(this.optionalText(input.postalCode, "postalCode"), country),
    };
  }

  private requireAddressWrite(actor: ActorContext, requisite: Requisite) {
    this.support.requireRecord(actor, "requisite.update", this.ownerResponsible(requisite));
    this.requireActive(requisite);
  }

  private addresses(requisite: Requisite) {
    return this.store.state.requisiteAddresses.filter(row => row.workspaceId === requisite.workspaceId && row.requisiteId === requisite.id);
  }

  private address(requisite: Requisite, addressId: string) {
    const row = this.addresses(requisite).find(item => item.id === addressId);
    if (!row) throw new AppError("CROSS_WORKSPACE_REFERENCE", "Address was not found for this requisite.", 404);
    return row;
  }

  private makeAddressDefault(actor: ActorContext, requisite: Requisite, row: RequisiteAddress) {
    if (row.isDefaultForType) return;
    for (const item of this.addresses(requisite)) {
      if (item.type === row.type) item.isDefaultForType = item.id === row.id;
    }
    row.updatedAt = new Date();
    this.support.audit(actor, "REQUISITE_ADDRESS.DEFAULT_CHANGED", "RequisiteAddress", row.id, null, { type: row.type, isDefaultForType: true });
  }

  private promoteAddress(actor: ActorContext, requisite: Requisite, type: RequisiteAddress["type"]) {
    const active = this.addresses(requisite).filter(row => row.active && row.type === type);
    if (active.some(row => row.isDefaultForType)) return;
    const next = active.sort(byId)[0];
    if (next) this.makeAddressDefault(actor, requisite, next);
  }

  addBank(actor: ActorContext, requisiteId: string, input: Omit<BankInput, "routingData"> & { routingData?: BankInput["routingData"]; isDefault?: boolean }): BankAccountView {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "create");
    this.requireActive(requisite);
    const data = this.normalizeBank({ ...input, routingData: input.routingData ?? {} });
    const requestedDefault = this.boolean(input.isDefault, "isDefault");
    const existing = this.defaultBank(requisite, data.currencyCode);
    if (requestedDefault && existing) this.requireBank(actor, requisite, "set_default");
    const now = new Date();
    const row: BankAccount = {
      ...data, id: this.store.id(), workspaceId: actor.workspaceId, requisiteId,
      isDefault: false, active: true, createdAt: now, updatedAt: now,
    };
    this.store.state.bankAccounts.push(row);
    this.support.audit(actor, "BANK_DATA.CREATED", "BankAccount", row.id, null, this.auditBank(row));
    if (requestedDefault || !existing) this.makeBankDefault(actor, requisite, row);
    return this.canViewBank(actor, requisite) ? structuredClone(row) : this.maskBank(row, false);
  }

  listBanks(actor: ActorContext, requisiteId: string, masked: true): MaskedBankAccount[];
  listBanks(actor: ActorContext, requisiteId: string, masked?: false): BankAccount[];
  listBanks(actor: ActorContext, requisiteId: string, masked: boolean): BankAccountView[];
  listBanks(actor: ActorContext, requisiteId: string, masked = false): BankAccountView[] {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    if (masked) this.support.requireRecord(actor, "requisite.read", this.ownerResponsible(requisite));
    else this.requireBank(actor, requisite, "view");
    const rows = this.banks(requisite);
    const canReveal = !masked || this.canViewBank(actor, requisite);
    if (!masked) this.support.audit(actor, "BANK_DATA.VIEWED", "Requisite", requisiteId, null, null, { count: rows.length });
    return masked ? [...rows].sort(byId).map((row, index): MaskedBankAccount => this.maskBank(row, canReveal, index + 1)) : structuredClone(rows);
  }

  getBank(actor: ActorContext, requisiteId: string, bankId: string): BankAccount {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "view");
    const row = this.bank(actor.workspaceId, requisiteId, bankId);
    this.support.audit(actor, "BANK_DATA.VIEWED", "BankAccount", row.id);
    return structuredClone(row);
  }

  updateBank(actor: ActorContext, requisiteId: string, bankId: string, input: Partial<BankInput>): BankAccountView {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "update");
    this.requireActive(requisite);
    const row = this.bank(actor.workspaceId, requisiteId, bankId);
    if (!row.active) throw conflict("BANK_DATA_INACTIVE", "This bank account is archived.");
    const before = this.auditBank(row);
    const merged = { ...row, ...input };
    const details = this.normalizeBank(merged, row);
    const moved = bankContext(row.currencyCode) !== bankContext(details.currencyCode);
    Object.assign(row, details, { updatedAt: new Date(), isDefault: row.isDefault && !moved });
    this.support.audit(actor, "BANK_DATA.UPDATED", "BankAccount", row.id, before, this.auditBank(row));
    if (moved) {
      if (before.isDefault) this.promoteBank(actor, requisite, before.currencyCode);
      this.promoteBank(actor, requisite, row.currencyCode);
    }
    return this.canViewBank(actor, requisite) ? structuredClone(row) : this.maskBank(row, false);
  }

  setBankDefault(actor: ActorContext, requisiteId: string, bankId: string): BankAccountView {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "set_default");
    this.requireActive(requisite);
    const row = this.bank(actor.workspaceId, requisiteId, bankId);
    if (!row.active) throw conflict("BANK_DATA_REFERENCED", "An archived bank account cannot become the default.");
    this.makeBankDefault(actor, requisite, row);
    return this.canViewBank(actor, requisite) ? structuredClone(row) : this.maskBank(row, false);
  }

  archiveBank(actor: ActorContext, requisiteId: string, bankId: string): BankAccountView {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "archive");
    const row = this.bank(actor.workspaceId, requisiteId, bankId);
    if (row.active) {
      const wasDefault = row.isDefault;
      Object.assign(row, { active: false, isDefault: false, updatedAt: new Date() });
      this.support.audit(actor, "BANK_DATA.ARCHIVED", "BankAccount", row.id, null, { active: false });
      if (wasDefault) this.promoteBank(actor, requisite, row.currencyCode);
    }
    return this.canViewBank(actor, requisite) ? structuredClone(row) : this.maskBank(row, false);
  }

  restoreBank(actor: ActorContext, requisiteId: string, bankId: string): BankAccountView {
    const requisite = this.getInternal(actor.workspaceId, requisiteId);
    this.requireBank(actor, requisite, "restore");
    this.requireActive(requisite);
    const row = this.bank(actor.workspaceId, requisiteId, bankId);
    if (!row.active) {
      Object.assign(row, this.normalizeBank(row), { active: true, updatedAt: new Date() });
      this.support.audit(actor, "BANK_DATA.RESTORED", "BankAccount", row.id, null, { active: true });
      this.promoteBank(actor, requisite, row.currencyCode);
    }
    return this.canViewBank(actor, requisite) ? structuredClone(row) : this.maskBank(row, false);
  }

  private normalizeBank(input: BankInput, previous?: BankAccount): BankInput {
    const country = countryCode(input.countryCode);
    if (input.accountKind !== undefined && input.accountKind !== "IBAN" && input.accountKind !== "LOCAL") {
      invalidField("BANK_DATA_INVALID", "accountKind", "Choose IBAN or local account number.");
    }
    const bicText = this.optionalText(input.swiftBic, "swiftBic");
    const bic = bicText ? compact(bicText) : null;
    if (bic && !validBic(bic) && bic !== previous?.swiftBic) invalidField("BANK_DATA_INVALID", "swiftBic", "Enter an 8- or 11-character BIC with a valid country code.");
    if (!input.routingData || typeof input.routingData !== "object" || Array.isArray(input.routingData) ||
      Object.entries(input.routingData).some(([key, value]) => !key.trim() || typeof value !== "string" || value.length > 128)) {
      invalidField("BANK_DATA_INVALID", "routingData", "Enter valid routing identifiers.");
    }
    const identifier = previous && input.accountNumber === previous.accountNumber && input.accountKind === previous.accountKind && country === previous.countryCode
      ? { accountNumber: previous.accountNumber, accountKind: previous.accountKind }
      : bankIdentifier(input.accountNumber, country, input.accountKind);
    return {
      countryCode: country, currencyCode: input.currencyCode === previous?.currencyCode ? previous?.currencyCode ?? null : currencyCode(input.currencyCode), ...identifier,
      name: this.requiredText(input.name, "name", "Account label"), swiftBic: bic,
      bankName: this.optionalText(input.bankName, "bankName"),
      accountHolderName: this.optionalText(input.accountHolderName, "accountHolderName"),
      routingData: Object.fromEntries(Object.entries(input.routingData).map(([key, value]) => [key, value.trim()])),
    };
  }

  private banks(requisite: Requisite) {
    return this.store.state.bankAccounts.filter(row => row.workspaceId === requisite.workspaceId && row.requisiteId === requisite.id);
  }

  private requireBank(actor: ActorContext, requisite: Requisite, action: string) {
    try {
      this.support.requireRecord(actor, "bank_data." + action, this.ownerResponsible(requisite));
    } catch (error) {
      if (!isAppError(error) || error.status !== 403) throw error;
      throw new AppError("BANK_DATA_PERMISSION_DENIED", "You do not have permission for this bank account action.", 403);
    }
  }

  private canViewBank(actor: ActorContext, requisite: Requisite) {
    try {
      this.requireBank(actor, requisite, "view");
      return true;
    } catch (error) {
      if (!isAppError(error) || error.code !== "BANK_DATA_PERMISSION_DENIED") throw error;
      return false;
    }
  }

  private defaultBank(requisite: Requisite, currency?: string | null) {
    return this.banks(requisite).filter(row => row.active && row.isDefault && bankContext(row.currencyCode) === bankContext(currency)).sort(byId)[0];
  }

  private makeBankDefault(actor: ActorContext, requisite: Requisite, row: BankAccount) {
    if (row.isDefault) return;
    for (const item of this.banks(requisite)) {
      if (bankContext(item.currencyCode) === bankContext(row.currencyCode)) item.isDefault = item.id === row.id;
    }
    row.updatedAt = new Date();
    this.support.audit(actor, "BANK_DATA.DEFAULT_CHANGED", "BankAccount", row.id, null, { currencyCode: row.currencyCode, isDefault: true });
  }

  private promoteBank(actor: ActorContext, requisite: Requisite, currency?: string | null) {
    if (this.defaultBank(requisite, currency)) return;
    const next = this.banks(requisite).filter(row => row.active && bankContext(row.currencyCode) === bankContext(currency)).sort(byId)[0];
    if (next) this.makeBankDefault(actor, requisite, next);
  }

  listSellers(actor: ActorContext) {
    this.support.require(actor, "seller_company.read");
    const rows = this.store.state.sellerCompanyBindings
      .filter(row => row.workspaceId === actor.workspaceId && this.canReadSeller(actor, row))
      .sort((a, b) => Number(b.active) - Number(a.active) || Number(b.isWorkspaceDefault) - Number(a.isWorkspaceDefault) ||
        this.compareSellers(a, b));
    const unique = new Map<string, SellerCompanyBinding>();
    for (const row of rows) {
      const key = JSON.stringify([row.companyId, row.contextKey || null]);
      if (!unique.has(key)) unique.set(key, row);
    }
    return [...unique.values()].map(row => this.sellerView(row));
  }

  configureSeller(actor: ActorContext, input: SellerPreferences & {
    companyId: string; isWorkspaceDefault?: boolean; contextKey?: string | null; priority?: number;
  }) {
    const company = this.sellerOwner(actor.workspaceId, input.companyId);
    this.support.requireRecord(actor, "seller_company.manage", company.responsibleUserId);
    const contextKey = this.optionalText(input.contextKey, "contextKey");
    const isDefault = this.boolean(input.isWorkspaceDefault, "isWorkspaceDefault");
    if (contextKey && isDefault) invalidField("SELLER_COMPANY_INVALID", "isWorkspaceDefault", "A contextual seller cannot be the workspace default.");
    if (input.priority !== undefined && !Number.isSafeInteger(input.priority)) invalidField("SELLER_COMPANY_INVALID", "priority", "Priority must be an integer.");
    const existing = this.store.state.sellerCompanyBindings
      .filter(row => row.workspaceId === actor.workspaceId && row.companyId === input.companyId && (row.contextKey || null) === contextKey)
      .sort((a, b) => Number(b.active) - Number(a.active) || byId(a, b))[0];
    const preferences = this.sellerPreferences(actor.workspaceId, input.companyId, input, existing);
    const row: SellerCompanyBinding = existing ?? {
      id: this.store.id(), workspaceId: actor.workspaceId, companyId: input.companyId,
      active: false, contextKey, isWorkspaceDefault: false, priority: 0,
    };
    const before = existing ? structuredClone(row) : null;
    Object.assign(row, preferences, { active: true, priority: input.priority ?? row.priority });
    if (!existing) this.store.state.sellerCompanyBindings.push(row);
    const enabled = !before?.active;
    if (enabled) this.support.event(actor, "SELLER_COMPANY_ENABLED", "SELLER_COMPANY", row.id);
    this.support.audit(actor, enabled ? "SELLER_COMPANY.ENABLED" : "SELLER_COMPANY.UPDATED", "SellerCompanyBinding", row.id, before, row);
    if (!contextKey && (isDefault || !this.activeSellers(actor.workspaceId).some(item => item.isWorkspaceDefault && !item.contextKey))) {
      this.makeSellerDefault(actor, row);
    }
    return this.sellerView(row);
  }

  updateSeller(actor: ActorContext, id: string, input: SellerPreferences) {
    const row = this.manageSeller(actor, id);
    if (!row.active) throw conflict("SELLER_COMPANY_INACTIVE", "Enable the seller company first.");
    const before = structuredClone(row);
    Object.assign(row, this.sellerPreferences(actor.workspaceId, row.companyId, input, row));
    this.support.audit(actor, "SELLER_COMPANY.UPDATED", "SellerCompanyBinding", id, before, row);
    return this.sellerView(row);
  }

  setSellerDefault(actor: ActorContext, id: string) {
    const row = this.manageSeller(actor, id);
    if (!row.active || row.contextKey) throw conflict("SELLER_COMPANY_INACTIVE", "Choose an active, workspace-wide seller.");
    this.makeSellerDefault(actor, row);
    return this.sellerView(row);
  }

  deactivateSeller(actor: ActorContext, id: string) {
    const row = this.manageSeller(actor, id);
    if (!row.active) return this.sellerView(row);
    const wasDefault = row.isWorkspaceDefault;
    Object.assign(row, { active: false, isWorkspaceDefault: false });
    this.support.audit(actor, "SELLER_COMPANY.DISABLED", "SellerCompanyBinding", row.id, null, { active: false });
    this.support.event(actor, "SELLER_COMPANY_DISABLED", "SELLER_COMPANY", row.id);
    if (wasDefault) {
      const replacement = this.activeSellers(actor.workspaceId).filter(item => !item.contextKey)
        .map(item => ({ row: item, ready: this.sellerReadiness(item).missing.length === 0 }))
        .sort((a, b) => Number(b.ready) - Number(a.ready) || this.compareSellers(a.row, b.row))[0];
      if (replacement) this.makeSellerDefault(actor, replacement.row);
      else this.support.event(actor, "SELLER_COMPANY_DEFAULT_CHANGED", "SELLER_COMPANY", row.id, { isWorkspaceDefault: false });
    }
    return this.sellerView(row);
  }

  resolveSeller(workspaceId: string, contextKey?: string | null, explicitCompanyId?: string | null, actor?: ActorContext) {
    const all = this.activeSellers(workspaceId);
    const contextual = contextKey ? all.filter(row => row.contextKey === contextKey).sort(this.compareSellers) : [];
    const workspace = all.filter(row => !row.contextKey).sort(this.compareSellers);
    const found = explicitCompanyId
      ? contextual.find(row => row.companyId === explicitCompanyId) ?? workspace.find(row => row.companyId === explicitCompanyId)
        ?? all.filter(row => row.companyId === explicitCompanyId).sort(this.compareSellers)[0]
      : contextual[0] ?? workspace.find(row => row.isWorkspaceDefault);
    if (!found) throw conflict("SELLER_REQUIRED", explicitCompanyId ? "The selected seller company is unavailable." : "Configure a default seller company.");
    if (actor) this.support.requireRecord(actor, "seller_company.read", this.sellerOwner(workspaceId, found.companyId).responsibleUserId);
    return found;
  }

  selectSellerParty(actor: ActorContext, input: {
    ownerType: "CONTACT" | "COMPANY"; ownerId: string; requisiteId?: string; addressId?: string | null; bankAccountId?: string | null;
  }, contextKey?: string | null, currency?: string, bindingId?: string) {
    const candidates = this.activeSellers(actor.workspaceId).filter(row => row.companyId === input.ownerId).sort(this.compareSellers);
    const binding = bindingId ? candidates.find(row => row.id === bindingId) :
      candidates.find(row => row.contextKey && row.contextKey === contextKey) ?? candidates.find(row => !row.contextKey) ?? candidates[0];
    if (binding) this.support.requireRecord(actor, "seller_company.read", this.sellerOwner(actor.workspaceId, binding.companyId).responsibleUserId);
    const readiness = binding && this.sellerReadiness(binding, currency);
    if (!readiness || readiness.missing.length || !readiness.requisite || !readiness.address || !readiness.bank) {
      throw conflict("SELLER_NOT_READY", "Complete the seller company legal details before sending or issuing this document.", {
        companyId: input.ownerId, sellerId: binding?.id ?? null, missing: readiness?.missing ?? ["ACTIVE_SELLER"],
      });
    }
    const requisite = input.requisiteId && input.requisiteId !== readiness.requisite.id
      ? this.validateChain(actor.workspaceId, input.ownerId, input.requisiteId, input.bankAccountId)
      : readiness.requisite;
    const address = input.addressId ? this.address(requisite, input.addressId) : this.selectAddress(requisite, "SELLER");
    const bank = input.bankAccountId ? this.bank(actor.workspaceId, requisite.id, input.bankAccountId)
      : requisite.id === readiness.requisite.id ? readiness.bank : this.selectBank(requisite, currency);
    if (input.bankAccountId && bank?.id !== readiness.bank.id) this.requireBank(actor, requisite, "view");
    if (!address?.active || !["BILLING", "LEGAL"].includes(address.type) || !bank?.active) {
      throw conflict("SELLER_NOT_READY", "The selected seller legal details need an active legal or billing address and a bank account.", {
        companyId: input.ownerId, sellerId: binding?.id, missing: [
          ...(!address?.active || !["BILLING", "LEGAL"].includes(address.type) ? ["BILLING_OR_LEGAL_ADDRESS"] : []),
          ...(!bank?.active ? ["DEFAULT_BANK_ACCOUNT"] : []),
        ],
      });
    }
    return { ...input, requisiteId: requisite.id, addressId: address.id, bankAccountId: bank.id };
  }

  createSnapshot(actor: ActorContext, role: CommercialRole, input: {
    ownerType: "CONTACT" | "COMPANY"; ownerId: string; requisiteId: string;
    addressId?: string | null; bankAccountId?: string | null;
  }) {
    const requisite = this.getInternal(actor.workspaceId, input.requisiteId);
    this.support.requireRecord(actor, role === "SELLER" ? "seller_company.read" : "requisite.read", this.ownerResponsible(requisite));
    this.requireActive(requisite);
    if (requisite.ownerType !== input.ownerType || requisite.ownerId !== input.ownerId ||
        !this.owner(actor.workspaceId, requisite.ownerType, requisite.ownerId)) {
      throw new AppError("CROSS_WORKSPACE_REFERENCE", "Requisite ownership chain is invalid.", 404);
    }
    const preset = this.preset(actor.workspaceId, requisite.presetId, true);
    const values = validateValues(preset, requisite.values);
    const address = input.addressId ? this.address(requisite, input.addressId) : this.selectAddress(requisite, role);
    if (input.addressId && !address?.active) throw conflict("REQUISITE_ADDRESS_INACTIVE", "An archived address cannot be selected for a new document.");
    const bank = input.bankAccountId ? this.bank(actor.workspaceId, requisite.id, input.bankAccountId) : null;
    if (bank && !bank.active) throw conflict("BANK_DATA_REFERENCED", "An archived bank account cannot be selected for a new document.");
    if (bank && role === "BUYER") this.requireBank(actor, requisite, "view");
    const row: CommercialSnapshot = {
      id: this.store.id(), workspaceId: actor.workspaceId, role,
      sourceOwnerType: requisite.ownerType, sourceOwnerId: requisite.ownerId,
      sourceRequisiteId: requisite.id, sourceBankAccountId: bank?.id ?? null,
      sourceRequisiteVersion: requisite.version, sourcePresetId: preset.id, sourcePresetVersion: preset.version,
      countryCode: requisite.countryCode, entityTypeCode: requisite.entityTypeCode,
      legalName: this.legalName(requisite), legalValues: structuredClone(values),
      legalLabels: Object.fromEntries(preset.fields.map(field => [field.code, field.label])),
      address: address ? structuredClone(address) : null,
      bank: bank ? {
        name: bank.name, countryCode: bank.countryCode, currencyCode: bank.currencyCode,
        bankName: bank.bankName, accountHolderName: bank.accountHolderName,
        accountNumber: bank.accountNumber, accountKind: bank.accountKind, swiftBic: bank.swiftBic,
        routingData: structuredClone(bank.routingData),
      } : null,
      createdAt: new Date(), snapshotVersion: 1,
    };
    this.store.state.commercialSnapshots.push(row);
    requisite.referenced = true;
    this.support.event(actor, "COMMERCIAL_IDENTITY_SNAPSHOT_CREATED", "COMMERCIAL_SNAPSHOT", row.id, { role, sourceRequisiteId: requisite.id });
    return structuredClone(row);
  }

  snapshotForDocument(workspaceId: string, id?: string | null) {
    const row = this.store.state.commercialSnapshots.find(item => item.workspaceId === workspaceId && item.id === id);
    if (!row) return null;
    const live = this.find(workspaceId, row.sourceRequisiteId);
    const sameValues = live && Object.keys({ ...row.legalValues, ...live.values }).every(key =>
      JSON.stringify(row.legalValues[key]) === JSON.stringify(live.values[key]));
    const bank = row.bank;
    const address = row.address;
    const sourceAddressId = typeof address?.id === "string" ? address.id : null;
    const liveAddress = sourceAddressId
      ? this.store.state.requisiteAddresses.find(item => item.workspaceId === workspaceId && item.id === sourceAddressId)
      : null;
    const addressChanged = Boolean(sourceAddressId && (!liveAddress || !liveAddress.active ||
      (["type", "countryCode", "region", "city", "postalCode", "line1", "line2"] as const).some(
        key => (liveAddress[key] ?? null) !== (address?.[key] ?? null),
      )));
    const liveBank = row.sourceBankAccountId
      ? this.store.state.bankAccounts.find(item => item.workspaceId === workspaceId && item.id === row.sourceBankAccountId)
      : null;
    const bankChanged = Boolean(row.sourceBankAccountId && (!liveBank || !liveBank.active ||
      (["name", "countryCode", "currencyCode", "bankName", "accountHolderName", "accountNumber", "accountKind", "swiftBic"] as const).some(
        key => (liveBank[key] ?? null) !== (bank?.[key] ?? null),
      ) ||
      JSON.stringify(liveBank.routingData) !== JSON.stringify(bank?.routingData ?? {})));
    return structuredClone({
      legalName: row.legalName, legalValues: row.legalValues, legalLabels: row.legalLabels,
      taxId: row.legalValues.vatNumber ?? row.legalValues.taxId ?? null,
      countryCode: row.countryCode, sourceRequisiteId: row.sourceRequisiteId, createdAt: row.createdAt,
      address: address ? {
        line1: address.line1, line2: address.line2, city: address.city, region: address.region,
        postalCode: address.postalCode, countryCode: address.countryCode,
      } : null,
      bank: bank ? {
        bankName: bank.bankName, accountHolderName: bank.accountHolderName, accountNumber: bank.accountNumber,
        accountKind: bank.accountKind, swiftBic: bank.swiftBic, currencyCode: bank.currencyCode, routingData: bank.routingData,
      } : null,
      liveRequisiteChanged: !live || !live.active || !sameValues || this.legalName(live) !== row.legalName ||
        live.countryCode !== row.countryCode || live.entityTypeCode !== row.entityTypeCode ||
        (row.sourceRequisiteVersion !== undefined && live.version !== row.sourceRequisiteVersion) ||
        addressChanged || bankChanged,
    });
  }

  private sellerReadiness(row: SellerCompanyBinding, currency?: string) {
    const missing: string[] = [];
    if (!row.active || !this.owner(row.workspaceId, "COMPANY", row.companyId)) missing.push("ACTIVE_SELLER");
    const defaultRequisite = this.defaultRequisite(row.workspaceId, "COMPANY", row.companyId);
    if (!this.validLegalRequisite(defaultRequisite)) missing.push("DEFAULT_LEGAL_REQUISITE");
    const requisite = row.preferredRequisiteId
      ? this.ownerRequisites(row.workspaceId, "COMPANY", row.companyId).find(item => item.id === row.preferredRequisiteId)
      : defaultRequisite;
    if (row.preferredRequisiteId && !this.validLegalRequisite(requisite)) missing.push("PREFERRED_REQUISITE");
    const address = requisite && this.selectAddress(requisite, "SELLER");
    if (!address) missing.push("BILLING_OR_LEGAL_ADDRESS");
    const fallbackBank = requisite && this.selectBank(requisite, currency);
    if (!fallbackBank) missing.push("DEFAULT_BANK_ACCOUNT");
    const preferred = row.preferredBankAccountId && requisite
      ? this.banks(requisite).find(item => item.id === row.preferredBankAccountId && item.active)
      : undefined;
    if (row.preferredBankAccountId && !preferred) missing.push("PREFERRED_BANK_ACCOUNT");
    return { missing, requisite, address, bank: preferred ?? fallbackBank };
  }

  private validLegalRequisite(row?: Requisite) {
    if (!row || row.entityTypeCode === "INDIVIDUAL") return false;
    try {
      const preset = this.preset(row.workspaceId, row.presetId, true);
      validateValues(preset, row.values);
      return true;
    } catch (error) {
      if (!isAppError(error) || error.status >= 500) throw error;
      return false;
    }
  }

  private selectAddress(requisite: Requisite, role: CommercialRole) {
    const addresses = this.addresses(requisite).filter(row => row.active);
    const order = role === "SELLER" ? documentAddressTypes.slice(0, 2) : documentAddressTypes;
    for (const type of order) {
      const matching = addresses.filter(row => row.type === type).sort((a, b) => Number(b.isDefaultForType) - Number(a.isDefaultForType) || byId(a, b));
      if (matching[0]) return matching[0];
    }
  }

  private selectBank(requisite: Requisite, currency?: string) {
    return (currency ? this.defaultBank(requisite, currency) : undefined) ?? this.defaultBank(requisite) ??
      this.banks(requisite).filter(row => row.active && row.isDefault).sort(byId)[0];
  }

  private sellerView(row: SellerCompanyBinding) {
    const company = this.owner(row.workspaceId, "COMPANY", row.companyId);
    const { requisite, missing } = this.sellerReadiness(row);
    const defaultRequisite = this.defaultRequisite(row.workspaceId, "COMPANY", row.companyId);
    const legal = requisite ?? defaultRequisite;
    return {
      ...row, companyName: company?.name ?? null, legalName: legal ? this.legalName(legal) : null,
      countryCode: legal?.countryCode ?? null, registrationNumber: legal?.values.registrationNumber ?? null,
      taxNumber: legal?.values.vatNumber ?? legal?.values.taxId ?? null,
      requisiteId: legal?.id ?? null, defaultRequisiteId: defaultRequisite?.id ?? null,
      ready: missing.length === 0, missing,
    };
  }

  private activeSellers(workspaceId: string) {
    return this.store.state.sellerCompanyBindings.filter(row => row.workspaceId === workspaceId && row.active &&
      this.owner(workspaceId, "COMPANY", row.companyId));
  }

  private canReadSeller(actor: ActorContext, row: SellerCompanyBinding) {
    const company = this.owner(actor.workspaceId, "COMPANY", row.companyId);
    return Boolean(company && this.support.canReadRecord(actor, "seller_company.read", company.responsibleUserId));
  }

  private sellerOwner(workspaceId: string, id: string) {
    const company = this.owner(workspaceId, "COMPANY", id);
    if (!company) throw new AppError("CROSS_WORKSPACE_REFERENCE", "Seller company was not found.", 404);
    return company;
  }

  private manageSeller(actor: ActorContext, id: string) {
    this.support.require(actor, "seller_company.manage");
    const row = this.store.state.sellerCompanyBindings.find(item => item.workspaceId === actor.workspaceId && item.id === id);
    if (!row) throw new AppError("SELLER_COMPANY_NOT_FOUND", "Seller configuration was not found.", 404);
    this.support.requireRecord(actor, "seller_company.manage", this.sellerOwner(actor.workspaceId, row.companyId).responsibleUserId);
    return row;
  }

  private sellerPreferences(workspaceId: string, companyId: string, input: SellerPreferences, existing?: SellerPreferences) {
    const preferredRequisiteId = input.preferredRequisiteId === undefined ? existing?.preferredRequisiteId ?? null : input.preferredRequisiteId;
    const preferredBankAccountId = input.preferredBankAccountId === undefined
      ? (preferredRequisiteId === existing?.preferredRequisiteId ? existing?.preferredBankAccountId ?? null : null)
      : input.preferredBankAccountId;
    const effective = preferredRequisiteId ?? this.defaultRequisite(workspaceId, "COMPANY", companyId)?.id;
    if (preferredBankAccountId && !effective) invalidField("SELLER_COMPANY_INVALID", "preferredBankAccountId", "Select a seller requisite before selecting a bank account.");
    if (effective && (preferredRequisiteId || preferredBankAccountId)) this.validateChain(workspaceId, companyId, effective, preferredBankAccountId);
    return { preferredRequisiteId, preferredBankAccountId };
  }

  private makeSellerDefault(actor: ActorContext, row: SellerCompanyBinding) {
    if (row.isWorkspaceDefault) return;
    for (const item of this.store.state.sellerCompanyBindings) {
      if (item.workspaceId === row.workspaceId && !item.contextKey) item.isWorkspaceDefault = item.id === row.id;
    }
    this.support.audit(actor, "SELLER_COMPANY.DEFAULT_CHANGED", "SellerCompanyBinding", row.id, null, { isWorkspaceDefault: true });
    this.support.event(actor, "SELLER_COMPANY_DEFAULT_CHANGED", "SELLER_COMPANY", row.id);
  }

  private compareSellers(a: SellerCompanyBinding, b: SellerCompanyBinding) {
    return b.priority - a.priority || byId(a, b);
  }

  private seedPresets() {
    const existing = new Set(this.store.state.requisitePresets.map(row => row.id));
    for (const preset of systemRequisitePresets) {
      if (!existing.has(preset.id)) this.store.state.requisitePresets.push(structuredClone(preset));
    }
  }

  private preset(workspaceId: string, id: string, includeInactive = false) {
    this.seedPresets();
    const row = this.store.state.requisitePresets.find(item => item.id === id && (includeInactive || item.active) &&
      (item.workspaceId === null || item.workspaceId === workspaceId));
    if (!row) throw new AppError("CROSS_WORKSPACE_REFERENCE", "Preset was not found.", 404);
    return row;
  }

  private assertPresetSelection(preset: RequisitePreset, input: { countryCode?: string; entityTypeCode?: string }) {
    if (input.countryCode !== undefined && countryCode(input.countryCode) !== preset.countryCode) {
      invalidField("REQUISITE_INVALID", "presetId", "The preset must match the selected country.");
    }
    if (input.entityTypeCode !== undefined && input.entityTypeCode !== preset.entityTypeCode) {
      invalidField("REQUISITE_INVALID", "presetId", "The preset must match the selected entity type.");
    }
  }

  private validatePresetDefinition(fields: RequisitePreset["fields"]) {
    if (!Array.isArray(fields)) invalidField("REQUISITE_PRESET_INVALID", "fields", "Enter the preset fields.");
    const codes = new Set<string>();
    for (const field of fields) {
      if (!field || typeof field.code !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field.code) ||
          Object.hasOwn(Object.prototype, field.code) || codes.has(field.code) ||
          typeof field.label !== "string" || !field.label.trim() ||
          !["TEXT", "INTEGER", "DECIMAL", "BOOLEAN", "DATE", "EMAIL"].includes(String(field.type).toUpperCase()) ||
          typeof field.required !== "boolean" || (field.multiple !== undefined && typeof field.multiple !== "boolean")) {
        invalidField("REQUISITE_PRESET_INVALID", "fields", "Preset field definition is invalid.");
      }
      codes.add(field.code);
      const rule = field.validation;
      if (!rule) continue;
      try {
        if (rule.pattern !== undefined) {
          if (typeof rule.pattern !== "string" || rule.pattern.length > 240) throw new TypeError();
          new RegExp(rule.pattern, "u");
        }
        if (rule.normalize && !["COMPACT", "UPPERCASE"].includes(rule.normalize)) throw new TypeError();
        if (rule.checksum && rule.checksum !== "LUHN") throw new TypeError();
      } catch {
        invalidField("REQUISITE_PRESET_INVALID", field.code, "The field validation rule is invalid.");
      }
    }
  }

  private find(workspaceId: string, id: string) {
    return this.store.state.requisites.find(
      (x) => x.id === id && x.workspaceId === workspaceId,
    );
  }
  private getInternal(workspaceId: string, id: string) {
    const r = this.find(workspaceId, id);
    if (!r)
      throw new AppError(
        "REQUISITE_NOT_FOUND",
        "Requisite was not found.",
        404,
      );
    return r;
  }
  private owner(workspaceId: string, ownerType: string, ownerId: string) {
    if (ownerType !== "COMPANY" && ownerType !== "CONTACT") return undefined;
    return this.access.crmRecord(workspaceId, ownerType, ownerId) as Owner | undefined;
  }

  private requisiteView(row: Requisite) {
    const owner = this.owner(row.workspaceId, row.ownerType, row.ownerId);
    return { ...row, ownerName: owner?.name ?? owner?.displayName ?? null, legalName: this.legalName(row) };
  }

  private legalName(row: Requisite) {
    const values = row.values;
    const personalName = [values.firstName, values.middleName, values.lastName].filter(value => typeof value === "string" && value.trim()).join(" ");
    return String(values.legalName ?? values.fullName ?? (personalName || row.name));
  }

  private requireActive(row: Requisite) {
    if (!row.active) throw conflict("REQUISITE_INACTIVE", "This requisite is archived.");
    if (!this.owner(row.workspaceId, row.ownerType, row.ownerId)) throw conflict("REQUISITE_OWNER_INACTIVE", "The owning CRM record is inactive.");
  }

  private ownerRequisites(workspaceId: string, ownerType: string, ownerId: string) {
    return this.store.state.requisites.filter(row => row.workspaceId === workspaceId && row.ownerType === ownerType && row.ownerId === ownerId && row.active);
  }

  private defaultRequisite(workspaceId: string, ownerType: string, ownerId: string) {
    return this.ownerRequisites(workspaceId, ownerType, ownerId).filter(row => row.isDefault).sort(byId)[0];
  }

  private clearRequisiteDefaults(workspaceId: string, ownerType: string, ownerId: string) {
    for (const row of this.ownerRequisites(workspaceId, ownerType, ownerId)) row.isDefault = false;
  }

  private makeDefault(actor: ActorContext, row: Requisite) {
    if (row.isDefault) return;
    this.clearRequisiteDefaults(row.workspaceId, row.ownerType, row.ownerId);
    row.isDefault = true;
    this.auditDefault(actor, row);
  }

  private auditDefault(actor: ActorContext, row: Requisite) {
    this.support.audit(actor, "REQUISITE.DEFAULT_CHANGED", "Requisite", row.id, null, { isDefault: true });
    this.support.event(actor, "REQUISITE_DEFAULT_CHANGED", "REQUISITE", row.id);
  }

  private promoteRequisite(actor: ActorContext, removed: Requisite) {
    const next = this.ownerRequisites(removed.workspaceId, removed.ownerType, removed.ownerId)
      .filter(row => row.id !== removed.id).sort(byId)[0];
    if (next) this.makeDefault(actor, next);
  }

  private boolean(value: unknown, field: string) {
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") invalidField("VALIDATION_ERROR", field, "Choose true or false.");
    return value;
  }

  private optionalText(value: unknown, field: string) {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || value.trim().length > 300) invalidField("VALIDATION_ERROR", field, "Enter up to 300 characters.");
    return value.trim() || null;
  }

  private requiredText(value: unknown, field: string, label: string) {
    return this.optionalText(value, field) ?? invalidField("VALIDATION_ERROR", field, label + " is required.");
  }

  private bank(workspaceId: string, requisiteId: string, bankId: string) {
    const b = this.store.state.bankAccounts.find(
      (x) =>
        x.id === bankId &&
        x.workspaceId === workspaceId &&
        x.requisiteId === requisiteId,
    );
    if (!b)
      throw new AppError(
        "BANK_DATA_NOT_FOUND",
        "Bank account was not found for requisite.",
        404,
      );
    return b;
  }
  private validateChain(workspaceId: string, companyId: string, requisiteId: string, bankId?: string | null) {
    const row = this.getInternal(workspaceId, requisiteId);
    if (row.ownerType !== "COMPANY" || row.ownerId !== companyId) {
      throw new AppError("CROSS_WORKSPACE_REFERENCE", "Seller requisite ownership chain is invalid.", 404);
    }
    this.requireActive(row);
    if (row.entityTypeCode === "INDIVIDUAL") throw conflict("SELLER_COMPANY_INVALID", "Select a legal-entity requisite for the seller.");
    if (bankId && !this.bank(workspaceId, requisiteId, bankId).active) throw conflict("BANK_DATA_INACTIVE", "Select an active bank account.");
    return row;
  }

  private ownerResponsible(row: Requisite) {
    return this.owner(row.workspaceId, row.ownerType, row.ownerId)?.responsibleUserId;
  }

  private accountMask(value: string) {
    return value.length <= 4 ? "****" : "****" + value.slice(-4);
  }

  private auditBank(row: BankAccount) {
    return { countryCode: row.countryCode, currencyCode: row.currencyCode, accountKind: row.accountKind, isDefault: row.isDefault, active: row.active };
  }

  private maskBank(row: BankAccount, canReveal: boolean, index?: number): MaskedBankAccount {
    if (!canReveal) return {
      id: row.id, requisiteId: row.requisiteId, active: row.active, isDefault: row.isDefault,
      name: index ? `Bank account ${index}` : "Bank account", accountNumber: "****", countryCode: null,
      bankName: null, currencyCode: null, accountHolderName: null, swiftBic: null,
      createdAt: row.createdAt, updatedAt: row.updatedAt, routingData: {}, canReveal,
    };
    return {
      ...row, accountNumber: this.accountMask(row.accountNumber),
      routingData: {}, canReveal,
    };
  }
}
