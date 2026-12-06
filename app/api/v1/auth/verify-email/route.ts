import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { authRateLimitPolicies, rateLimitRequest } from '@/src/server/rate-limit';
import { readJson } from '@/src/server/request';
import { requireText } from '@/src/server/validation';
import { fail, ok, route, runStateUnit } from '@/src/server/response';

export async function POST(request: NextRequest) {
  let body: { token?: string; email?: string; code?: string };
  try {
    await rateLimitRequest(request, authRateLimitPolicies.verifyEmail);
    body = await readJson(request);
  } catch (error) {
    return fail(error);
  }
  const { token, email, code } = body;
  if (code === undefined) return route(() => appContext.auth.verifyEmail(requireText(token, 'token')));
  try {
    // A wrong code must commit its attempt counter, so the failure is raised after the state unit.
    const outcome = await runStateUnit(() => appContext.auth.verifyEmailCode(email as string, code));
    if ('failure' in outcome) return fail(outcome.failure);
    return ok(outcome.session);
  } catch (error) {
    return fail(error);
  }
}
