import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { forbidden } from '@/src/server/errors';
import { requireUser, workspaceHeader } from '@/src/server/request';
import { route } from '@/src/server/response';

/**
 * The workspace audit trail, for owners and anyone whose role grants audit.read.
 * With `paged=1` it answers `{ items, total, page, limit, entityTypes }` and accepts filters:
 * entityType (comma list), entityId, actorUserId, related (entity or actor), action, q, from, to, page, limit.
 */
export async function GET(request: NextRequest) {
  return route(async () => {
    const user = await requireUser(request, appContext.store);
    const workspaceId = workspaceHeader(request) ?? null;
    const allowed = workspaceId ? appContext.audit.canRead(user.id, workspaceId) : false;
    const params = request.nextUrl.searchParams;
    if (params.get('paged') !== '1') return appContext.audit.list(workspaceId, allowed);
    if (!workspaceId || !allowed) throw forbidden('audit.read permission is required.');
    const text = (key: string) => params.get(key)?.slice(0, 200) || undefined;
    return appContext.audit.search(workspaceId, {
      entityType: text('entityType'), entityId: text('entityId'), actorUserId: text('actorUserId'), related: text('related'),
      action: text('action'), q: text('q'), from: text('from'), to: text('to'),
      page: Number(params.get('page')) || 1, limit: Number(params.get('limit')) || 25,
    });
  });
}
