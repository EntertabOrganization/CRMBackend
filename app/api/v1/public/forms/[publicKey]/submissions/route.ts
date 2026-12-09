import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readJson, requireUser } from '@/src/server/request';
import { route } from '@/src/server/response';
import { idempotencyKeyOf } from '@/src/server/route-helpers';
import { rateLimitRequest } from '@/src/server/rate-limit';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ publicKey: string }> },
) {
  return route(async () => {
    await rateLimitRequest(request, {
      scope: 'public.form.submit',
      limit: 30,
      windowMs: 60000,
    });
    const user = request.headers.get('authorization')
      ? await requireUser(request, appContext.store).catch(() => undefined)
      : undefined;
    const body = await readJson<{
      values?: Record<string, unknown>;
      respondentEmail?: string;
      fileIds?: string[];
      uploadTokens?: string[] | Record<string, string>;
      attribution?: Record<string, unknown>;
    }>(request);
    const row = appContext.commercialPack.forms.submit(
      (await params).publicKey,
      body.values ?? body,
      {
        idempotencyKey: idempotencyKeyOf(request),
        sessionUserId: user?.id,
        respondentEmail: body.respondentEmail,
        restrictedToken: request.headers.get('x-form-token') ?? undefined,
        fileIds: body.fileIds,
        uploadOwnerToken: request.headers.get('x-upload-token') ?? undefined,
        uploadOwnerTokens: body.uploadTokens,
        protectionToken: request.headers.get('x-form-protection-token') ?? undefined,
        attribution: body.attribution,
        processImmediately: true,
      },
    );
    return appContext.commercialPack.forms.enrichSubmission(row);
  });
}
