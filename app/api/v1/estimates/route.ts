import { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { paginateCommercial } from "@/src/server/commercial/pagination";
import { readJson } from "@/src/server/request";
import { route, routeWithMeta } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";

export async function GET(request: NextRequest) {
  return routeWithMeta(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const query = request.nextUrl.searchParams;
    const rows = appContext.commercialPack.commerce.listEstimates(actor, {
      dealId: query.get("dealId") ?? undefined,
      pipelineId: query.get("pipelineId") ?? undefined,
      stageId: query.get("stageId") ?? undefined,
      status: query.get("status")?.toUpperCase(),
      q: query.get("q") ?? undefined,
    });
    const result = paginateCommercial(request, rows, {
      searchable: ["subject", "number", "customerName"],
      filterable: ["semanticStatus", "stageId", "legacyStageId", "pipelineId", "sellerCompanyId", "customerContactId", "customerCompanyId", "dealId", "archived"],
      sortable: ["subject", "semanticStatus", "validUntil", "id"],
      defaultSortBy: "id",
    });
    return { ...result, data: appContext.fields.decorate(actor, "ESTIMATE", result.data) };
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const commerce = appContext.commercialPack.commerce;
    const input = await readJson<Parameters<typeof commerce.createEstimate>[1]>(request);
    const estimate = commerce.estimateView(actor, commerce.createEstimate(actor, input));
    return appContext.fields.decorate(actor, "ESTIMATE", [estimate])[0];
  });
}
