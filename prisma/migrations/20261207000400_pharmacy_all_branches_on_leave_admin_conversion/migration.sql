BEGIN;
SET LOCAL lock_timeout = '5s';
-- OW3: the ON_LEAVE administrators the first conversion (20261207000100) left out. An
-- administrator on leave keeps every branch through the role-ADMIN helpers until the update, so
-- they are converted by the SAME rule (role ADMIN, not an owner by definition A, no live DENY of
-- pharmacy:all-branches, pharmacy:* or *, no existing override row of the capability in any state)
-- and keep on return what they have today. The grant lives on a personal ALLOW override with no
-- creator and no expiry, marked by the same reason text as the first conversion (so the owner
-- review lists it, and a later demotion from ADMIN removes it). It never widens or lengthens anyone's
-- access: an on-leave administrator keeps their assigned branches while on leave, as before
-- (organisation-wide reach alone needs an ACTIVE person), and on return reaches only the same
-- branches as an active administrator. Re-runnable. Role-level
-- rows of the capability need no handling here: the first conversion deleted every one in
-- pharmacy organisations and the access guard refuses to create new ones, so none can exist.
SELECT set_config('app.is_platform_admin', 'true', true);

WITH live AS (
  SELECT u."id" AS uid, u."organizationId" AS oid, u."role" AS urole,
         u."organizationRoleId" AS rid, r."key" AS rkey, r."isSystem" AS rsys
  FROM "users" u
  JOIN "organizations" o ON o."id" = u."organizationId"
  LEFT JOIN "organization_roles" r
    ON r."id" = u."organizationRoleId" AND r."organizationId" = u."organizationId"
  WHERE o."vertical" = 'PHARMACY'::"OrganizationVertical"
    AND u."status" = 'ON_LEAVE'::"UserStatus"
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
  WHERE l.urole = 'ADMIN'::"Role"
    -- not an owner by definition A
    AND NOT (
      NOT EXISTS (SELECT 1 FROM rules x WHERE x.uid = l.uid AND x."effect" = 'DENY'::"PermissionEffect")
      AND (
        (l.rsys IS TRUE AND l.rkey = 'owner')
        OR EXISTS (
          SELECT 1 FROM rules x
          WHERE x.uid = l.uid AND x."capability" = '*' AND x."effect" = 'ALLOW'::"PermissionEffect"
        )
      )
    )
    -- a live DENY (exact or wildcard) on the person or their role: the grant would be dead
    AND NOT EXISTS (
      SELECT 1 FROM rules x
      WHERE x.uid = l.uid
        AND x."capability" IN ('pharmacy:all-branches', 'pharmacy:*', '*')
        AND x."effect" = 'DENY'::"PermissionEffect"
    )
    -- an override row in any state (including expired) means the owner already decided
    AND NOT EXISTS (
      SELECT 1 FROM "user_permission_overrides" e
      WHERE e."userId" = l.uid AND e."capability" = 'pharmacy:all-branches'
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
