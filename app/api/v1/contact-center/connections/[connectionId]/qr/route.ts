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
    const phoneNumber = request.nextUrl.searchParams.get('phoneNumber') ?? undefined;
    return appContext.commercialPack.contactCenter.getWhatsappConnectionQr(
      actor,
      (await params).connectionId,
      { phoneNumber },
    );
  });
}
