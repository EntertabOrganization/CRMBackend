import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { z } from 'zod';
import { badRequest } from '@/src/server/errors';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { clientInfo, readJson, requireUser } from '@/src/server/request';
import { route } from '@/src/server/response';

const requestBody = z.object({ token: z.string().trim().min(1).max(128), mode: z.enum(['inspect', 'complete']).optional() }).passthrough();
const credentials = z.object({
  password: z.string().min(1).max(128),
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export async function POST(request: NextRequest) {
  return route(async () => {
    await rateLimitRequest(request, authRateLimitPolicies.verifyEmail);
    const parsedBody = requestBody.safeParse(await readJson(request, 4096));
    if (!parsedBody.success) throw badRequest('INVITATION_INVALID', 'Invitation is invalid or has expired.');
    const body = parsedBody.data;
    const { token } = body;
    if (body.mode === 'inspect') return appContext.auth.inspectInvitation(token);
    if (body.mode === 'complete') {
      const parsed = credentials.safeParse(body);
      if (!parsed.success) throw badRequest('INVITATION_PROFILE_INVALID', parsed.error.issues[0].message);
      return appContext.auth.completeInvitation(token, parsed.data, clientInfo(request));
    }
    const user = await requireUser(request, appContext.store);
    const { id, workspaceId, roleId, status } = await appContext.users.acceptInvitation(user, token);
    return { id, workspaceId, roleId, status };
  });
}
