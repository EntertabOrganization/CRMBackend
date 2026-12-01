import { fullApp, verified } from '../../../support/domain';
import { hashSecret, newSecretToken, verifyHash } from '@/src/server/security';

describe('Workspace invitation contract', () => {
  it('requires an assignable workspace role before sending an invitation', async () => {
    const { app, user, workspace, session } = await fullApp();
    const email = 'invited@example.com';
    await expect(app.users.invite(user, { workspaceId: workspace.id, email, roleId: '' })).rejects.toMatchObject({ code: 'ROLE_REQUIRED' });
    await expect(app.users.invite(user, { workspaceId: workspace.id, email, roleId: session.role!.id })).rejects.toMatchObject({ status: 403 });
    expect(app.store.state.workspaceInvitations).toHaveLength(0);
    expect(app.mailer.sent.some((mail) => mail.to === email)).toBe(false);
  });

  it('stores a hash with seven-day expiry and invalidates the previous token on resend', async () => {
    const { app, user, workspace } = await fullApp();
    const role = app.roles.create(user, workspace.id, { name: 'Workspace invited user' });
    const email = 'invited@example.com';
    const start = Date.now();
    const first = await app.users.invite(user, { workspaceId: workspace.id, roleId: role.id, email });
    const row = app.store.state.workspaceInvitations[0];
    expect(row.tokenHash).not.toBe(first.invitationToken);
    expect(await verifyHash(row.tokenHash, first.invitationToken)).toBe(true);
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(start + 7 * 86_400_000);
    const second = await app.users.invite(user, { workspaceId: workspace.id, roleId: role.id, email });
    await expect(app.auth.inspectInvitation(first.invitationToken)).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(app.auth.inspectInvitation(second.invitationToken)).resolves.toEqual({ email, hasAccount: false });
  });

  it('accepts with the matching existing account and preserves its other membership', async () => {
    const { app, user, workspace } = await fullApp();
    const target = await verified(app, 'existing');
    const other = await verified(app, 'wrong-account');
    const role = app.roles.create(user, workspace.id, { name: 'Workspace invited user' });
    const { invitationToken } = await app.users.invite(user, { workspaceId: workspace.id, roleId: role.id, email: target.user.email.toUpperCase() });
    await expect(app.users.acceptInvitation(other.user, invitationToken)).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(app.auth.completeInvitation(invitationToken, { password: 'WrongPassword1' })).rejects.toMatchObject({ status: 401 });
    const session = await app.auth.completeInvitation(invitationToken, { password: 'Password1' });
    expect(session.user.id).toBe(target.user.id);
    expect(session.workspace?.id).toBe(workspace.id);
    expect(session.role?.id).toBe(role.id);
    expect(app.store.state.users.filter((candidate) => candidate.email === target.user.email)).toHaveLength(1);
    app.users.manageWorkspaceUser(user, workspace.id, 'MEMBER', target.user.id);
    expect(app.workspaces.assertMembership(target.user.id, target.workspace.id).workspace.id).toBe(target.workspace.id);
  });

  it('creates a verified profile and membership with the selected role on first use', async () => {
    const { app, user, workspace } = await fullApp();
    const role = app.roles.create(user, workspace.id, { name: 'Workspace invited user' });
    const email = 'new-member@example.com';
    const { invitationToken } = await app.users.invite(user, { workspaceId: workspace.id, roleId: role.id, email });
    const input = { firstName: 'New', lastName: 'Member', password: 'StrongPassword1' };
    await expect(app.auth.completeInvitation(invitationToken, { ...input, password: 'weak' })).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
    const completed = await app.auth.completeInvitation(invitationToken, input);
    expect(completed.user).toMatchObject({ email, firstName: 'New', lastName: 'Member', status: 'ACTIVE', emailVerifiedAt: expect.any(Date) });
    expect(completed.membership).toMatchObject({ workspaceId: workspace.id, roleId: role.id });
    expect(app.store.state.workspaces).toHaveLength(1);
    await expect(app.auth.completeInvitation(invitationToken, input)).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(app.auth.signin(email, input.password)).resolves.toMatchObject({ user: { id: completed.user.id } });
  });

  it('copies an older pending invitation without renewing it and invalidates all links on revoke', async () => {
    const { app, user, workspace } = await fullApp();
    const foreign = await verified(app, 'other-workspace-owner');
    const role = app.roles.create(user, workspace.id, { name: 'Workspace invited user' });
    const email = 'legacy-invite@example.com';
    const { invitation } = await app.users.invite(user, { workspaceId: workspace.id, roleId: role.id, email });
    const row = app.store.state.workspaceInvitations.find((item) => item.id === invitation.id)!;
    row.tokenHash = await hashSecret(newSecretToken());
    const { invitationToken } = app.users.copyInvitation(user, workspace.id, row.id);
    expect(() => app.users.copyInvitation(foreign.user, foreign.workspace.id, row.id)).toThrow();
    expect(row.expiresAt).toEqual(invitation.expiresAt);
    await expect(app.auth.inspectInvitation(invitationToken)).resolves.toMatchObject({ email });
    await expect(app.auth.inspectInvitation(invitationToken.slice(0, -1) + (invitationToken.endsWith('A') ? 'B' : 'A'))).rejects.toMatchObject({ code: 'INVITATION_INVALID' });

    const expires = row.expiresAt;
    row.expiresAt = new Date(0);
    expect(() => app.users.copyInvitation(user, workspace.id, row.id)).toThrow();
    await expect(app.auth.inspectInvitation(invitationToken)).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    row.expiresAt = expires;
    app.users.manageWorkspaceUser(user, workspace.id, 'INVITATION', row.id);
    await expect(app.auth.inspectInvitation(invitationToken)).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });
});
