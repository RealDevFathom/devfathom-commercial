BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS university_signers (
  organization_id text NOT NULL, kind text NOT NULL, user_id text NOT NULL,
  appointed_by text NOT NULL, authority text NOT NULL, appointed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,kind),
  CHECK (kind IN ('approve-census','verify-award','record-hec','payroll-export')),
  FOREIGN KEY (organization_id,user_id) REFERENCES users("organizationId",id),
  FOREIGN KEY (organization_id,appointed_by) REFERENCES users("organizationId",id)
);
CREATE TABLE IF NOT EXISTS university_releases (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text,
  kind text NOT NULL, details jsonb NOT NULL, fingerprint text NOT NULL,
  prepared_by text NOT NULL, prepared_at timestamptz NOT NULL DEFAULT now(),
  signed_by text, signed_at timestamptz, authority text,
  PRIMARY KEY (organization_id,id),
  FOREIGN KEY (organization_id,prepared_by) REFERENCES users("organizationId",id),
  FOREIGN KEY (organization_id,signed_by) REFERENCES users("organizationId",id),
  CHECK (signed_by IS NULL OR signed_by <> prepared_by)
);
CREATE INDEX IF NOT EXISTS university_pending_releases ON university_releases(organization_id,kind,prepared_at) WHERE signed_at IS NULL;
ALTER TABLE university_signers ENABLE ROW LEVEL SECURITY;
ALTER TABLE university_signers FORCE ROW LEVEL SECURITY;
ALTER TABLE university_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE university_releases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS university_signer_scope ON university_signers;
CREATE POLICY university_signer_scope ON university_signers USING (
  organization_id = current_setting('app.current_organization_id',true) AND current_setting('app.university_staff_scope',true)='institution'
);
DROP POLICY IF EXISTS university_release_scope ON university_releases;
CREATE POLICY university_release_scope ON university_releases USING (
  organization_id = current_setting('app.current_organization_id',true) AND current_setting('app.university_staff_scope',true)='institution'
);
COMMIT;
