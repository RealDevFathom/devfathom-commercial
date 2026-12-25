BEGIN;
SET LOCAL lock_timeout = '5s';

-- Each term has a frozen pricing basis. A changing credit load produces
-- additional subledger entries, never an edit to a previously issued challan.
CREATE TABLE IF NOT EXISTS university_term_fee_plans (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text,
  intake_id text NOT NULL, term text NOT NULL, starts_on date NOT NULL,
  fixed_paisa bigint NOT NULL CHECK (fixed_paisa >= 0),
  credit_paisa bigint NOT NULL CHECK (credit_paisa >= 0),
  due_dates text[] NOT NULL CHECK (cardinality(due_dates) BETWEEN 1 AND 12),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,id), UNIQUE (organization_id,intake_id,term),
  FOREIGN KEY (organization_id,intake_id) REFERENCES university_intakes(organization_id,id),
  CHECK (fixed_paisa + credit_paisa > 0)
);
CREATE TABLE IF NOT EXISTS university_tuition_installments (
  organization_id text NOT NULL, plan_id text NOT NULL, person_id text NOT NULL,
  installment integer NOT NULL CHECK (installment BETWEEN 1 AND 12),
  reference text NOT NULL, assessed_paisa bigint NOT NULL CHECK (assessed_paisa >= 0),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (organization_id,plan_id,person_id,installment),
  UNIQUE (organization_id,reference),
  FOREIGN KEY (organization_id,plan_id) REFERENCES university_term_fee_plans(organization_id,id),
  FOREIGN KEY (organization_id,person_id) REFERENCES university_people(organization_id,id),
  FOREIGN KEY (organization_id,reference) REFERENCES university_challans(organization_id,reference)
);
ALTER TABLE university_finance_entries DROP CONSTRAINT IF EXISTS university_finance_entries_kind_check;
ALTER TABLE university_finance_entries ADD CONSTRAINT university_finance_entries_kind_check
  CHECK (kind IN ('CHARGE','SCHOLARSHIP','PAYMENT','REFUND_CREDIT','REFUND_PAID','TRANSFER_CREDIT','TRANSFER_OUT','TRANSFER_IN','OPENING_DEBIT','OPENING_CREDIT','OPENING_APPLIED','OPENING_ALLOCATED','REVERSAL','TUITION_DEBIT','TUITION_CREDIT'));

ALTER TABLE university_service_allocations
  ADD COLUMN IF NOT EXISTS bed text,
  ADD COLUMN IF NOT EXISTS checked_in_at timestamptz,
  ADD COLUMN IF NOT EXISTS pass_number text,
  ADD COLUMN IF NOT EXISTS route_stop text;
CREATE UNIQUE INDEX IF NOT EXISTS university_occupied_bed ON university_service_allocations
  (organization_id,resource_id,bed) WHERE bed IS NOT NULL AND released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS university_transport_pass ON university_service_allocations
  (organization_id,pass_number) WHERE pass_number IS NOT NULL;

CREATE TABLE IF NOT EXISTS university_library_items (
  organization_id text NOT NULL REFERENCES organizations(id), barcode text NOT NULL,
  title text NOT NULL, reserved_for text, reserved_until date,
  PRIMARY KEY (organization_id,barcode),
  FOREIGN KEY (organization_id,reserved_for) REFERENCES university_people(organization_id,id),
  CHECK ((reserved_for IS NULL) = (reserved_until IS NULL))
);
ALTER TABLE university_library_loans ADD COLUMN IF NOT EXISTS renewals integer NOT NULL DEFAULT 0;
ALTER TABLE university_procurement_requests
  ADD COLUMN IF NOT EXISTS supplier_invoice text,
  ADD COLUMN IF NOT EXISTS invoiced_by text,
  ADD COLUMN IF NOT EXISTS settlement_reference text,
  ADD COLUMN IF NOT EXISTS settled_by text;
CREATE UNIQUE INDEX IF NOT EXISTS university_supplier_invoice ON university_procurement_requests
  (organization_id,supplier,supplier_invoice) WHERE supplier_invoice IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS university_purchase_payment ON university_procurement_requests
  (organization_id,settlement_reference) WHERE settlement_reference IS NOT NULL;
CREATE TABLE IF NOT EXISTS university_payroll_handoffs (
  organization_id text NOT NULL REFERENCES organizations(id), month_start date NOT NULL,
  digest text NOT NULL, gross_paisa bigint NOT NULL CHECK (gross_paisa >= 0),
  exported_by text NOT NULL, exported_at timestamptz NOT NULL DEFAULT now(),
  receipt text, confirmed_by text, confirmed_at timestamptz,
  PRIMARY KEY (organization_id,month_start,digest),
  CHECK (confirmed_by IS NULL OR confirmed_by <> exported_by)
);
CREATE UNIQUE INDEX IF NOT EXISTS university_confirmed_payroll ON university_payroll_handoffs
  (organization_id,month_start) WHERE confirmed_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS university_payroll_receipt ON university_payroll_handoffs
  (organization_id,receipt) WHERE receipt IS NOT NULL;

DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['university_term_fee_plans','university_tuition_installments',
      'university_library_items','university_payroll_handoffs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('DROP POLICY IF EXISTS tenant_read ON %I',tab);
    EXECUTE format('CREATE POLICY tenant_read ON %I FOR SELECT USING (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), ''''))',tab);
    EXECUTE format('DROP POLICY IF EXISTS tenant_insert ON %I',tab);
    EXECUTE format('CREATE POLICY tenant_insert ON %I FOR INSERT WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), ''''))',tab);
    IF tab <> 'university_term_fee_plans' THEN
      EXECUTE format('DROP POLICY IF EXISTS tenant_update ON %I',tab);
      EXECUTE format('CREATE POLICY tenant_update ON %I FOR UPDATE USING (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), ''''))',tab);
    END IF;
    IF tab <> 'university_library_items' THEN
      EXECUTE format('DROP POLICY IF EXISTS institution_only ON %I',tab);
      EXECUTE format('CREATE POLICY institution_only ON %I AS RESTRICTIVE USING (current_setting(''app.university_staff_scope'',true) IS DISTINCT FROM ''bounded'')',tab);
    END IF;
  END LOOP;
END $$;
DROP POLICY IF EXISTS visible_reservations ON university_library_items;
CREATE POLICY visible_reservations ON university_library_items AS RESTRICTIVE USING (
  current_setting('app.university_staff_scope',true) IS DISTINCT FROM 'bounded' OR reserved_for IS NULL OR
  EXISTS(SELECT FROM university_people p WHERE p.organization_id=university_library_items.organization_id AND p.id=university_library_items.reserved_for)
);

COMMIT;
