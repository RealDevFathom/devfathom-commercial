import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { MigrationTenantContextAnalyzer } from './helpers/migration-tenant-context';

const migration = '20261215130000_pharmacy_shop_identity';
const sql = readFileSync(`prisma/migrations/${migration}/migration.sql`, 'utf8');
const schema = readFileSync('prisma/schema.prisma', 'utf8');
const shop = /model PharmacyShop \{([\s\S]*?)^\}/m.exec(schema)?.[1] ?? '';

describe('DEV-1061 pharmacy shop identity', () => {
  it('keeps one dormant identity per organization, with a globally unique database key', () => {
    expect(shop).toMatch(/organizationId\s+String\s+@id/);
    expect(shop).toMatch(
      /shopKey\s+String\s+@unique @default\(dbgenerated\("gen_random_uuid\(\)::text"\)\)/
    );
    expect(shop).toMatch(/enabled\s+Boolean\s+@default\(false\)/);
    expect(shop).toContain('@@map("pharmacy_shops")');
    expect(sql).toContain('PRIMARY KEY ("organizationId")');
    expect(sql).toContain('REFERENCES "organizations"("id") ON DELETE CASCADE');
    expect(sql).toContain('"enabled" BOOLEAN NOT NULL DEFAULT false');
    expect(sql).toContain('"shopKey" TEXT NOT NULL DEFAULT gen_random_uuid()::text');
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS .* ON "pharmacy_shops" \("shopKey"\)/);
    expect(sql).toContain('BEFORE UPDATE OF "shopKey", "organizationId"');
  });

  it('requires tenant scope for both reads and writes, including during purge', () => {
    expect(sql).toContain('ALTER TABLE "pharmacy_shops" ENABLE ROW LEVEL SECURITY');
    const analyzer = new MigrationTenantContextAnalyzer();
    analyzer.analyze(migration, sql, new Set(['organizations', 'pharmacy_shops']));
    expect(analyzer.tenantOnlyTables()).toContain('pharmacy_shops');
    expect(analyzer.offenders).toEqual([]);
    const policies = sql.slice(
      sql.indexOf('CREATE POLICY'),
      sql.indexOf('CREATE OR REPLACE FUNCTION')
    );
    const scoped = `"organizationId" = NULLIF(current_setting('app.current_organization_id', true), '')`;
    expect(policies).toContain(`USING (${scoped})`);
    expect(policies.replace(/\s+/g, ' ')).toContain(`WITH CHECK ( ${scoped} AND EXISTS`);
    expect(policies).toContain(`org."vertical" = 'PHARMACY'`);
    expect(policies).toContain('AS RESTRICTIVE FOR DELETE');
    expect(policies).toContain("current_setting('app.purging_organization_id', true)");
    expect(policies).toContain(`org."status" = 'PURGING'`);
    expect(policies).not.toContain('app.is_platform_admin');
  });

  it('drops platform scope before filling missing shops and never resets an existing row', () => {
    const backfill = sql.slice(sql.indexOf('DO $$')).replace(/\s+/g, ' ');
    expect(backfill).toContain(
      `WHERE "vertical" = 'PHARMACY' AND "status" NOT IN ('PURGING', 'PURGED')`
    );
    expect(backfill).toMatch(
      /set_config\('app\.is_platform_admin', 'false', true\).*INSERT INTO "pharmacy_shops"/
    );
    expect(backfill).toContain('ON CONFLICT ("organizationId") DO NOTHING');
    expect(backfill).not.toMatch(/\b(?:UPDATE|DELETE|TRUNCATE)\b/i);
  });
});
