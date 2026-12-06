// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { allocateBranchReceiptNumbers, branchReceiptNumberTaken } from './branch-receipt-sequence';

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const org = 'receipt_sequence_test_' + randomUUID();
const otherOrg = 'receipt_sequence_test_' + randomUUID();
const intMax = 2147483647;
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

function branch(organizationId = org) {
  return tenant(organizationId, async (db) => {
    const { id: branchId } = await db.pharmacyBranch.create({
      data: {
        organizationId,
        code: randomUUID(),
        name: 'Synthetic receipt branch',
        addressLine: '1 Test Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    return { organizationId, branchId };
  });
}

type Scope = Awaited<ReturnType<typeof branch>>;
function draw(scope: Scope, count: number) {
  return tenant(scope.organizationId, (db) => allocateBranchReceiptNumbers(db, scope, count));
}
function taken(scope: Scope, number: number) {
  return tenant(scope.organizationId, (db) => branchReceiptNumberTaken(db, scope, number));
}

function completed(db: ScopedDb, scope: Scope, receiptNumber: number) {
  return db.pharmacySale.create({
    data: {
      ...scope,
      createdByUserId: 'synthetic-actor',
      status: 'COMPLETED',
      receiptNumber,
      receiptDeviceId: 'synthetic-counter',
      completedAt: new Date('2026-10-07T01:00:00Z'),
      businessDate: new Date('2026-10-07T00:00:00Z'),
    },
  });
}

suite('branch receipt sequencing on a restricted PostgreSQL role', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(withPlatformDb);
    tenant = withTenantDb;
    await withPlatformDb((db) =>
      db.organization.createMany({
        data: [org, otherOrg].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic receipt tenant',
          displayName: 'Synthetic receipt tenant',
          vertical: 'PHARMACY',
          deploymentMode: 'SHARED',
          status: 'ACTIVE',
        })),
      })
    );
  }, 30_000);

  it('serializes concurrent first draws and advances past an offline-sized block', async () => {
    const scope = await branch();
    const sizes = [1, 1000, 1, 3];
    const starts = await Promise.all(sizes.map((count) => draw(scope, count)));
    const blocks = starts
      .map((first, index) => ({ first, size: sizes[index] }))
      .sort((a, b) => a.first - b.first);
    let next = 1;
    for (const { first, size } of blocks) {
      expect(first).toBe(next);
      next += size;
    }
    await expect(draw(scope, 1)).resolves.toBe(1006);
    await expect(taken(scope, 1006)).resolves.toBe(false); // Allocated but not issued.
  });

  it('starts above issued numbers and scopes taken checks to business and branch', async () => {
    const scope = await branch();
    const sibling = await branch();
    const foreign = await branch(otherOrg);
    await tenant(org, (db) => completed(db, scope, 7));
    await expect(taken(scope, 7)).resolves.toBe(true);
    await expect(taken(scope, 6)).resolves.toBe(false);
    await expect(taken(sibling, 7)).resolves.toBe(false);
    await expect(taken(foreign, 7)).resolves.toBe(false);
    await expect(tenant(otherOrg, (db) => branchReceiptNumberTaken(db, scope, 7))).resolves.toBe(
      false
    );
    await expect(draw(scope, 1)).resolves.toBe(8);
    await expect(draw(sibling, 1)).resolves.toBe(1);
    await expect(draw(foreign, 1)).resolves.toBe(1);
  });

  it.each([0, -1])('refuses draw count %i without advancing', async (count) => {
    const scope = await branch();
    await expect(draw(scope, count)).rejects.toThrow('RECEIPT_ALLOCATION_INVALID');
    await expect(taken(scope, count)).resolves.toBe(false);
    await expect(draw(scope, 1)).resolves.toBe(1);
  });

  it('refuses allocation for a nonexistent branch or an empty branch id', async () => {
    for (const branchId of ['missing_' + randomUUID(), '']) {
      await expect(draw({ organizationId: org, branchId }, 1)).rejects.toThrow(
        /foreign key constraint/i
      );
    }
  });

  it('refuses a draw from a branch belonging to a different business', async () => {
    const scope = await branch(otherOrg);
    await expect(draw({ organizationId: org, branchId: scope.branchId }, 1)).rejects.toThrow(
      /foreign key constraint/i
    );
    await expect(draw(scope, 1)).resolves.toBe(1);
  });

  it('refuses a draw outside the transaction branch and leaves numbering intact', async () => {
    const scope = await branch();
    const sibling = await branch();
    await expect(
      tenant(org, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`;
        return allocateBranchReceiptNumbers(db, sibling, 1);
      })
    ).rejects.toThrow(/row.level security/i);
    await expect(draw(sibling, 1)).resolves.toBe(1);
  });

  it('enforces the signed integer high-water mark without wrapping or consuming a rejected draw', async () => {
    const scope = await branch();
    await expect(draw(scope, intMax)).rejects.toThrow(/integer out of range/i);
    await expect(draw(scope, intMax - 2)).resolves.toBe(1);
    await expect(draw(scope, 2)).rejects.toThrow(/integer out of range/i);
    await expect(draw(scope, 1)).resolves.toBe(intMax - 1);
    await expect(draw(scope, 1)).rejects.toThrow(/integer out of range/i);
    await expect(taken(scope, intMax)).resolves.toBe(false);
  });

  it('does not consume a draw when its enclosing transaction rolls back', async () => {
    const scope = await branch();
    const abort = new Error('Synthetic settlement rollback');
    await expect(
      tenant(org, async (db) => {
        expect(await allocateBranchReceiptNumbers(db, scope, 5)).toBe(1);
        throw abort;
      })
    ).rejects.toBe(abort);
    await expect(draw(scope, 1)).resolves.toBe(1);
  });
});
