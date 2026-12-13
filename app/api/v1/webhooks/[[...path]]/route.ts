import type { NextRequest } from 'next/server';
import {
  handleWebhooksDelete,
  handleWebhooksGet,
  handleWebhooksPatch,
  handleWebhooksPost,
} from '@/src/server/intelligence/webhook-routes';
import { route } from '@/src/server/response';

type Params = { params: Promise<{ path?: string[] }> };

export async function GET(request: NextRequest, { params }: Params) {
  return route(async () => handleWebhooksGet(request, (await params).path ?? []));
}

export async function POST(request: NextRequest, { params }: Params) {
  return route(async () => handleWebhooksPost(request, (await params).path ?? []));
}

export async function PATCH(request: NextRequest, { params }: Params) {
  return route(async () => handleWebhooksPatch(request, (await params).path ?? []));
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return route(async () => handleWebhooksDelete(request, (await params).path ?? []));
}
