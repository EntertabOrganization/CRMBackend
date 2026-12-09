import type { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { route } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";
import { badRequest } from "@/src/server/errors";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const requested = request.nextUrl.searchParams.get("revision");
    const revision = requested === null ? undefined : Number(requested);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      throw badRequest("VALIDATION_ERROR", "Enter a valid estimate revision number.");
    }
    return appContext.commercialPack.commerce.estimatePartySnapshots(actor, (await params).id, revision);
  });
}
