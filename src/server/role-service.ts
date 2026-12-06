import type { PermissionScope, User } from './domain';
import { AuditService } from './audit-service';
import { badRequest, conflict, forbidden, notFound } from './errors';
import type { InMemoryStore } from './store';
import { requireText } from './validation';
import { WorkspaceService } from './workspace-service';

export class RoleService {
  constructor(private readonly store: InMemoryStore) {}

  permissions() {
    return this.store.state.permissions.filter((permission) => !permission.isDeleted);
  }

  list(user: User, workspaceId: string, deleted = false) {
    const { role } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (deleted && !role.isOwnerRole) throw forbidden();
    return this.store.state.roles.filter((item) => item.workspaceId === workspaceId && item.isDeleted === deleted);
  }

  /** One role with the people who hold it and the permissions it grants (the owner role grants everything). */
  detail(user: User, workspaceId: string, roleId: string) {
    new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId);
    if (!role) throw notFound('Role');
    const state = this.store.state;
    const members = state.workspaceMemberships
      .filter((item) => item.workspaceId === workspaceId && item.roleId === roleId && !item.isDeleted)
      .map((item) => {
        const person = state.users.find((candidate) => candidate.id === item.userId);
        return person ? { id: person.id, firstName: person.firstName, lastName: person.lastName, email: person.email, status: item.status } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const active = this.permissions();
    const granted = role.isOwnerRole
      ? active.map((permission) => ({ permission, scope: 'WORKSPACE' as PermissionScope }))
      : state.rolePermissions
        .filter((item) => item.roleId === roleId && !item.isDeleted)
        .map((item) => ({ permission: active.find((candidate) => candidate.id === item.permissionId), scope: item.scope }))
        .filter((item): item is { permission: (typeof active)[number]; scope: PermissionScope } => Boolean(item.permission));
    return {
      ...role,
      members,
      permissions: granted.map(({ permission, scope }) => ({ id: permission.id, key: permission.key, name: permission.name, description: permission.description ?? null, module: permission.module, scope })),
      totalPermissions: active.length,
    };
  }

  /** Renames or re-describes a custom role; the owner role stays fixed. */
  update(user: User, workspaceId: string, roleId: string, input: { name?: string; description?: string | null }) {
    const { role: actorRole } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (!actorRole.isOwnerRole) throw forbidden();
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId && !item.isDeleted);
    if (!role) throw notFound('Role');
    if (role.isOwnerRole) throw forbidden('Owner/Admin role is protected.');
    const before = { name: role.name, description: role.description };
    if (input.name !== undefined) role.name = requireText(input.name, 'name');
    if (input.description !== undefined) role.description = input.description ? String(input.description).slice(0, 1000) : null;
    new AuditService(this.store).write({ workspaceId, actorUserId: user.id, action: 'ROLE.UPDATED', entityType: 'Role', entityId: roleId, beforeData: before, afterData: { name: role.name, description: role.description } });
    return role;
  }

  restore(user: User, workspaceId: string, roleId: string) {
    const { role: actorRole } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (!actorRole.isOwnerRole) throw forbidden();
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId && item.isDeleted);
    if (!role) throw notFound('Role');
    role.isDeleted = false;
    new AuditService(this.store).write({ workspaceId, actorUserId: user.id, action: 'ROLE.RESTORED', entityType: 'Role', entityId: roleId });
    return role;
  }

  create(user: User, workspaceId: string, input: { name: string; description?: string | null }) {
    const { role } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    const created = {
      id: this.store.id(),
      workspaceId,
      name: requireText(input.name, 'name'),
      description: input.description ?? null,
      isSystem: false,
      isOwnerRole: false,
      isDeleted: false,
    };
    this.store.state.roles.push(created);
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'ROLE.CREATED',
      entityType: 'Role',
      entityId: created.id,
      afterData: created,
    });
    return created;
  }

  replacePermissions(user: User, workspaceId: string, roleId: string, permissions: { permissionId: string; scope: PermissionScope }[]) {
    const { role: actorRole } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (!actorRole.isOwnerRole) throw forbidden();
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId && !item.isDeleted);
    if (!role) throw notFound('Role');
    if (role.isOwnerRole) throw forbidden('Owner/Admin role permissions are implicit and protected.');
    const ids = new Set(this.store.state.permissions.map((permission) => permission.id));
    if (permissions.some((permission) => !ids.has(permission.permissionId))) {
      throw badRequest('PERMISSION_INVALID', 'All permissions must exist in the registry.');
    }
    this.store.state.rolePermissions = this.store.state.rolePermissions.filter((item) => item.roleId !== roleId);
    const created = permissions.map((permission) => ({
      id: this.store.id(),
      roleId,
      permissionId: permission.permissionId,
      scope: permission.scope,
      isDeleted: false,
    }));
    this.store.state.rolePermissions.push(...created);
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'ROLE.PERMISSIONS_UPDATED',
      entityType: 'Role',
      entityId: roleId,
      afterData: created,
    });
    return created;
  }

  delete(user: User, workspaceId: string, roleId: string, hard = false) {
    const { role: actorRole } = new WorkspaceService(this.store).assertMembership(user.id, workspaceId);
    if (!actorRole.isOwnerRole) throw forbidden();
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId);
    if (!role) throw notFound('Role');
    if (role.isOwnerRole) throw forbidden('Owner/Admin role is protected.');
    if (this.store.state.workspaceMemberships.some((membership) => membership.roleId === roleId && !membership.isDeleted)) {
      throw conflict('ROLE_IN_USE', 'Role is assigned to active workspace members.');
    }
    if (hard) {
      if (!role.isDeleted) throw conflict('SOFT_DELETE_REQUIRED', 'Role must be soft-deleted before hard deletion.');
      this.store.state.roles = this.store.state.roles.filter((item) => item.id !== roleId);
      this.store.state.rolePermissions = this.store.state.rolePermissions.filter((item) => item.roleId !== roleId);
    } else {
      role.isDeleted = true;
    }
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: hard ? 'ROLE.HARD_DELETED' : 'ROLE.SOFT_DELETED',
      entityType: 'Role',
      entityId: roleId,
    });
    return { id: roleId };
  }
}
