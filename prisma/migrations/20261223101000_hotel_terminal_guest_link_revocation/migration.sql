BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION hotel_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p hotel_properties%ROWTYPE; r hotel_rooms%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'HOLD' OR NEW."roomId" IS NULL THEN
      RAISE EXCEPTION 'A reservation starts with an allocated hold' USING ERRCODE='23514';
    END IF;
    NEW."holdExpiresAt" := (clock_timestamp() AT TIME ZONE 'UTC') + interval '15 minutes';
  ELSIF OLD.status IN ('CHECKED_OUT','CANCELLED','NO_SHOW') THEN
    -- A closed stay may still have a live guest link. Only remove that link.
    -- Compare the whole row except for the credential pair and write metadata,
    -- so future reservation fields are protected without an extra deny list.
    IF OLD."guestTokenHash" IS NOT NULL
        AND NEW."guestTokenHash" IS NULL AND NEW."guestTokenExpiresAt" IS NULL
        AND NEW.version = OLD.version + 1
        AND (to_jsonb(NEW) - ARRAY['guestTokenHash','guestTokenExpiresAt','version','updatedAt'])
          = (to_jsonb(OLD) - ARRAY['guestTokenHash','guestTokenExpiresAt','version','updatedAt']) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Invalid reservation change' USING ERRCODE='23514';
  ELSE
    IF (NEW.id, NEW."organizationId", NEW."branchId", NEW."arrivalDate", NEW."slotStart", NEW."slotEnd", NEW."primaryGuestId")
        IS DISTINCT FROM
        (OLD.id, OLD."organizationId", OLD."branchId", OLD."arrivalDate", OLD."slotStart", OLD."slotEnd", OLD."primaryGuestId")
        OR NEW.version <> OLD.version + 1 OR NEW."roomId" IS NULL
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

COMMIT;
