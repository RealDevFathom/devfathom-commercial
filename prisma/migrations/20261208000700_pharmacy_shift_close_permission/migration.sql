-- DEV-958: closing a cash shift now needs its own permission, pharmacy:shift-close. Until now
-- the close was open to anyone who held pharmacy:manage or pharmacy:counter at the branch.
-- So that nobody loses the ability they have today, give the new permission to every pharmacy
-- role and every personal grant that holds either of those two actions by its exact name.
--
-- Holders of pharmacy:* or * already match the new action (it is not an exact-grant-only action),
-- so they need no row. The old checks (manager or counter gate, branch reach, whose shift) are
-- unchanged and still apply on top, so a row added here never lets anyone close a shift they
-- could not close before. A person without either action gets nothing and still cannot close.
-- No new table: the rows go into the two existing tenant tables, which keep their policies.
-- Safe to run again: existing rows are left alone.
BEGIN;
SET LOCAL lock_timeout = '5s';
SELECT set_config('app.is_platform_admin', 'true', true);

INSERT INTO "organization_role_permissions"
  ("id", "organizationId", "organizationRoleId", "capability", "effect", "createdAt")
SELECT 'ph_sc_' || md5(role."id" || ':pharmacy:shift-close'),
       role."organizationId", role."id", 'pharmacy:shift-close', 'ALLOW'::"PermissionEffect", now()
FROM "organization_roles" AS role
JOIN "organizations" AS org ON org."id" = role."organizationId"
WHERE org."vertical" = 'PHARMACY'::"OrganizationVertical"
  AND EXISTS (
    SELECT 1 FROM "organization_role_permissions" held
    WHERE held."organizationRoleId" = role."id"
      AND held."organizationId" = role."organizationId"
      AND held."effect" = 'ALLOW'::"PermissionEffect"
      AND held."capability" IN ('pharmacy:counter', 'pharmacy:manage')
  )
ON CONFLICT ("organizationRoleId", "capability") DO NOTHING;

INSERT INTO "user_permission_overrides"
  ("id", "organizationId", "userId", "capability", "effect", "reason",
   "expiresAt", "createdById", "updatedAt")
SELECT 'upo_sc_' || md5(held."userId" || ':pharmacy:shift-close'),
       held."organizationId", held."userId", 'pharmacy:shift-close',
       'ALLOW'::"PermissionEffect",
       'Added with the new Close a cash shift permission, for someone who could already close a shift',
       CASE WHEN bool_or(held."expiresAt" IS NULL) THEN NULL ELSE max(held."expiresAt") END,
       NULL, now()
FROM "user_permission_overrides" AS held
JOIN "organizations" AS org ON org."id" = held."organizationId"
WHERE org."vertical" = 'PHARMACY'::"OrganizationVertical"
  AND held."effect" = 'ALLOW'::"PermissionEffect"
  AND held."capability" IN ('pharmacy:counter', 'pharmacy:manage')
  AND (held."expiresAt" IS NULL OR held."expiresAt" > CURRENT_TIMESTAMP)
GROUP BY held."organizationId", held."userId"
ON CONFLICT ("userId", "capability") DO NOTHING;

COMMIT;
