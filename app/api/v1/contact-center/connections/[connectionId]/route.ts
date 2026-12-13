import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> },
) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.contactCenter.getConnection(
      actor,
      (await params).connectionId,
    );
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> },
) {
  return route(async () => {
    const { actor } = await requireWorkspaceContext(request);
    return appContext.commercialPack.contactCenter.deleteConnection(
      actor,
      (await params).connectionId,
    );
  });
}
