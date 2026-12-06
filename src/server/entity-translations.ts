import { z } from 'zod';
import type { User } from './domain';
import { forbidden } from './errors';
import { prisma } from './prisma-client';
import type { InMemoryStore } from './store';

/** Entity types whose names can carry an Arabic translation. */
export const TRANSLATABLE = ['CrmPipeline', 'CrmStage', 'Role', 'WorkspaceTeam', 'CrmSource', 'CrmLostReason', 'Department'] as const;

export const translationInput = z.object({
  entityType: z.enum(TRANSLATABLE),
  entityId: z.string().min(1).max(64),
  field: z.enum(['name', 'description']).default('name'),
  locale: z.enum(['ar']).default('ar'),
  value: z.string().trim().max(500),
});

const WRITE_KEYS = ['crm.pipeline.manage', 'crm.settings.manage', 'workspace.update', 'role.update', 'department.update'];

function canWrite(store: InMemoryStore, userId: string, workspaceId: string) {
  const state = store.state;
  const membership = state.workspaceMemberships.find((item) => item.userId === userId && item.workspaceId === workspaceId && item.status === 'ACTIVE' && !item.isDeleted);
  const role = membership && state.roles.find((item) => item.id === membership.roleId && !item.isDeleted);
  if (!role) return false;
  if (role.isOwnerRole) return true;
  const ids = new Set(state.permissions.filter((item) => WRITE_KEYS.includes(item.key) && !item.isDeleted).map((item) => item.id));
  return state.rolePermissions.some((item) => item.roleId === role.id && ids.has(item.permissionId) && !item.isDeleted);
}

/** Every Arabic name in the workspace (optionally for some entity types), keyed `${entityType}:${entityId}:${field}`. */
export async function listTranslations(workspaceId: string, types?: string[]) {
  const rows = await prisma.entityTranslation.findMany({ where: { workspaceId, ...(types?.length ? { entityType: { in: types } } : {}) } });
  return Object.fromEntries(rows.map((row) => [`${row.entityType}:${row.entityId}:${row.field}`, row.value]));
}

export async function saveTranslation(store: InMemoryStore, user: User, workspaceId: string, raw: unknown) {
  if (!canWrite(store, user.id, workspaceId)) throw forbidden('You cannot change names in this workspace.');
  const input = translationInput.parse(raw);
  const key = { workspaceId_entityType_entityId_field_locale: { workspaceId, entityType: input.entityType, entityId: input.entityId, field: input.field, locale: input.locale } };
  if (!input.value) {
    await prisma.entityTranslation.deleteMany({ where: key.workspaceId_entityType_entityId_field_locale });
    return { ...input, value: '' };
  }
  await prisma.entityTranslation.upsert({
    where: key,
    create: { workspaceId, entityType: input.entityType, entityId: input.entityId, field: input.field, locale: input.locale, value: input.value, updatedBy: user.id },
    update: { value: input.value, updatedBy: user.id },
  });
  return input;
}
