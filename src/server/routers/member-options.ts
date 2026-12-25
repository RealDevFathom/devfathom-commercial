import type { Prisma } from '@/generated/prisma/client';
import { can, subjectFromSession } from '@/lib/abac';
import { protectedProcedure, type TRPCContext } from '../trpc';
import { workspaceId } from '../org-refs';

// Mounted inside each consuming router so the caller needs that module, even
// when the workspace has no HR licence. Keep the same directory denial as
// team.getRoster. The picker never needs contact data or employment history.
export async function memberOptions(
  ctx: TRPCContext & { session: NonNullable<TRPCContext['session']> },
  scope?: Prisma.UserWhereInput
) {
  const directory = await can(subjectFromSession(ctx.session.user), 'team:view', undefined, {
    source: 'TRPC',
    db: ctx.db,
  });
  return ctx.db.user.findMany({
    where: {
      organizationId: workspaceId(ctx),
      status: { in: ['ACTIVE', 'ON_LEAVE'] },
      ...(!directory && { id: ctx.session.user.id }),
      ...(scope && { AND: [scope] }),
    },
    select: { id: true, name: true, avatar: true, title: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

export const memberOptionsProcedure = protectedProcedure.query(({ ctx }) => memberOptions(ctx));
