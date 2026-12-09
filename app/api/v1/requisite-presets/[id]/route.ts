import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readRequisiteInput } from '@/src/server/commercial/requisite-request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';
export async function PATCH(request:NextRequest,{params}:{params:Promise<{id:string}>}){return route(async()=>{const {actor}=await requireWorkspaceContext(request);return appContext.commercialPack.requisites.updatePreset(actor,(await params).id,await readRequisiteInput(request));});}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.requisites.getPreset(actor, (await params).id);
  });
}
