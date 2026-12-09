import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { rateLimitRequest } from '@/src/server/rate-limit';
import { route } from '@/src/server/response';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ publicKey: string; uploadId: string }> },
) {
  return route(async () => {
    await rateLimitRequest(request, {
      scope: 'public.form.upload-finalize',
      limit: 30,
      windowMs: 60000,
    });
    const token = request.headers.get('x-upload-token');
    if (!token) {
      throw badRequest('FORM_UPLOAD_OWNERSHIP_INVALID', 'X-Upload-Token is required.');
    }
    const values = await params;
    const row = appContext.commercialPack.forms.finalizeUpload(
      values.publicKey,
      values.uploadId,
      token,
    );
    const scanned = await appContext.commercialPack.forms.scanUpload(row.id);
    return {
      id: scanned.id,
      uploadId: scanned.id,
      formId: scanned.formId,
      fieldKey: scanned.fieldKey ?? null,
      status: scanned.status,
      mimeType: scanned.mimeType,
      size: scanned.size,
      originalName: scanned.originalName ?? null,
      expiresAt: scanned.expiresAt,
    };
  });
}
