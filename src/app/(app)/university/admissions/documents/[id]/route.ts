import {
  withUniversityStaff,
  canAccessOffice,
  UniversityAccessError,
} from '@/lib/university/access';
import { isDesignatedReviewer } from '@/lib/university/evidence';
import { admissionsOffice } from '@/lib/university/academics';
import { downloadDocument } from '@/lib/university/portal-documents';
import { PortalError } from '@/lib/university/portal';
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params,
    person = new URL(request.url).searchParams.get('person') ?? '';
  try {
    return await withUniversityStaff(async (ctx) => {
      if (!canAccessOffice(ctx, admissionsOffice) || !(await isDesignatedReviewer(ctx)))
        throw new UniversityAccessError();
      const [reasonedAccess] = await ctx.db.$queryRaw<
        { id: string }[]
      >`SELECT r.id FROM university_identity_reviews r
        JOIN university_people p ON (p.organization_id,p.id,p.identity_revision)=(r.organization_id,r.person_id,r.revision)
        WHERE r.organization_id=${ctx.organizationId} AND r.person_id=${person} AND r.actor_id=${ctx.userId}
          AND r.kind='OPENED' AND r.occurred_at>now()-interval '30 minutes' AND p.staff_user_id IS DISTINCT FROM ${ctx.userId} LIMIT 1`;
      if (!reasonedAccess) throw new UniversityAccessError();
      return downloadDocument(ctx, id, person, 'staff');
    }, request);
  } catch (e) {
    if (e instanceof PortalError || e instanceof UniversityAccessError)
      return new Response('Document unavailable.', {
        status: 404,
        headers: { 'Cache-Control': 'no-store' },
      });
    throw e;
  }
}
