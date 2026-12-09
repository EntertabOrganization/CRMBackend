import { z } from 'zod';

export const stageInput = z.object({
  name: z.string().trim().min(1).max(120),
  semanticType: z.enum(['PROGRESS', 'SUCCESS', 'FAILURE']),
  description: z.string().trim().max(1000).optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  position: z.number().int().min(0).max(2_000_000_000).optional(),
  isDefault: z.boolean().optional(),
});

export const pipelineInput = z.object({
  entityType: z.enum(['LEAD', 'DEAL', 'INVOICE', 'ESTIMATE']),
  name: z.string().trim().min(1).max(120),
  isDefault: z.boolean().optional(),
  transitionRulesEnabled: z.boolean().optional(),
  stages: z.array(stageInput).min(3),
});
