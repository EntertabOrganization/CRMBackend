import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

const body = z.object({ name: z.string().trim().min(1).max(120).optional(), isDefault: z.literal(true).optional() })
  .refine((input) => input.name !== undefined || input.isDefault === true);

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request, 'configWrite');
    const { name, isDefault } = body.parse(await readJson(request));
    const { id } = await params;
    const renamed = name ? appContext.crm.renamePipeline(user, workspaceId, id, name) : null;
    if (isDefault) {
      const pipeline = appContext.crm.makePipelineDefault(user, workspaceId, id);
      return { id: pipeline.id, name: pipeline.name, isDefault: true };
    }
    return renamed;
  });
}
