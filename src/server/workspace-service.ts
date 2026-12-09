import type { EffectivePermission, Role, SessionContext, User, Workspace } from './domain';
import { conflict, forbidden, notFound } from './errors';
import { PERMISSION_CATALOG } from './permissions';
import type { InMemoryStore } from './store';
import { AuditService } from './audit-service';
import { CrmPipelineService } from './crm-pipeline-service';
import { safeUser } from './sanitize';

function slugify(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'workspace';
}

export class WorkspaceService {
  constructor(private readonly store: InMemoryStore) {}

  async bootstrapFirstWorkspace(user: User, name = `${user.firstName}'s Workspace`) {
    return this.store.transaction(async (tx) => {
      const workspace = await new WorkspaceService(tx).createOwnedWorkspace(user, name);
      new AuditService(tx).write({
        workspaceId: workspace.id,
        actorUserId: user.id,
        action: 'AUTH.EMAIL_VERIFIED',
        entityType: 'User',
        entityId: user.id,
      });
      return workspace;
    });
  }

  async createOwnedWorkspace(user: User, name: string) {
    const slugBase = slugify(name);
    let slug = slugBase;
    let suffix = 1;
    while (this.store.state.workspaces.some((workspace) => workspace.slug === slug)) {
      suffix += 1;
      slug = `${slugBase}-${suffix}`;
    }

    const workspace: Workspace = {
      id: this.store.id(),
      name,
      slug,
      description: null,
      settings: {},
      meta: null,
      ownerUserId: user.id,
      isDeleted: false,
    };
    const role: Role = {
      id: this.store.id(),
      workspaceId: workspace.id,
      name: 'Owner/Admin',
      description: 'Protected workspace owner role',
      isSystem: true,
      isOwnerRole: true,
      isDeleted: false,
    };
    const membership = {
      id: this.store.id(),
      workspaceId: workspace.id,
      userId: user.id,
      roleId: role.id,
      status: 'ACTIVE' as const,
      isDeleted: false,
    };

    this.store.state.workspaces.push(workspace);
    this.store.state.roles.push(role);
    this.store.state.workspaceMemberships.push(membership);
    // Dedicated-privilege modules have no owner bypass and also check shared keys, so defaults are explicit grants (same as the seeded admin).
    for (const permission of this.store.state.permissions) {
      if (permission.isDeleted || !(PERMISSION_CATALOG as readonly string[]).includes(permission.key)) continue;
      this.store.state.rolePermissions.push({ id: this.store.id(), roleId: role.id, permissionId: permission.id, scope: 'WORKSPACE', isDeleted: false });
    }
    this.bootstrapDefaultRoles(workspace.id);
    new CrmPipelineService(this.store).bootstrapDefaults(workspace.id);
    new AuditService(this.store).write({
      workspaceId: workspace.id,
      actorUserId: user.id,
      action: 'WORKSPACE.CREATED',
      entityType: 'Workspace',
      entityId: workspace.id,
      afterData: { id: workspace.id, name: workspace.name },
    });
    return workspace;
  }

  private bootstrapDefaultRoles(workspaceId: string) {
    const activePerms = this.store.state.permissions.filter((p) => !p.isDeleted);
    const defaults: Array<{
      name: string;
      description: string;
      match: (key: string) => boolean;
    }> = [
      {
        name: 'Manager',
        description: 'Default workspace manager role',
        match: (key) =>
          !['workspace.delete', 'workspace.create', 'role.delete', 'partner.billing.manage'].includes(key),
      },
      {
        name: 'Sales Rep',
        description: 'Default sales representative role',
        match: (key) =>
          key.startsWith('crm.lead.') ||
          key.startsWith('crm.contact.') ||
          key.startsWith('crm.company.') ||
          key.startsWith('crm.deal.') ||
          key === 'crm.pipeline.read' ||
          key.startsWith('activity.') ||
          key.startsWith('timeline.') ||
          ['workspace.read', 'user.read', 'department.read', 'role.read'].includes(key) ||
          key.endsWith('.read') ||
          key.endsWith('.view'),
      },
      {
        name: 'Viewer',
        description: 'Default read-only workspace role',
        match: (key) =>
          key.endsWith('.read') || key.endsWith('.view') || key === 'automation.view_logs',
      },
    ];

    for (const def of defaults) {
      if (this.store.state.roles.some((r) => r.workspaceId === workspaceId && r.name === def.name && !r.isDeleted)) {
        continue;
      }
      const createdRole: Role = {
        id: this.store.id(),
        workspaceId,
        name: def.name,
        description: def.description,
        isSystem: true,
        isOwnerRole: false,
        isDeleted: false,
      };
      this.store.state.roles.push(createdRole);
      for (const perm of activePerms) {
        // Default roles grant invoice stage moves wherever they grant draft editing.
        const grantKey = perm.key === 'invoice.transition' ? 'invoice.update_draft' : perm.key;
        if (!def.match(grantKey)) continue;
        this.store.state.rolePermissions.push({
          id: this.store.id(),
          roleId: createdRole.id,
          permissionId: perm.id,
          scope: 'WORKSPACE',
          isDeleted: false,
        });
      }
    }
  }

  resolveSession(user: User): SessionContext {
    // A membership only counts while its workspace still exists; otherwise a deleted workspace would hide every other one.
    const userMemberships = this.store.state.workspaceMemberships.filter(
      (membership) =>
        membership.userId === user.id &&
        membership.status === 'ACTIVE' &&
        !membership.isDeleted &&
        this.store.state.workspaces.some((workspace) => workspace.id === membership.workspaceId && !workspace.isDeleted),
    );
    const lastActiveWorkspaceId = typeof user.settings.lastActiveWorkspaceId === 'string'
      ? user.settings.lastActiveWorkspaceId
      : null;
    let membership: typeof userMemberships[number] | null = userMemberships.find((item) => item.workspaceId === lastActiveWorkspaceId) ?? userMemberships[0] ?? null;
    const membershipWorkspaceId = membership?.workspaceId;
    const workspace = membershipWorkspaceId
      ? this.store.state.workspaces.find((item) => item.id === membershipWorkspaceId && !item.isDeleted) ?? null
      : null;
    if (!workspace) {
      membership = null;
    }
    const role = membership
      ? this.store.state.roles.find((item) => item.id === membership.roleId && !item.isDeleted) ?? null
      : null;
    const permissions: EffectivePermission[] = role?.isOwnerRole
      ? PERMISSION_CATALOG.map((key) => ({ key, scope: 'WORKSPACE' }))
      : this.store.state.rolePermissions
        .filter((item) => item.roleId === role?.id && !item.isDeleted)
        .map((item) => ({
          key: this.store.state.permissions.find((permission) => permission.id === item.permissionId)?.key ?? item.permissionId,
          scope: item.scope,
        }));

    return { user: safeUser(user), workspace, membership, role, permissions };
  }

  assertMembership(userId: string, workspaceId: string) {
    const workspace = this.store.state.workspaces.find((item) => item.id === workspaceId && !item.isDeleted);
    if (!workspace) throw notFound('Workspace');
    const membership = this.store.state.workspaceMemberships.find(
      (item) => item.userId === userId && item.workspaceId === workspaceId && item.status === 'ACTIVE' && !item.isDeleted,
    );
    if (!membership) throw forbidden('Workspace membership is required.');
    const role = this.store.state.roles.find((item) => item.id === membership.roleId && !item.isDeleted);
    if (!role) throw forbidden('Workspace role is required.');
    return { workspace, membership, role };
  }

  switchWorkspace(user: User, workspaceId: string) {
    const { workspace, membership, role } = this.assertMembership(user.id, workspaceId);
    user.settings = { ...user.settings, lastActiveWorkspaceId: workspaceId };
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'WORKSPACE.SWITCHED',
      entityType: 'Workspace',
      entityId: workspaceId,
    });
    return { workspace, membership, role, permissions: this.resolveSession(user).permissions };
  }

  updateWorkspace(user: User, workspaceId: string, input: Partial<Pick<Workspace, 'name' | 'description' | 'settings' | 'meta'>>) {
    const { workspace, role } = this.assertMembership(user.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    const before = { ...workspace };
    Object.assign(workspace, input);
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'WORKSPACE.UPDATED',
      entityType: 'Workspace',
      entityId: workspaceId,
      beforeData: before,
      afterData: workspace,
    });
    return workspace;
  }

  softDelete(user: User, workspaceId: string) {
    const { workspace, role } = this.assertMembership(user.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    workspace.isDeleted = true;
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'WORKSPACE.SOFT_DELETED',
      entityType: 'Workspace',
      entityId: workspaceId,
    });
    return workspace;
  }

  restore(user: User, workspaceId: string) {
    const workspace = this.store.state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw notFound('Workspace');
    const membership = this.store.state.workspaceMemberships.find((item) => item.userId === user.id && item.workspaceId === workspaceId);
    const role = membership ? this.store.state.roles.find((item) => item.id === membership.roleId) : null;
    if (!role?.isOwnerRole) throw forbidden();
    workspace.isDeleted = false;
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'WORKSPACE.RESTORED',
      entityType: 'Workspace',
      entityId: workspaceId,
    });
    return workspace;
  }

  hardDelete(user: User, workspaceId: string) {
    const workspace = this.store.state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw notFound('Workspace');
    if (!workspace.isDeleted) throw conflict('SOFT_DELETE_REQUIRED', 'Workspace must be soft-deleted before hard deletion.');
    if (workspace.ownerUserId !== user.id) throw forbidden();
    this.store.state.workspaces = this.store.state.workspaces.filter((item) => item.id !== workspaceId);
    this.store.state.workspaceMemberships = this.store.state.workspaceMemberships.filter((item) => item.workspaceId !== workspaceId);
    this.store.state.roles = this.store.state.roles.filter((item) => item.workspaceId !== workspaceId);
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: user.id,
      action: 'WORKSPACE.HARD_DELETED',
      entityType: 'Workspace',
      entityId: workspaceId,
    });
    return { id: workspaceId };
  }
}
