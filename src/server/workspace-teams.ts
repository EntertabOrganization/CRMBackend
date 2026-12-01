import type { NextRequest } from 'next/server';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { badRequest, forbidden, notFound, unauthorized } from './errors';
import { prisma } from './prisma-client';
import { verifyAccessToken } from './security';
import { fail, ok, translateDatabaseError } from './response';
import { workspaceHeader } from './request';

const pageSize = 50;
const uuid = z.uuid();
export const teamInput = z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(1000).optional() });
export const teamChange = z.discriminatedUnion('action', [
  teamInput.extend({ action: z.literal('edit') }),
  z.object({ action: z.enum(['addParent', 'removeParent', 'addChild', 'removeChild']), teamId: uuid }),
  z.object({ action: z.enum(['addMember', 'removeMember']), userId: uuid }),
]);
type Context = { tx: Prisma.TransactionClient; workspaceId: string; userId: string; canManage: boolean };
type Change = z.infer<typeof teamChange>;

export async function teamRoute<T>(request: NextRequest, write: boolean, run: (ctx: Context) => Promise<T>) {
  try {
    const token = request.headers.get('authorization');
    if (!token?.startsWith('Bearer ')) throw unauthorized();
    const userId = await verifyAccessToken(token.slice(7));
    const workspaceId = uuid.parse(workspaceHeader(request));
    const result = await prisma.$transaction(async (tx) => {
      if (write) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'workspace-teams:' + workspaceId}, 0))`;
      }
      const member = await tx.workspaceMembership.findFirst({
        where: { workspaceId, userId, status: 'ACTIVE', isDeleted: false, workspace: { isDeleted: false }, user: { isDeleted: false }, role: { isDeleted: false } },
        select: { role: { select: { isOwnerRole: true } } },
      });
      if (!member || (write && !member.role.isOwnerRole)) throw forbidden();
      return run({ tx, userId, workspaceId, canManage: member.role.isOwnerRole });
    }, { timeout: 30000 });
    return ok(result);
  } catch (error) {
    return fail(translateDatabaseError(error));
  }
}

function page<T>(items: T[], key: (item: T) => string) {
  return { items: items.slice(0, pageSize), nextCursor: items.length > pageSize ? key(items[pageSize - 1]) : null };
}

export async function listTeams({ tx, workspaceId, canManage }: Context, params: URLSearchParams) {
  const search = (params.get('q') ?? '').trim().slice(0, 120);
  const cursor = params.has('cursor') ? uuid.parse(params.get('cursor')) : undefined;
  const items = await tx.workspaceTeam.findMany({
    where: { workspaceId, name: search ? { contains: search, mode: 'insensitive' } : undefined },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    ...(cursor ? { cursor: { workspaceId_id: { workspaceId, id: cursor } }, skip: 1 } : {}),
    take: pageSize + 1,
  });
  return { ...page(items, (item) => item.id), canManage };
}

async function findTeam({ tx, workspaceId }: Context, id: string) {
  const team = await tx.workspaceTeam.findUnique({ where: { workspaceId_id: { workspaceId, id: uuid.parse(id) } } });
  if (!team) throw notFound('Team');
  return team;
}

export async function getTeam(ctx: Context, id: string, params: URLSearchParams) {
  const { tx, workspaceId } = ctx;
  const team = await findTeam(ctx, id);
  const relation = z.enum(['parents', 'children', 'members']).parse(params.get('relation') ?? 'children');
  const cursor = params.has('cursor') ? uuid.parse(params.get('cursor')) : undefined;
  if (relation === 'members') {
    const entries = await tx.workspaceTeamMember.findMany({
      where: { workspaceId, teamId: id, userId: cursor ? { gt: cursor } : undefined, membership: { isDeleted: false, status: 'ACTIVE', user: { isDeleted: false } } },
      orderBy: { userId: 'asc' },
      take: pageSize + 1,
      select: { membership: { select: { user: { select: { id: true, firstName: true, lastName: true } } } } },
    });
    const members = entries.map(({ membership: { user } }) => ({ id: user.id, name: `${user.firstName} ${user.lastName}` }));
    return { team, ...page(members, (member) => member.id) };
  }
  const side = relation === 'parents' ? 'parentId' : 'childId';
  const edges = await tx.workspaceTeamEdge.findMany({
    where: { workspaceId, ...(relation === 'parents' ? { childId: id } : { parentId: id }), [side]: cursor ? { gt: cursor } : undefined },
    orderBy: { [side]: 'asc' },
    take: pageSize + 1,
    include: { parent: true, child: true },
  });
  const teams = edges.map((item) => relation === 'parents' ? item.parent : item.child);
  return { team, ...page(teams, (item) => item.id) };
}

export async function createTeam({ tx, workspaceId, userId }: Context, input: z.infer<typeof teamInput>) {
  const team = await tx.workspaceTeam.create({ data: { workspaceId, ...input } });
  await tx.auditLog.create({ data: { workspaceId, actorUserId: userId, action: 'WORKSPACE.TEAM.CREATED', entityType: 'WorkspaceTeam', entityId: team.id, afterData: input } });
  return team;
}

export async function updateTeam(ctx: Context, id: string, input: Change) {
  const { tx, workspaceId, userId } = ctx;
  await findTeam(ctx, id);
  if (input.action === 'edit') {
    const team = await tx.workspaceTeam.update({
      where: { workspaceId_id: { workspaceId, id } }, data: { name: input.name, description: input.description || null },
    });
    await tx.auditLog.create({ data: { workspaceId, actorUserId: userId, action: 'WORKSPACE.TEAM.UPDATED', entityType: 'WorkspaceTeam', entityId: id, afterData: { name: team.name, description: team.description } } });
    return team;
  }
  let affected: number;
  if ('userId' in input) {
    const pair = { workspaceId, teamId: id, userId: input.userId };
    if (input.action === 'addMember') {
      const member = await tx.workspaceMembership.findFirst({ where: { workspaceId, userId: input.userId, status: 'ACTIVE', isDeleted: false, user: { isDeleted: false } } });
      if (!member) throw notFound('Active workspace member');
      affected = (await tx.workspaceTeamMember.createMany({ data: [pair], skipDuplicates: true })).count;
    } else {
      affected = (await tx.workspaceTeamMember.deleteMany({ where: pair })).count;
    }
  } else {
    await findTeam(ctx, input.teamId);
    const parentSide = input.action === 'addParent' || input.action === 'removeParent';
    const parentId = parentSide ? input.teamId : id;
    const childId = parentSide ? id : input.teamId;
    const pair = { workspaceId, parentId, childId };
    if (input.action === 'addParent' || input.action === 'addChild') {
      const [check] = await tx.$queryRaw<{ cycle: boolean }[]>`
        WITH RECURSIVE reachable(id) AS (
          SELECT ${childId}::uuid
          UNION
          SELECT edge.child_id
          FROM workspace_team_edges edge JOIN reachable ON edge.parent_id = reachable.id
          WHERE edge.workspace_id = ${workspaceId}::uuid
        )
        SELECT EXISTS (SELECT 1 FROM reachable WHERE id = ${parentId}::uuid) AS cycle
      `;
      if (check.cycle) throw badRequest('TEAM_CYCLE', 'This relationship would create a cycle.');
      affected = (await tx.workspaceTeamEdge.createMany({ data: [pair], skipDuplicates: true })).count;
    } else {
      affected = (await tx.workspaceTeamEdge.deleteMany({ where: pair })).count;
    }
  }
  if (affected) await tx.auditLog.create({
    data: { workspaceId, actorUserId: userId, action: `WORKSPACE.TEAM.${input.action.toUpperCase()}`, entityType: 'WorkspaceTeam', entityId: id, afterData: input },
  });
  return { id };
}
