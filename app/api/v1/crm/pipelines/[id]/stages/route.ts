import { NextRequest } from 'next/server';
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
