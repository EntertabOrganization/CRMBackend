import { ensurePlans } from '../../src/server/billing/plan-setup';
import { prisma } from '../../src/server/prisma-client';

ensurePlans(prisma).catch(() => {
  console.error('Unable to sync billing prices. Check PostgreSQL migrations and BILLING_*_PRICE settings.');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
