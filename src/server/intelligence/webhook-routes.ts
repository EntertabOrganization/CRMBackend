import type { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { badRequest, notFound } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

async function optionalJson<T = Record<string, unknown>>(request: NextRequest): Promise<T> {
  try {
    return await readJson<T>(request);
  } catch {
    return {} as T;
  }
}

export async function handleWebhooksGet(request: NextRequest, segments: string[]) {
  const { actor } = await requireWorkspaceContext(request);
  const webhooks = appContext.intelligence.webhooks;
  const [section, id, child] = segments;

  if (!section) {
    return {
      outgoing: webhooks.listOutgoing(actor),
      incoming: webhooks.listIncoming(actor),
    };
  }
  if (section === 'events' || section === 'event-catalog') {
    appContext.access.requireScope(actor, 'webhook.read');
    return webhooks.eventCatalog();
  }
  if (section === 'permissions' || section === 'permission-catalog') {
    appContext.access.requireScope(actor, 'webhook.read');
    return webhooks.permissionCatalog();
  }
  if (section === 'outgoing') {
    if (!id) return webhooks.listOutgoing(actor);
    if (child === 'deliveries') return webhooks.listDeliveries(actor, { subscriptionId: id });
    return webhooks.getOutgoing(actor, id);
  }
  if (section === 'incoming') {
    if (!id) return webhooks.listIncoming(actor);
    if (child === 'logs' || child === 'requests') return webhooks.listIncomingLogs(actor, id);
    return webhooks.getIncoming(actor, id);
  }
  if (section === 'deliveries') {
    if (id) {
      appContext.access.requireScope(actor, 'webhook.read');
      const row = appContext.store.state.webhookDeliveries.find(
        (x) => x.id === id && x.workspaceId === actor.workspaceId,
      );
      if (!row) throw notFound('Webhook delivery');
      return row;
    }
    const url = new URL(request.url);
    return webhooks.listDeliveries(actor, {
      subscriptionId: url.searchParams.get('subscriptionId') ?? undefined,
      status: url.searchParams.get('status') ?? undefined,
    });
  }
  if (section === 'logs' || section === 'requests') {
    const url = new URL(request.url);
    return webhooks.listIncomingLogs(actor, url.searchParams.get('webhookId') ?? undefined);
  }
  throw notFound('Webhook resource');
}

export async function handleWebhooksPost(request: NextRequest, segments: string[]) {
  const { actor } = await requireWorkspaceContext(request, 'configWrite');
  const webhooks = appContext.intelligence.webhooks;
  const [section, id, action] = segments;

  if (section === 'outgoing') {
    if (!id) {
      const body = await readJson<{
        name: string;
        description?: string | null;
        targetUrl: string;
        eventTypes: string[];
        headers?: Record<string, string>;
      }>(request);
      return webhooks.createOutgoing(actor, body);
    }
    if (action === 'pause') return webhooks.pauseOutgoing(actor, id);
    if (action === 'resume') return webhooks.resumeOutgoing(actor, id);
    if (action === 'rotate-secret') return webhooks.rotateOutgoingSecret(actor, id);
    if (action === 'test') {
      const body = await optionalJson<{ eventType?: string }>(request);
      return webhooks.sendTestEvent(actor, id, body.eventType || 'WEBHOOK.TEST');
    }
    throw badRequest('VALIDATION_FAILED', 'Unsupported outgoing webhook action.');
  }

  if (section === 'incoming') {
    if (!id) {
      const body = await readJson<{
        name: string;
        description?: string | null;
        permissions: string[];
        actingUserId?: string | null;
        ipAllowlist?: string[];
        expiresAt?: string | null;
        rateLimitPerMinute?: number;
      }>(request);
      return webhooks.createIncoming(actor, body);
    }
    if (action === 'pause') return webhooks.pauseIncoming(actor, id);
    if (action === 'resume') return webhooks.resumeIncoming(actor, id);
    if (action === 'rotate-secret' || action === 'rotate-token') return webhooks.rotateIncomingToken(actor, id);
    if (action === 'test') {
      const body = await readJson<{ action: string; ipAddress?: string | null }>(request);
      return webhooks.testIncoming(actor, id, body);
    }
    throw badRequest('VALIDATION_FAILED', 'Unsupported incoming webhook action.');
  }

  if (section === 'deliveries' && id && action === 'replay') {
    return webhooks.replayWebhook(actor, id);
  }

  throw badRequest('VALIDATION_FAILED', 'Unsupported webhook operation.');
}

export async function handleWebhooksPatch(request: NextRequest, segments: string[]) {
  const { actor } = await requireWorkspaceContext(request, 'configWrite');
  const webhooks = appContext.intelligence.webhooks;
  const [section, id] = segments;

  if (section === 'outgoing' && id) {
    const body = await readJson<{
      name?: string;
      description?: string | null;
      targetUrl?: string;
      eventTypes?: string[];
      headers?: Record<string, string>;
    }>(request);
    return webhooks.updateOutgoing(actor, id, body);
  }

  if (section === 'incoming' && id) {
    const body = await readJson<{
      name?: string;
      description?: string | null;
      permissions?: string[];
      actingUserId?: string;
      ipAllowlist?: string[];
      expiresAt?: string | null;
      rateLimitPerMinute?: number;
    }>(request);
    return webhooks.updateIncoming(actor, id, body);
  }

  throw badRequest('VALIDATION_FAILED', 'Unsupported webhook update.');
}

export async function handleWebhooksDelete(request: NextRequest, segments: string[]) {
  const { actor } = await requireWorkspaceContext(request, 'configWrite');
  const webhooks = appContext.intelligence.webhooks;
  const [section, id] = segments;

  if (section === 'outgoing' && id) return webhooks.deleteOutgoing(actor, id);
  if (section === 'incoming' && id) return webhooks.deleteIncoming(actor, id);

  throw badRequest('VALIDATION_FAILED', 'Unsupported webhook deletion.');
}
