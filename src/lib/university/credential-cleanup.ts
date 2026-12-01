import { Prisma } from '@/generated/prisma/client';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

const BATCH = 100;
const TENANTS_PER_PASS = 12;

/** Both tables have an index on (organization_id, expires_at). Locks are held
 * only for this tenant transaction, and concurrent workers skip claimed rows. */
export async function deleteExpiredPortalCredentials(db: ScopedDb, org: string) {
  const codes = await db.$executeRaw`DELETE FROM university_portal_challenges
    WHERE organization_id=${org} AND id IN (
      SELECT id FROM university_portal_challenges WHERE organization_id=${org} AND expires_at<=now()
      ORDER BY expires_at,id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;
  const sessions = await db.$executeRaw`DELETE FROM university_portal_sessions
    WHERE organization_id=${org} AND token_hash IN (
      SELECT token_hash FROM university_portal_sessions WHERE organization_id=${org} AND expires_at<=now()
      ORDER BY expires_at,token_hash LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`;
  return { codes, sessions };
}

/** The five-minute platform worker rotates through university tenants even when
 * no applicant has signed in recently. Tenant isolation also applies to cleanup. */
export async function cleanUniversityPortalCredentials() {
  const orgs = await withPlatformDb((db) =>
    db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM organizations WHERE vertical='UNIVERSITY' ORDER BY id
    LIMIT ${TENANTS_PER_PASS} OFFSET (
      SELECT (floor(extract(epoch FROM now())/300)::bigint %
        greatest(1,ceil(count(*)::numeric/${TENANTS_PER_PASS})::bigint)) * ${TENANTS_PER_PASS}
      FROM organizations WHERE vertical='UNIVERSITY')`)
  );
  for (const { id } of orgs) {
    await withTenantDb(id, (db) => deleteExpiredPortalCredentials(db, id), { skipDrain: true });
  }
}
