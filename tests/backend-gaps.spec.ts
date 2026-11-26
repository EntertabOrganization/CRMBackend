import { accountMailBody, AccountMailService } from '@/src/server/mail-delivery';
import { openApiDocument } from '@/src/server/openapi';
import { PERMISSION_CATALOG } from '@/src/server/permissions';
import { testApp, verifiedUser } from './helpers';

const person = { firstName: 'Nora', lastName: 'Ali', email: 'nora@example.com', password: 'Password1' };

describe('email verification codes', () => {
  it('activates the account once with the emailed five-digit code', async () => {
    const app = testApp();
    await app.auth.signup(person);
    const code = app.mailer.sent[0].code!;
    expect(code).toMatch(/^\d{5}$/);
    expect(app.store.state.emailVerificationTokens[0].codeHash).not.toContain(code);
    const outcome = await app.auth.verifyEmailCode('NORA@example.com', code);
    expect('session' in outcome && outcome.session.user.status).toBe('ACTIVE');
    expect(await app.auth.verifyEmailCode(person.email, code)).toMatchObject({ failure: { code: 'CODE_INVALID' } });
  });

  it('blocks the code after five wrong attempts and answers the same for unknown emails', async () => {
    const app = testApp();
    await app.auth.signup(person);
    const code = app.mailer.sent[0].code!;
    const wrong = code === '00000' ? '11111' : '00000';
    const failures = [];
    for (let i = 0; i < 5; i += 1) failures.push(await app.auth.verifyEmailCode(person.email, wrong));
    expect(await app.auth.verifyEmailCode(person.email, code)).toMatchObject({ failure: { code: 'CODE_INVALID' } });
    const unknown = await app.auth.verifyEmailCode('nobody@example.com', code);
    expect('failure' in unknown && unknown.failure.message).toBe('failure' in failures[0] && failures[0].failure.message);
  });

  it('rejects expired codes and replaces the code on resend', async () => {
    const app = testApp();
    await app.auth.signup(person);
    const first = app.mailer.sent[0].code!;
    app.store.state.emailVerificationTokens[0].codeExpiresAt = new Date(Date.now() - 1);
    expect(await app.auth.verifyEmailCode(person.email, first)).toHaveProperty('failure');
    await app.auth.resendVerification(person.email);
    expect(app.store.state.emailVerificationTokens[0].consumedAt).toBeTruthy();
    expect(await app.auth.verifyEmailCode(person.email, app.mailer.sent[1].code!)).toHaveProperty('session');
  });
});

describe('private profile data', () => {
  it('stores phone and birth date and shows them only to the account owner', async () => {
    const app = testApp();
    const result = await app.auth.signup({ ...person, phone: '+20 100 555 0199', dateOfBirth: '1990-02-28' });
    expect(JSON.stringify(result.user)).not.toContain('1990');
    expect(JSON.stringify(app.store.state.auditLogs)).not.toContain('555 0199');
    await app.auth.verifyEmail(result.verificationToken);
    expect(app.auth.me(result.user.id).profile).toEqual({ phone: '+20 100 555 0199', dateOfBirth: '1990-02-28' });
  });

  it.each([{ phone: 'abc' }, { phone: '12' }, { dateOfBirth: '2026-02-30' }, { dateOfBirth: '2999-01-01' }, { dateOfBirth: '1 Jan 1990' }])('rejects %j', async (extra) => {
    await expect(testApp().auth.signup({ ...person, ...extra })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
  });

  it('does not let a profile update change identity, status or server-owned metadata', async () => {
    const { app, user } = await verifiedUser();
    const body = { firstName: 'New', email: 'taken@example.com', status: 'SUSPENDED', isDeleted: true, id: 'x', meta: { service: 'AUTOMATION', theme: 'dark' } };
    app.users.updateProfile(user, user.id, body as never);
    expect(user).toMatchObject({ firstName: 'New', email: 'faris@example.com', status: 'ACTIVE', isDeleted: false, meta: { theme: 'dark' } });
    expect(user.meta).not.toHaveProperty('service');
  });

  it('does not expose accounts outside the workspace', async () => {
    const { app, user, workspace } = await verifiedUser();
    const other = await app.auth.signup(person);
    expect(() => app.users.get(user, other.user.id, workspace.id)).toThrow();
  });
});

describe('account email', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

  it('links to the frontend and includes the code', () => {
    process.env.APP_FRONTEND_URL = 'https://crm.example.com/ignored';
    const body = accountMailBody('verify', 'a+b/c', '01234');
    expect(body).toContain('https://crm.example.com/verify?token=a%2Bb%2Fc');
    expect(body).toContain('01234');
    expect(accountMailBody('reset', 't')).toContain('https://crm.example.com/reset-password?token=t');
    expect(accountMailBody('invite', 't')).toContain('https://crm.example.com/accept-invitation?token=t');
  });

  it('does not keep secrets in memory in production without a provider and reports the gap', async () => {
    Object.assign(process.env, { NODE_ENV: 'production', NOTIFICATION_EMAIL_PROVIDER: 'SANDBOX' });
    delete process.env.TEST_MAILBOX_FILE;
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const mail = new AccountMailService();
    await mail.sendPasswordResetEmail('a@example.com', 'secret-token');
    expect(mail.sent).toEqual([]);
    const logged = log.mock.calls.flat().join(' ');
    expect(logged).toContain('NOTIFICATION_EMAIL_PROVIDER');
    expect(logged).not.toMatch(/secret-token|a@example/);
  });

  it('sends through the configured provider and never logs the token on failure', async () => {
    const providers = await import('@/src/server/suite/providers');
    Object.assign(process.env, { NOTIFICATION_EMAIL_PROVIDER: 'SMTP', NOTIFICATION_EMAIL_FROM: 'crm@example.com', NOTIFICATION_EMAIL_SECRET_REF: 'env:X', APP_FRONTEND_URL: 'https://crm.example.com' });
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const send = jest.fn().mockResolvedValueOnce({ accepted: true, retryable: false }).mockRejectedValueOnce(new Error('connection refused'));
    jest.spyOn(providers, 'marketingSender').mockReturnValue({ send } as never);
    const mail = new AccountMailService();
    await mail.sendPasswordResetEmail('a@example.com', 'secret-token');
    await mail.sendPasswordResetEmail('a@example.com', 'secret-token');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][1]).toMatchObject({ destination: 'a@example.com', senderAddress: 'crm@example.com', body: expect.stringContaining('secret-token') });
    expect(mail.sent).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.flat().join(' ')).not.toMatch(/secret-token|a@example/);
  });
});

describe('lost reasons', () => {
  it('are seeded, manageable and usable when a lead is lost', async () => {
    const { app, user, workspace } = await verifiedUser();
    const reasons = app.crm.listLostReasons(user, workspace.id);
    expect(reasons.length).toBeGreaterThan(1);
    const created = app.crm.createLostReason(user, workspace.id, { name: ' Timing ' });
    expect(created).toMatchObject({ name: 'Timing', isActive: true, isSystem: false });
    expect(() => app.crm.createLostReason(user, workspace.id, { name: 'timing' })).toThrow(expect.objectContaining({ code: 'CRM_LOST_REASON_EXISTS' }));
    expect(() => app.crm.createLostReason(user, workspace.id, {})).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    app.crm.updateLostReason(user, workspace.id, created.id, { isActive: false });
    expect(app.crm.listLostReasons(user, workspace.id).map((item) => item.id)).not.toContain(created.id);
    expect(app.crm.createLostReason(user, workspace.id, { name: 'Timing' }).id).toBe(created.id);
    for (const reason of reasons) app.crm.updateLostReason(user, workspace.id, reason.id, { isActive: false });
    expect(() => app.crm.updateLostReason(user, workspace.id, created.id, { isActive: false })).toThrow(expect.objectContaining({ code: 'CRM_LOST_REASON_LAST' }));
    const lead = app.crm.createLead(user, workspace.id, { title: 'Lead' } as never);
    const lost = app.store.state.crmStages.find((stage) => stage.workspaceId === workspace.id && stage.name === 'Disqualified')!;
    expect(app.crm.transitionLead(user, workspace.id, lead.id, { expectedVersion: lead.version, targetStageId: lost.id, lostReasonId: created.id } as never)).toMatchObject({ lostReasonId: created.id });
  });

  it('are isolated between workspaces and need pipeline management', async () => {
    const { app, user, workspace } = await verifiedUser();
    const other = await app.auth.signup(person);
    await app.auth.verifyEmail(other.verificationToken);
    const stranger = app.store.state.users[1];
    expect(() => app.crm.listLostReasons(stranger, workspace.id)).toThrow();
    expect(() => app.crm.createLostReason(stranger, workspace.id, { name: 'X' })).toThrow();
    const own = app.crm.listLostReasons(user, workspace.id)[0];
    expect(() => app.crm.updateLostReason(stranger, app.store.state.workspaces[1].id, own.id, { name: 'X' })).toThrow();
  });
});

describe('customer details and deletion', () => {
  it('returns communications and linked companies, and soft deletes only with permission', async () => {
    const { app, user, workspace } = await verifiedUser();
    const company = app.crmCore.createCompany(user, workspace.id, { name: 'Acme', communications: [{ type: 'PHONE', value: '+201005550199', isPrimary: true }] } as never);
    const contact = app.crmCore.createContact(user, workspace.id, { firstName: 'Omar', lastName: 'Hassan', communications: [{ type: 'EMAIL', value: 'omar@example.com', isPrimary: true }] } as never);
    app.crmCore.linkContactCompany(user, workspace.id, { contactId: contact.id, companyId: company.id });
    expect(app.crmCore.withContactDetails(user, workspace.id, [contact])[0]).toMatchObject({
      communications: [{ type: 'EMAIL', value: 'omar@example.com', isPrimary: true }], companies: [{ companyId: company.id, name: 'Acme' }],
    });
    expect(app.crmCore.withCompanyDetails(workspace.id, [company])[0].communications).toHaveLength(1);

    const role = app.roles.create(user, workspace.id, { name: 'No delete' });
    const member = await app.auth.signup(person);
    await app.auth.verifyEmail(member.verificationToken);
    const memberUser = app.store.state.users[1];
    app.store.state.workspaceMemberships.push({ id: app.store.id(), workspaceId: workspace.id, userId: memberUser.id, roleId: role.id, status: 'ACTIVE', isDeleted: false });
    expect(() => app.crmCore.softDeleteContact(memberUser, workspace.id, contact.id)).toThrow();
    expect(() => app.crmCore.softDeleteCompany(memberUser, workspace.id, company.id)).toThrow();
    expect(app.crmCore.softDeleteContact(user, workspace.id, contact.id)).toMatchObject({ isDeleted: true });
  });
});

describe('owner grants and input validation', () => {
  it('seeds explicit grants when a workspace is created', async () => {
    const app = testApp();
    const signup = await app.auth.signup(person);
    const session = await app.auth.verifyEmail(signup.verificationToken);
    const keyOf = (id: string) => app.store.state.permissions.find((permission) => permission.id === id)!.key;
    const granted = app.store.state.rolePermissions.filter((item) => item.roleId === session.role!.id).map((item) => keyOf(item.permissionId));
    expect(granted).toHaveLength(new Set(granted).size);
    expect(new Set(granted)).toEqual(new Set(PERMISSION_CATALOG));
  });

  it('answers empty bodies with a validation error', async () => {
    const { app, user, workspace } = await verifiedUser();
    const invalid = expect.objectContaining({ status: 400 });
    expect(() => app.departments.create(user, workspace.id, {} as never)).toThrow(invalid);
    expect(() => app.roles.create(user, workspace.id, {} as never)).toThrow(invalid);
    expect(() => app.crmCore.createSource(user, workspace.id, {} as never)).toThrow(invalid);
  });

  it('documents the new endpoints', () => {
    const paths = openApiDocument.paths as Record<string, unknown>;
    expect(paths['/crm/lost-reasons']).toHaveProperty('post');
    expect(paths['/crm/lost-reasons/{id}']).toHaveProperty('patch');
    expect(paths['/crm/contacts/{id}']).toHaveProperty('delete');
    expect(paths['/crm/deals/{id}']).toHaveProperty('delete');
    expect(paths['/auth/accept-invitation']).toHaveProperty('post');
  });
});
