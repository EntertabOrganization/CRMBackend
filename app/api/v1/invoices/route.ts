import { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { paginateCommercial } from "@/src/server/commercial/pagination";
import { readJson } from "@/src/server/request";
import { route, routeWithMeta } from "@/src/server/response";
import { idempotencyKeyOf, requireWorkspaceContext } from "@/src/server/route-helpers";

export async function GET(request: NextRequest) {
  return routeWithMeta(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const query = request.nextUrl.searchParams;
    const dealId = query.get("dealId");
    const estimateId = query.get("estimateId");
    const pipelineId = query.get("pipelineId");
    const stageId = query.get("stageId");
    const status = query.get("status")?.toUpperCase();
    const search = query.get("q")?.trim().toLowerCase();
    const rows = appContext.commercialPack.commerce.listInvoices(actor).filter((invoice) =>
      (!dealId || invoice.dealId === dealId) &&
      (!estimateId || invoice.sourceEstimateId === estimateId) &&
      (!pipelineId || invoice.pipelineId === pipelineId) &&
      (!stageId || invoice.stageId === stageId) &&
      (!status || (status === "OVERDUE" ? invoice.isOverdue : invoice.semanticStatus === status)) &&
      (!search || [invoice.invoiceNumber, invoice.customerName, invoice.deal?.title, invoice.estimateNumber]
        .some((value) => value?.toLowerCase().includes(search))),
    );
    return paginateCommercial(request, rows, {
      searchable: ["invoiceNumber", "customerName", "estimateNumber"],
      filterable: ["semanticStatus", "sellerCompanyId", "customerContactId", "customerCompanyId", "currencyCode", "archived", "dealId", "sourceEstimateId", "pipelineId", "stageId"],
      sortable: ["invoiceNumber", "issueDate", "dueDate", "semanticStatus", "id"],
      defaultSortBy: "id",
    });
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const commerce = appContext.commercialPack.commerce;
    const input = await readJson<Parameters<typeof commerce.createInvoice>[1]>(request);
    return commerce.createInvoice(actor, { ...input, idempotencyKey: idempotencyKeyOf(request) });
  });
}
