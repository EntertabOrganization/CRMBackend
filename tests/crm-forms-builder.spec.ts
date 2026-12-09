import { actorOf, expectAppError, fullApp, otherTenant } from './support/domain';

describe('CRM Forms builder, capture, and access modes', () => {
  it('captures a LEAD into the chosen pipeline and stage with mapped standard and custom fields', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);

    const { pipeline, stages } = app.crm.createPipeline(user, workspace.id, {
      entityType: 'LEAD',
      name: 'Inbound Web Leads',
      stages: [
        { name: 'Inbox', semanticType: 'PROGRESS', isDefault: true },
        { name: 'Marketing Qualified', semanticType: 'PROGRESS' },
        { name: 'Converted', semanticType: 'SUCCESS' },
        { name: 'Disqualified', semanticType: 'FAILURE' },
      ],
    });
    const mqlStage = stages.find((s) => s.name === 'Marketing Qualified')!;

    app.fields.definitions.create(user, workspace.id, {
      entityType: 'LEAD',
      label: 'Referral Code',
      code: 'referral_code',
      fieldType: 'TEXT',
      availableInForms: true,
    });

    const form = app.commercialPack.forms.create(actor, {
      name: 'Demo Request Form',
      description: 'Request a tailored demo',
      mode: 'CRM_CAPTURE',
      accessMode: 'PUBLIC',
      branding: { primaryColor: '#4F7A6A', secondaryColor: '#94B3A7', logoUrl: null },
      pages: [
        {
          id: 'pg_1',
          title: 'Page 1',
          sections: [{ id: 'sec_1', title: 'Contact Details' }],
        },
      ],
      fields: [
        { key: 'inquiry_title', label: 'Subject', type: 'TEXT', page: 1, order: 1, required: true, sectionId: 'sec_1' },
        { key: 'full_name', label: 'Full Name', type: 'TEXT', page: 1, order: 2, required: true, sectionId: 'sec_1' },
        { key: 'work_email', label: 'Work Email', type: 'EMAIL', page: 1, order: 3, required: true, sectionId: 'sec_1' },
        { key: 'phone_num', label: 'Phone', type: 'PHONE', page: 1, order: 4, required: false, sectionId: 'sec_1' },
        { key: 'company', label: 'Company', type: 'TEXT', page: 1, order: 5, required: false, sectionId: 'sec_1' },
        { key: 'notes', label: 'Comments', type: 'TEXTAREA', page: 1, order: 6, required: false, sectionId: 'sec_1' },
        { key: 'ref_code', label: 'Referral Code', type: 'TEXT', page: 1, order: 7, required: false, sectionId: 'sec_1' },
      ],
      captureRecipe: [
        {
          key: 'lead_step',
          entityType: 'LEAD',
          duplicateStrategy: 'ALWAYS_CREATE_NEW',
          pipelineId: pipeline.id,
          stageId: mqlStage.id,
          mappings: {
            title: 'inquiry_title',
            name: 'full_name',
            email: 'work_email',
            phone: 'phone_num',
            companyName: 'company',
            comments: 'notes',
            'custom.referral_code': 'ref_code',
          },
        },
      ],
    });

    const published = app.commercialPack.forms.publish(actor, form.id);
    expect(published.status).toBe('PUBLISHED');

    const rawSubmission = app.commercialPack.forms.submit(
      published.publicKey,
      {
        inquiry_title: 'Enterprise CRM Demo',
        full_name: 'Nadia Karim',
        work_email: 'nadia@acme.io',
        phone_num: '+1 555 234 5678',
        company: 'Acme Corp',
        notes: 'Looking for 50 seats',
        ref_code: 'PARTNER-42',
      },
      { processImmediately: true },
    );

    const submission = app.commercialPack.forms.getSubmission(actor, form.id, rawSubmission.id);
    expect(submission.processingStatus).toBe('SUCCEEDED');
    expect(submission.bindings).toHaveLength(1);
    expect(submission.bindings[0]).toMatchObject({ entityType: 'LEAD', action: 'CREATED' });

    const lead = app.store.state.crmLeads.find((l) => l.id === submission.bindings[0].entityId)!;
    expect(lead).toBeDefined();
    expect(lead.pipelineId).toBe(pipeline.id);
    expect(lead.stageId).toBe(mqlStage.id);
    expect(lead.title).toBe('Enterprise CRM Demo');
    expect(lead.firstName).toBe('Nadia');
    expect(lead.lastName).toBe('Karim');
    expect(lead.companyName).toBe('Acme Corp');
    expect(lead.sourceDescription).toBe('Looking for 50 seats');

    const comms = app.store.state.crmLeadCommunications.filter((c) => c.leadId === lead.id);
    expect(comms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'EMAIL', normalizedValue: 'nadia@acme.io' }),
        expect.objectContaining({ type: 'PHONE', normalizedValue: '+15552345678' }),
      ]),
    );

    const decorated = app.fields.decorate(actor, 'LEAD', [lead])[0];
    expect(decorated.customFields.referral_code).toBe('PARTNER-42');

    const fetched = app.commercialPack.forms.get(actor, form.id);
    expect(fetched.responsesCount).toBe(1);
  });

  it('captures a DEAL into the chosen pipeline and stage and auto-links customer contact/company', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);

    const { pipeline, stages } = app.crm.createPipeline(user, workspace.id, {
      entityType: 'DEAL',
      name: 'Enterprise Sales',
      stages: [
        { name: 'Discovery', semanticType: 'PROGRESS', isDefault: true },
        { name: 'Proposal', semanticType: 'PROGRESS' },
        { name: 'Closed Won', semanticType: 'SUCCESS' },
        { name: 'Closed Lost', semanticType: 'FAILURE' },
      ],
    });
    const proposalStage = stages.find((s) => s.name === 'Proposal')!;

    const form = app.commercialPack.forms.create(actor, {
      name: 'Enterprise Quote Form',
      mode: 'CRM_CAPTURE',
      accessMode: 'PUBLIC',
      fields: [
        { key: 'deal_name', label: 'Project Name', type: 'TEXT', page: 1, order: 1, required: true },
        { key: 'buyer_name', label: 'Your Name', type: 'TEXT', page: 1, order: 2, required: true },
        { key: 'buyer_email', label: 'Email', type: 'EMAIL', page: 1, order: 3, required: true },
        { key: 'org', label: 'Organization', type: 'TEXT', page: 1, order: 4, required: true },
        { key: 'budget', label: 'Budget', type: 'NUMBER', page: 1, order: 5, required: false },
      ],
      captureRecipe: [
        {
          key: 'deal_step',
          entityType: 'DEAL',
          duplicateStrategy: 'ALWAYS_CREATE_NEW',
          pipelineId: pipeline.id,
          stageId: proposalStage.id,
          mappings: {
            title: 'deal_name',
            name: 'buyer_name',
            email: 'buyer_email',
            companyName: 'org',
            amount: 'budget',
          },
        },
      ],
    });

    const published = app.commercialPack.forms.publish(actor, form.id);
    const rawSubmission = app.commercialPack.forms.submit(
      published.publicKey,
      {
        deal_name: 'Global Rollout Q4',
        buyer_name: 'Omar Tarek',
        buyer_email: 'omar@globex.com',
        org: 'Globex Inc',
        budget: 25000,
      },
      { processImmediately: true },
    );

    const submission = app.commercialPack.forms.getSubmission(actor, form.id, rawSubmission.id);
    expect(submission.processingStatus).toBe('SUCCEEDED');
    expect(submission.bindings).toHaveLength(1);
    expect(submission.bindings[0]).toMatchObject({ entityType: 'DEAL', action: 'CREATED' });

    const deal = app.store.state.crmDeals.find((d) => d.id === submission.bindings[0].entityId)!;
    expect(deal).toBeDefined();
    expect(deal.pipelineId).toBe(pipeline.id);
    expect(deal.stageId).toBe(proposalStage.id);
    expect(deal.title).toBe('Global Rollout Q4');
    expect(deal.amount).toBe(25000);
    expect(deal.companyId).toBeTruthy();

    const company = app.store.state.crmCompanies.find((c) => c.id === deal.companyId);
    expect(company?.name).toBe('Globex Inc');
    const dealContacts = app.store.state.crmDealContacts.filter((dc) => dc.dealId === deal.id);
    expect(dealContacts).toHaveLength(1);
  });

  it('validates pipeline and stage ownership and entity type at save and publish time', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);
    const other = await otherTenant(app);
    app.crm.bootstrapDefaults(other.workspace.id);

    const dealPipeline = app.crm.listPipelines(user, workspace.id, 'DEAL')[0]!;
    const leadPipeline = app.crm.listPipelines(user, workspace.id, 'LEAD')[0]!;
    const dealStage = app.store.state.crmStages.find((s) => s.pipelineId === dealPipeline.id)!;
    const otherLeadPipeline = app.crm.listPipelines(other.user, other.workspace.id, 'LEAD')[0]!;

    const form = app.commercialPack.forms.create(actor, {
      name: 'Validation Check Form',
      mode: 'CRM_CAPTURE',
      accessMode: 'PUBLIC',
      fields: [{ key: 'title', label: 'Title', type: 'TEXT', page: 1, order: 1, required: true }],
    });

    await expectAppError(
      () =>
        app.commercialPack.forms.updateDraft(actor, form.id, {
          captureRecipe: [
            {
              key: 'bad_entity',
              entityType: 'LEAD',
              duplicateStrategy: 'ALWAYS_CREATE_NEW',
              pipelineId: dealPipeline.id,
              mappings: { title: 'title' },
            },
          ],
        }),
      'FORM_PIPELINE_STAGE_INVALID',
    );

    await expectAppError(
      () =>
        app.commercialPack.forms.updateDraft(actor, form.id, {
          captureRecipe: [
            {
              key: 'bad_stage',
              entityType: 'LEAD',
              duplicateStrategy: 'ALWAYS_CREATE_NEW',
              pipelineId: leadPipeline.id,
              stageId: dealStage.id,
              mappings: { title: 'title' },
            },
          ],
        }),
      'FORM_PIPELINE_STAGE_INVALID',
    );

    await expectAppError(
      () =>
        app.commercialPack.forms.updateDraft(actor, form.id, {
          captureRecipe: [
            {
              key: 'cross_ws',
              entityType: 'LEAD',
              duplicateStrategy: 'ALWAYS_CREATE_NEW',
              pipelineId: otherLeadPipeline.id,
              mappings: { title: 'title' },
            },
          ],
        }),
      'FORM_PIPELINE_STAGE_INVALID',
    );
  });

  it('enforces required respondent email for AUTHENTICATED forms, stores respondentEmail, and maps it to CRM records', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);
    const leadPipeline = app.crm.listPipelines(user, workspace.id, 'LEAD')[0]!;
    const leadStage = app.store.state.crmStages.find((s) => s.pipelineId === leadPipeline.id && s.isDefault)!;

    const form = app.commercialPack.forms.create(actor, {
      name: 'Verified Partner Intake',
      mode: 'CRM_CAPTURE',
      accessMode: 'AUTHENTICATED',
      limitOneResponsePerEmail: true,
      fields: [
        { key: 'company', label: 'Company', type: 'TEXT', page: 1, order: 1, required: true },
      ],
      captureRecipe: [
        {
          key: 'lead_step',
          entityType: 'LEAD',
          duplicateStrategy: 'ALWAYS_CREATE_NEW',
          pipelineId: leadPipeline.id,
          stageId: leadStage.id,
          mappings: {
            title: 'company',
            companyName: 'company',
            email: 'respondentEmail',
          },
        },
      ],
    });
    const published = app.commercialPack.forms.publish(actor, form.id);

    const anonSchema = app.commercialPack.forms.publicSchema(published.publicKey);
    expect(anonSchema.accessMode).toBe('AUTHENTICATED');
    expect(anonSchema.prefilledEmail).toBeNull();
    const signedInSchema = app.commercialPack.forms.publicSchema(published.publicKey, user.id);
    expect(signedInSchema.prefilledEmail).toBe(user.email);

    await expectAppError(
      () => app.commercialPack.forms.submit(published.publicKey, { company: 'External Co' }),
      'FORM_EMAIL_REQUIRED',
    );

    await expectAppError(
      () =>
        app.commercialPack.forms.submit(published.publicKey, {
          company: 'External Co',
          respondentEmail: 'not-an-email',
        }),
      'FORM_EMAIL_REQUIRED',
    );

    const rawSub = app.commercialPack.forms.submit(
      published.publicKey,
      {
        company: 'External Co',
        respondentEmail: '  Visitor@External.Org ',
      },
      { processImmediately: true },
    );
    const sub = app.commercialPack.forms.getSubmission(actor, form.id, rawSub.id);
    expect(sub.respondentEmail).toBe('visitor@external.org');
    expect(sub.processingStatus).toBe('SUCCEEDED');
    expect(sub.bindings).toHaveLength(1);

    const lead = app.store.state.crmLeads.find((l) => l.id === sub.bindings[0].entityId)!;
    const leadEmails = app.store.state.crmLeadCommunications.filter(
      (c) => c.leadId === lead.id && c.type === 'EMAIL',
    );
    expect(leadEmails[0]?.normalizedValue).toBe('visitor@external.org');

    await expectAppError(
      () =>
        app.commercialPack.forms.submit(published.publicKey, {
          company: 'External Co 2',
          respondentEmail: 'visitor@external.org',
        }),
      'FORM_DUPLICATE_SUBMISSION',
    );
  });

  it('always uses the signed-in user account email over any spoofed respondentEmail in body or options', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);
    const leadPipeline = app.crm.listPipelines(user, workspace.id, 'LEAD')[0]!;
    const leadStage = app.store.state.crmStages.find((s) => s.pipelineId === leadPipeline.id && s.isDefault)!;

    const form = app.commercialPack.forms.create(actor, {
      name: 'Signed-in Precedence Form',
      mode: 'CRM_CAPTURE',
      accessMode: 'AUTHENTICATED',
      fields: [{ key: 'company', label: 'Company', type: 'TEXT', page: 1, order: 1, required: true }],
      captureRecipe: [
        {
          key: 'lead_step',
          entityType: 'LEAD',
          duplicateStrategy: 'ALWAYS_CREATE_NEW',
          pipelineId: leadPipeline.id,
          stageId: leadStage.id,
          mappings: {
            title: 'company',
            email: 'respondentEmail',
          },
        },
      ],
    });
    const published = app.commercialPack.forms.publish(actor, form.id);

    const rawSub = app.commercialPack.forms.submit(
      published.publicKey,
      { company: 'Spoof Attempt Co', respondentEmail: 'spoofed-body@attacker.test' },
      {
        sessionUserId: user.id,
        respondentEmail: 'spoofed-opt@attacker.test',
        processImmediately: true,
      },
    );
    const sub = app.commercialPack.forms.getSubmission(actor, form.id, rawSub.id);
    expect(sub.respondentEmail).toBe(user.email.toLowerCase());
    expect(sub.processingStatus).toBe('SUCCEEDED');

    const lead = app.store.state.crmLeads.find((l) => l.id === sub.bindings[0].entityId)!;
    const leadEmails = app.store.state.crmLeadCommunications.filter(
      (c) => c.leadId === lead.id && c.type === 'EMAIL',
    );
    expect(leadEmails[0]?.normalizedValue).toBe(user.email.toLowerCase());

    // Draft finalization also enforces signed-in user email precedence
    const { submission: draft, resumeToken } = app.commercialPack.forms.createDraft(published.publicKey, 60_000, {
      sessionUserId: user.id,
    });
    app.commercialPack.forms.updateDraftSubmission(draft.id, resumeToken, {
      company: 'Draft Spoof Co',
      respondentEmail: 'spoofed-draft@attacker.test',
    });
    const finalized = app.commercialPack.forms.finalizeDraft(draft.id, resumeToken, {
      sessionUserId: user.id,
      processImmediately: true,
    });
    expect(finalized.respondentEmail).toBe(user.email.toLowerCase());
  });

  it('stores SUBMISSION_ONLY responses without creating any CRM records and supports rich field types', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);

    const form = app.commercialPack.forms.create(actor, {
      name: 'Customer Satisfaction Survey',
      mode: 'SUBMISSION_ONLY',
      accessMode: 'PUBLIC',
      pages: [
        { id: 'p1', title: 'Page 1', sections: [{ id: 's1', title: 'Rating' }] },
        { id: 'p2', title: 'Page 2', sections: [{ id: 's2', title: 'Details' }] },
      ],
      fields: [
        { key: 'intro', label: 'Welcome', type: 'SECTION_HEADER', page: 1, order: 1, required: false, sectionId: 's1' },
        { key: 'nps', label: 'How likely are you to recommend us?', type: 'LINEAR_SCALE', page: 1, order: 2, required: true, scaleMin: 1, scaleMax: 5, sectionId: 's1' },
        { key: 'stars', label: 'Overall Rating', type: 'RATING', page: 1, order: 3, required: true, ratingMax: 5, sectionId: 's1' },
        { key: 'topics', label: 'Topics', type: 'CHECKBOXES', page: 2, order: 1, required: false, multiple: true, sectionId: 's2' },
        { key: 'fav_color', label: 'Brand Color', type: 'COLOR', page: 2, order: 2, required: false, sectionId: 's2' },
        { key: 'best_time', label: 'Best Time', type: 'TIME', page: 2, order: 3, required: false, sectionId: 's2' },
        { key: 'source_tag', label: 'Campaign', type: 'HIDDEN', page: 2, order: 4, required: false, defaultValue: 'email_q4', sectionId: 's2' },
      ],
    });
    const published = app.commercialPack.forms.publish(actor, form.id);

    const leadsBefore = app.store.state.crmLeads.length;
    const dealsBefore = app.store.state.crmDeals.length;
    const contactsBefore = app.store.state.crmContacts.length;
    const companiesBefore = app.store.state.crmCompanies.length;

    const submission = app.commercialPack.forms.submit(published.publicKey, {
      nps: 5,
      stars: 4,
      topics: ['Speed', 'Support'],
      fav_color: '#4F7A6A',
      best_time: '14:30',
      source_tag: 'email_q4',
    });

    expect(submission.processingStatus).toBe('NOT_REQUIRED');
    expect(submission.values).toMatchObject({
      nps: 5,
      stars: 4,
      topics: ['Speed', 'Support'],
      fav_color: '#4F7A6A',
      best_time: '14:30',
      source_tag: 'email_q4',
    });
    expect(app.store.state.crmLeads).toHaveLength(leadsBefore);
    expect(app.store.state.crmDeals).toHaveLength(dealsBefore);
    expect(app.store.state.crmContacts).toHaveLength(contactsBefore);
    expect(app.store.state.crmCompanies).toHaveLength(companiesBefore);

    app.commercialPack.forms.unpublish(actor, form.id);
    await expectAppError(
      () => app.commercialPack.forms.publicSchema(published.publicKey),
      'FORM_NOT_PUBLISHED',
    );
    const republished = app.commercialPack.forms.publish(actor, form.id);
    expect(republished.status).toBe('PUBLISHED');
    expect(app.commercialPack.forms.publicSchema(published.publicKey).name).toBe('Customer Satisfaction Survey');
  });

  it('preserves RESTRICTED_TOKEN access and retries failed CRM capture submissions', async () => {
    const { app, user, workspace } = await fullApp();
    app.crm.bootstrapDefaults(workspace.id);
    const actor = actorOf(app, user, workspace.id);
    const leadPipeline = app.crm.listPipelines(user, workspace.id, 'LEAD')[0]!;
    const leadStage = app.store.state.crmStages.find((s) => s.pipelineId === leadPipeline.id && s.isDefault)!;

    const form = app.commercialPack.forms.create(actor, {
      name: 'Restricted Retry Form',
      mode: 'CRM_CAPTURE',
      accessMode: 'RESTRICTED_TOKEN',
      restrictedToken: 'secret-token-123',
      restrictedTokenExpiresAt: new Date(Date.now() + 3600_000),
      fields: [{ key: 'title', label: 'Title', type: 'TEXT', page: 1, order: 1, required: true }],
      captureRecipe: [
        {
          key: 'retryable_lead',
          entityType: 'LEAD',
          duplicateStrategy: 'ALWAYS_CREATE_NEW',
          pipelineId: leadPipeline.id,
          stageId: leadStage.id,
          mappings: { title: 'title' },
          failOnce: true,
        },
      ],
    });
    const published = app.commercialPack.forms.publish(actor, form.id);

    await expectAppError(
      () => app.commercialPack.forms.publicSchema(published.publicKey),
      'FORM_TOKEN_INVALID_OR_EXPIRED',
    );
    await expectAppError(
      () => app.commercialPack.forms.publicSchema(published.publicKey, undefined, 'wrong'),
      'FORM_TOKEN_INVALID_OR_EXPIRED',
    );

    const first = app.commercialPack.forms.submit(
      published.publicKey,
      { title: 'VIP Lead' },
      { restrictedToken: 'secret-token-123', processImmediately: true },
    );
    expect(first.processingStatus).toBe('FAILED');
    expect(app.commercialPack.forms.getSubmission(actor, form.id, first.id).bindings).toHaveLength(0);

    const retried = app.commercialPack.forms.retry(actor, form.id, first.id, { processImmediately: true });
    expect(retried.processingStatus).toBe('SUCCEEDED');
    const enriched = app.commercialPack.forms.getSubmission(actor, form.id, retried.id);
    expect(enriched.bindings).toHaveLength(1);
    expect(enriched.bindings[0]).toMatchObject({ entityType: 'LEAD', action: 'CREATED' });
  });
});
