import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

function entity(request: NextRequest) {
  const type = request.nextUrl.searchParams.get('entityType');
  if (type !== 'LEAD' && type !== 'DEAL' && type !== 'CONTACT' && type !== 'COMPANY') throw badRequest('CRM_ENTITY_INVALID', 'Choose LEAD, DEAL, CONTACT or COMPANY.');
  return type;
}

export async function GET(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    return appContext.crmCore.recycleBin(user, workspaceId, entity(request), request.nextUrl.searchParams.get('pipelineId') ?? undefined);
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    const { action, ids } = await readJson<{ action: string; ids: string[] }>(request);
    if ((action !== 'restore' && action !== 'purge') || !Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string')) {
      throw badRequest('CRM_RECYCLE_ACTION_INVALID', 'Choose an action and at least one record.');
    }
    return appContext.crmCore.changeRecycledRecords(user, workspaceId, entity(request), action, ids);
  });
}
