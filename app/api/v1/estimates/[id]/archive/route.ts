import { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { route } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const commerce = appContext.commercialPack.commerce;
    return commerce.estimateView(actor, commerce.archiveEstimate(actor, (await params).id));
  });
}
