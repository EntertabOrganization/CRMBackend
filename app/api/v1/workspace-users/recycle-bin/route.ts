import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

const changeSchema = z.object({ action: z.enum(['restore', 'purge']), id: z.uuid() });

/** Removed workspace members: list them, put them back, or delete the membership for good. */
export async function GET(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    return appContext.users.removedMembers(user, workspaceId);
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    const parsed = changeSchema.safeParse(await readJson(request));
    if (!parsed.success) throw badRequest('RECYCLE_ACTION_INVALID', 'Choose restore or purge and a member.');
    return appContext.users.changeRemovedMember(user, workspaceId, parsed.data.id, parsed.data.action);
  });
}
