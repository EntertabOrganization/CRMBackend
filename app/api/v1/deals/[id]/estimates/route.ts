import { NextRequest } from "next/server";
import { z } from "zod";
import { appContext } from "@/src/server/app-context";
import { readJson } from "@/src/server/request";
import { route } from "@/src/server/response";
import { idempotencyKeyOf, requireWorkspaceContext } from "@/src/server/route-helpers";

type Params = { params: Promise<{ id: string }> };
const decimal = z.union([z.string(), z.number()]);
const body = z.strictObject({
  validUntil: z.string().nullable().optional(),
  lines: z.array(z.object({
    description: z.string(),
    quantity: decimal,
    unitPrice: decimal,
    productId: z.string().uuid().nullable().optional(),
    unitCode: z.string().nullable().optional(),
    discountType: z.enum(["NONE", "PERCENT", "FIXED"]).optional(),
    discountValue: decimal.optional(),
    taxRate: decimal.optional(),
    taxCode: z.string().nullable().optional(),
    taxIncluded: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  })).max(500).optional(),
});

export async function GET(request: NextRequest, { params }: Params) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.commerce.estimateFromDealDefaults(actor, (await params).id);
  });
}

export async function POST(request: NextRequest, { params }: Params) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const commerce = appContext.commercialPack.commerce;
    const input = body.parse(await readJson(request));
    const estimate = commerce.createEstimateFromDeal(actor, (await params).id, { ...input, idempotencyKey: idempotencyKeyOf(request) });
    return appContext.fields.decorate(actor, "ESTIMATE", [commerce.estimateView(actor, estimate)])[0];
  });
}
