import { NextRequest } from 'next/server';
import { readJson } from '@/src/server/request';
import { createTeam, listTeams, teamCreateInput, teamRoute } from '@/src/server/workspace-teams';

export async function GET(request: NextRequest) {
  return teamRoute(request, false, (ctx) => listTeams(ctx, request.nextUrl.searchParams));
}

export async function POST(request: NextRequest) {
  return teamRoute(request, true, async (ctx) => createTeam(ctx, teamCreateInput.parse(await readJson(request, 16384))));
}
