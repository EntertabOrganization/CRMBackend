import { NextRequest } from "next/server";
import { appContext } from "@/src/server/app-context";
import { paginateCommercial } from "@/src/server/commercial/pagination";
import { routeWithMeta } from "@/src/server/response";
import { requireWorkspaceContext } from "@/src/server/route-helpers";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return routeWithMeta(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const rows = appContext.commercialPack.commerce.listInvoicePayments(actor, (await params).id);
    return paginateCommercial(request, rows, {
      searchable: [], filterable: ["status"], sortable: ["amount", "id"], defaultSortBy: "id",
    });
  });
}
