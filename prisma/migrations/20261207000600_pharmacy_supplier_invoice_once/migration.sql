BEGIN;
SET LOCAL lock_timeout = '5s';
-- Every business's receipts are read and indexed, so the check below must see them all.
SELECT set_config('app.is_platform_admin', 'true', true);

-- P31a: a supplier invoice number is filed once per supplier, in any letter case and with any
-- surrounding spaces. The exact-match key pharmacy_goods_receipts_org_invoice_key stays.
--
-- Receipts drafted before this deploy may already hold the same bill twice in another case or
-- spacing. Nothing here deletes, merges or edits a receipt. If no such rows exist, the full
-- unique index is created. If they do, they are reported (WARNING below; the pull request
-- carries the query that lists them) and the index covers only receipts created after the
-- newest existing one, so it refuses every duplicate among new receipts, and the advisory lock
-- and check in createGoodsReceipt refuse a new receipt that repeats an older one. Once the owner
-- has resolved the reported rows, a later migration replaces the partial index with the full
-- one. Re-running is safe: an existing index of either shape is kept.
--
-- SHARE mode blocks new receipts until COMMIT, so the check and the index see the same rows.
LOCK TABLE "pharmacy_goods_receipts" IN SHARE MODE;

DO $$
DECLARE
  duplicate_groups integer;
  duplicate_rows integer;
  cutoff timestamp(3);
BEGIN
  IF to_regclass('public.pharmacy_goods_receipts_supplier_invoice_ci_key') IS NOT NULL THEN
    RETURN;
  END IF;

  SELECT count(*), COALESCE(sum(rows_in_group), 0)
    INTO duplicate_groups, duplicate_rows
    FROM (
      SELECT count(*) AS rows_in_group
        FROM "pharmacy_goods_receipts"
       GROUP BY "organizationId", "supplierId", lower(btrim("supplierInvoiceRef"))
      HAVING count(*) > 1
    ) groups;

  IF duplicate_groups = 0 THEN
    CREATE UNIQUE INDEX "pharmacy_goods_receipts_supplier_invoice_ci_key"
      ON "pharmacy_goods_receipts" ("organizationId", "supplierId", lower(btrim("supplierInvoiceRef")));
    RETURN;
  END IF;

  SELECT max("createdAt") INTO cutoff FROM "pharmacy_goods_receipts";
  RAISE WARNING 'P31a: % supplier invoice numbers are filed more than once (% receipts). They are kept unchanged; the case-insensitive key covers receipts created after %. Run the pre-check query in the P31a pull request to list them.',
    duplicate_groups, duplicate_rows, cutoff;
  EXECUTE format('CREATE UNIQUE INDEX "pharmacy_goods_receipts_supplier_invoice_ci_key" ON "pharmacy_goods_receipts" ("organizationId", "supplierId", lower(btrim("supplierInvoiceRef"))) WHERE "createdAt" > %L::timestamp(3)', cutoff);
END $$;
COMMIT;
