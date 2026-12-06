import { NextRequest } from 'next/server';
import { readJson } from '@/src/server/request';
import { deleteTeam, getTeam, teamChange, teamRoute, updateTeam } from '@/src/server/workspace-teams';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  return teamRoute(request, false, async (ctx) => getTeam(ctx, (await params).id, request.nextUrl.searchParams));
}

export async function PATCH(request: NextRequest, { params }: Params) {
  return teamRoute(request, true, async (ctx) => updateTeam(ctx, (await params).id, teamChange.parse(await readJson(request, 4096))));
}

export async function DELETE(request: NextRequest, { params }: Params) {
  return teamRoute(request, true, async (ctx) => deleteTeam(ctx, (await params).id, request.nextUrl.searchParams.get('hard') === '1'));
}
