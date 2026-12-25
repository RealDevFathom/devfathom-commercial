BEGIN;
SET LOCAL lock_timeout = '5s';

-- The sale reserves a concrete room or berth. The slot and overnight calendars
-- share a property-local, half-open interval, including across DST boundaries.
ALTER TABLE hotel_guests ADD COLUMN IF NOT EXISTS "identityCiphertext" TEXT,
  ADD COLUMN IF NOT EXISTS "identityDocumentType" TEXT, ADD COLUMN IF NOT EXISTS "identityLast4" TEXT;
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_guests'::regclass
      AND conname = 'hotel_guest_identity_ck'
  ) THEN
    ALTER TABLE hotel_guests ADD CONSTRAINT hotel_guest_identity_ck CHECK (
        ("identityCiphertext" IS NULL AND "identityDocumentType" IS NULL AND "identityLast4" IS NULL) OR
        ("identityCiphertext" IS NOT NULL AND "identityDocumentType" IS NOT NULL AND
         "identityDocumentType" IN ('CNIC','PASSPORT') AND "identityLast4" IS NOT NULL AND length("identityLast4") = 4)
      );
  END IF;
END $constraints$;

ALTER TABLE hotel_reservation_stay_units ADD COLUMN IF NOT EXISTS "mealSnapshot" JSONB;
ALTER TABLE hotel_reservations ADD COLUMN IF NOT EXISTS "holdExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "checkedInAt" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "checkedOutAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "roomId" TEXT, ADD COLUMN IF NOT EXISTS "bedId" TEXT, ADD COLUMN IF NOT EXISTS "gender" TEXT,
  ADD COLUMN IF NOT EXISTS "slotStart" TEXT, ADD COLUMN IF NOT EXISTS "slotEnd" TEXT,
  ADD COLUMN IF NOT EXISTS "inventoryStart" TIMESTAMP(3), ADD COLUMN IF NOT EXISTS "inventoryEnd" TIMESTAMP(3);
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_reservations_room_fkey'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_reservations_room_fkey FOREIGN KEY ("organizationId", "branchId", "roomId")
        REFERENCES hotel_rooms ("organizationId", "branchId", id) ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_reservations_bed_fkey'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_reservations_bed_fkey FOREIGN KEY ("organizationId", "branchId", "roomId", "bedId")
        REFERENCES hotel_beds ("organizationId", "branchId", "roomId", id) ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_reservation_gender_ck'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_reservation_gender_ck CHECK ("gender" IN ('MALE','FEMALE'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_reservation_slot_ck'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_reservation_slot_ck CHECK (
        ("slotStart" IS NULL AND "slotEnd" IS NULL) OR
        ("slotStart" IS NOT NULL AND "slotEnd" IS NOT NULL AND "departureDate" = "arrivalDate" + 1 AND
         "slotStart" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "slotEnd" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND
         "slotStart" < "slotEnd")
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'hotel_reservations'::regclass
      AND conname = 'hotel_reservations_no_overlap'
  ) THEN
    ALTER TABLE hotel_reservations ADD CONSTRAINT hotel_reservations_no_overlap EXCLUDE USING gist (
        "organizationId" WITH =, "branchId" WITH =, "roomId" WITH =,
        (COALESCE("bedId", '')) WITH =, tsrange("inventoryStart", "inventoryEnd", '[)') WITH &&
      ) WHERE ("status" IN ('HOLD','CONFIRMED','CHECKED_IN') AND "roomId" IS NOT NULL);
  END IF;
END $constraints$;

CREATE INDEX IF NOT EXISTS hotel_reservations_expiring_idx ON hotel_reservations ("organizationId", "branchId", "holdExpiresAt") WHERE "status" = 'HOLD';

CREATE OR REPLACE FUNCTION hotel_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p hotel_properties%ROWTYPE; r hotel_rooms%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'HOLD' OR NEW."roomId" IS NULL THEN
      RAISE EXCEPTION 'A reservation starts with an allocated hold' USING ERRCODE='23514';
    END IF;
    NEW."holdExpiresAt" := (clock_timestamp() AT TIME ZONE 'UTC') + interval '15 minutes';
  ELSE
    IF (NEW.id, NEW."organizationId", NEW."branchId", NEW."arrivalDate", NEW."slotStart", NEW."slotEnd", NEW."primaryGuestId")
        IS DISTINCT FROM
        (OLD.id, OLD."organizationId", OLD."branchId", OLD."arrivalDate", OLD."slotStart", OLD."slotEnd", OLD."primaryGuestId")
        OR NEW.version <> OLD.version + 1 OR NEW."roomId" IS NULL
        OR (OLD.status IN ('CHECKED_OUT','CANCELLED','NO_SHOW'))
        OR (OLD.status = 'HOLD' AND NEW.status NOT IN ('HOLD','CONFIRMED','CANCELLED','NO_SHOW'))
        OR (OLD.status = 'CONFIRMED' AND NEW.status NOT IN ('CONFIRMED','CHECKED_IN','CANCELLED','NO_SHOW'))
        OR (OLD.status = 'CHECKED_IN' AND NEW.status NOT IN ('CHECKED_IN','CHECKED_OUT'))
        OR (OLD.status = 'HOLD' AND NEW.status = 'CONFIRMED' AND OLD."holdExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC')) THEN
      RAISE EXCEPTION 'Invalid reservation change' USING ERRCODE='23514';
    END IF;
    NEW."holdExpiresAt" := CASE WHEN NEW.status='HOLD' THEN OLD."holdExpiresAt" ELSE NULL END;
  END IF;
  IF TG_OP = 'INSERT' OR NEW."departureDate" IS DISTINCT FROM OLD."departureDate" THEN
    SELECT * INTO STRICT p FROM hotel_properties WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW."branchId";
    NEW."inventoryStart" := CASE WHEN TG_OP = 'INSERT' THEN
      NEW."arrivalDate" + COALESCE(NEW."slotStart",p."checkInTime")::time ELSE OLD."inventoryStart" END;
    NEW."inventoryEnd" := CASE WHEN NEW."slotEnd" IS NULL THEN NEW."departureDate" + p."checkOutTime"::time
      ELSE NEW."arrivalDate" + NEW."slotEnd"::time END;
  ELSE
    NEW."inventoryStart" := OLD."inventoryStart";
    NEW."inventoryEnd" := OLD."inventoryEnd";
  END IF;
  IF NEW.status IN ('HOLD','CONFIRMED','CHECKED_IN') THEN
    SELECT * INTO r FROM hotel_rooms WHERE "organizationId" = NEW."organizationId" AND "branchId" = NEW."branchId"
      AND id = NEW."roomId" AND active AND status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE');
    IF NOT FOUND OR ((r."inventoryKind" = 'BED') <> (NEW."bedId" IS NOT NULL))
        OR (r."genderPolicy" <> 'ANY' AND r."genderPolicy"::text IS DISTINCT FROM NEW.gender)
        OR (NEW."bedId" IS NOT NULL AND NOT EXISTS (SELECT FROM hotel_beds b WHERE b."organizationId"=NEW."organizationId" AND b."branchId"=NEW."branchId"
          AND b."roomId"=NEW."roomId" AND b.id=NEW."bedId" AND b.active AND b.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE')))
        OR EXISTS (SELECT FROM hotel_room_blocks b WHERE b."organizationId" = NEW."organizationId" AND b."branchId" = NEW."branchId"
          AND b."roomId" = NEW."roomId" AND b."releasedAt" IS NULL AND b."startDate" < NEW."departureDate" AND b."endDate" > NEW."arrivalDate") THEN
      RAISE EXCEPTION 'Room or berth unavailable' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER hotel_reservation_guard BEFORE INSERT OR UPDATE ON hotel_reservations
  FOR EACH ROW EXECUTE FUNCTION hotel_reservation_guard();

-- The board transition matrix remains unchanged. Only a nested trigger from
-- a corresponding stay transition can touch OCCUPIED.
CREATE OR REPLACE FUNCTION hotel_inventory_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor text := NULLIF(btrim(current_setting('app.current_user_id', true)), '');
        reason text := NULLIF(btrim(current_setting('app.hotel_inventory_reason', true)), '');
        stay_owned boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW."id", NEW."organizationId", NEW."branchId") IS DISTINCT FROM (OLD."id", OLD."organizationId", OLD."branchId") THEN
    RAISE EXCEPTION 'Inventory identity cannot change' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' OR NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF actor IS NULL OR reason IS NULL THEN RAISE EXCEPTION 'Inventory status requires actor and reason' USING ERRCODE = '23514'; END IF;
    stay_owned := TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 AND (
      (OLD.status IN ('VACANT_CLEAN','INSPECTED') AND NEW.status='OCCUPIED') OR
      (OLD.status='OCCUPIED' AND NEW.status='VACANT_DIRTY')
    );
    IF (TG_OP = 'INSERT' AND NEW."status" <> 'VACANT_DIRTY') OR
       (TG_OP = 'UPDATE' AND NOT stay_owned AND NOT hotel_inventory_transition_allowed(OLD."status", NEW."status")) THEN
      RAISE EXCEPTION 'Invalid inventory status transition' USING ERRCODE = '23514';
    END IF;
    NEW."statusChangedAt" := clock_timestamp();
    NEW."statusChangedBy" := actor;
  ELSE
    NEW."statusChangedAt" := OLD."statusChangedAt";
    NEW."statusChangedBy" := OLD."statusChangedBy";
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION hotel_sync_stay_occupancy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE moved boolean := (NEW."roomId",NEW."bedId") IS DISTINCT FROM (OLD."roomId",OLD."bedId");
BEGIN
  IF OLD.status='CHECKED_IN' AND (NEW.status='CHECKED_OUT' OR moved) THEN
    IF OLD."bedId" IS NULL THEN
      UPDATE hotel_rooms SET status='VACANT_DIRTY', "updatedAt"=CURRENT_TIMESTAMP WHERE "organizationId" = OLD."organizationId"
        AND "branchId" = OLD."branchId" AND id=OLD."roomId" AND status='OCCUPIED';
    ELSE
      UPDATE hotel_beds SET status='VACANT_DIRTY', "updatedAt"=CURRENT_TIMESTAMP WHERE "organizationId" = OLD."organizationId"
        AND "branchId" = OLD."branchId" AND "roomId"=OLD."roomId" AND id=OLD."bedId" AND status='OCCUPIED';
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'No current occupant' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW.status='CHECKED_IN' AND (OLD.status='CONFIRMED' OR moved) THEN
    IF NEW."bedId" IS NULL THEN
      UPDATE hotel_rooms SET status='OCCUPIED', "updatedAt"=CURRENT_TIMESTAMP WHERE "organizationId" = NEW."organizationId"
        AND "branchId" = NEW."branchId" AND id=NEW."roomId" AND status IN ('VACANT_CLEAN','INSPECTED');
    ELSE
      UPDATE hotel_beds SET status='OCCUPIED', "updatedAt"=CURRENT_TIMESTAMP WHERE "organizationId" = NEW."organizationId"
        AND "branchId" = NEW."branchId" AND "roomId"=NEW."roomId" AND id=NEW."bedId" AND status IN ('VACANT_CLEAN','INSPECTED');
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Room is not ready' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER hotel_sync_stay_occupancy AFTER UPDATE ON hotel_reservations
  FOR EACH ROW EXECUTE FUNCTION hotel_sync_stay_occupancy();

-- Blocks and out-of-service changes must respect earlier sales as well.
CREATE OR REPLACE FUNCTION hotel_prevent_reserved_block() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rid text; bid text; d1 date; d2 date;
BEGIN
  IF TG_TABLE_NAME='hotel_room_blocks' THEN
    rid := NEW."roomId"; d1 := NEW."startDate"; d2 := NEW."endDate";
  ELSE
    IF NEW.active AND NEW.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE') THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME='hotel_beds' THEN rid := NEW."roomId"; bid := NEW.id; ELSE rid := NEW.id; END IF;
  END IF;
  IF EXISTS (SELECT FROM hotel_reservations r WHERE r."organizationId"=NEW."organizationId" AND r."branchId"=NEW."branchId"
      AND r."roomId"=rid AND (bid IS NULL OR r."bedId"=bid)
      AND (r.status IN ('CHECKED_IN','CONFIRMED') OR (r.status='HOLD' AND r."holdExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))
      AND (d1 IS NULL OR (r."arrivalDate"<d2 AND r."departureDate">d1))) THEN
    RAISE EXCEPTION 'Reassign the reserved unit before blocking it' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER hotel_reservation_blocks BEFORE INSERT ON hotel_room_blocks FOR EACH ROW EXECUTE FUNCTION hotel_prevent_reserved_block();
CREATE OR REPLACE TRIGGER hotel_reserved_room BEFORE UPDATE OF active, status ON hotel_rooms FOR EACH ROW EXECUTE FUNCTION hotel_prevent_reserved_block();
CREATE OR REPLACE TRIGGER hotel_reserved_bed BEFORE UPDATE OF active, status ON hotel_beds FOR EACH ROW EXECUTE FUNCTION hotel_prevent_reserved_block();

COMMIT;
