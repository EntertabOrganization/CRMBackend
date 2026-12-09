import type { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { route } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.commerce.invoicePartySnapshots(actor, (await params).id);
  });
}
