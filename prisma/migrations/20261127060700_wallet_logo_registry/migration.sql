BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE uploaded_files DROP CONSTRAINT IF EXISTS uploaded_files_owner_type_ck;
ALTER TABLE uploaded_files ADD CONSTRAINT uploaded_files_owner_type_ck CHECK ("ownerType" IS NULL OR "ownerType" IN ('PROJECT_FILE','TASK_ATTACHMENT','CONTRACT','WALLET_LOGO'));
COMMIT;
