/**
 * Creates the Basic, Professional and Advanced plans (monthly and yearly USD prices) and puts the Entertab workspace on
 * Advanced, billed yearly from 15 Nov 2026, with its paid invoice and payment. Safe to run again.
 * Run: npm run seed:billing
 */
import { PrismaClient } from '@prisma/client';
import { activateWorkspacePlan, ensurePlans } from '../../src/server/billing/plan-setup';

const prisma = new PrismaClient();

async function main() {
  await ensurePlans(prisma);
  console.log('Plans ready: Basic $29/$290, Professional $50/$500, Advanced $100/$1000 (month/year).');
  const workspace = await prisma.workspace.findFirst({ where: { name: { equals: 'entertab', mode: 'insensitive' }, isDeleted: false } });
  if (!workspace) return console.log('No Entertab workspace found; plans only.');
  const owner = await prisma.user.findUnique({ where: { id: workspace.ownerUserId } });
  const result = await activateWorkspacePlan(prisma, {
    workspaceId: workspace.id, planCode: 'advanced', period: 'YEARLY', start: new Date('2026-11-15T00:00:00Z'),
    actorUserId: workspace.ownerUserId, legalName: 'Entertab', country: 'EG', email: owner?.email,
    provider: 'bank_transfer', transactionRef: 'ENTERTAB-2026-ADVANCED-YEARLY',
  });
  const meta = { ...((workspace.meta as Record<string, unknown> | null) ?? {}), planCode: 'advanced', billingPeriod: 'YEARLY', billingStatus: 'PAID' };
  await prisma.workspace.update({ where: { id: workspace.id }, data: { meta } });
  console.log(result.created ? `Entertab is on Advanced (yearly) from 15 Nov 2026 to 15 Nov 2027, invoice ${result.invoice?.number}.` : 'Entertab already has a subscription; left as is.');
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
