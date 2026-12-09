import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { MAX_PLATFORM_FORM_UPLOAD_BYTES } from '@/src/server/commercial/form-files';
import { AppError, badRequest } from '@/src/server/errors';
import { rateLimitRequest } from '@/src/server/rate-limit';
import { route } from '@/src/server/response';

async function readBinaryBody(request: NextRequest, maxBytes: number): Promise<Buffer> {
  const tooLarge = () =>
    new AppError('FORM_UPLOAD_TOO_LARGE', 'Upload exceeds the maximum allowed size.', 413);
  const declared = request.headers.get('content-length');
  if (declared !== null && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    throw tooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ publicKey: string; uploadId: string }> },
) {
  return route(async () => {
    await rateLimitRequest(request, {
      scope: 'public.form.upload-content',
      limit: 30,
      windowMs: 60000,
    });
    const token = request.headers.get('x-upload-token');
    if (!token) {
      throw badRequest('FORM_UPLOAD_OWNERSHIP_INVALID', 'X-Upload-Token is required.');
    }
    const bytes = await readBinaryBody(request, MAX_PLATFORM_FORM_UPLOAD_BYTES);
    const values = await params;
    return appContext.commercialPack.forms.uploadContent(
      values.publicKey,
      values.uploadId,
      token,
      bytes,
      request.headers.get('content-type') ?? undefined,
    );
  });
}
