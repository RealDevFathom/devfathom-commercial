import { Prisma } from '@/generated/prisma/client';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

const BATCH = 100;
const TENANTS_PER_PASS = 12;

/** Both tables have an index on (organization_id, expires_at). Locks are held
 * only for this tenant transaction, and concurrent workers skip claimed rows. */
export async function deleteExpiredPortalCredentials(db: ScopedDb, org: string) {
  const [lock] = await db.$queryRaw<{ acquired: boolean }[]>`SELECT pg_try_advisory_xact_lock(
    hashtextextended('university-retention:' || ${org},0)) AS acquired`;
  if (!lock.acquired) return { codes: 0, sessions: 0 };

  // Use the same person and candidate keys as retention reviews, without requiring a policy.
  function unheld(kind: 'EXPIRED_CHALLENGE' | 'EXPIRED_SESSION') {
    return Prisma.sql`SELECT s.target_key FROM university_retention_sources s
      WHERE s.organization_id=${org} AND s.kind=${kind} AND NOT EXISTS (
        SELECT FROM university_retention_holds h WHERE h.organization_id=s.organization_id
          AND h.released_at IS NULL AND (h.scope='INSTITUTION' OR
            (h.scope='PERSON' AND h.target_key=s.person_id) OR
            (h.scope='CANDIDATE' AND h.target_key=s.kind || '/' || s.target_key)))`;
  }
  const codes = await db.$executeRaw(Prisma.sql`DELETE FROM university_portal_challenges
    WHERE organization_id=${org} AND id IN (
      SELECT id FROM university_portal_challenges WHERE organization_id=${org} AND expires_at<=now()
      AND id IN (${unheld('EXPIRED_CHALLENGE')})
      ORDER BY expires_at,id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`);
  const sessions = await db.$executeRaw(Prisma.sql`DELETE FROM university_portal_sessions
    WHERE organization_id=${org} AND token_hash IN (
      SELECT token_hash FROM university_portal_sessions WHERE organization_id=${org} AND expires_at<=now()
      AND token_hash IN (${unheld('EXPIRED_SESSION')})
      ORDER BY expires_at,token_hash LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`);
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
  let failed = 0;
  for (const { id } of orgs) {
    try {
      await withTenantDb(id, (db) => deleteExpiredPortalCredentials(db, id), { skipDrain: true });
    } catch (error) {
      // One tenant must not stop the platform job pass. Log only the tenant and the error
      // kind: a database message can quote row values.
      failed += 1;
      console.error('[university-credential-cleanup] tenant cleanup failed', {
        organizationId: id,
        error: errorKind(error),
      });
    }
  }
  return { tenants: orgs.length, failed };
}

function errorKind(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string')
    return error.code;
  return error instanceof Error ? error.name : 'unknown';
}
