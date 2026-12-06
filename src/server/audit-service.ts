import type { AuditLog } from './domain';
import { forbidden, notFound } from './errors';
import { sanitizeAuditPayload } from './sanitize';
import type { InMemoryStore } from './store';

type AuditInput = Omit<AuditLog, 'id' | 'occurredAt' | 'beforeData' | 'afterData' | 'metadata'> & {
  beforeData?: unknown;
  afterData?: unknown;
  metadata?: unknown;
};

export class AuditService {
  constructor(private readonly store: InMemoryStore) {}

  write(input: AuditInput) {
    const log: AuditLog = {
      ...input,
      id: this.store.id(),
      beforeData: sanitizeAuditPayload(input.beforeData),
      afterData: sanitizeAuditPayload(input.afterData),
      metadata: sanitizeAuditPayload(input.metadata),
      occurredAt: new Date(),
    };
    this.store.state.auditLogs.push(log);
    return log;
  }

  /** Owners always can; anyone else needs a role that grants audit.read. */
  canRead(userId: string, workspaceId: string) {
    const state = this.store.state;
    const membership = state.workspaceMemberships.find((item) => item.userId === userId && item.workspaceId === workspaceId && item.status === 'ACTIVE' && !item.isDeleted);
    if (!membership) return false;
    const role = state.roles.find((item) => item.id === membership.roleId && !item.isDeleted);
    if (!role) return false;
    if (role.isOwnerRole) return true;
    const permission = state.permissions.find((item) => item.key === 'audit.read' && !item.isDeleted);
    return Boolean(permission && state.rolePermissions.some((item) => item.roleId === role.id && item.permissionId === permission.id && !item.isDeleted));
  }

  /** Filtered, newest-first page of the workspace trail with actor names resolved. */
  search(workspaceId: string, query: { entityType?: string; entityId?: string; actorUserId?: string; related?: string; action?: string; q?: string; from?: string; to?: string; page?: number; limit?: number }) {
    const state = this.store.state;
    const q = query.q?.trim().toLowerCase();
    const types = query.entityType?.split(',').filter(Boolean);
    const rows = state.auditLogs.filter((log) => {
      if (log.workspaceId !== workspaceId) return false;
      if (types?.length && !types.includes(log.entityType)) return false;
      if (query.entityId && log.entityId !== query.entityId) return false;
      if (query.actorUserId && log.actorUserId !== query.actorUserId) return false;
      if (query.related && log.entityId !== query.related && log.actorUserId !== query.related) return false;
      if (query.action && !log.action.toLowerCase().includes(query.action.toLowerCase())) return false;
      const at = new Date(log.occurredAt).toISOString();
      if (query.from && at.slice(0, 10) < query.from) return false;
      if (query.to && at.slice(0, 10) > query.to) return false;
      if (q && !`${log.action} ${log.entityType} ${log.entityId ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const page = Math.max(query.page ?? 1, 1);
    const nameOf = (id?: string | null) => {
      const person = id ? state.users.find((item) => item.id === id) : undefined;
      return person ? `${person.firstName} ${person.lastName}`.trim() || person.email : null;
    };
    const items = rows.slice((page - 1) * limit, page * limit).map((log) => ({ ...log, actorName: nameOf(log.actorUserId) }));
    const entityTypes = [...new Set(state.auditLogs.filter((log) => log.workspaceId === workspaceId).map((log) => log.entityType))].sort();
    return { items, total: rows.length, page, limit, entityTypes };
  }

  list(workspaceId: string | null, isOwner = false) {
    if (!isOwner) throw forbidden('audit.read permission is required.');
    return this.store.state.auditLogs.filter((log) => !workspaceId || log.workspaceId === workspaceId);
  }

  get(id: string, workspaceId: string | null, isOwner = false) {
    const log = this.list(workspaceId, isOwner).find((item) => item.id === id);
    if (!log) throw notFound('Audit log');
    return log;
  }
}
