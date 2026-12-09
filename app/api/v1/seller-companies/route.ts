import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readRequisiteInput } from '@/src/server/commercial/requisite-request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

/** The companies this Workspace sells as. Estimates and invoices need one. */
export async function GET(request: NextRequest) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.requisites.listSellers(actor);
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.requisites.configureSeller(actor, await readRequisiteInput(request));
  });
}
