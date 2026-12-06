import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';
import { assertPipelineAccess } from '@/src/server/crm-pipeline-access';

const upload = z.object({
  entityType: z.enum(['LEAD', 'DEAL']),
  pipelineId: z.uuid(),
  rows: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    company: z.string().trim().max(255).optional(),
    amount: z.number().finite().nonnegative().optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    stage: z.string().trim().max(120).optional(),
  })).min(1).max(2000),
});

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const parsed = upload.safeParse(await readJson(request));
    if (!parsed.success) throw badRequest('CRM_IMPORT_INVALID', parsed.error.issues[0].message);
    const { entityType, pipelineId, rows } = parsed.data;
    appContext.access.requireScope(actor, `crm.${entityType.toLowerCase()}.create`);
    appContext.access.requireScope(actor, 'import.create');
    assertPipelineAccess(appContext.store, user.id, workspaceId, pipelineId, user.id, 'import');
    const requestKey = idempotencyKeyOf(request);
    return appContext.store.atomicSync(() => {
      rows.forEach((row, index) => {
        const key = requestKey && `${requestKey}:${index}`;
        const stage = row.stage
          ? appContext.store.state.crmStages.find((item) => item.pipelineId === pipelineId && item.isActive && item.name.trim().toLowerCase() === row.stage!.toLowerCase())
          : undefined;
        if (row.stage && !stage) throw badRequest('CRM_IMPORT_STAGE_UNKNOWN', `Row ${index + 2}: the stage “${row.stage}” is not in this pipeline.`);
        const placement = { title: row.name, pipelineId, currencyCode: row.currency, ...(stage ? { stageId: stage.id } : {}) };
        if (entityType === 'LEAD') {
          appContext.crm.createLead(user, workspaceId, { ...placement, companyName: row.company, estimatedAmount: row.amount }, key);
          return;
        }
        if (!row.company) throw badRequest('CRM_IMPORT_COMPANY_REQUIRED', `Company is required on row ${index + 2}.`);
        const existing = appContext.store.state.crmCompanies.find((company) =>
          company.workspaceId === workspaceId && !company.isDeleted && company.name.toLowerCase() === row.company?.toLowerCase());
        const company = existing ?? (() => {
          appContext.access.requireScope(actor, 'crm.company.create');
          return appContext.crmCore.createCompany(user, workspaceId, { name: row.company! });
        })();
        appContext.crm.createDeal(user, workspaceId, { ...placement, companyId: company.id, amount: row.amount }, key);
      });
      return { count: rows.length };
    });
  });
}
