BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS hotel_journey_templates_scope_key ON hotel_journey_templates ("organizationId", "branchId", id);

CREATE TABLE IF NOT EXISTS hotel_guest_consents (
  id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "branchId" TEXT NOT NULL,
  "guestId" TEXT NOT NULL, purpose TEXT NOT NULL CHECK (purpose IN ('SERVICE','MARKETING')),
  channel "HotelJourneyChannel" NOT NULL, language "HotelJourneyLanguage" NOT NULL,
  version INT NOT NULL CHECK (version > 0), granted BOOLEAN NOT NULL, "revokedAt" TIMESTAMP(3),
  evidence TEXT NOT NULL CHECK (length(trim(evidence)) BETWEEN 3 AND 250),
  "createdById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hotel_consent_revocation_ck CHECK (granted = ("revokedAt" IS NULL)),
  CONSTRAINT hotel_consent_guest_fkey FOREIGN KEY ("organizationId","branchId","guestId") REFERENCES hotel_guests ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_consent_version_key UNIQUE ("organizationId","branchId","guestId",purpose,channel,version)
);
CREATE OR REPLACE TRIGGER hotel_consent_append_only BEFORE UPDATE OR DELETE ON hotel_guest_consents
  FOR EACH ROW EXECUTE FUNCTION hotel_money_append_only();

CREATE TABLE IF NOT EXISTS hotel_journey_messages (
  id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "branchId" TEXT NOT NULL,
  "reservationId" TEXT NOT NULL, "templateId" TEXT NOT NULL, "dispatchKey" TEXT NOT NULL,
  "consentVersion" INT NOT NULL CHECK ("consentVersion" > 0),
  subject TEXT, body TEXT NOT NULL CHECK (length(trim(body)) > 0),
  "createdById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT hotel_message_reservation_fkey FOREIGN KEY ("organizationId","branchId","reservationId") REFERENCES hotel_reservations ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_message_template_fkey FOREIGN KEY ("organizationId","branchId","templateId") REFERENCES hotel_journey_templates ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_message_dispatch_key UNIQUE ("organizationId","branchId","reservationId","dispatchKey")
);
CREATE INDEX IF NOT EXISTS hotel_message_outbox_idx ON hotel_journey_messages ("organizationId","branchId","createdAt");
CREATE OR REPLACE TRIGGER hotel_message_append_only BEFORE UPDATE OR DELETE ON hotel_journey_messages
  FOR EACH ROW EXECUTE FUNCTION hotel_money_append_only();

CREATE TABLE IF NOT EXISTS hotel_guest_offers (
  id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "branchId" TEXT NOT NULL,
  "reservationId" TEXT NOT NULL, "extraId" TEXT NOT NULL, name TEXT NOT NULL, currency TEXT NOT NULL,
  "netMinor" INT NOT NULL CHECK ("netMinor" >= 0), "taxMinor" INT NOT NULL CHECK ("taxMinor" >= 0),
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "decidedById" TEXT,
  "decidedAt" TIMESTAMP(3), "folioEntryId" TEXT,
  CONSTRAINT hotel_offer_decision_ck CHECK (("decidedAt" IS NULL) = ("decidedById" IS NULL) AND ("folioEntryId" IS NULL OR "decidedAt" IS NOT NULL)),
  CONSTRAINT hotel_offer_reservation_fkey FOREIGN KEY ("organizationId","branchId","reservationId") REFERENCES hotel_reservations ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_offer_extra_fkey FOREIGN KEY ("organizationId","branchId","extraId") REFERENCES hotel_extras ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_offer_charge_fkey FOREIGN KEY ("organizationId","branchId","folioEntryId") REFERENCES hotel_folio_entries ("organizationId","branchId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT hotel_offer_unique_key UNIQUE ("organizationId","branchId","reservationId","extraId"),
  CONSTRAINT hotel_offer_entry_key UNIQUE ("organizationId","branchId","folioEntryId")
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['hotel_guest_consents','hotel_journey_messages','hotel_guest_offers'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format($policy$
      CREATE POLICY %I ON %I
      USING (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''))
      WITH CHECK (current_setting('app.is_platform_admin',true)='true' OR "organizationId"=NULLIF(current_setting('app.current_organization_id',true),''))
    $policy$, t || '_tenant_isolation', t);
  END LOOP;
END $$;

COMMIT;
