const tiers = [
  { code: 'basic', name: 'Basic', monthly: 29, yearly: 290 },
  { code: 'professional', name: 'Professional', monthly: 50, yearly: 500 },
  { code: 'advanced', name: 'Advanced', monthly: 100, yearly: 1000 },
] as const;

export type PlanCode = (typeof tiers)[number]['code'];
export const isManagedPlan = (code: string) => tiers.some(tier => tier.code === code);

function readPrice(key: string, fallback: number) {
  const value = process.env[key]?.trim();
  if (!value) return fallback;
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(value)) {
    throw new Error(`${key} must be a non-negative USD amount with up to two decimal places.`);
  }
  return Number(value);
}

export function getPlanTiers() {
  return tiers.map(tier => {
    const prefix = `BILLING_${tier.code.toUpperCase()}`;
    return {
      ...tier,
      monthly: readPrice(`${prefix}_MONTHLY_PRICE`, tier.monthly),
      yearly: readPrice(`${prefix}_YEARLY_PRICE`, tier.yearly),
    };
  });
}
