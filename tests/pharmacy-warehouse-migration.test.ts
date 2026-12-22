import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(
  'prisma/migrations/20261222110000_warehouse_setup/migration.sql',
  'utf8'
);
const priorNames = [
  '20261126090000_warehouse_setup',
  '20261126090100_warehouse_outbound',
  '20261126090200_warehouse_inbound',
  '20261126090300_warehouse_quality',
  '20261126090500_warehouse_superseded_transfer',
  '20261217110000_warehouse_setup',
  '20261217110001_warehouse_outbound',
  '20261217110002_warehouse_inbound',
  '20261217110003_warehouse_quality',
  '20261217110004_warehouse_superseded_transfer',
  '20261217110005_warehouse_disposed_units',
];

describe('Warehouse setup migration history guard', () => {
  it('rejects the published and private predecessor names before changing stock tables', () => {
    const guard = sql.split('ALTER TABLE')[0]!.replace(/\s+/g, ' ');
    expect(guard).toContain("pg_catalog.to_regclass('public._prisma_migrations') IS NOT NULL");
    const rejected = guard.match(
      /IF EXISTS \( SELECT 1 FROM public\."_prisma_migrations" WHERE migration_name IN \(([^)]+)\) \) THEN RAISE EXCEPTION/
    );
    expect(rejected?.[1]?.split(',').map((name) => name.trim())).toEqual(
      priorNames.map((name) => `'${name}'`)
    );
    expect(guard).toContain("USING ERRCODE = '55000'");
  });
});
