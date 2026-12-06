import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { clientInfo, readJson } from '@/src/server/request';
import { route } from '@/src/server/response';

export async function POST(request: NextRequest) {
  return route(async () => {
    await rateLimitRequest(request, authRateLimitPolicies.signin);
    const body = await readJson<{ email: string; password: string }>(request);
    return appContext.auth.signin(body.email, body.password, clientInfo(request));
  });
}
