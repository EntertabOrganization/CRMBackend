ALTER TYPE "CrmPipelineEntityType" ADD VALUE 'INVOICE';

-- Automatic payment settlement may move an invoice without a user actor.
ALTER TABLE "crm_stage_history" ALTER COLUMN "moved_by_user_id" DROP NOT NULL;
