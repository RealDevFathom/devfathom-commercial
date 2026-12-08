// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../../tests/disposable-rls-database';
import { anyCardTerminalTender, countOpenCardTerminalAttempts } from './open-attempts';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const key = 'open-attempts-' + randomUUID();
const main = { organizationId: key + '-tenant-a', branchId: key + '-main', actorId: 'cashier' };
const alternateBranch = { ...main, branchId: key + '-alternate' };
const alternateTenant = {
  ...main,
  organizationId: key + '-tenant-b',
  branchId: key + '-foreign',
};
const today = new Date('2026-11-18T00:00:00Z');
const yesterday = new Date('2026-11-17T00:00:00Z');
const tomorrow = new Date('2026-11-19T00:00:00Z');
const provider = 'FAKE_TERMINAL';
const card = (id: string) => ({ id, type: 'CARD', provider });
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

async function newAttempt(db: ScopedDb, scope: typeof main, tag: string, businessDate = today) {
  const id = key + '-' + tag;
  await db.pharmacySale.create({
    data: { id, branchId: scope.branchId, createdByUserId: scope.actorId },
  });
  await db.pharmacyCardTerminalAttempt.create({
    data: {
      id,
      saleId: id,
      branchId: scope.branchId,
      actorId: scope.actorId,
      deviceId: 'device',
      terminalId: 'terminal',
      provider,
      attemptKey: id,
      amountMinor: 1,
      currency: 'PKR',
      businessDate,
    },
  });
  return id;
}

async function settledTender(db: ScopedDb, scope: typeof main, tag: string) {
  const id = await newAttempt(db, scope, tag);
  const tenderId = id + '-tender';
  await db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: { status: 'SENT', sentAt: today },
  });
  await db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: { status: 'APPROVED', providerRef: id, approvedAmountMinor: 1 },
  });
  await db.pharmacyTender.create({
    data: {
      id: tenderId,
      saleId: id,
      branchId: scope.branchId,
      actorId: scope.actorId,
      deviceId: 'device',
      provider,
      providerRef: id,
      type: 'CARD',
      amountMinor: 1,
      businessDate: today,
    },
  });
  await db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: { status: 'SETTLED', tenderId, resolvedAt: today },
  });
  return tenderId;
}

const tenders: string[] = [];
let unlinkedTender: string;

describe.skipIf(!runtimeUrl)('open card-terminal attempts under database scope', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!, {});
    process.env.DATABASE_URL = runtimeUrl;
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    tenant = withTenantDb;
    await assertRlsEnforcingRole(withPlatformDb);
    for (const scope of [main, alternateTenant]) {
      await withPlatformDb((db) =>
        db.organization.create({
          data: {
            id: scope.organizationId,
            slug: scope.organizationId,
            legalName: 'Synthetic pharmacy',
            displayName: 'Synthetic pharmacy',
          },
        })
      );
    }
    for (const [index, scope] of [main, alternateBranch, alternateTenant].entries()) {
      tenders.push(
        await tenant(scope.organizationId, async (db) => {
          await db.pharmacyBranch.create({
            data: {
              id: scope.branchId,
              code: 'TEST-' + index,
              name: 'Synthetic branch',
              addressLine: 'Test',
              city: 'Lahore',
              provinceCode: 'PB',
            },
          });
          await newAttempt(db, scope, 'created-' + index);
          if (index === 0) {
            await newAttempt(db, scope, 'old-open', yesterday);
            const abandoned = await newAttempt(db, scope, 'abandoned');
            await db.pharmacyCardTerminalAttempt.update({
              where: { id: abandoned },
              data: { status: 'ABANDONED' },
            });
            for (const status of [
              'SENT',
              'UNKNOWN',
              'APPROVED',
              'MANUAL_REVIEW',
              'DECLINED',
              'REVERSED',
            ] as const) {
              const id = await newAttempt(db, scope, status);
              await db.pharmacyCardTerminalAttempt.update({
                where: { id },
                data: { status: 'SENT', sentAt: today },
              });
              if (status !== 'SENT')
                await db.pharmacyCardTerminalAttempt.update({
                  where: { id },
                  data: {
                    status: status === 'REVERSED' ? 'MANUAL_REVIEW' : status,
                    ...(status === 'APPROVED' ? { providerRef: id } : {}),
                    ...(status === 'MANUAL_REVIEW' || status === 'REVERSED'
                      ? { reviewReason: 'No response' }
                      : {}),
                  },
                });
              if (status === 'REVERSED')
                await db.pharmacyCardTerminalAttempt.update({
                  where: { id },
                  data: {
                    status,
                    providerRef: id,
                    resolvedAt: today,
                    resolvedById: 'synthetic-reviewer',
                    resolutionReason: 'Found a charge',
                    resolutionRef: id,
                  },
                });
            }
            const saleId = key + '-unlinked-sale';
            unlinkedTender = key + '-unlinked';
            await db.pharmacySale.create({
              data: { id: saleId, branchId: scope.branchId, createdByUserId: scope.actorId },
            });
            await db.pharmacyTender.create({
              data: {
                id: unlinkedTender,
                saleId,
                branchId: scope.branchId,
                actorId: scope.actorId,
                deviceId: 'device',
                provider,
                providerRef: unlinkedTender,
                type: 'CARD',
                amountMinor: 1,
                businessDate: today,
              },
            });
          }
          return settledTender(db, scope, 'settled-' + index);
        })
      );
    }
  }, 30_000);

  it('counts only open rows for the exact branch and business date', async () => {
    await tenant(main.organizationId, async (db) => {
      await expect(countOpenCardTerminalAttempts(db, main, today)).resolves.toBe(5);
      await expect(countOpenCardTerminalAttempts(db, main, yesterday)).resolves.toBe(1);
      await expect(countOpenCardTerminalAttempts(db, main, tomorrow)).resolves.toBe(0);
      await expect(countOpenCardTerminalAttempts(db, alternateBranch, today)).resolves.toBe(1);
      await expect(countOpenCardTerminalAttempts(db, alternateTenant, today)).resolves.toBe(0);
    });
    await expect(
      tenant(alternateTenant.organizationId, (db) =>
        countOpenCardTerminalAttempts(db, alternateTenant, today)
      )
    ).resolves.toBe(1);
  });

  it('requires a persisted same-branch tender link and respects tenant isolation', async () => {
    const [linked, otherBranch, otherTenant] = tenders.map(card);
    await tenant(main.organizationId, async (db) => {
      await expect(
        anyCardTerminalTender(db, main, [unlinkedTender, 'missing'].map(card))
      ).resolves.toBe(false);
      await expect(anyCardTerminalTender(db, main, [otherBranch!, otherTenant!])).resolves.toBe(
        false
      );
      await expect(anyCardTerminalTender(db, main, [otherBranch!, linked!])).resolves.toBe(true);
      await expect(anyCardTerminalTender(db, alternateBranch, [otherBranch!])).resolves.toBe(true);
      await expect(anyCardTerminalTender(db, alternateTenant, [otherTenant!])).resolves.toBe(false);
      await expect(
        anyCardTerminalTender(db, main, [{ ...linked!, provider: 'MANUAL_TERMINAL' }])
      ).resolves.toBe(false);
    });
    await expect(
      tenant(alternateTenant.organizationId, (db) =>
        anyCardTerminalTender(db, alternateTenant, [otherTenant!])
      )
    ).resolves.toBe(true);
  });
});
