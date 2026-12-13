import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> },
) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.contactCenter.disconnectConnection(
      actor,
      (await params).connectionId,
    );
  });
}
