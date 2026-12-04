// @vitest-environment node
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import type { PharmacyBranchDayWindow } from './business-day';
import { pharmacyBranchWindowSql } from './business-day-sql';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const north = { branchIds: ['north'], from: new Date(0), to: new Date(100) };
const south = { branchIds: ['south'], from: new Date(50), to: new Date(150) };

suite('business day SQL on PostgreSQL', () => {
  let client: Client | undefined;

  beforeAll(async () => {
    assertDisposableRlsDatabase(url!, {});
    client = new Client({ connectionString: url });
    await client.connect();
    const { rows } = await client.query(
      'SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user'
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false }]);
  });

  afterAll(async () => {
    await client?.end();
  });

  async function matchingEvents(windows: PharmacyBranchDayWindow[]) {
    const predicate = pharmacyBranchWindowSql(windows, Prisma.sql`e.branch`, Prisma.sql`e.instant`);
    const query = Prisma.sql`
      WITH fixture(id, org, branch, ms) AS (VALUES
        ('before', 'org-a', 'north', -1),
        ('north-start', 'org-a', 'north', 0),
        ('north-last', 'org-a', 'north', 99),
        ('north-end', 'org-a', 'north', 100),
        ('south-before', 'org-a', 'south', 49),
        ('south-start', 'org-a', 'south', 50),
        ('south-last', 'org-a', 'south', 149),
        ('south-end', 'org-a', 'south', 150),
        ('wrong-branch', 'org-a', 'west', 75),
        ('wrong-org', 'org-b', 'south', 75)
      )
      SELECT e.id FROM (
        SELECT id, org, branch, to_timestamp(ms / 1000.0) AS instant FROM fixture
      ) e
      WHERE e.org = ${'org-a'} AND e.branch IN (${'north'}, ${'south'}, ${'west'}) AND ${predicate}
      ORDER BY e.id
    `;
    return (await client!.query<{ id: string }>(query.text, query.values)).rows.map(({ id }) => id);
  }

  it('matches nothing for an empty selection', async () => {
    expect(await matchingEvents([])).toEqual([]);
  });

  it('applies one shared half-open window to all branches in the caller scope', async () => {
    expect(await matchingEvents([{ ...north, branchIds: ['north', 'south', 'west'] }])).toEqual([
      'north-last',
      'north-start',
      'south-before',
      'south-start',
      'wrong-branch',
    ]);
  });

  it('pairs each branch with its own window and keeps the caller organization filter', async () => {
    expect(await matchingEvents([north, south])).toEqual([
      'north-last',
      'north-start',
      'south-last',
      'south-start',
    ]);
  });

  it.each([0, -1])('matches no events in a window with duration %i ms', async (duration) => {
    expect(await matchingEvents([{ ...north, to: new Date(duration) }])).toEqual([]);
  });
});
