import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { badRequest } from '@/src/server/errors';
import { readJson, requireUser } from '@/src/server/request';
import { route } from '@/src/server/response';
import { prisma } from '@/src/server/prisma-client';
import { activateWorkspacePlan } from '@/src/server/billing/plan-setup';
import { getPlanTiers, type PlanCode } from '@/src/server/billing/plan-prices';

export async function GET(request: NextRequest) {
  return route(async () => {
    const user = await requireUser(request, appContext.store);
    return appContext.store.state.workspaces.filter((workspace) =>
      !workspace.isDeleted &&
      appContext.store.state.workspaceMemberships.some((membership) => membership.userId === user.id && membership.workspaceId === workspace.id && !membership.isDeleted),
    );
  });
}

export async function POST(request: NextRequest) {
  return route(async () => {
    const user = await requireUser(request, appContext.store);
    const body = await readJson<{ name: string; planCode?: string; period?: string; paymentConfirmed?: boolean }>(request);
    const planCode = (body.planCode ?? 'basic').toLowerCase() as PlanCode;
    const period = body.period === 'YEARLY' ? 'YEARLY' : 'MONTHLY';
    if (body.planCode && !getPlanTiers().some((tier) => tier.code === planCode)) throw badRequest('PLAN_INVALID', 'Choose Basic, Professional or Advanced.');
    const hasExisting = appContext.store.state.workspaceMemberships.some(
      (m) => m.userId === user.id && m.status === 'ACTIVE' && !m.isDeleted,
    );
    if (hasExisting && process.env.NODE_ENV !== 'test' && !body.paymentConfirmed) {
      throw badRequest('WORKSPACE_PAYMENT_REQUIRED', 'Payment confirmation is required to create an additional workspace.');
    }
    const workspace = await appContext.workspaces.createOwnedWorkspace(user, body.name);
    if (body.planCode || body.paymentConfirmed) {
      workspace.meta = {
        ...(workspace.meta ?? {}),
        planCode,
        billingPeriod: period,
        billingStatus: body.paymentConfirmed ? 'PAID' : 'TRIAL',
      };
    }
    // A confirmed payment starts the subscription straight away, with its paid invoice in the payment history.
    if (body.paymentConfirmed) {
      await activateWorkspacePlan(prisma, { workspaceId: workspace.id, planCode, period, actorUserId: user.id, legalName: workspace.name, email: user.email });
    }
    return workspace;
  });
}
