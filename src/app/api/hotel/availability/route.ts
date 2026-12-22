import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { can, subjectFromSession } from '@/lib/abac';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { stayNightCount } from '@/lib/hotel/reservations';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { requestHost, resolveExplicitOrganizationByHost } from '@/lib/tenancy/host';
import { createTenantDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { partnerDigest, sellableInventory } from '@/server/hotel-distribution';
import { requireHotelAssignment } from '@/server/hotel-property-scope';

const range = z.object({ from: z.iso.date(), to: z.iso.date() }).refine((v) => {
  const nights = stayNightCount(v.from, v.to);
  return nights > 0 && nights <= 31;
});
const respond = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const deny = () => respond({ error: 'Invalid or expired access.' }, 401);

export async function GET(request: Request) {
  if (!(await rateLimit('hotel:partner:' + clientIp(request), 60, 60000)).ok)
    return respond({ error: 'Try again later.' }, 429);
  const token = /^Bearer (hotel_[A-Za-z0-9_-]{43})$/.exec(
    request.headers.get('authorization') ?? ''
  )?.[1];
  if (!token) return deny();
  const org = await resolveExplicitOrganizationByHost(requestHost(request));
  if (!org || org.vertical !== 'HOSPITALITY' || !['ACTIVE', 'GRACE'].includes(org.status))
    return deny();
  const dates = range.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!dates.success)
    return respond({ error: 'Supply from and to as ISO dates for one to 31 nights.' }, 400);
  const { from, to } = dates.data;
  const organizationId = org.id;
  // Resolve only this key's issuer first. The second transaction binds their
  // identity for property RLS and checks revocation again before any stock read.
  const keyHash = partnerDigest(token);
  const issuer = await createTenantDb(organizationId).hotelPartner.findFirst({
    where: { organizationId, kind: 'API', active: true, keyHash, expiresAt: { gt: new Date() } },
    select: { createdById: true, id: true },
  });
  if (!issuer) return deny();
  const entitlements = await resolveOrganizationEntitlements(
    organizationId,
    createTenantDb(organizationId, issuer.createdById)
  );
  if (
    !['hotel-core', 'hotel-api', 'hotel-reservations'].every((module) =>
      hasModule(entitlements, module)
    )
  )
    return deny();
  try {
    const result = await withTenantDb(
      organizationId,
      async (db) => {
        const key = await db.hotelPartner.findFirst({
          where: {
            organizationId,
            kind: 'API',
            active: true,
            keyHash,
            id: issuer.id,
            createdById: issuer.createdById,
            expiresAt: { gt: new Date() },
          },
          select: { createdById: true, branchId: true },
        });
        if (!key) return null;
        const { branchId, createdById } = key;
        const user = await db.user.findFirst({
          where: { organizationId, id: createdById, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
          select: { id: true, role: true, department: true, status: true },
        });
        if (
          !user ||
          !(await can(subjectFromSession(user), 'hotel:api-admin', undefined, {
            db,
            source: 'REST',
          }))
        )
          return null;
        await requireHotelAssignment(db, organizationId, user.id, branchId, 'hotel:api-admin');
        const stock = await sellableInventory(db, { organizationId, branchId }, from, to);
        return stock.map(({ code, name, days }) => ({
          code,
          name,
          days: days.map(({ date, available }) => ({ date, available })),
        }));
      },
      { userId: issuer.createdById }
    );
    return result ? respond({ from, to, inventory: result }) : deny();
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') return deny();
    throw error;
  }
}
