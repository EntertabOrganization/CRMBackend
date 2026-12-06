import { NextRequest } from 'next/server';
import { z } from 'zod';
import { badRequest } from '@/src/server/errors';
import { changeRecycleBin, listRecycleBin } from '@/src/server/recycle-bin';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

const changeSchema = z.object({ action: z.enum(['restore', 'purge']), type: z.string().min(1).max(80), id: z.string().min(1).max(64) });

/** Everything soft-deleted in the workspace, across every module. Owner only. */
export async function GET(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    return listRecycleBin(user, workspaceId);
  });
}

/** `{ action: 'restore' | 'purge', type, id }`: put a record back, or delete it from the database for good. */
export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    const parsed = changeSchema.safeParse(await readJson(request));
    if (!parsed.success) throw badRequest('RECYCLE_ACTION_INVALID', 'Choose restore or purge, a record type and a record.');
    return changeRecycleBin(user, workspaceId, parsed.data.type, parsed.data.id, parsed.data.action);
  });
}
