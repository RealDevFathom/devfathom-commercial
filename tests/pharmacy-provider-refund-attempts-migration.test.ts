import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const sql = readFileSync(
  'prisma/migrations/20261208000800_pharmacy_provider_refund_attempts/migration.sql',
  'utf8'
);

describe('DEV-1073 provider refund attempt migration contract', () => {
  it('is one idempotent transaction that only adds', () => {
    expect(
      sql
        .trimStart()
        .split('\n')
        .find((line) => line.trim() && !line.startsWith('--'))
    ).toBe('BEGIN;');
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "pharmacy_provider_refund_attempts"');
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/DROP (TABLE|COLUMN)|ALTER TABLE "pharmacy_(refunds|tenders|sales)"/);
  });

  it('puts the new tenant table under forced tenant and branch RLS', () => {
    expect(sql).toContain(
      'ALTER TABLE "pharmacy_provider_refund_attempts" ENABLE ROW LEVEL SECURITY'
    );
    expect(sql).toContain(
      'ALTER TABLE "pharmacy_provider_refund_attempts" FORCE ROW LEVEL SECURITY'
    );
    expect(sql).toContain('CREATE POLICY "pharmacy_provider_refund_attempts_tenant_branch"');
    expect(sql).toContain("current_setting('app.current_organization_id', true)");
    expect(sql).toContain("current_setting('app.current_branch_id', true)");
    // A policy with a check clause, so a write cannot name another tenant or branch.
    expect(sql).toMatch(/WITH CHECK \(/);
  });

  it('keeps one attempt per operation reference and one refund per attempt', () => {
    expect(sql).toMatch(
      /"pharmacy_provider_refund_attempts_operation_key"\s+ON "pharmacy_provider_refund_attempts" \("organizationId", "operationRef"\)/
    );
    expect(sql).toContain('"pharmacy_provider_refund_attempts_refund_key"');
  });

  it('never deletes an attempt and enforces the lifecycle in the database', () => {
    expect(sql).toContain('pharmacy provider refund attempts are never deleted');
    expect(sql).toContain('pharmacy provider refund attempt cannot move from');
    expect(sql).toContain('a pharmacy provider refund attempt starts PENDING and unsent');
  });
});
