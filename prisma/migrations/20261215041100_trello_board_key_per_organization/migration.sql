-- P42: a Trello import key was globally unique, so the first business to import an
-- export blocked every other business from importing the same one. The key is now
-- unique within one business. Every existing row already satisfies the new key: the
-- old index made each non-null "trelloBoardId" unique across all rows, so no pair
-- ("organizationId", "trelloBoardId") can repeat. No row is changed or deleted.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE UNIQUE INDEX IF NOT EXISTS "boards_organizationId_trelloBoardId_key"
  ON "boards" ("organizationId", "trelloBoardId");
DROP INDEX IF EXISTS "boards_trelloBoardId_key";

COMMIT;
