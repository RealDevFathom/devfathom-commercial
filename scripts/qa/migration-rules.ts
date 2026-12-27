// Shared helpers for the migration order rules (QA-12 / DEV-813).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const LEGACY_FILE = 'tests/fixtures/legacy-migration-names.txt';
export const LEDGER_FILE = 'tests/fixtures/new-migration-order.txt';

export const HOW_TO_FIX =
  'Append the new migration directory name at the END of ' +
  `${LEDGER_FILE}. If another migration landed first, re-stamp YOUR new migration ` +
  `later than it. Never sort, never insert in the middle, never edit ${LEGACY_FILE}.`;

export function parseList(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

export function readList(file: string): string[] {
  return parseList(readFileSync(file, 'utf8'));
}

/** Every published directory is fixed, even if its original PR omitted the ledger entry. */
export function publishedMigrationOrder(recorded: string[], directories: string[]): string[] {
  const listed = new Set(recorded);
  const existing = directories.filter((name) => listed.has(name));
  if (!isAppendOnly(recorded, existing)) {
    throw new Error(
      'The migration ledger on origin/develop names missing or out-of-order directories.'
    );
  }
  return directories;
}

/** Read both the ledger and the timestamp-ordered migration tree from the same base commit. */
export function readBaseLedger(): string[] {
  const options = { encoding: 'utf8', stdio: 'pipe' } as const;
  let base: string;
  try {
    base = execFileSync('git', ['rev-parse', '--verify', 'origin/develop'], options).trim();
  } catch {
    // A source archive or a shallow checkout may have no origin/develop.
    return [];
  }
  const recorded = parseList(execFileSync('git', ['show', `${base}:${LEDGER_FILE}`], options));
  const legacy = new Set(readList(LEGACY_FILE));
  const directories = parseList(
    execFileSync('git', ['ls-tree', '-d', '--name-only', `${base}:prisma/migrations`], options)
  ).filter((name) => !legacy.has(name));
  return publishedMigrationOrder(recorded, directories);
}

/** True when `base` is an unchanged leading prefix of `current` (append-only). */
export function isAppendOnly(base: string[], current: string[]): boolean {
  return base.length <= current.length && base.every((name, i) => current[i] === name);
}
