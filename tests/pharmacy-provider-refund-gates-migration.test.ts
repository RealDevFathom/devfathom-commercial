import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const NAME = '20261208000900_pharmacy_provider_refund_gates';
const ORIGINAL = '20261208000800_pharmacy_provider_refund_attempts';
const sql = readFileSync(`prisma/migrations/${NAME}/migration.sql`, 'utf8');
const original = readFileSync(`prisma/migrations/${ORIGINAL}/migration.sql`, 'utf8');
const code = (text: string) =>
  text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

describe('DEV-1073 provider refund gates migration contract', () => {
  it('both migrations are one transaction with a lock timeout, in order after the earlier ones', () => {
    for (const text of [sql, original]) {
      const lines = code(text)
        .split('\n')
        .filter((line) => line.trim());
      expect(lines[0]).toBe('BEGIN;');
      expect(lines[1]).toMatch(/^SET LOCAL lock_timeout = '\d+s';$/);
      expect(code(text).trimEnd().endsWith('COMMIT;')).toBe(true);
    }
    const migrations = readdirSync('prisma/migrations')
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort();
    expect(migrations.indexOf(ORIGINAL)).toBeGreaterThan(
      migrations.indexOf('20261207000500_pharmacy_all_branches_legacy_owner_conversion')
    );
    expect(migrations.indexOf(NAME)).toBe(migrations.indexOf(ORIGINAL) + 1);
  });

  it('only adds: no table, column or trigger of another feature is dropped or rewritten', () => {
    expect(code(sql)).not.toMatch(/DROP (TABLE|COLUMN)|DELETE FROM|\bTRUNCATE\b|NO FORCE|DISABLE/);
    expect(code(sql)).not.toMatch(/ALTER TABLE "pharmacy_(refunds|tenders|sales|daily_closes)"/);
  });

  it('blocks the day, the shift and the accounting period close in the database', () => {
    expect(sql).toContain('pharmacy_daily_close_provider_refund_guard');
    expect(sql).toContain('BEFORE INSERT ON "pharmacy_daily_closes"');
    expect(sql).toContain('pharmacy_cash_shift_provider_refund_guard');
    expect(sql).toContain('BEFORE UPDATE ON "pharmacy_cash_shifts"');
    expect(sql).toContain('pharmacy_accounting_period_provider_refund_guard');
    expect(sql).toContain('BEFORE INSERT OR UPDATE ON "pharmacy_accounting_periods"');
    // All three look at the same three unsettled states.
    expect(sql.match(/IN \('PENDING', 'UNKNOWN', 'NEEDS_REVIEW'\)/g)).toHaveLength(3);
  });

  it('keeps the platform-admin exception to reading and purging, never writing', () => {
    const policy = code(sql).slice(
      code(sql).indexOf('CREATE POLICY'),
      code(sql).indexOf('CREATE OR REPLACE FUNCTION pharmacy_daily_close_provider_refund_guard')
    );
    const squash = (text: string) => text.replace(/\s+/g, ' ');
    const using = squash(policy.slice(policy.indexOf('USING ('), policy.indexOf('WITH CHECK (')));
    const check = squash(policy.slice(policy.indexOf('WITH CHECK (')));
    expect(using).toContain(`current_setting('app.is_platform_admin', true) = 'true'`);
    expect(check).not.toContain('app.is_platform_admin');
    expect(check).toContain(
      `"organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')`
    );
    // A delete is admitted only inside the purge of the row's own organization.
    expect(sql).toContain(`current_setting('app.is_platform_admin', true) = 'true'`);
    expect(sql).toContain(
      `NULLIF(current_setting('app.purging_organization_id', true), '') = OLD."organizationId"`
    );
    expect(sql).toContain('pharmacy provider refund attempts are never deleted');
  });

  it('settles a refund under review only through a recorded decision, and never releases an approved one', () => {
    expect(sql).toContain('settled only by a recorded decision');
    expect(sql).toContain('an approved pharmacy provider refund cannot be marked declined');
    expect(sql).toContain('"pharmacy_provider_refund_attempts_resolution_check"');
    expect(sql).toMatch(
      /"resolution" IS DISTINCT FROM 'RELEASED' OR \(\s*"status" = 'DECLINED' AND "providerRef" IS NULL/
    );
  });
});
