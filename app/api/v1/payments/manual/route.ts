import { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { readJson } from "@/src/server/request";
import { route } from "@/src/server/response";
import { idempotencyKeyOf, requireWorkspaceContext } from "@/src/server/route-helpers";

export async function POST(request: NextRequest) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const commerce = appContext.commercialPack.commerce;
    const input = await readJson<Parameters<typeof commerce.recordManualPayment>[1]>(request);
    return commerce.recordManualPayment(actor, { ...input, idempotencyKey: idempotencyKeyOf(request) });
  });
}
