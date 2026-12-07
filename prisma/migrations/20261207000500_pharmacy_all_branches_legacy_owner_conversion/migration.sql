BEGIN;
SET LOCAL lock_timeout = '5s';
-- OW5: the branch owner rule is now one definition: an ACTIVE person with all-capability access
-- (hasAllCapabilityAccess, mirrored exactly below) AND role ADMIN. Until now the 'legacy-owner'
-- and 'system-owner' kinds of pharmacyBranchAdminKind were also admitted at every branch by the
-- inventory, own-pin and Group B paths: an ACTIVE role-ADMIN user with NO organisation role, or
-- with the system role key 'owner', 'admin' or 'owner-operator'. Those who are not an owner by
-- the rule would otherwise lose that reach silently, so each gets a personal
-- pharmacy:all-branches ALLOW override with no creator and no expiry, marked by the SAME reason
-- text as the earlier conversions (20261207000100 and 20261207000400) so the owner review lists
-- it ("Keep access" confirms it, untick removes it, demotion from ADMIN removes it). It only
-- PRESERVES reach a person really has today; it never gives anyone more, or for longer. Skipped,
-- exactly as before: a live DENY of pharmacy:all-branches, pharmacy:* or * on the person or
-- their role (the grant would be dead), and anyone who already has an override row for the
-- capability in any state, including expired or already converted. Re-runnable; most pharmacy
-- people in this position already hold the earlier conversion's row and are left untouched.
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
    -- was admitted everywhere by the old kinds: no organisation role, or a system role
    -- 'owner', 'admin' or 'owner-operator'
    AND (
      l.rid IS NULL
      OR (l.rsys IS TRUE AND l.rkey IN ('owner', 'admin', 'owner-operator'))
    )
    -- not an owner by the rule (all-capability access: no live DENY, and either the system
    -- role 'owner' or a live ALLOW of '*'; role ADMIN is already required above)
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
