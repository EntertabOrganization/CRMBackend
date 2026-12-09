import { NextRequest, NextResponse } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { contentDispositionFilename } from '@/src/server/commercial/form-files';
import { fail, readOnly } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; submissionId: string; uploadId: string }> },
) {
  const outcome = await readOnly(async () => {
    const { actor } = await requireWorkspaceContext(request);
    const p = await params;
    return appContext.commercialPack.forms.downloadSubmissionFile(
      actor,
      p.id,
      p.submissionId,
      p.uploadId,
    );
  });
  if ('error' in outcome) return fail(outcome.error);
  const file = outcome.result!;
  return new NextResponse(new Uint8Array(file.bytes), {
    status: 200,
    headers: {
      'Content-Type': file.mimeType,
      'Content-Length': String(file.bytes.length),
      'Content-Disposition': contentDispositionFilename(file.originalName),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
