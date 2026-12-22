BEGIN;
SET LOCAL lock_timeout = '5s';
-- OW2: one-time conversion so nobody is silently locked out when branch access stops
-- following "is an administrator". It only PRESERVES reach a person really has today; it never
-- gives anyone more, or for longer. In every PHARMACY organisation, each ACTIVE user with
-- role ADMIN (who today reaches every branch through the role-ADMIN helpers) and who is NOT an
-- owner by definition A (hasAllCapabilityAccess, mirrored exactly: ACTIVE, no live DENY on the
-- user's unexpired overrides or role permissions, and either the system role key 'owner' or
-- role ADMIN with a live ALLOW of '*') gets a personal pharmacy:all-branches ALLOW override
-- with no creator. Skipped: anyone with a live DENY of pharmacy:all-branches, pharmacy:* or *
-- on the user or their role, and anyone who already has an override row for the capability in
-- any state (including expired). Role ADMIN has no expiry in the schema (the users table
-- records none), so the grant has none. People who hold admin:access without role ADMIN are NOT
-- converted: they pass only finance / marketing / printing / assignment gates today, so the
-- owner reviews them separately. ROLE-level ALLOW rows of the capability are deleted: a grant
-- belongs to a person, never a role, and the resolver ignores them. Re-runnable.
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

-- A role never carries the grant (the resolver ignores it and the guard refuses it): delete any
-- ROLE-level ALLOW so nobody is stuck on a role the guard rejects. A role DENY is kept.
DO $$
DECLARE removed integer;
BEGIN
  DELETE FROM "organization_role_permissions" rp
  USING "organizations" o
  WHERE o."id" = rp."organizationId"
    AND o."vertical" = 'PHARMACY'::"OrganizationVertical"
    AND rp."capability" = 'pharmacy:all-branches'
    AND rp."effect" = 'ALLOW'::"PermissionEffect";
  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE 'OW2 conversion: removed % role-level pharmacy:all-branches permission rows', removed;
END $$;

COMMIT;
