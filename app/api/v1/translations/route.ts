import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { listTranslations, saveTranslation } from '@/src/server/entity-translations';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

/** Arabic names for workspace entities: `{ "CrmStage:<id>:name": "…" }`. Optional `entityType` comma list. */
export async function GET(request: NextRequest) {
  return route(async () => {
    const { workspaceId } = await requireWorkspaceContext(request);
    return listTranslations(workspaceId, request.nextUrl.searchParams.get('entityType')?.split(',').filter(Boolean));
  });
}

/** `{ entityType, entityId, field?, locale?: 'ar', value }`; an empty value removes the translation. */
export async function PUT(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    return saveTranslation(appContext.store, user, workspaceId, await readJson(request));
  });
}
