import { NextRequest, NextResponse } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { AppError } from '@/src/server/errors';
import { fail, runStateUnit } from '@/src/server/response';

type Params = { params: Promise<{ token: string }> };

function extractIp(request: NextRequest): string | null {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || request.headers.get('x-real-ip') || null;
}

function extractHeaderToken(request: NextRequest): string | null {
  const direct = request.headers.get('x-webhook-token');
  if (direct?.trim()) return direct.trim();
  const auth = request.headers.get('authorization') ?? '';
  if (auth.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  return null;
}

async function handleIncoming(request: NextRequest, { params }: Params) {
  const { token } = await params;
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  let body: Record<string, unknown> = {};
  if (method !== 'GET') {
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
  }
  const action = String(body.action ?? url.searchParams.get('action') ?? '').trim();
  const data =
    body.data && typeof body.data === 'object' && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
        ? (body.payload as Record<string, unknown>)
        : Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'action'));

  try {
    // Run inside runStateUnit so denied/rate-limited/expired logs are still committed to PostgreSQL!
    const outcome = await runStateUnit(async () => {
      try {
        const result = await appContext.intelligence.webhooks.executeIncoming({
          tokenOrId: token,
          headerToken: extractHeaderToken(request),
          method,
          action,
          data,
          query: url.searchParams,
          ipAddress: extractIp(request),
          userAgent: request.headers.get('user-agent'),
        });
        return { ok: true as const, result };
      } catch (err) {
        if (err instanceof AppError) {
          return { ok: false as const, error: err };
        }
        throw err;
      }
    });

    if (!outcome.ok) {
      return fail(outcome.error);
    }

    return NextResponse.json(
      {
        success: true,
        data: outcome.result.data,
        meta: { logId: outcome.result.logId, webhookId: outcome.result.webhookId },
      },
      { status: outcome.result.status },
    );
  } catch (err) {
    return fail(err);
  }
}

export async function POST(request: NextRequest, ctx: Params) {
  return handleIncoming(request, ctx);
}

export async function GET(request: NextRequest, ctx: Params) {
  return handleIncoming(request, ctx);
}
