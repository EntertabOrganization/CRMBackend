import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';

export async function POST(request: NextRequest) {
  return route(async () => {
    await rateLimitRequest(request, authRateLimitPolicies.forgotPassword);
    const body = await readJson<{ email: string }>(request);
    await appContext.auth.forgotPassword(body.email);
    // The reset token only travels by email.
    return { sent: true };
  });
}
