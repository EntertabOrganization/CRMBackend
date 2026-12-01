import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { forbidden } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route, routeWithMeta } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';

export async function GET(request: NextRequest) {
  return routeWithMeta(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const result = appContext.crmCore.listDeals(user, workspaceId, request.nextUrl.searchParams);
    return { data: appContext.fields.decorate(actor, 'DEAL', result.data), meta: result.meta };
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const input = await readJson<Parameters<typeof appContext.crm.createDeal>[2]>(request);
    const scope = appContext.access.requireScope(actor, 'crm.deal.create');
    if (!appContext.access.scopeCoversUser(scope, user.id, input.responsibleUserId ?? user.id, workspaceId)) throw forbidden();
    const record = appContext.crm.createDeal(user, workspaceId, input, idempotencyKeyOf(request));
    return appContext.fields.decorate(actor, 'DEAL', [record])[0];
  });
}
