import { Prisma } from '@prisma/client';
import { appContext } from './app-context';
import { badRequest, conflict, forbidden, notFound } from './errors';
import { prisma } from './prisma-client';
import type { User } from './domain';
import { WorkspaceService } from './workspace-service';

/**
 * Workspace-wide recycle bin. Every table that soft-deletes with `isDeleted` and belongs to a workspace is listed here,
 * read straight from the schema so new soft-deletable tables appear without extra wiring. Records with an owning
 * service (CRM records, activities, roles, members) are restored and purged through that service so its clean-up and
 * audit rules still apply; everything else is flipped back or deleted directly, with an audit entry either way.
 */

type Field = { name: string; kind: string; type: string };
type Model = { name: string; fields: readonly Field[] };
type Delegate = {
  findMany: (args: unknown) => Promise<Record<string, unknown>[]>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
  deleteMany: (args: unknown) => Promise<{ count: number }>;
};

// Tables that are internal plumbing or join rows: not things a person deleted and would look for.
const HIDDEN = new Set(['PartnerWorkspaceRelation', 'DepartmentMember', 'TaskRecurrenceRule', 'CalendarRecurrenceRule', 'RolePermission']);

const LABELS: Record<string, string> = {
  CrmLead: 'Lead', CrmDeal: 'Deal', CrmContact: 'Contact', CrmCompany: 'Company', CrmActivity: 'Activity',
  CrmTimelineComment: 'Timeline comment', WorkspaceTeam: 'Team', WorkspaceInvitation: 'Invitation',
  WorkspaceMembership: 'User', CalendarBookingPage: 'Booking page',
};

const CRM_TYPES: Record<string, 'LEAD' | 'DEAL' | 'CONTACT' | 'COMPANY'> = { CrmLead: 'LEAD', CrmDeal: 'DEAL', CrmContact: 'CONTACT', CrmCompany: 'COMPANY' };
const TITLE_FIELDS = ['displayName', 'name', 'title', 'subject', 'email', 'code', 'body', 'text'];

const labelOf = (model: string) => LABELS[model] ?? model.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/ ([A-Z])/g, (_, c: string) => ' ' + c.toLowerCase());

let cached: Model[] | null = null;
function binModels(): Model[] {
  if (cached) return cached;
  const models = (Prisma.dmmf.datamodel.models as unknown as Model[]).filter((model) => {
    const names = new Set(model.fields.map((field) => field.name));
    return names.has('workspaceId') && names.has('isDeleted') && names.has('id') && !HIDDEN.has(model.name);
  });
  cached = models;
  return models;
}

function findModel(type: string) {
  const model = binModels().find((item) => item.name === type);
  if (!model) throw badRequest('RECYCLE_TYPE_INVALID', 'This kind of record has no recycle bin.');
  return model;
}

const delegate = (model: string) => (prisma as unknown as Record<string, Delegate>)[model[0].toLowerCase() + model.slice(1)];
const has = (model: Model, field: string) => model.fields.some((item) => item.name === field && item.kind === 'scalar');

function assertOwner(user: User, workspaceId: string) {
  const { role } = new WorkspaceService(appContext.store).assertMembership(user.id, workspaceId);
  if (!role.isOwnerRole) throw forbidden('Only the workspace owner can open the recycle bin.');
}

function titleOf(model: Model, row: Record<string, unknown>) {
  const person = [row.firstName, row.lastName].filter((part) => typeof part === 'string' && part.trim()).join(' ');
  for (const field of TITLE_FIELDS) {
    if (field === 'email' && person) return person;
    const value = row[field];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
  }
  return person || `${labelOf(model.name)} ${String(row.id).slice(0, 8)}`;
}

export type BinEntry = { id: string; type: string; typeLabel: string; title: string; subtitle?: string; deletedAt: string | null };

export async function listRecycleBin(user: User, workspaceId: string): Promise<{ types: { type: string; label: string; count: number }[]; items: BinEntry[] }> {
  assertOwner(user, workspaceId);
  const items: BinEntry[] = [];
  const state = appContext.store.state;
  for (const model of binModels()) {
    if (model.name === 'WorkspaceMembership') {
      for (const member of appContext.users.removedMembers(user, workspaceId)) {
        const membership = state.workspaceMemberships.find((row) => row.workspaceId === workspaceId && row.userId === member.id && row.isDeleted);
        items.push({ id: member.id, type: model.name, typeLabel: labelOf(model.name), title: `${member.firstName} ${member.lastName}`.trim() || member.email, subtitle: `${member.email} · ${member.roleName}`, deletedAt: (membership as { deletedAt?: Date | string | null } | undefined)?.deletedAt ? String((membership as { deletedAt?: Date | string }).deletedAt) : null });
      }
      continue;
    }
    const select: Record<string, true> = { id: true };
    for (const field of [...TITLE_FIELDS, 'firstName', 'lastName', 'deletedAt', 'updatedAt', 'isOwnerRole']) if (has(model, field)) select[field] = true;
    const rows = await delegate(model.name).findMany({ where: { workspaceId, isDeleted: true }, select, take: 500 });
    for (const row of rows) {
      if (row.isOwnerRole) continue;
      const when = (row.deletedAt ?? row.updatedAt ?? null) as Date | string | null;
      items.push({ id: String(row.id), type: model.name, typeLabel: labelOf(model.name), title: titleOf(model, row), subtitle: typeof row.email === 'string' && titleOf(model, row) !== row.email ? row.email : undefined, deletedAt: when ? new Date(when).toISOString() : null });
    }
  }
  items.sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
  const types = [...counts].map(([type, count]) => ({ type, label: labelOf(type), count })).sort((a, b) => a.label.localeCompare(b.label));
  return { types, items };
}

export async function changeRecycleBin(user: User, workspaceId: string, type: string, id: string, action: 'restore' | 'purge') {
  assertOwner(user, workspaceId);
  const model = findModel(type);
  const crm = CRM_TYPES[model.name];
  if (crm) return appContext.crmCore.changeRecycledRecords(user, workspaceId, crm, action, [id]);
  if (model.name === 'WorkspaceMembership') return appContext.users.changeRemovedMember(user, workspaceId, id, action);
  if (model.name === 'Role') return action === 'restore' ? appContext.roles.restore(user, workspaceId, id) : appContext.roles.delete(user, workspaceId, id, true);
  if (model.name === 'CrmActivity' && action === 'restore') return appContext.activities.restore(user, workspaceId, id);

  const table = delegate(model.name);
  const [row] = await table.findMany({ where: { id, workspaceId, isDeleted: true }, select: { id: true }, take: 1 });
  if (!row) throw notFound(labelOf(model.name));
  if (action === 'restore') {
    const data: Record<string, unknown> = { isDeleted: false };
    if (has(model, 'deletedAt')) data.deletedAt = null;
    if (has(model, 'deletedByUserId')) data.deletedByUserId = null;
    if (has(model, 'deletedById')) data.deletedById = null;
    if (has(model, 'version')) data.version = { increment: 1 };
    await table.updateMany({ where: { id, workspaceId, isDeleted: true }, data });
  } else {
    try {
      await table.deleteMany({ where: { id, workspaceId, isDeleted: true } });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2003') {
        throw conflict('RECORD_IN_USE', `Other records still use this ${labelOf(model.name).toLowerCase()}. Restore it, or delete those records first.`);
      }
      throw error;
    }
  }
  await prisma.auditLog.create({
    data: { workspaceId, actorUserId: user.id, action: `RECYCLE_BIN.${action === 'restore' ? 'RESTORED' : 'HARD_DELETED'}`, entityType: model.name, entityId: id },
  });
  return { id, type: model.name, action };
}
