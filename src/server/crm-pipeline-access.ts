import type { CrmPipeline, PermissionScope } from './domain';
import { forbidden } from './errors';
import type { InMemoryStore } from './store';
import { scopeCoversUser } from './workspace-scope';

export type PipelineAction = 'read' | 'update' | 'create' | 'delete' | 'assign' | 'transition' | 'convert' | 'import' | 'export';
type PipelineScope = 'INHERIT' | 'NONE' | PermissionScope;
type RoleAccess = Record<string, Partial<Record<PipelineAction, PipelineScope>>>;

export function pipelineAccess(pipeline?: CrmPipeline): RoleAccess {
  return (pipeline?.roleAccess ?? {}) as RoleAccess;
}

export function assertPipelineAccess(
  store: InMemoryStore, userId: string, workspaceId: string, pipelineId: string | null | undefined,
  responsibleUserId: string | null | undefined, action: PipelineAction,
) {
  if (!canAccessPipeline(store, userId, workspaceId, pipelineId, responsibleUserId, action)) {
    throw forbidden('Your role cannot perform this action in this pipeline.');
  }
}

export function canAccessPipeline(
  store: InMemoryStore, userId: string, workspaceId: string, pipelineId: string | null | undefined,
  responsibleUserId: string | null | undefined, action: PipelineAction,
) {
  const pipeline = store.state.crmPipelines.find((item) => item.id === pipelineId && item.workspaceId === workspaceId);
  if (!pipeline?.roleAccess) return true;
  const member = store.state.workspaceMemberships.find((item) =>
    item.workspaceId === workspaceId && item.userId === userId && item.status === 'ACTIVE' && !item.isDeleted);
  const role = store.state.roles.find((item) => item.id === member?.roleId && !item.isDeleted);
  if (role?.isOwnerRole || !role) return true;
  const scope = pipelineAccess(pipeline)[role.id]?.[action];
  if (scope === 'NONE') return false;
  return scope === undefined || scope === 'INHERIT' || scopeCoversUser(store, scope, userId, responsibleUserId, workspaceId);
}
