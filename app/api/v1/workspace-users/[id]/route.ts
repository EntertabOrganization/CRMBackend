import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { fail, ok, readOnly, route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

type Context = { params: Promise<{ id: string }> };
const targetSchema = z.object({ id: z.uuid(), kind: z.enum(['MEMBER', 'INVITATION']) });
const updateSchema = z.object({ roleId: z.uuid() });

async function target(request: NextRequest, context: Context) {
  const { user, workspaceId } = await requireWorkspaceContext(request);
  const parsed = targetSchema.safeParse({ ...await context.params, kind: request.nextUrl.searchParams.get('kind') });
  if (!parsed.success) throw badRequest('WORKSPACE_USER_INVALID', 'Choose a valid workspace member or invitation.');
  return { user, workspaceId, ...parsed.data };
}

export async function GET(request: NextRequest, context: Context) {
  const outcome = await readOnly(async () => {
    const { user, workspaceId, kind, id } = await target(request, context);
    if (kind !== 'INVITATION') throw badRequest('WORKSPACE_USER_INVALID', 'Choose a workspace invitation.');
    return appContext.users.copyInvitation(user, workspaceId, id);
  });
  const response = 'error' in outcome ? fail(outcome.error) : ok(outcome.result);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export async function PATCH(request: NextRequest, context: Context) {
  return route(async () => {
    const { user, workspaceId, kind, id } = await target(request, context);
    const parsed = updateSchema.safeParse(await readJson(request));
    if (!parsed.success) throw badRequest('ROLE_REQUIRED', 'Choose a valid workspace role.');
    return appContext.users.manageWorkspaceUser(user, workspaceId, kind, id, parsed.data.roleId);
  });
}

export async function DELETE(request: NextRequest, context: Context) {
  return route(async () => {
    const { user, workspaceId, kind, id } = await target(request, context);
    return appContext.users.manageWorkspaceUser(user, workspaceId, kind, id);
  });
}
