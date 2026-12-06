import { Prisma, type PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;
export type PlanPeriod = 'MONTHLY' | 'YEARLY';

/** The three Entertab CRM tiers. Prices are USD; the yearly price is the monthly price times ten. */
export const PLAN_TIERS = [
  { code: 'basic', name: 'Basic', monthly: 29, yearly: 290 },
  { code: 'professional', name: 'Professional', monthly: 50, yearly: 500 },
  { code: 'advanced', name: 'Advanced', monthly: 100, yearly: 1000 },
] as const;
export type PlanCode = (typeof PLAN_TIERS)[number]['code'];

const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';

/** Creates the plans, a published version each and their monthly and yearly prices, once. */
export async function ensurePlans(db: Db, createdBy = SYSTEM_USER) {
  const out: Record<string, { planId: string; versionId: string; prices: Record<PlanPeriod, string> }> = {};
  for (const tier of PLAN_TIERS) {
    const plan = await db.billingPlan.upsert({ where: { code: tier.code }, create: { code: tier.code, name: tier.name, createdBy }, update: { name: tier.name, status: 'ACTIVE' } });
    let version = await db.billingPlanVersion.findFirst({ where: { planId: plan.id, status: 'PUBLISHED' }, orderBy: { version: 'desc' } });
    if (!version) {
      const last = await db.billingPlanVersion.findFirst({ where: { planId: plan.id }, orderBy: { version: 'desc' } });
      version = await db.billingPlanVersion.create({ data: { planId: plan.id, version: (last?.version ?? 0) + 1, status: 'PUBLISHED', sellable: true, publishedAt: new Date(), createdBy } });
    }
    const prices = {} as Record<PlanPeriod, string>;
    for (const [period, amount] of [['MONTHLY', tier.monthly], ['YEARLY', tier.yearly]] as const) {
      let price = await db.billingPrice.findFirst({ where: { planVersionId: version.id, currency: 'USD', period }, orderBy: { effectiveAt: 'desc' } });
      if (!price || !price.amount.equals(new Prisma.Decimal(amount))) {
        price = await db.billingPrice.create({ data: { planVersionId: version.id, currency: 'USD', amount: new Prisma.Decimal(amount), period, effectiveAt: new Date('2026-01-01T00:00:00Z') } });
      }
      prices[period] = price.id;
    }
    out[tier.code] = { planId: plan.id, versionId: version.id, prices };
  }
  return out;
}

const addPeriod = (start: Date, period: PlanPeriod) => {
  const end = new Date(start);
  if (period === 'YEARLY') end.setUTCFullYear(end.getUTCFullYear() + 1);
  else end.setUTCMonth(end.getUTCMonth() + 1);
  return end;
};

const fmt = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Puts a workspace on a paid plan: billing account, active subscription for one period from `start`, a paid invoice and
 * its payment. Does nothing when the workspace already has a subscription.
 */
export async function activateWorkspacePlan(db: Db, input: {
  workspaceId: string; planCode: PlanCode; period: PlanPeriod; start?: Date; actorUserId: string;
  legalName: string; country?: string; email?: string; provider?: string; transactionRef?: string;
}) {
  const existing = await db.billingSubscription.findFirst({ where: { workspaceId: input.workspaceId } });
  if (existing) return { subscription: existing, created: false };
  const tier = PLAN_TIERS.find((item) => item.code === input.planCode);
  if (!tier) throw new Error(`Unknown plan ${input.planCode}`);
  const catalog = (await ensurePlans(db, input.actorUserId))[tier.code];
  const start = input.start ?? new Date();
  const end = addPeriod(start, input.period);
  const amount = new Prisma.Decimal(input.period === 'YEARLY' ? tier.yearly : tier.monthly);

  const account = await db.billingAccount.findFirst({ where: { workspaceId: input.workspaceId } }) ?? await db.billingAccount.create({
    data: {
      workspaceId: input.workspaceId, payerType: 'CUSTOMER', payerCustomerRef: input.workspaceId, billingCurrency: 'USD', createdBy: input.actorUserId,
      legalIdentity: { legalName: input.legalName, country: input.country ?? 'EG', ...(input.email ? { email: input.email } : {}) },
    },
  });
  const subscription = await db.billingSubscription.create({
    data: {
      workspaceId: input.workspaceId, billingAccountId: account.id, planVersionId: catalog.versionId, priceId: catalog.prices[input.period],
      status: 'ACTIVE', currentPeriodStart: start, currentPeriodEnd: end, createdAt: start,
    },
  });
  const count = await db.billingInvoice.count();
  const number = `INV-${start.getUTCFullYear()}-${String(count + 1).padStart(5, '0')}`;
  const invoice = await db.billingInvoice.create({
    data: {
      workspaceId: input.workspaceId, billingAccountId: account.id, subscriptionId: subscription.id, number, kind: 'SUBSCRIPTION',
      issuedAt: start, dueAt: start, periodStart: start, periodEnd: end, currency: 'USD', subtotal: amount, total: amount, paid: amount, status: 'PAID',
      legalOwner: { name: 'Entertab', product: 'Entertab CRM' }, createdAt: start,
    },
  });
  await db.billingInvoiceLine.create({
    data: {
      invoiceId: invoice.id, kind: 'PLAN', quantity: new Prisma.Decimal(1), unitPrice: amount, subtotal: amount,
      description: `${tier.name} plan, ${input.period === 'YEARLY' ? 'yearly' : 'monthly'} (${fmt(start)} to ${fmt(end)})`,
    },
  });
  await db.billingPayment.create({
    data: {
      workspaceId: input.workspaceId, invoiceId: invoice.id, provider: input.provider ?? 'manual', amount, currency: 'USD', status: 'SUCCEEDED', occurredAt: start,
      providerTransactionId: input.transactionRef ?? `manual-${invoice.number}`,
    },
  });
  return { subscription, invoice, created: true };
}
