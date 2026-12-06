import { getPlanTiers } from '@/src/server/billing/plan-prices';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json({
    success: true,
    data: { googleClientId: process.env.GOOGLE_CLIENT_ID?.trim() ?? '', plans: getPlanTiers() },
    meta: null,
  }, { headers: { 'Cache-Control': 'no-store' } });
}
