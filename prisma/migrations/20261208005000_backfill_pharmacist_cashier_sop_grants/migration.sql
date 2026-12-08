-- QA pack 08 (perm 17): the "Pharmacist and cashier" role is for a one-person shop, so it now
-- carries the two daily-procedure grants the Pharmacist role has (sop:complete, sop:verify).
-- New organizations get them from the role template. This backfill only ADDS those two grants
-- to existing built-in pharmacy roles with the key 'pharmacist-cashier' (an owner's own role that
-- happens to use the key is left alone). It never removes or changes a
-- grant; a role that already holds them is left as it is. No new table; the rows go into the
-- existing tenant table, which keeps its policies. Safe to run again.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT set_config('app.is_platform_admin', 'true', true);

INSERT INTO "organization_role_permissions"
  ("id", "organizationId", "organizationRoleId", "capability", "effect", "createdAt")
SELECT 'qa08_' || md5(role."id" || ':' || c.capability),
       role."organizationId", role."id", c.capability, 'ALLOW'::"PermissionEffect", now()
FROM "organization_roles" AS role
JOIN "organizations" AS org ON org."id" = role."organizationId"
CROSS JOIN (VALUES ('sop:complete'), ('sop:verify')) AS c(capability)
WHERE org."vertical" = 'PHARMACY'::"OrganizationVertical"
  AND role."key" = 'pharmacist-cashier'
  AND role."isSystem" = true
ON CONFLICT ("organizationRoleId", "capability") DO NOTHING;

COMMIT;
