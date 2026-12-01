import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { fail, ok, route, runStateUnit } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';
import { safeUser } from '@/src/server/sanitize';

const createSchema = z.object({
  email: z.string().trim().email(),
  roleId: z.uuid(),
});

export async function GET(request: NextRequest) {
  return route(async () => {
    const { workspaceId, actor } = await requireWorkspaceContext(request);
    const canManage = actor.role.isOwnerRole || appContext.access.scopeFor(actor, 'workspace.update') !== null;

    const roles = new Map(
      appContext.store.state.roles
        .filter((r) => r.workspaceId === workspaceId && !r.isDeleted)
        .map((r) => [r.id, r]),
    );

    const members = appContext.store.state.workspaceMemberships
      .filter((m) => m.workspaceId === workspaceId && !m.isDeleted)
      .map((m) => {
        const u = appContext.store.state.users.find((candidate) => candidate.id === m.userId && !candidate.isDeleted);
        if (!u || u.meta?.service === 'AUTOMATION') return null;
        const role = roles.get(m.roleId);
        const decorated = appContext.fields.decorate(actor, 'USER', [{ id: u.id }])[0];
        return {
          ...safeUser(u),
          kind: 'MEMBER' as const,
          membershipId: m.id,
          membershipStatus: m.status,
          roleId: m.roleId,
          roleName: role?.name ?? 'Member',
          isOwnerRole: Boolean(role?.isOwnerRole),
          customFields: decorated?.customFields ?? {},
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const invitations = canManage
      ? appContext.store.state.workspaceInvitations
          .filter((inv) => inv.workspaceId === workspaceId && inv.status === 'PENDING' && !inv.isDeleted)
          .map((inv) => ({
            id: inv.id,
            firstName: inv.email.split('@')[0] ?? 'Invited',
            lastName: '',
            email: inv.email,
            status: inv.expiresAt > new Date() ? 'INVITED' : 'EXPIRED',
            kind: 'INVITATION' as const,
            membershipStatus: 'PENDING',
            roleId: inv.roleId,
            roleName: roles.get(inv.roleId)?.name ?? 'Member',
            isOwnerRole: false,
            customFields: {},
          }))
      : [];

    return [...members, ...invitations];
  });
}

export async function POST(request: NextRequest) {
  try {
    const { invitation, invitationToken } = await runStateUnit(async () => {
      const { user, workspaceId } = await requireWorkspaceContext(request);
      const parsed = createSchema.safeParse(await readJson(request, 4096));
      if (!parsed.success) throw badRequest('USER_CREATE_INVALID', parsed.error.issues[0].message);
      return appContext.users.createInvitation(user, { workspaceId, ...parsed.data });
    });
    const emailSent = await appContext.mailer.deliverInvitationEmail(invitation.email, invitationToken).catch(() => false);
    return ok({ invitation, invitationToken, emailSent });
  } catch (error) {
    return fail(error);
  }
}
