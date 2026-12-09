import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readRequisiteInput } from '@/src/server/commercial/requisite-request';
import { route, routeWithMeta } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';
import { paginateCommercial } from '@/src/server/commercial/pagination';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return routeWithMeta(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const masked = request.nextUrl.searchParams.get('masked') === 'true';
    return paginateCommercial(
      request,
      appContext.commercialPack.requisites.listBanks(actor, (await params).id, masked),
      {
        searchable: ['name', 'bankName', 'accountHolderName'],
        filterable: ['countryCode', 'currencyCode', 'active', 'isDefault'],
        sortable: ['name', 'createdAt', 'id'],
        defaultSortBy: 'id',
      },
    );
  });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.requisites.addBank(
      actor,
      (await params).id,
      await readRequisiteInput(request),
    );
  });
}
