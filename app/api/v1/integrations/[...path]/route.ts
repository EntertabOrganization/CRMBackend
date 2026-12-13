import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { badRequest, notFound } from '@/src/server/errors';
import {
  handleWebhooksDelete,
  handleWebhooksGet,
  handleWebhooksPatch,
  handleWebhooksPost,
} from '@/src/server/intelligence/webhook-routes';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';

type Params = { params: Promise<{ path: string[] }> };

export async function GET(request: NextRequest, { params }: Params) {
  return route(async () => {
    const path = (await params).path;
    if (path[0] === 'webhooks') return handleWebhooksGet(request, path.slice(1));
    const { actor } = await requireWorkspaceContext(request);
    const [resource, id, child] = path;
    if (resource === 'api-applications') {
      appContext.access.requireScope(actor, 'api_app.read');
      return id
        ? appContext.store.state.apiApplications.find((x) => x.id === id && x.workspaceId === actor.workspaceId) ?? notFound('API application')
        : appContext.store.state.apiApplications.filter((x) => x.workspaceId === actor.workspaceId);
    }
    if (resource === 'api-credentials') return appContext.intelligence.integrations.listApiCredentials(actor);
    if (resource === 'connections') {
      appContext.access.requireScope(actor, 'integration.read');
      const connection = id ? appContext.store.state.integrationConnections.find((x) => x.id === id && x.workspaceId === actor.workspaceId) : null;
      if (id && !connection) throw notFound('Integration connection');
      if (child === 'mappings') return appContext.store.state.externalEntityLinks.filter((x) => x.workspaceId === actor.workspaceId && x.connectionId === id);
      return id ? connection : appContext.store.state.integrationConnections.filter((x) => x.workspaceId === actor.workspaceId);
    }
    if (resource === 'sync-runs') {
      appContext.access.requireScope(actor, 'integration.read');
      return id
        ? appContext.store.state.syncRuns.find((x) => x.id === id && x.workspaceId === actor.workspaceId) ?? notFound('Sync run')
        : appContext.store.state.syncRuns.filter((x) => x.workspaceId === actor.workspaceId);
    }
    if (resource === 'sync-conflicts') {
      appContext.access.requireScope(actor, 'integration.read');
      return id
        ? appContext.store.state.syncConflicts.find((x) => x.id === id && x.workspaceId === actor.workspaceId) ?? notFound('Sync conflict')
        : appContext.store.state.syncConflicts.filter((x) => x.workspaceId === actor.workspaceId);
    }
    if (resource === 'webhook-subscriptions') {
      return id ? appContext.intelligence.webhooks.getOutgoing(actor, id) : appContext.intelligence.webhooks.listOutgoing(actor);
    }
    if (resource === 'webhook-deliveries') {
      appContext.access.requireScope(actor, 'webhook.read');
      return id
        ? appContext.store.state.webhookDeliveries.find((x) => x.id === id && x.workspaceId === actor.workspaceId) ?? notFound('Webhook delivery')
        : appContext.store.state.webhookDeliveries.filter((x) => x.workspaceId === actor.workspaceId);
    }
    throw notFound('Integration resource');
  });
}

export async function POST(request: NextRequest, { params }: Params) {
  return route(async () => {
    const path = (await params).path;
    if (path[0] === 'webhooks') return handleWebhooksPost(request, path.slice(1));
    const { actor } = await requireWorkspaceContext(request, 'configWrite');
    const body = await readJson<any>(request);
    const [resource, id, action] = path;
    if (resource === 'api-applications' && !id) return appContext.intelligence.integrations.createApiApplication(actor, body);
    if (resource === 'api-credentials' && !id) return appContext.intelligence.integrations.createApiCredential(actor, body);
    if (resource === 'api-credentials' && action === 'revoke') return appContext.intelligence.integrations.revokeApiCredential(actor, id);
    if (resource === 'connections' && !id) return appContext.intelligence.integrations.createConnection(actor, body);
    if (resource === 'connections' && action === 'sync') return appContext.intelligence.integrations.runSync(actor, id, body.direction ?? 'PULL', idempotencyKeyOf(request) ?? body.idempotencyKey ?? '');
    if (resource === 'sync-conflicts' && action === 'resolve') return appContext.intelligence.integrations.resolveConflict(actor, id, body);
    if (resource === 'webhook-subscriptions' && !id) return appContext.intelligence.integrations.createWebhook(actor, body);
    if (resource === 'webhook-deliveries' && action === 'replay') return appContext.intelligence.integrations.replayWebhook(actor, id);
    throw badRequest('VALIDATION_FAILED', 'Unsupported integration operation.');
  });
}

export async function PATCH(request: NextRequest, { params }: Params) {
  return route(async () => {
    const path = (await params).path;
    if (path[0] === 'webhooks') return handleWebhooksPatch(request, path.slice(1));
    throw badRequest('VALIDATION_FAILED', 'Unsupported integration update.');
  });
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return route(async () => {
    const path = (await params).path;
    if (path[0] === 'webhooks') return handleWebhooksDelete(request, path.slice(1));
    throw badRequest('VALIDATION_FAILED', 'Unsupported integration deletion.');
  });
}
