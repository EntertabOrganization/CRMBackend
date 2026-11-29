const { PrismaClient } = require('@prisma/client');
const { ADMIN_ROLE_NAME, ADMIN_WORKSPACE_SLUG, PERMISSIONS } = require('./seed-config');
const { seedAdmin } = require('./SeedAdmin');
const { seedPermissions } = require('./SeedPermissions');

async function seedDefaultWorkspaceRoles(prisma, workspaceId, permissions) {
  const defaults = [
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
    const existing = await prisma.role.findFirst({
      where: { workspaceId, name: def.name },
    });
    const roleRecord = existing
      ? await prisma.role.update({
          where: { id: existing.id },
          data: { description: def.description, isSystem: true, isOwnerRole: false, isDeleted: false },
        })
      : await prisma.role.create({
          data: {
            workspaceId,
            name: def.name,
            description: def.description,
            isSystem: true,
            isOwnerRole: false,
            isDeleted: false,
          },
        });

    const matchingPerms = permissions.filter((p) => def.match(p.key));
    for (const permission of matchingPerms) {
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: roleRecord.id,
            permissionId: permission.id,
          },
        },
        create: {
          roleId: roleRecord.id,
          permissionId: permission.id,
          scope: 'WORKSPACE',
          isDeleted: false,
        },
        update: {
          scope: 'WORKSPACE',
          isDeleted: false,
        },
      });
    }
  }
}

async function seedAdminPermissions(prisma = new PrismaClient()) {
  await seedPermissions(prisma);
  const { role, workspace } = await seedAdmin(prisma);

  const permissions = await prisma.permission.findMany({
    where: {
      key: { in: PERMISSIONS },
      isDeleted: false,
    },
  });

  for (const permission of permissions) {
    await prisma.rolePermission.upsert({
      where: {
        roleId_permissionId: {
          roleId: role.id,
          permissionId: permission.id,
        },
      },
      create: {
        roleId: role.id,
        permissionId: permission.id,
        scope: 'WORKSPACE',
        isDeleted: false,
      },
      update: {
        scope: 'WORKSPACE',
        isDeleted: false,
      },
    });
  }

  await seedDefaultWorkspaceRoles(prisma, workspace.id, permissions);

  return {
    role,
    permissionCount: permissions.length,
  };
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const result = await seedAdminPermissions(prisma);
    console.log(
      `Seeded ${result.permissionCount} permissions for ${ADMIN_ROLE_NAME} in ${ADMIN_WORKSPACE_SLUG}.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { seedAdminPermissions };
