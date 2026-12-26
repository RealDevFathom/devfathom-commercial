import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  HOW_TO_FIX,
  isAppendOnly,
  LEDGER_FILE,
  LEGACY_FILE,
  publishedMigrationOrder,
  readBaseLedger,
  readList,
} from '../scripts/qa/migration-rules';

// QA-12 / DEV-813. Migrations that existed when this rule was adopted are
// frozen in tests/fixtures/legacy-migration-names.txt (never rename or re-stamp
// them: they may already be applied). Every migration added afterwards is
// appended to the ordered ledger tests/fixtures/new-migration-order.txt. It
// must be stamped later than the newest legacy migration AND later than every
// migration before it in the ledger, have a unique timestamp, be wrapped in
// BEGIN/COMMIT, and be written to be safe to re-run.
const MIGRATIONS_DIR = 'prisma/migrations';
// DEV-865: this file is frozen permanently, independently of any Git ref.
// Do not update these constants when adding a migration; append to the ledger instead.
const FROZEN_LEGACY_SHA256 = '44cf63f23534e49f4b177e4072ed0530c20c2c1825312466eabc07d6e68f78a2';
const FROZEN_LEGACY_LINE_COUNT = 270;
const legacyText = readFileSync(LEGACY_FILE, 'utf8');
const legacy = readList(LEGACY_FILE);

function assertFrozenLegacy(text: string): void {
  expect(text.split('\n').length - 1, `legacy line count changed. ${HOW_TO_FIX}`).toBe(
    FROZEN_LEGACY_LINE_COUNT
  );
  expect(
    createHash('sha256').update(text).digest('hex'),
    `legacy bytes changed. ${HOW_TO_FIX}`
  ).toBe(FROZEN_LEGACY_SHA256);
}

const ledger = readList(LEDGER_FILE);
const legacySet = new Set(legacy);
const newestLegacy = legacy
  .map((n) => n.slice(0, 14))
  .sort()
  .at(-1)!;

const all = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
const added = all.filter((n) => !legacySet.has(n));

describe('migration timestamp order and wrapping rules', () => {
  it('keeps the legacy file at its frozen SHA-256 and line count', () => {
    assertFrozenLegacy(legacyText);
  });

  it.each([
    ['adding', (lines: string[]) => [...lines, '20990101000000_added']],
    ['removing', (lines: string[]) => lines.slice(1)],
    ['reordering', (lines: string[]) => [lines[1], lines[0], ...lines.slice(2)]],
    ['renaming', (lines: string[]) => [`${lines[0]}_renamed`, ...lines.slice(1)]],
  ] as const)('rejects %s legacy entries', (_mutation, mutate) => {
    const tampered = mutate(legacy).join('\n') + '\n';
    expect(() => assertFrozenLegacy(tampered)).toThrow(/legacy (line count|bytes) changed/);
  });

  it('rejects a back-dated migration added to the legacy exemptions', () => {
    const backdated = '20000101000000_bypass';
    const tamperedLegacy = [...legacy, backdated];
    // Legacy entries are exempt from the ordering, BEGIN/COMMIT and idempotency rules,
    // so the only thing stopping this bypass is the frozen pin.
    expect(new Set(tamperedLegacy).has(backdated)).toBe(true);
    expect(backdated.slice(0, 14) < newestLegacy).toBe(true);
    expect(() => assertFrozenLegacy(tamperedLegacy.join('\n') + '\n')).toThrow(
      /legacy line count changed/
    );
    // Swapping a name in place keeps the line count, so the hash must catch it.
    const swapped = [backdated, ...legacy.slice(1)];
    expect(() => assertFrozenLegacy(swapped.join('\n') + '\n')).toThrow(/legacy bytes changed/);
  });

  it('keeps every legacy migration in place (no rename or re-stamp)', () => {
    expect(all.filter((n) => legacySet.has(n))).toEqual(legacy.slice().sort());
  });

  it('names every migration with a 14-digit timestamp prefix', () => {
    for (const name of all) expect(name).toMatch(/^\d{14}(_[a-z0-9_]+)?$/);
  });

  it('lists every new migration in the ordered ledger, and nothing else', () => {
    expect(new Set(ledger).size, `duplicate ledger entry. ${HOW_TO_FIX}`).toBe(ledger.length);
    expect(ledger.slice().sort(), `ledger and directory disagree. ${HOW_TO_FIX}`).toEqual(added);
  });

  it('only appends to the migration order already published on origin/develop', () => {
    expect(isAppendOnly(readBaseLedger(), ledger), `ledger is not append-only. ${HOW_TO_FIX}`).toBe(
      true
    );
  });

  it('requires a missing ledger entry at its published position and rejects new middle entries', () => {
    const first = '20270112000100_first';
    const omitted = '20270112000200_omitted';
    const last = '20270112000300_last';
    const next = '20270112000400_next';
    const recorded = [first, last];
    const base = publishedMigrationOrder(recorded, [first, omitted, last]);

    expect(isAppendOnly(base, [first, omitted, last])).toBe(true);
    expect(isAppendOnly(base, [first, omitted, last, next])).toBe(true);
    expect(isAppendOnly(base, recorded)).toBe(false);
    expect(isAppendOnly(base, [first, last, omitted])).toBe(false);
    expect(isAppendOnly(base, [first, '20270112000130_new', omitted, last])).toBe(false);
    expect(isAppendOnly(base, [first, '20270112000200_renamed', last])).toBe(false);
    expect(isAppendOnly(publishedMigrationOrder(recorded, recorded), [first, omitted, last])).toBe(
      false
    );
  });

  it('fails if the published tree cannot account for every recorded entry in order', () => {
    expect(() => publishedMigrationOrder(['a', 'b'], ['a'])).toThrow(/missing or out-of-order/);
    expect(() => publishedMigrationOrder(['b', 'a'], ['a', 'b'])).toThrow(
      /missing or out-of-order/
    );
  });

  it('detects a middle insertion, reorder or removal as not append-only', () => {
    const base = ['20261120000000_a', '20261121000000_b'];
    expect(isAppendOnly(base, [...base, '20261122000000_c'])).toBe(true);
    expect(isAppendOnly(base, ['20261120000000_a', '20261120500000_m', '20261121000000_b'])).toBe(
      false
    );
    expect(isAppendOnly(base, ['20261121000000_b', '20261120000000_a'])).toBe(false);
    expect(isAppendOnly(base, ['20261120000000_a'])).toBe(false);
    expect(isAppendOnly([], base)).toBe(true);
  });

  it('stamps new migrations strictly later than all legacy and earlier ledger entries', () => {
    let previous = newestLegacy;
    for (const name of ledger) {
      const ts = name.slice(0, 14);
      expect(ts > previous, `${name} must be later than ${previous}. ${HOW_TO_FIX}`).toBe(true);
      previous = ts;
    }
  });

  it('gives new migrations unique timestamps', () => {
    const seen = new Set<string>();
    for (const name of added) {
      const ts = name.slice(0, 14);
      expect(seen.has(ts), `duplicate migration timestamp ${ts}`).toBe(false);
      seen.add(ts);
    }
  });

  it.each([
    'counter_line_pack_check',
    'counter_line_discount',
    'counter_line_discount_allocations',
  ])('bounds lock acquisition before changing the schema for %s', (suffix) => {
    const name = ledger.find((entry) => entry.slice(15) === suffix);
    expect(name).toBeDefined();
    const sql = readFileSync(join(MIGRATIONS_DIR, name!, 'migration.sql'), 'utf8');
    expect(sql.trimStart()).toMatch(/^BEGIN;\s+SET LOCAL lock_timeout = '5s';/);
  });

  it('wraps new migrations in BEGIN; ... COMMIT;', () => {
    for (const name of added) {
      const sql = readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8');
      // This already-shipped migration consists of one atomic ALTER TABLE.
      // Pin its exact bytes to preserve Prisma's checksum on existing installations.
      if (name === '20261215120000_restaurant_menu_end_of_day') {
        expect(createHash('sha256').update(sql).digest('hex')).toBe(
          'f3981706b3ebb45b2727410252e4de19d5148d627cce91803433b6d163ee8157'
        );
        continue;
      }
      const body = sql.replace(/^(\s*--[^\n]*\n)+/, '').trim();
      expect(body, `${name} must start with BEGIN;`).toMatch(/^BEGIN;/);
      expect(body, `${name} must end with COMMIT;`).toMatch(/COMMIT;$/);
    }
  });

  it('writes new migrations to be safe to re-run', () => {
    for (const name of added) {
      const sql = readFileSync(join(MIGRATIONS_DIR, name, 'migration.sql'), 'utf8')
        // guarded DO blocks and comments handle their own idempotency
        .replace(/DO\s+(\$[a-z_]*\$)[\s\S]*?\1/gi, '')
        .replace(/--[^\n]*/g, '');
      expect(sql, `${name}: CREATE TABLE/INDEX/SEQUENCE needs IF NOT EXISTS`).not.toMatch(
        /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|SEQUENCE)\s+(?!IF\s+NOT\s+EXISTS)/i
      );
      expect(sql, `${name}: ADD COLUMN needs IF NOT EXISTS`).not.toMatch(
        /ADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS)/i
      );
      for (const m of sql.matchAll(/CREATE\s+POLICY\s+("?[\w]+"?)/gi)) {
        expect(
          new RegExp(`DROP\\s+POLICY\\s+IF\\s+EXISTS\\s+${m[1]}`, 'i').test(sql),
          `${name}: CREATE POLICY ${m[1]} needs a matching DROP POLICY IF EXISTS`
        ).toBe(true);
      }
    }
  });
});
