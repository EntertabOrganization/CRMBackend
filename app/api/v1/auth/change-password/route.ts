import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { readJson, requireUser } from '@/src/server/request';
import { route } from '@/src/server/response';

export async function POST(request: NextRequest) {
  return route(async () => {
    await rateLimitRequest(request, authRateLimitPolicies.changePassword);
    const user = await requireUser(request, appContext.store);
    const body = await readJson<{ currentPassword: string; newPassword: string }>(request);
    return appContext.auth.changePassword(user.id, body.currentPassword, body.newPassword, request.headers.get('x-refresh-token') ?? undefined);
  });
}
