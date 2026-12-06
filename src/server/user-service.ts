import type { User, WorkspaceInvitation } from './domain';
import { timingSafeEqual } from 'node:crypto';
import { AuditService } from './audit-service';
import { AppError, badRequest, conflict, forbidden, notFound } from './errors';
import type { MailService } from './providers';
import { addDays, hashSecret, newSecretToken, normalizeEmail, signWorkspaceInvitationShare, verifyHash } from './security';
import { safeUser } from './sanitize';
import { requireEmail, requireObject, requireText } from './validation';
import type { InMemoryStore } from './store';
import { WorkspaceService } from './workspace-service';

/** Written by the server only. */
const PROTECTED_META = ['service', 'profile', 'partnerReferralVisitorRef'];

export class UserService {
  constructor(private readonly store: InMemoryStore, private readonly mailer: MailService) {}

  // Only the caller and users who share an active workspace with them are visible.
  list(requester: User) {
    const workspaceIds = new Set(
      this.store.state.workspaceMemberships
        .filter((membership) => membership.userId === requester.id && !membership.isDeleted)
        .map((membership) => membership.workspaceId),
    );
    const visibleUserIds = new Set([
      requester.id,
      ...this.store.state.workspaceMemberships
        .filter((membership) => workspaceIds.has(membership.workspaceId) && !membership.isDeleted)
        .map((membership) => membership.userId),
    ]);
    // The Automation service identity is an internal principal, never a person to list, assign or invite.
    return this.store.state.users.filter((user) => !user.isDeleted && user.meta?.service !== 'AUTOMATION' && visibleUserIds.has(user.id)).map(safeUser);
  }

  get(requester: User, id: string, workspaceId?: string) {
    if (requester.id !== id) {
      if (!workspaceId) throw forbidden();
      new WorkspaceService(this.store).assertMembership(requester.id, workspaceId);
      // Membership of the caller alone would expose every account in the system.
      if (!this.store.state.workspaceMemberships.some((item) => item.workspaceId === workspaceId && item.userId === id && !item.isDeleted)) throw notFound('User');
    }
    const user = this.store.state.users.find((item) => item.id === id && !item.isDeleted);
    if (!user) throw notFound('User');
    return safeUser(user);
  }

  async invite(requester: User, input: { workspaceId: string; email: string; roleId: string; firstName?: string; lastName?: string }) {
    const result = await this.createInvitation(requester, input);
    await this.mailer.sendInvitationEmail(result.invitation.email, result.invitationToken);
    return result;
  }

  async createInvitation(requester: User, input: { workspaceId: string; email: string; roleId: string }) {
    const { role } = new WorkspaceService(this.store).assertMembership(requester.id, input.workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    this.assignableRole(input.workspaceId, input.roleId);
    const email = normalizeEmail(requireEmail(input.email));
    const id = this.store.id();
    const token = `${id}.${newSecretToken()}`;
    const tokenHash = await hashSecret(token);
    const now = new Date();
    const user = this.store.state.users.find((item) => item.email === email);
    if (user && this.store.state.workspaceMemberships.some((item) =>
      item.workspaceId === input.workspaceId && item.userId === user.id && !item.isDeleted)) {
      throw conflict('MEMBERSHIP_EXISTS', 'User is already a workspace member.');
    }
    const prior = this.store.state.workspaceInvitations.filter((item) =>
      item.workspaceId === input.workspaceId && item.email === email && item.status === 'PENDING' && !item.isDeleted);
    for (const item of prior) item.status = this.isLiveInvitation(item, now) ? 'REVOKED' : 'EXPIRED';
    const invitation = {
      id,
      workspaceId: input.workspaceId,
      email,
      roleId: input.roleId,
      tokenHash,
      status: 'PENDING' as const,
      expiresAt: addDays(now, 7),
      acceptedAt: null,
      invitedById: requester.id,
      isDeleted: false,
    };
    this.store.state.workspaceInvitations.push(invitation);
    new AuditService(this.store).write({
      workspaceId: input.workspaceId,
      actorUserId: requester.id,
      action: prior.length ? 'USER.INVITATION_RESENT' : 'USER.INVITED',
      entityType: 'WorkspaceInvitation',
      entityId: invitation.id,
      metadata: { email, roleId: input.roleId },
    });
    const { tokenHash: _tokenHash, ...safeInvitation } = invitation;
    return { invitation: safeInvitation, invitationToken: token };
  }

  private isLiveInvitation(invitation: WorkspaceInvitation, now: Date) {
    return invitation.status === 'PENDING' && !invitation.isDeleted && invitation.expiresAt > now;
  }

  copyInvitation(requester: User, workspaceId: string, id: string) {
    const { role } = new WorkspaceService(this.store).assertMembership(requester.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    const invitation = this.store.state.workspaceInvitations.find((item) => item.id === id && item.workspaceId === workspaceId);
    if (!invitation || !this.isLiveInvitation(invitation, new Date())) throw notFound('Active workspace invitation');
    const signature = signWorkspaceInvitationShare(invitation.id, invitation.tokenHash);
    if (!signature) throw new AppError('INVITATION_LINK_UNAVAILABLE', 'The invitation link is temporarily unavailable.', 503);
    return { invitationToken: `${invitation.id}.share.${signature}` };
  }

  async findInvitation(token: string, recipientEmail?: string) {
    const share = /^([0-9a-f-]{36})\.share\.([A-Za-z0-9_-]{43})$/.exec(token);
    const selector = share?.[1] ?? /^([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/.exec(token)?.[1];
    const legacy = Boolean(recipientEmail) && /^[A-Za-z0-9_-]{43}$/.test(token);
    const now = new Date();
    const candidates = this.store.state.workspaceInvitations.filter((item) =>
      (selector ? item.id === selector : legacy) && (!recipientEmail || item.email === recipientEmail) && this.isLiveInvitation(item, now));
    for (const candidate of candidates) {
      if (share) {
        const expected = signWorkspaceInvitationShare(candidate.id, candidate.tokenHash);
        if (expected && timingSafeEqual(Buffer.from(expected), Buffer.from(share[2]))) return candidate;
      } else if (await verifyHash(candidate.tokenHash, token)) return candidate;
    }
    throw badRequest('INVITATION_INVALID', 'Invitation is invalid or has expired.');
  }

  async acceptInvitation(user: User, token: string) {
    const invitation = await this.findInvitation(token, normalizeEmail(user.email));
    return this.joinFromInvitation(user, invitation);
  }

  joinFromInvitation(user: User, invitation: WorkspaceInvitation) {
    const now = new Date();
    if (!this.isLiveInvitation(invitation, now) || invitation.email !== normalizeEmail(user.email) ||
      !this.store.state.workspaces.some((item) => item.id === invitation.workspaceId && !item.isDeleted) ||
      !this.store.state.roles.some((item) => item.id === invitation.roleId && item.workspaceId === invitation.workspaceId && !item.isDeleted && !item.isOwnerRole)) {
      throw badRequest('INVITATION_INVALID', 'Invitation is invalid or has expired.');
    }
    if (user.isDeleted || user.status !== 'ACTIVE' || !user.emailVerifiedAt) throw forbidden('Use an active, verified account to accept this invitation.');
    const existing = this.store.state.workspaceMemberships.find((item) => item.workspaceId === invitation.workspaceId && item.userId === user.id);
    if (existing && !existing.isDeleted) {
      throw conflict('MEMBERSHIP_EXISTS', 'User is already a workspace member.');
    }
    invitation.status = 'ACCEPTED';
    invitation.acceptedAt = now;
    const membership = {
      id: existing?.id ?? this.store.id(),
      workspaceId: invitation.workspaceId,
      userId: user.id,
      roleId: invitation.roleId,
      status: 'ACTIVE' as const,
      isDeleted: false,
    };
    if (existing) Object.assign(existing, membership);
    else this.store.state.workspaceMemberships.push(membership);
    new AuditService(this.store).write({
      workspaceId: invitation.workspaceId,
      actorUserId: user.id,
      action: 'USER.INVITATION_ACCEPTED',
      entityType: 'WorkspaceMembership',
      entityId: membership.id,
    });
    return membership;
  }

  private assignableRole(workspaceId: string, roleId: string) {
    const role = this.store.state.roles.find((item) => item.id === roleId && item.workspaceId === workspaceId && !item.isDeleted);
    if (!role) throw badRequest('ROLE_REQUIRED', 'Choose a valid workspace role.');
    if (role.isOwnerRole) throw forbidden('Owner/Admin role cannot be manually assigned.');
    return role;
  }

  manageWorkspaceUser(requester: User, workspaceId: string, kind: 'MEMBER' | 'INVITATION', id: string, roleId?: string) {
    const { role, workspace } = new WorkspaceService(this.store).assertMembership(requester.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    const target = kind === 'MEMBER'
      ? this.store.state.workspaceMemberships.find((item) => item.workspaceId === workspaceId && item.userId === id && !item.isDeleted)
      : this.store.state.workspaceInvitations.find((item) => item.workspaceId === workspaceId && item.id === id && item.status === 'PENDING' && !item.isDeleted);
    if (!target) throw notFound(kind === 'MEMBER' ? 'Workspace member' : 'Workspace invitation');
    if ('userId' in target && (target.userId === requester.id || target.userId === workspace.ownerUserId ||
      this.store.state.roles.some((item) => item.id === target.roleId && item.isOwnerRole) ||
      !this.store.state.users.some((item) => item.id === target.userId && !item.isDeleted && item.meta?.service !== 'AUTOMATION'))) {
      throw forbidden('This workspace member is protected.');
    }
    const beforeData = { roleId: target.roleId, status: target.status, isDeleted: target.isDeleted };
    if (roleId !== undefined) {
      target.roleId = this.assignableRole(workspaceId, roleId).id;
    } else if ('userId' in target) {
      target.isDeleted = true;
    } else {
      target.status = 'REVOKED';
    }
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: requester.id,
      action: roleId !== undefined ? 'USER.ROLE_CHANGED' : kind === 'MEMBER' ? 'USER.REMOVED_FROM_WORKSPACE' : 'USER.INVITATION_REVOKED',
      entityType: kind === 'MEMBER' ? 'WorkspaceMembership' : 'WorkspaceInvitation',
      entityId: target.id,
      beforeData,
      afterData: { roleId: target.roleId, status: target.status, isDeleted: target.isDeleted },
    });
    return { id, roleId: target.roleId, status: target.status };
  }

  /** Members removed from the workspace: their accounts stay, only the membership is recycled. */
  removedMembers(requester: User, workspaceId: string) {
    const { role } = new WorkspaceService(this.store).assertMembership(requester.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    return this.store.state.workspaceMemberships
      .filter((item) => item.workspaceId === workspaceId && item.isDeleted)
      .map((item) => {
        const user = this.store.state.users.find((candidate) => candidate.id === item.userId);
        const memberRole = this.store.state.roles.find((candidate) => candidate.id === item.roleId);
        return user ? { id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email, roleName: memberRole?.name ?? 'Member', roleDeleted: Boolean(memberRole?.isDeleted) } : null;
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }

  changeRemovedMember(requester: User, workspaceId: string, userId: string, action: 'restore' | 'purge') {
    const { role } = new WorkspaceService(this.store).assertMembership(requester.id, workspaceId);
    if (!role.isOwnerRole) throw forbidden();
    const membership = this.store.state.workspaceMemberships.find((item) => item.workspaceId === workspaceId && item.userId === userId && item.isDeleted);
    if (!membership) throw notFound('Removed workspace member');
    if (action === 'restore') {
      const memberRole = this.store.state.roles.find((item) => item.id === membership.roleId);
      if (!memberRole || memberRole.isDeleted) throw conflict('ROLE_DELETED', "Restore this member's role from the roles recycle bin first.");
      membership.isDeleted = false;
    } else {
      this.store.state.workspaceMemberships = this.store.state.workspaceMemberships.filter((item) => item.id !== membership.id);
    }
    new AuditService(this.store).write({
      workspaceId,
      actorUserId: requester.id,
      action: action === 'restore' ? 'USER.RESTORED_TO_WORKSPACE' : 'USER.MEMBERSHIP_PURGED',
      entityType: 'WorkspaceMembership',
      entityId: membership.id,
    });
    return { id: userId };
  }

  updateProfile(requester: User, id: string, input: Partial<Pick<User, 'firstName' | 'lastName' | 'settings' | 'meta'>>) {
    if (requester.id !== id) throw forbidden();
    const user = this.store.state.users.find((item) => item.id === id && !item.isDeleted);
    if (!user) throw notFound('User');
    const before = { ...user };
    // Only profile fields are writable: identity, status and verification never come from the request body.
    if (input.firstName !== undefined) user.firstName = requireText(input.firstName, 'firstName');
    if (input.lastName !== undefined) user.lastName = requireText(input.lastName, 'lastName');
    if (input.settings !== undefined) user.settings = requireObject(input.settings, 'settings');
    if (input.meta !== undefined) {
      const current = (user.meta ?? {}) as Record<string, unknown>;
      const next = input.meta === null ? {} : { ...requireObject(input.meta, 'meta') };
      for (const key of PROTECTED_META) {
        delete next[key];
        if (key in current) next[key] = current[key];
      }
      user.meta = (Object.keys(next).length ? next : null) as User['meta'];
    }
    new AuditService(this.store).write({
      actorUserId: requester.id,
      action: 'USER.PROFILE_UPDATED',
      entityType: 'User',
      entityId: id,
      beforeData: safeUser(before),
      afterData: safeUser(user),
    });
    return safeUser(user);
  }

  softDelete(requester: User, id: string, input: { replacementResponsibleUserId?: string } = {}) {
    if (requester.id !== id) throw forbidden('Workspace owners cannot globally delete another user.');
    this.reassignOrBlockCrmResponsibility(requester, input.replacementResponsibleUserId);
    requester.isDeleted = true;
    new AuditService(this.store).write({ actorUserId: requester.id, action: 'USER.SOFT_DELETED', entityType: 'User', entityId: id });
    return safeUser(requester);
  }

  private reassignOrBlockCrmResponsibility(user: User, replacementResponsibleUserId?: string) {
    const ownedRecords = [
      ...this.store.state.crmLeads.filter((record) => record.responsibleUserId === user.id && !record.isDeleted).map((record) => ({ entityType: 'LEAD', record })),
      ...this.store.state.crmDeals.filter((record) => record.responsibleUserId === user.id && !record.isDeleted).map((record) => ({ entityType: 'DEAL', record })),
      ...this.store.state.crmContacts.filter((record) => record.responsibleUserId === user.id && !record.isDeleted).map((record) => ({ entityType: 'CONTACT', record })),
      ...this.store.state.crmCompanies.filter((record) => record.responsibleUserId === user.id && !record.isDeleted).map((record) => ({ entityType: 'COMPANY', record })),
    ];
    if (ownedRecords.length === 0) return;
    if (!replacementResponsibleUserId) {
      throw conflict('CRM_REASSIGNMENT_REQUIRED', 'CRM records must be reassigned before deleting this user.');
    }
    const affectedWorkspaceIds = Array.from(new Set(ownedRecords.map(({ record }) => record.workspaceId)));
    for (const workspaceId of affectedWorkspaceIds) {
      const replacementMembership = this.store.state.workspaceMemberships.find(
        (membership) =>
          membership.workspaceId === workspaceId &&
          membership.userId === replacementResponsibleUserId &&
          membership.status === 'ACTIVE' &&
          !membership.isDeleted,
      );
      if (!replacementMembership) {
        throw badRequest('CRM_REPLACEMENT_REQUIRED', 'Replacement responsible user must be an active member of every affected workspace.');
      }
    }

    for (const { entityType, record } of ownedRecords) {
      const before = { responsibleUserId: record.responsibleUserId, version: record.version };
      record.responsibleUserId = replacementResponsibleUserId;
      record.version += 1;
      record.updatedAt = new Date();
      new AuditService(this.store).write({
        workspaceId: record.workspaceId,
        actorUserId: user.id,
        action: `CRM.${entityType}.ASSIGNED`,
        entityType: `Crm${entityType === 'COMPANY' ? 'Company' : entityType.charAt(0) + entityType.slice(1).toLowerCase()}`,
        entityId: record.id,
        beforeData: before,
        afterData: { responsibleUserId: replacementResponsibleUserId, version: record.version },
      });
    }
  }
}
