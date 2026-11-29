import type { PrismaClient } from '@prisma/client';
import type { Permission } from './domain';
import type { InMemoryStore } from './store';

/**
 * Hydrates the live server's InMemoryStore with persisted auth, workspace, role,
 * permission, and default CRM pipeline records from PostgreSQL on startup.
 */
export async function hydrateStoreFromDatabase(store: InMemoryStore, prisma: PrismaClient): Promise<void> {
  const [
    permissions,
    users,
    authIdentities,
    workspaces,
    roles,
    rolePermissions,
    workspaceMemberships,
    crmPipelines,
    crmStages,
  ] = await Promise.all([
    prisma.permission.findMany({ where: { isDeleted: false } }),
    prisma.user.findMany({ where: { isDeleted: false } }),
    prisma.authIdentity.findMany({ where: { isDeleted: false } }),
    prisma.workspace.findMany({ where: { isDeleted: false } }),
    prisma.role.findMany({ where: { isDeleted: false } }),
    prisma.rolePermission.findMany({ where: { isDeleted: false } }),
    prisma.workspaceMembership.findMany({ where: { isDeleted: false } }),
    prisma.crmPipeline.findMany(),
    prisma.crmStage.findMany(),
  ]);

  if (permissions.length) {
    const byKey = new Map(permissions.map((p) => [p.key, p]));
    const merged: Permission[] = permissions.map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      description: p.description ?? null,
      module: p.module,
      resource: p.resource,
      action: p.action,
      isDeleted: p.isDeleted,
    }));
    for (const cat of store.state.permissions) {
      if (!byKey.has(cat.key)) merged.push(cat);
    }
    store.state.permissions = merged;
  } else if (store.state.permissions.length) {
    // If the permissions table in DB is empty, seed it from the catalog.
    for (const cat of store.state.permissions) {
      await prisma.permission.upsert({
        where: { key: cat.key },
        create: {
          id: cat.id,
          key: cat.key,
          name: cat.name,
          description: cat.description ?? null,
          module: cat.module,
          resource: cat.resource,
          action: cat.action,
          isDeleted: false,
        },
        update: {
          name: cat.name,
          module: cat.module,
          resource: cat.resource,
          action: cat.action,
          isDeleted: false,
        },
      });
    }
  }

  for (const u of users) {
    if (store.state.users.some((x) => x.id === u.id)) continue;
    store.state.users.push({
      id: u.id,
      firstName: u.firstName,
      lastName: u.lastName,
      email: u.email,
      settings: (u.settings as Record<string, unknown>) ?? {},
      meta: (u.meta as Record<string, unknown> | null) ?? null,
      status: u.status,
      emailVerifiedAt: u.emailVerifiedAt,
      isDeleted: u.isDeleted,
    });
  }

  for (const id of authIdentities) {
    if (store.state.authIdentities.some((x) => x.id === id.id)) continue;
    store.state.authIdentities.push({
      id: id.id,
      userId: id.userId,
      provider: id.provider,
      providerUserId: id.providerUserId,
      passwordHash: id.passwordHash,
      isDeleted: id.isDeleted,
    });
  }

  for (const w of workspaces) {
    if (store.state.workspaces.some((x) => x.id === w.id)) continue;
    store.state.workspaces.push({
      id: w.id,
      name: w.name,
      slug: w.slug,
      description: w.description,
      settings: (w.settings as Record<string, unknown>) ?? {},
      meta: (w.meta as Record<string, unknown> | null) ?? null,
      ownerUserId: w.ownerUserId,
      isDeleted: w.isDeleted,
    });
  }

  for (const r of roles) {
    if (store.state.roles.some((x) => x.id === r.id)) continue;
    store.state.roles.push({
      id: r.id,
      workspaceId: r.workspaceId,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      isOwnerRole: r.isOwnerRole,
      isDeleted: r.isDeleted,
    });
  }

  for (const rp of rolePermissions) {
    if (store.state.rolePermissions.some((x) => x.id === rp.id)) continue;
    store.state.rolePermissions.push({
      id: rp.id,
      roleId: rp.roleId,
      permissionId: rp.permissionId,
      scope: rp.scope,
      isDeleted: rp.isDeleted,
    });
  }

  for (const m of workspaceMemberships) {
    if (store.state.workspaceMemberships.some((x) => x.id === m.id)) continue;
    store.state.workspaceMemberships.push({
      id: m.id,
      workspaceId: m.workspaceId,
      userId: m.userId,
      roleId: m.roleId,
      status: m.status,
      isDeleted: m.isDeleted,
    });
  }

  for (const p of crmPipelines) {
    if (store.state.crmPipelines.some((x) => x.id === p.id)) continue;
    store.state.crmPipelines.push({
      id: p.id,
      workspaceId: p.workspaceId,
      entityType: p.entityType,
      name: p.name,
      normalizedName: p.normalizedName,
      isDefault: p.isDefault,
      isActive: p.isActive,
      transitionRulesEnabled: p.transitionRulesEnabled,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      version: p.version,
    });
  }

  for (const s of crmStages) {
    if (store.state.crmStages.some((x) => x.id === s.id)) continue;
    store.state.crmStages.push({
      id: s.id,
      workspaceId: s.workspaceId,
      pipelineId: s.pipelineId,
      name: s.name,
      position: s.position,
      semanticType: s.semanticType,
      isDefault: s.isDefault,
      isActive: s.isActive,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      version: s.version,
    });
  }
}
