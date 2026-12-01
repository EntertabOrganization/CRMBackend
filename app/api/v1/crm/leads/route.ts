import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { forbidden } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route, routeWithMeta } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';

export async function GET(request: NextRequest) {
  return routeWithMeta(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const result = appContext.crmCore.listLeads(user, workspaceId, request.nextUrl.searchParams);
    return { data: appContext.fields.decorate(actor, 'LEAD', result.data), meta: result.meta };
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const input = await readJson<Parameters<typeof appContext.crm.createLead>[2]>(request);
    const scope = appContext.access.requireScope(actor, 'crm.lead.create');
    if (!appContext.access.scopeCoversUser(scope, user.id, input.responsibleUserId ?? user.id, workspaceId)) throw forbidden();
    const record = appContext.crm.createLead(user, workspaceId, input, idempotencyKeyOf(request));
    return appContext.fields.decorate(actor, 'LEAD', [record])[0];
  });
}
