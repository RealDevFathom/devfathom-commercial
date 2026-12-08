import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const NAME = '20261118124100_pharmacy_card_terminal_review_resolution';
const ATTEMPTS = '20261118120100_pharmacy_card_terminal_attempts';
const COUNTER = '20261118123600_pharmacy_card_terminal_counter';
const sql = readFileSync(`prisma/migrations/${NAME}/migration.sql`, 'utf8');
/** P29 reopens a status check's "not charged" for a late terminal approval; nothing else. */
const P29 = '20261207000600_pharmacy_card_terminal_refund_integrity';
const P29_ANCHOR = `(OLD."status" = 'MANUAL_REVIEW' AND NEW."status" IN ('DECLINED', 'REVERSED'))`;
const P29_CLAUSE = ` OR
    -- P29: a terminal approval that arrives after a status check recorded "not charged" sends
    -- the attempt to a person. Only a system decision with no charge evidence and no resolver
    -- reopens, and only with the approval's reference.
    (OLD."status" = 'DECLINED' AND NEW."status" = 'MANUAL_REVIEW' AND OLD."providerRef" IS NULL
      AND NEW."providerRef" IS NOT NULL AND OLD."resolvedById" IS NULL)`;
const original = readFileSync(`prisma/migrations/${ATTEMPTS}/migration.sql`, 'utf8');

const guardBody = (text: string) => {
  const start = text.indexOf('CREATE OR REPLACE FUNCTION pharmacy_card_terminal_attempt_guard()');
  return text.slice(start, text.indexOf('END $$;', start));
};

describe('DEV-743 card-terminal review resolution migration contract', () => {
  it('is one idempotent, additive transaction, ordered after the terminal migrations', () => {
    expect(
      sql
        .trimStart()
        .split('\n')
        .find((line) => line.trim() && !line.startsWith('--'))
    ).toBe('BEGIN;');
    expect(sql.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(sql.match(/ADD COLUMN IF NOT EXISTS/g)).toHaveLength(2);
    expect(sql).not.toMatch(/ADD COLUMN (?!IF NOT EXISTS)/);
    for (const constraint of [
      'pharmacy_card_terminal_attempts_resolution_no_pan_check',
      'pharmacy_card_terminal_attempts_resolution_check',
    ])
      expect(sql).toContain(`WHERE conname = '${constraint}'`);
    // Nothing is dropped, deleted, truncated or switched off (the guard still refuses DELETE).
    expect(sql).not.toMatch(/\bDROP\b|DELETE FROM|\bTRUNCATE\b|\bDISABLE\b/);
    const migrations = readdirSync('prisma/migrations')
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort();
    // Ordered after the terminal migrations. A later migration may follow it (DEV-951's
    // 20261118124400 and 20261118124500, DEV-950's 20261118124600), and every one that does is
    // stamped after it (migration-timestamp-order.test.ts enforces the ledger).
    expect(migrations.indexOf(NAME)).toBeGreaterThan(migrations.indexOf(COUNTER));
    expect(migrations.indexOf(COUNTER)).toBeGreaterThan(migrations.indexOf(ATTEMPTS));
    for (const later of migrations.slice(migrations.indexOf(NAME) + 1))
      expect(later.slice(0, 14) > NAME.slice(0, 14)).toBe(true);
    // Its attempt guard is the live one, except for the single P29 transition: no other later
    // migration replaces that function, and P29's copy is this guard plus exactly that clause.
    for (const later of migrations.slice(migrations.indexOf(NAME) + 1)) {
      const text = readFileSync(`prisma/migrations/${later}/migration.sql`, 'utf8');
      if (later === P29) {
        expect(guardBody(text)).toBe(guardBody(sql).replace(P29_ANCHOR, P29_ANCHOR + P29_CLAUSE));
        continue;
      }
      if (later === '20261207000700_pharmacy_terminal_late_review') {
        const originalGuard = guardBody(
          readFileSync(`prisma/migrations/${P29}/migration.sql`, 'utf8')
        );
        const lateTransitions = `    (OLD.status = 'LATE_APPROVAL_REVIEW' AND NEW.status = 'REVERSED') OR
    (OLD.status IN ('DECLINED','MANUAL_REVIEW') AND NEW.status = 'LATE_APPROVAL_REVIEW'
      AND OLD."providerRef" IS NULL AND OLD."resolvedById" IS NULL AND NEW."providerRef" IS NOT NULL
      AND NEW."reviewReason" = 'Late approval: customer may have been charged twice') OR
`;
        expect(guardBody(text)).toContain(lateTransitions);
        // Removing only the defined review transition and extending the same resolution
        // guards back to their original state list must yield the entire predecessor.
        expect(
          guardBody(text)
            .replace(lateTransitions, '')
            .replaceAll(
              `OLD."status" IN ('MANUAL_REVIEW','LATE_APPROVAL_REVIEW')`,
              `OLD."status" = 'MANUAL_REVIEW'`
            )
            .replace(" AND NEW.status <> 'LATE_APPROVAL_REVIEW'", '')
        ).toBe(originalGuard);
        continue;
      }
      expect(text, later).not.toContain('pharmacy_card_terminal_attempt_guard');
    }
    const ledger = readFileSync('tests/fixtures/new-migration-order.txt', 'utf8')
      .trim()
      .split('\n');
    expect(ledger.filter((name) => name === NAME)).toHaveLength(1);
    const position = ledger.indexOf(NAME);
    expect(ledger[position - 1]).toBe(COUNTER);
    for (const later of ledger.slice(position + 1))
      expect(later.slice(0, 14) > NAME.slice(0, 14)).toBe(true);
    expect(ledger.indexOf(NAME)).toBeGreaterThan(ledger.indexOf(COUNTER));
  });

  it('keeps every rule of the attempt guard it replaces', () => {
    const before = guardBody(original);
    const after = guardBody(sql);
    const rules = before.match(/RAISE EXCEPTION '[^']+'/g) ?? [];
    expect(rules.length).toBeGreaterThanOrEqual(7);
    for (const rule of rules) expect(after).toContain(rule);
    // The allowed lifecycle is unchanged, line for line.
    const lifecycle = (text: string) =>
      text.slice(text.indexOf('IF NOT ('), text.indexOf('THEN', text.indexOf('IF NOT (')));
    expect(lifecycle(after)).toBe(lifecycle(before));
  });

  it('requires who, why and the slip reference to resolve a review, written once', () => {
    const after = guardBody(sql);
    expect(after).toContain('a pharmacy card-terminal review is resolved once');
    expect(after).toContain(
      'a pharmacy card-terminal review needs its resolver, reason and slip reference'
    );
    expect(after).toContain(
      'a reversed pharmacy card-terminal charge must match its slip reference'
    );
    expect(sql).toContain(`concat_ws(' ', "resolutionReason", "resolutionRef") !~ '[0-9]{13,}'`);
  });
});
