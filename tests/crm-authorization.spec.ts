import type { PermissionScope, User } from '@/src/server/domain';
import { AccessService } from '@/src/server/access-service';
import { verifiedUser } from './helpers';

type App = Awaited<ReturnType<typeof verifiedUser>>['app'];

async function inviteMember(
  app: App,
  owner: User,
  workspaceId: string,
  roleId: string,
  email: string,
) {
  const invitation = await app.users.invite(owner, { workspaceId, email, roleId });
  const signup = await app.auth.signup({ firstName: 'Member', lastName: 'User', email, password: 'Password1' });
  await app.auth.verifyEmail(signup.verificationToken);
  const user = app.store.state.users.find((candidate) => candidate.email === email)!;
  await app.users.acceptInvitation(user, invitation.invitationToken);
  return user;
}

function roleWithPermissions(
  app: App,
  owner: User,
  workspaceId: string,
  name: string,
  permissions: { permissionId: string; scope: PermissionScope }[],
) {
  const role = app.roles.create(owner, workspaceId, { name });
  app.roles.replacePermissions(owner, workspaceId, role.id, permissions);
  return role;
}

describe('CRM responsibility and observers', () => {
  it('enforces pipeline-specific read, edit and recycle scopes by role', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const role = roleWithPermissions(app, owner, workspace.id, 'Pipeline operator', [
      { permissionId: 'crm.lead.read', scope: 'WORKSPACE' },
      { permissionId: 'crm.lead.update', scope: 'WORKSPACE' },
      { permissionId: 'crm.lead.delete', scope: 'WORKSPACE' },
    ]);
    const member = await inviteMember(app, owner, workspace.id, role.id, 'pipeline-operator@example.com');
    const own = app.crm.createLead(owner, workspace.id, { title: 'Own lead', responsibleUserId: member.id });
    const other = app.crm.createLead(owner, workspace.id, { title: 'Other lead' });
    expect(() => app.crm.setPipelineAccess(member, workspace.id, own.pipelineId, role.id, { read: 'OWN' })).toThrow();
    app.crm.setPipelineAccess(owner, workspace.id, own.pipelineId, role.id, { read: 'OWN', update: 'NONE', delete: 'OWN' });
    expect(app.crmCore.canReadRecord(member, workspace.id, 'LEAD', own.id)).toBe(true);
    expect(app.crmCore.canReadRecord(member, workspace.id, 'LEAD', other.id)).toBe(false);
    const access = new AccessService(app.store);
    const actor = access.actor(member, workspace.id);
    expect(access.canAccessCrmRecord(actor, 'LEAD', other.id, 'read')).toBe(false);
    expect(access.canAccessCrmRecord(actor, 'LEAD', own.id, 'update')).toBe(false);
    expect(() => app.crmCore.updateRecord(member, workspace.id, 'LEAD', own.id, { expectedVersion: own.version, title: 'Edited' })).toThrow();
    app.crmCore.softDeleteLead(owner, workspace.id, own.id);
    app.crmCore.softDeleteLead(owner, workspace.id, other.id);
    expect(app.crmCore.recycleBin(member, workspace.id, 'LEAD').map(({ id }) => id)).toEqual([own.id]);
    expect(() => app.crmCore.changeRecycledRecords(member, workspace.id, 'LEAD', 'purge', [own.id, other.id])).toThrow();
    expect(app.crmCore.recycleBin(owner, workspace.id, 'LEAD')).toHaveLength(2);
    expect(app.crmCore.changeRecycledRecords(member, workspace.id, 'LEAD', 'purge', [own.id])).toEqual({ count: 1 });
    expect(app.store.state.crmLeads.some(({ id }) => id === own.id)).toBe(false);
  });

  it('restores and permanently purges soft-deleted deals through the recycle bin', async () => {
    const { app, user, workspace } = await verifiedUser();
    const company = app.crmCore.createCompany(user, workspace.id, { name: 'Recycle customer' });
    const deal = app.crm.createDeal(user, workspace.id, { title: 'Recoverable deal', companyId: company.id });
    expect(() => app.crmCore.changeRecycledRecords(user, workspace.id, 'DEAL', 'purge', [deal.id])).toThrow();
    app.crmCore.softDeleteDeal(user, workspace.id, deal.id);
    expect(app.crmCore.recycleBin(user, workspace.id, 'DEAL').map(({ id }) => id)).toEqual([deal.id]);
    app.crmCore.changeRecycledRecords(user, workspace.id, 'DEAL', 'restore', [deal.id]);
    expect(app.crmCore.getRecord(user, workspace.id, 'DEAL', deal.id)).toMatchObject({ title: deal.title, isDeleted: false });
    app.crmCore.softDeleteDeal(user, workspace.id, deal.id);
    app.crmCore.changeRecycledRecords(user, workspace.id, 'DEAL', 'purge', [deal.id, deal.id]);
    expect(app.crmCore.recycleBin(user, workspace.id, 'DEAL')).toEqual([]);
    expect(app.store.state.crmDeals.some(({ id }) => id === deal.id)).toBe(false);
  });

  it('requires Deal delete permission and its ownership scope before mutation or audit', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const readerRole = roleWithPermissions(app, owner, workspace.id, 'Read only', [{ permissionId: 'crm.deal.read', scope: 'WORKSPACE' }]);
    const deleterRole = roleWithPermissions(app, owner, workspace.id, 'Own deletion', [{ permissionId: 'crm.deal.delete', scope: 'OWN' }]);
    const reader = await inviteMember(app, owner, workspace.id, readerRole.id, 'delete-reader@example.com');
    const deleter = await inviteMember(app, owner, workspace.id, deleterRole.id, 'delete-owner@example.com');
    const company = app.crmCore.createCompany(owner, workspace.id, { name: 'Customer' });
    const foreignOwned = app.crm.createDeal(owner, workspace.id, { title: 'Owner Deal', companyId: company.id });
    const own = app.crm.createDeal(owner, workspace.id, { title: 'Member Deal', companyId: company.id, responsibleUserId: deleter.id });
    const auditCount = app.store.state.auditLogs.length;
    expect(() => app.crmCore.softDeleteDeal(reader, workspace.id, own.id)).toThrow('Permission denied.');
    expect(() => app.crmCore.softDeleteDeal(deleter, workspace.id, foreignOwned.id)).toThrow('Permission denied.');
    expect(own.isDeleted).toBe(false); expect(foreignOwned.isDeleted).toBe(false);
    expect(app.store.state.auditLogs).toHaveLength(auditCount);
    expect(app.crmCore.softDeleteDeal(deleter, workspace.id, own.id)).toMatchObject({ isDeleted: true, deletedByUserId: deleter.id });
    expect(app.store.state.auditLogs).toHaveLength(auditCount + 1);
  });
  it('interprets OWN scope only as current responsibleUserId', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const role = roleWithPermissions(app, owner, workspace.id, 'Own CRM Reader', [{ permissionId: 'crm.lead.read', scope: 'OWN' }]);
    const member = await inviteMember(app, owner, workspace.id, role.id, 'crm-own-reader@example.com');
    const ownedByOwner = app.crm.createLead(owner, workspace.id, { title: 'Owner lead' });
    const ownedByMember = app.crm.createLead(owner, workspace.id, { title: 'Member lead', responsibleUserId: member.id });

    expect(app.crmCore.canReadRecord(member, workspace.id, 'LEAD', ownedByOwner.id)).toBe(false);
    expect(app.crmCore.canReadRecord(member, workspace.id, 'LEAD', ownedByMember.id)).toBe(true);

    app.crmCore.assignRecord(owner, workspace.id, 'LEAD', ownedByMember.id, {
      responsibleUserId: owner.id,
      expectedVersion: ownedByMember.version,
    });

    expect(app.crmCore.canReadRecord(member, workspace.id, 'LEAD', ownedByMember.id)).toBe(false);
  });

  it('requires entity assign permission and active same-workspace target membership', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const readOnlyRole = roleWithPermissions(app, owner, workspace.id, 'Read Only CRM', [{ permissionId: 'crm.lead.read', scope: 'WORKSPACE' }]);
    const assignRole = roleWithPermissions(app, owner, workspace.id, 'Lead Assigner', [{ permissionId: 'crm.lead.assign', scope: 'WORKSPACE' }]);
    const readOnly = await inviteMember(app, owner, workspace.id, readOnlyRole.id, 'crm-readonly@example.com');
    const assigner = await inviteMember(app, owner, workspace.id, assignRole.id, 'crm-assigner@example.com');
    const foreign = await verifiedUser();
    const lead = app.crm.createLead(owner, workspace.id, { title: 'Assignment lead' });

    expect(() =>
      app.crmCore.assignRecord(readOnly, workspace.id, 'LEAD', lead.id, {
        responsibleUserId: readOnly.id,
        expectedVersion: lead.version,
      }),
    ).toThrow('Permission denied.');
    expect(() =>
      app.crmCore.assignRecord(assigner, workspace.id, 'LEAD', lead.id, {
        responsibleUserId: foreign.user.id,
        expectedVersion: lead.version,
      }),
    ).toThrow('Workspace member was not found.');

    const assigned = app.crmCore.assignRecord(assigner, workspace.id, 'LEAD', lead.id, {
      responsibleUserId: readOnly.id,
      expectedVersion: lead.version,
    });

    expect(assigned.responsibleUserId).toBe(readOnly.id);
    expect(app.store.state.auditLogs.some((log) => log.action === 'CRM.LEAD.ASSIGNED' && log.entityId === lead.id)).toBe(true);
  });

  it('lets observers read a specific record without granting transition access', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const observerRole = roleWithPermissions(app, owner, workspace.id, 'Observer Role', [
      { permissionId: 'crm.lead.read', scope: 'OWN' },
      { permissionId: 'crm.lead.transition', scope: 'OWN' },
    ]);
    const observer = await inviteMember(app, owner, workspace.id, observerRole.id, 'crm-observer@example.com');
    const lead = app.crm.createLead(owner, workspace.id, { title: 'Observed lead' });
    const pipeline = app.store.state.crmPipelines.find((item) => item.workspaceId === workspace.id && item.entityType === 'LEAD' && item.isDefault)!;
    const success = app.store.state.crmStages.find((item) => item.pipelineId === pipeline.id && item.semanticType === 'SUCCESS')!;

    expect(app.crmCore.canReadRecord(observer, workspace.id, 'LEAD', lead.id)).toBe(false);
    app.crmCore.addObserver(owner, workspace.id, 'LEAD', lead.id, observer.id);

    expect(app.crmCore.canReadRecord(observer, workspace.id, 'LEAD', lead.id)).toBe(true);
    expect(() =>
      app.crm.transitionLead(observer, workspace.id, lead.id, {
        expectedVersion: lead.version,
        targetStageId: success.id,
      }),
    ).toThrow('Permission denied.');

    app.crmCore.removeObserver(owner, workspace.id, 'LEAD', lead.id, observer.id);
    expect(app.crmCore.canReadRecord(observer, workspace.id, 'LEAD', lead.id)).toBe(false);
  });

  it('exposes limited linked customer summaries on readable Deals without granting full customer record access', async () => {
    const { app, user: owner, workspace } = await verifiedUser();
    const dealReaderRole = roleWithPermissions(app, owner, workspace.id, 'Deal Reader Only', [
      { permissionId: 'crm.deal.read', scope: 'OWN' },
    ]);
    const dealReader = await inviteMember(app, owner, workspace.id, dealReaderRole.id, 'crm-deal-reader@example.com');
    const company = app.crmCore.createCompany(owner, workspace.id, {
      name: 'Limited Company',
      communications: [{ type: 'EMAIL', value: 'customer@example.com' }],
      addressLine1: '12 Customer St',
      city: 'Cairo',
    });
    const contact = app.crmCore.createContact(owner, workspace.id, {
      firstName: 'Limited',
      lastName: 'Contact',
      communications: [{ type: 'PHONE', value: '+20 100 123 4567' }],
    });
    const deal = app.crm.createDeal(owner, workspace.id, {
      title: 'Readable deal',
      responsibleUserId: dealReader.id,
      companyId: company.id,
      contactIds: [contact.id],
    });

    expect(app.crmCore.canReadRecord(dealReader, workspace.id, 'DEAL', deal.id)).toBe(true);
    expect(app.crmCore.canReadRecord(dealReader, workspace.id, 'COMPANY', company.id)).toBe(false);
    expect(app.crmCore.canReadRecord(dealReader, workspace.id, 'CONTACT', contact.id)).toBe(false);

    const detail = app.crmCore.getDealDetail(dealReader, workspace.id, deal.id);

    expect(detail.customerSummary.company).toEqual(
      expect.objectContaining({
        id: company.id,
        name: 'Limited Company',
        communications: [expect.objectContaining({ type: 'EMAIL', value: 'customer@example.com' })],
        address: expect.objectContaining({ addressLine1: '12 Customer St', city: 'Cairo' }),
      }),
    );
    expect(detail.customerSummary.contacts).toEqual([
      expect.objectContaining({
        id: contact.id,
        displayName: 'Limited Contact',
        communications: [expect.objectContaining({ type: 'PHONE', value: '+20 100 123 4567' })],
      }),
    ]);
    expect(app.crmCore.canReadRecord(dealReader, workspace.id, 'COMPANY', company.id)).toBe(false);
    expect(app.crmCore.canReadRecord(dealReader, workspace.id, 'CONTACT', contact.id)).toBe(false);
  });
});
