BEGIN;
SET LOCAL lock_timeout = '5s';

-- Retain this ledger entry. The carrier and ledger migrations now install their
-- final trigger definitions and revoke public execution when creating them.

COMMIT;
