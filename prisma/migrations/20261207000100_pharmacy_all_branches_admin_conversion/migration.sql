BEGIN;
SET LOCAL lock_timeout = '5s';
-- OW2: one-time conversion so nobody is silently locked out when branch access stops
-- following "is an administrator". In every PHARMACY organisation, each ACTIVE user who
--   (a) has role ADMIN, or (b) holds admin:access (live ALLOW of admin:access, admin:* or *,
--       by role or personal override, with no DENY of those)
-- and who is NOT an owner by definition A (hasAllCapabilityAccess, mirrored exactly:
-- ACTIVE, no live DENY on the user's unexpired overrides or role permissions, and either the
-- system role key 'owner' or role ADMIN with a live ALLOW of '*') gets a personal
-- pharmacy:all-branches ALLOW override with no expiry and no creator. Ownership is never
-- granted. A user who already has any override row for that capability (including a DENY)
-- is left untouched, as is a user whose role carries an exact DENY of it. Re-runnable.
SELECT set_config('app.is_platform_admin', 'true', true);

WITH live AS (
  SELECT u."id" AS uid, u."organizationId" AS oid, u."role" AS urole,
         u."organizationRoleId" AS rid, r."key" AS rkey, r."isSystem" AS rsys
  FROM "users" u
  JOIN "organizations" o ON o."id" = u."organizationId"
  LEFT JOIN "organization_roles" r
    ON r."id" = u."organizationRoleId" AND r."organizationId" = u."organizationId"
  WHERE o."vertical" = 'PHARMACY'::"OrganizationVertical"
    AND u."status" = 'ACTIVE'::"UserStatus"
),
rules AS (
  SELECT l.uid, p."capability", p."effect"
  FROM live l
  JOIN "user_permission_overrides" p
    ON p."userId" = l.uid AND p."organizationId" = l.oid
   AND (p."expiresAt" IS NULL OR p."expiresAt" > CURRENT_TIMESTAMP)
  UNION ALL
  SELECT l.uid, rp."capability", rp."effect"
  FROM live l
  JOIN "organization_role_permissions" rp
    ON rp."organizationRoleId" = l.rid AND rp."organizationId" = l.oid
),
targets AS (
  SELECT l.uid, l.oid
  FROM live l
  WHERE
    -- not an owner by definition A
    NOT (
      NOT EXISTS (SELECT 1 FROM rules x WHERE x.uid = l.uid AND x."effect" = 'DENY'::"PermissionEffect")
      AND (
        (l.rsys IS TRUE AND l.rkey = 'owner')
        OR (
          l.urole = 'ADMIN'::"Role"
          AND EXISTS (
            SELECT 1 FROM rules x
            WHERE x.uid = l.uid AND x."capability" = '*' AND x."effect" = 'ALLOW'::"PermissionEffect"
          )
        )
      )
    )
    AND (
      l.urole = 'ADMIN'::"Role"
      OR (
        EXISTS (
          SELECT 1 FROM rules x
          WHERE x.uid = l.uid AND x."capability" IN ('admin:access', 'admin:*', '*')
            AND x."effect" = 'ALLOW'::"PermissionEffect"
        )
        AND NOT EXISTS (
          SELECT 1 FROM rules x
          WHERE x.uid = l.uid AND x."capability" IN ('admin:access', 'admin:*', '*')
            AND x."effect" = 'DENY'::"PermissionEffect"
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM rules x
      WHERE x.uid = l.uid AND x."capability" = 'pharmacy:all-branches'
        AND x."effect" = 'DENY'::"PermissionEffect"
    )
)
INSERT INTO "user_permission_overrides" (
  "id", "organizationId", "userId", "capability", "effect", "reason",
  "expiresAt", "createdById", "updatedAt"
)
SELECT
  'upo_' || md5(t.oid || ':' || t.uid || ':pharmacy:all-branches'),
  t.oid,
  t.uid,
  'pharmacy:all-branches',
  'ALLOW'::"PermissionEffect",
  'Converted from administrator branch exception on 2026-12-07; owner to review',
  NULL,
  NULL,
  CURRENT_TIMESTAMP
FROM targets t
ON CONFLICT ("userId", "capability") DO NOTHING;

COMMIT;
