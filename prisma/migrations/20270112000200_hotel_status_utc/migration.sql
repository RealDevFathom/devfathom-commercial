BEGIN;

-- Prisma reads the timestamp without time zone on rooms, beds and their
-- immutable history as UTC. Keep the conversion local to the status trigger.
ALTER FUNCTION public.hotel_inventory_status_guard() SET timezone TO 'UTC';

COMMIT;
