import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { stageInput } from '@/src/server/crm-settings-inputs';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request, 'configWrite');
    const stage = stageInput.parse(await readJson(request));
    return appContext.crm.createStage(user, workspaceId, (await params).id, stage);
  });
}

const order = z.object({ stageIds: z.array(z.uuid()).min(1).max(200) });

/** `{ stageIds }`: the pipeline's active stages in their new order. */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request, 'configWrite');
    return appContext.crm.reorderStages(user, workspaceId, (await params).id, order.parse(await readJson(request)).stageIds);
  });
}
