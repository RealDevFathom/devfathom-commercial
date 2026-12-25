BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS hotel_stay_extras (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "branchId" text NOT NULL,
 "folioId" text NOT NULL, "catalogItemId" text NOT NULL,
 recurrence "HotelExtraRecurrence" NOT NULL CHECK (recurrence <> 'NONE'),
 description text NOT NULL,
 "unitMinor" int NOT NULL CHECK ("unitMinor">=0),
 "taxBasisPoints" int NOT NULL CHECK ("taxBasisPoints" BETWEEN 0 AND 10000),
 "startDate" date NOT NULL, "stopDate" date CHECK ("stopDate" >= "startDate"),
 "createdById" text NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT hotel_stay_extras_key UNIQUE ("organizationId","branchId","folioId","catalogItemId"),
 FOREIGN KEY ("organizationId","branchId","folioId") REFERENCES hotel_folios("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
 FOREIGN KEY ("organizationId","branchId","catalogItemId") REFERENCES hotel_extras("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE
);
ALTER TABLE hotel_stay_extras ENABLE ROW LEVEL SECURITY;
ALTER TABLE hotel_stay_extras FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS hotel_stay_extras_tenant_isolation ON hotel_stay_extras;
CREATE POLICY hotel_stay_extras_tenant_isolation ON hotel_stay_extras USING (
 current_setting('app.is_platform_admin',true)='true' OR
 "organizationId"=nullif(current_setting('app.current_organization_id',true),'')
);

COMMIT;
