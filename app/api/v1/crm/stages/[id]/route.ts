import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

const body = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullable(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).nullable(),
});

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request, 'configWrite');
    return appContext.crm.updateStage(user, workspaceId, (await params).id, body.parse(await readJson(request)));
  });
}
