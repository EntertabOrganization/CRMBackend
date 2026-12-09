import type { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { route } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";
import { readRequisiteInput } from "@/src/server/commercial/requisite-request";

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.requisites.updateSeller(actor, (await params).id, await readRequisiteInput(request));
  });
}
