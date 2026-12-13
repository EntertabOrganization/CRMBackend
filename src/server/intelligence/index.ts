import type { AccessService } from '../access-service';
import type { ActivityService } from '../activities/activity-service';
import type { TimelineService } from '../activities/timeline-service';
import type { TaskService } from '../collab/tasks/task-service';
import type { CrmCoreService } from '../crm-core-service';
import type { CrmPipelineService } from '../crm-pipeline-service';
import type { InMemoryStore } from '../store';
import { AnalyticsService } from './analytics';
import { DataQualityService } from './data-quality';
import { IntegrationAdapterRegistry, IntegrationService } from './integrations';
import { AdvertisingAdapterRegistry, DeterministicAdvertisingAdapter, SalesIntelligenceService } from './sales-intelligence';
import { EntitlementService, RetentionService, SharedJobService } from './shared';
import { WebhookService } from './webhooks';

export class DataIntegrationIntelligenceAnalyticsModule {
  readonly entitlements:EntitlementService;
  readonly jobs:SharedJobService;
  readonly retention:RetentionService;
  readonly dataQuality:DataQualityService;
  readonly integrationAdapters:IntegrationAdapterRegistry;
  readonly webhooks:WebhookService;
  readonly integrations:IntegrationService;
  readonly advertisingAdapters:AdvertisingAdapterRegistry;
  readonly salesIntelligence:SalesIntelligenceService;
  readonly analytics:AnalyticsService;
  constructor(deps:{
    store:InMemoryStore;
    access:AccessService;
    crmCore:CrmCoreService;
    crmPipeline?:()=>CrmPipelineService|undefined;
    tasks?:()=>TaskService|undefined;
    activities?:()=>ActivityService|undefined;
    timeline?:()=>TimelineService|undefined;
  }){
    this.entitlements=new EntitlementService(deps.store);
    this.jobs=new SharedJobService(deps.store);
    this.retention=new RetentionService(deps.store);
    this.dataQuality=new DataQualityService(deps.store,deps.access,this.jobs);
    this.integrationAdapters=new IntegrationAdapterRegistry();
    this.webhooks=new WebhookService({
      store:deps.store,
      access:deps.access,
      crmCore:deps.crmCore,
      crmPipeline:deps.crmPipeline,
      tasks:deps.tasks,
      activities:deps.activities,
      timeline:deps.timeline,
      entitlements:this.entitlements,
    });
    this.integrations=new IntegrationService(deps.store,deps.access,deps.crmCore,this.integrationAdapters,this.jobs,this.entitlements,this.retention,this.webhooks);
    this.advertisingAdapters=new AdvertisingAdapterRegistry();
    if(process.env.NODE_ENV==='test')this.advertisingAdapters.register(new DeterministicAdvertisingAdapter('google_ads')).register(new DeterministicAdvertisingAdapter('meta_ads'));
    this.salesIntelligence=new SalesIntelligenceService(deps.store,deps.access,this.jobs,this.advertisingAdapters);
    this.analytics=new AnalyticsService(deps.store,deps.access,this.jobs,this.entitlements,this.retention);
  }
}

export * from './types';
export * from './shared';
export * from './data-quality';
export * from './integrations';
export * from './webhooks';
export * from './sales-intelligence';
export * from './analytics';
