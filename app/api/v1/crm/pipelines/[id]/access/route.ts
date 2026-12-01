import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';
import { z } from 'zod';

type Params = { params: Promise<{ id: string }> };
const change = z.object({ roleId: z.uuid(), access: z.record(z.string(), z.string()) });
const changes = z.union([change, z.object({ changes: z.array(change).min(1) })]);

export async function GET(request: NextRequest, { params }: Params) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    return appContext.crm.getPipelineAccess(user, workspaceId, (await params).id);
  });
}

export async function PATCH(request: NextRequest, { params }: Params) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    const input = changes.parse(await readJson(request));
    const id = (await params).id;
    if ('roleId' in input) return appContext.crm.setPipelineAccess(user, workspaceId, id, input.roleId, input.access);
    return appContext.store.atomicSync(() => input.changes.map(({ roleId, access }) =>
      appContext.crm.setPipelineAccess(user, workspaceId, id, roleId, access)));
  });
}
