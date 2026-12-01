import type { PermissionScope } from './domain';
import type { InMemoryStore } from './store';

export function userDepartments(store: InMemoryStore, workspaceId: string, userId: string): Set<string> {
  return new Set(store.state.departmentMembers
    .filter((member) => member.workspaceId === workspaceId && member.userId === userId && !member.isDeleted)
    .map((member) => member.departmentId));
}

export function scopeCoversUser(store: InMemoryStore, scope: PermissionScope, actorUserId: string, targetUserId: string | null | undefined, workspaceId: string) {
  if (scope === 'WORKSPACE') return true;
  if (!targetUserId) return false;
  if (actorUserId === targetUserId) return true;
  if (scope === 'OWN') return false;
  const actorDepartments = userDepartments(store, workspaceId, actorUserId);
  const targetDepartments = userDepartments(store, workspaceId, targetUserId);
  if (scope === 'DEPARTMENT') return [...targetDepartments].some((id) => actorDepartments.has(id));
  const parentById = new Map(store.state.departments
    .filter((department) => department.workspaceId === workspaceId && !department.isDeleted)
    .map((department) => [department.id, department.parentDepartmentId]));
  const visited = new Set<string>();
  for (const department of targetDepartments) {
    let current: string | null | undefined = department;
    while (current && parentById.has(current) && !visited.has(current)) {
      if (actorDepartments.has(current)) return true;
      visited.add(current);
      current = parentById.get(current);
    }
  }
  return false;
}
