BEGIN;
SET LOCAL lock_timeout = '5s';

SET LOCAL app.is_platform_admin = 'true';

-- Correct the catalog in place. Preserve IDs, names, activation flags, package
-- links, signed contracts, limits and all existing organization overrides.
UPDATE "platform_modules"
   SET band = 'PLATFORM', vertical = NULL
 WHERE key IN ('projects', 'clients', 'finance')
   AND vertical = 'AGENCY' AND band = 'VERTICAL_OPTIONAL';

-- The old seed declared these twice and upserted the shared entries first.
UPDATE "platform_modules"
   SET band = CASE key WHEN 'pharmacy-core' THEN 'VERTICAL_CORE'::"PlatformModuleBand"
                  ELSE 'VERTICAL_OPTIONAL'::"PlatformModuleBand" END,
       vertical = 'PHARMACY'
 WHERE key IN ('pharmacy-core', 'pharmacy-dispensing')
   AND vertical IS NULL AND band = 'PLATFORM';
COMMIT;
