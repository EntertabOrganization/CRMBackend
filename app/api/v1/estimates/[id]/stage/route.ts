import { NextRequest } from "next/server";
import { z } from "zod";
import { appContext } from "@/src/server/app-context";
import { readJson } from "@/src/server/request";
import { route } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";

const body = z.object({
  stageId: z.string().uuid(),
  pipelineId: z.string().uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
});

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const input = body.parse(await readJson(request));
    return appContext.commercialPack.commerce.moveEstimateStage(actor, (await params).id, input);
  });
}
