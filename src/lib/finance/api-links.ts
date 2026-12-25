import { NextResponse } from 'next/server';
import { canIncludeAdminResource, type ApiContext } from '@/lib/api-auth';
import { financeLinks } from './links';

export function financeApiLinks(ctx: ApiContext) {
  return financeLinks(
    canIncludeAdminResource(ctx, 'clients:read'),
    canIncludeAdminResource(ctx, 'projects:read')
  );
}

export async function validateFinanceApiLinks(
  ctx: ApiContext,
  { clientId, projectId }: { clientId?: string | null; projectId?: string | null }
) {
  const { omit } = financeApiLinks(ctx);
  if ((clientId !== undefined && omit.clientId) || (projectId !== undefined && omit.projectId)) {
    return NextResponse.json(
      { error: 'Access to the linked record is required.' },
      { status: 403 }
    );
  }
  // A foreign key proves existence, not that the record belongs to this token's tenant.
  if (
    clientId &&
    !(await ctx.db.client.findFirst({
      where: { id: clientId, organizationId: ctx.organizationId },
      select: { id: true },
    }))
  ) {
    return NextResponse.json({ error: 'clientId does not exist.' }, { status: 400 });
  }
  if (
    projectId &&
    !(await ctx.db.project.findFirst({
      where: { id: projectId, organizationId: ctx.organizationId },
      select: { id: true },
    }))
  ) {
    return NextResponse.json({ error: 'projectId does not exist.' }, { status: 400 });
  }
  return null;
}
