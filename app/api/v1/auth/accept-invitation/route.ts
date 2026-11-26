import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { readJson } from '@/src/server/request';
import { requireUser } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireText } from '@/src/server/validation';

export async function POST(request: NextRequest) {
  return route(async () => {
    const user = await requireUser(request, appContext.store);
    rateLimitRequest(request, authRateLimitPolicies.verifyEmail);
    const { token } = await readJson<{ token?: string }>(request);
    const { id, workspaceId, roleId, status } = await appContext.users.acceptInvitation(user, requireText(token, 'token'));
    return { id, workspaceId, roleId, status };
  });
}
