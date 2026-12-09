import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readJson, requireUser } from '@/src/server/request';
import { rateLimitRequest } from '@/src/server/rate-limit';
import { route } from '@/src/server/response';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ publicKey: string }> },
) {
  return route(async () => {
    await rateLimitRequest(request, {
      scope: 'public.form.upload',
      limit: 20,
      windowMs: 60000,
    });
    const user = request.headers.get('authorization')
      ? await requireUser(request, appContext.store).catch(() => undefined)
      : undefined;
    return appContext.commercialPack.forms.initiateUpload(
      (await params).publicKey,
      (await readJson(request)) as never,
      {
        sessionUserId: user?.id,
        restrictedToken: request.headers.get('x-form-token') ?? undefined,
      },
    );
  });
}
