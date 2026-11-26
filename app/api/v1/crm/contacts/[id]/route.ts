import { NextRequest } from 'next/server';
import { appContext } from '@/src/server/app-context';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { idempotencyKeyOf, requireWorkspaceContext } from '@/src/server/route-helpers';

function withFields<T extends { id: string }>(actor: Parameters<typeof appContext.fields.decorate>[0], entityType: string, record: T) {
  return appContext.fields.decorate(actor, entityType, [record])[0];
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const { id } = await params;
    const record = withFields(actor, 'CONTACT', appContext.crmCore.getRecord(user, workspaceId, 'CONTACT', id));
    return appContext.crmCore.withContactDetails(user, workspaceId, [record])[0];
  });
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const { id } = await params;
    return withFields(actor, 'CONTACT', appContext.crmCore.updateRecord(user, workspaceId, 'CONTACT', id, await readJson<Record<string, unknown>>(request), idempotencyKeyOf(request)));
  });
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return route(async () => {
    const { user, workspaceId } = await requireWorkspaceContext(request);
    const { id } = await params;
    return appContext.crmCore.softDeleteContact(user, workspaceId, id);
  });
}
