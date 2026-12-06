import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { AuditService } from '@/src/server/audit-service';
import { badRequest, forbidden } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';
import { hashSecret, newSecretToken, normalizeEmail } from '@/src/server/security';

const upload = z.object({
  rows: z
    .array(
      z.object({
        firstName: z.string().trim().min(1).max(100),
        lastName: z.string().trim().min(1).max(100),
        email: z.string().trim().email(),
        role: z.string().trim().max(100).optional(),
      }),
    )
    .min(1)
    .max(2000),
});

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    if (!actor.role.isOwnerRole && appContext.access.scopeFor(actor, 'workspace.update') === null) {
      throw forbidden('You do not have permission to import users.');
    }

    const parsed = upload.safeParse(await readJson(request));
    if (!parsed.success) throw badRequest('USER_IMPORT_INVALID', parsed.error.issues[0].message);

    const workspaceRoles = appContext.store.state.roles.filter(
      (r) => r.workspaceId === workspaceId && !r.isDeleted && !r.isOwnerRole,
    );
    const defaultRole = workspaceRoles[0];
    if (!defaultRole) throw badRequest('ROLE_REQUIRED', 'Create at least one non-owner role before importing users.');

    const defaultPasswordHash = await hashSecret(newSecretToken());

    return appContext.store.atomicSync(() => {
      let imported = 0;
      for (const row of parsed.data.rows) {
        const email = normalizeEmail(row.email);
        const role =
          (row.role
            ? workspaceRoles.find((r) => r.name.toLowerCase() === row.role!.toLowerCase())
            : undefined) ?? defaultRole;

        let targetUser = appContext.store.state.users.find((u) => u.email === email && !u.isDeleted);
        if (targetUser) {
          const exists = appContext.store.state.workspaceMemberships.some(
            (m) => m.workspaceId === workspaceId && m.userId === targetUser!.id && !m.isDeleted,
          );
          if (exists) continue;
        } else {
          targetUser = {
            id: appContext.store.id(),
            firstName: row.firstName.trim(),
            lastName: row.lastName.trim(),
            email,
            settings: { lastActiveWorkspaceId: workspaceId },
            meta: null,
            status: 'ACTIVE',
            emailVerifiedAt: new Date(),
            isDeleted: false,
          };
          appContext.store.state.users.push(targetUser);
          appContext.store.state.authIdentities.push({
            id: appContext.store.id(),
            userId: targetUser.id,
            provider: 'LOCAL',
            providerUserId: null,
            passwordHash: defaultPasswordHash,
            isDeleted: false,
          });
        }

        const membership = {
          id: appContext.store.id(),
          workspaceId,
          userId: targetUser.id,
          roleId: role.id,
          status: 'ACTIVE' as const,
          isDeleted: false,
        };
        appContext.store.state.workspaceMemberships.push(membership);
        new AuditService(appContext.store).write({
          workspaceId,
          actorUserId: user.id,
          action: 'USER.IMPORTED',
          entityType: 'WorkspaceMembership',
          entityId: membership.id,
          metadata: { email, roleId: role.id },
        });
        imported++;
      }
      return { count: imported };
    });
  });
}
