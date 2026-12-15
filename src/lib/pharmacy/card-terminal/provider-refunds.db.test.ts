// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../../tests/disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const prefix = 'provider-refunds-' + randomUUID();
const main = {
  organizationId: prefix + '-tenant-a',
  branchId: prefix + '-main',
  actorId: prefix + '-reviewer',
};
const alternateBranch = { ...main, branchId: prefix + '-alternate' };
const alternateTenant = {
  organizationId: prefix + '-tenant-b',
  branchId: prefix + '-foreign',
  actorId: prefix + '-foreign-reviewer',
};
const date = new Date('2024-02-29T00:00:00Z');
const correctionDate = '2024-03-01';
const pin = { pinVerified: true };
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let refunds: typeof import('./provider-refunds');

const inScope = <T>(scope: typeof main, fn: (db: ScopedDb) => Promise<T>) =>
  tenant(scope.organizationId, fn, { userId: scope.actorId });

async function reviewedAttempt(
  db: ScopedDb,
  scope: typeof main,
  label: string,
  outcome: 'REVERSED' | 'DECLINED',
  amountMinor: number
) {
  const id = prefix + '-' + label;
  const providerRef = 'SLIP-' + label;
  const actorId = prefix + '-cashier';
  await db.pharmacySale.create({
    data: { id, branchId: scope.branchId, createdByUserId: actorId },
  });
  await db.pharmacyCardTerminalAttempt.create({
    data: {
      id,
      saleId: id,
      branchId: scope.branchId,
      actorId,
      deviceId: 'device',
      terminalId: 'terminal',
      provider: 'FAKE_TERMINAL',
      attemptKey: id,
      amountMinor,
      currency: 'PKR',
      businessDate: date,
    },
  });
  await db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: { status: 'SENT', sentAt: date },
  });
  await db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: { status: 'MANUAL_REVIEW', reviewReason: 'No terminal response' },
  });
  return db.pharmacyCardTerminalAttempt.update({
    where: { id },
    data: {
      status: outcome,
      resolvedAt: date,
      resolvedById: scope.actorId,
      resolutionReason:
        outcome === 'REVERSED' ? 'Found the charge on the statement' : 'No charge on the statement',
      resolutionRef: providerRef,
      ...(outcome === 'REVERSED' ? { providerRef } : {}),
    },
  });
}

describe.skipIf(!runtimeUrl)('provider refund accounts under database scope', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!, {});
    process.env.DATABASE_URL = runtimeUrl;
    const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    tenant = withTenantDb;
    refunds = await import('./provider-refunds');
    await assertRlsEnforcingRole(withPlatformDb);
    for (const scope of [main, alternateTenant]) {
      await withPlatformDb((db) =>
        db.organization.create({
          data: {
            id: scope.organizationId,
            slug: scope.organizationId,
            legalName: 'Synthetic pharmacy',
            displayName: 'Synthetic pharmacy',
            timezone: 'Asia/Karachi',
          },
        })
      );
      await inScope(scope, async (db) => {
        await seedDepartments(db, [scope.organizationId], ['LEADERSHIP']);
        await db.user.create({
          data: {
            id: scope.actorId,
            name: 'Synthetic reviewer',
            email: scope.actorId + '@example.test',
            status: 'ACTIVE',
            department: 'LEADERSHIP',
            title: 'Reviewer',
            role: 'ADMIN',
          },
        });
      });
    }
    for (const [index, scope] of [main, alternateBranch, alternateTenant].entries()) {
      await inScope(scope, (db) =>
        db.pharmacyBranch.create({
          data: {
            id: scope.branchId,
            code: 'TEST-' + index,
            name: 'Synthetic branch',
            addressLine: 'Test',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        })
      );
    }
  }, 30_000);

  it('projects decision-chain leaves with root evidence and keeps branch and tenant accounts separate', async () => {
    const {
      loadOriginalReview,
      changeProviderRefund,
      providerRefundAccounts,
      outstandingProviderRefunds,
    } = refunds;
    const createRoot = (
      scope: typeof main,
      label: string,
      kind: 'REVERSED' | 'DECLINED',
      amount: number
    ) =>
      inScope(scope, async (db) => {
        const attempt = await reviewedAttempt(db, scope, label, kind, amount);
        const root = await loadOriginalReview(db, scope, attempt.id);
        expect(await loadOriginalReview(db, scope, attempt.id)).toEqual(root);
        return { root, attempt };
      });
    const { root, attempt } = await createRoot(main, 'primary', 'REVERSED', 1251);
    const { root: closed } = await createRoot(main, 'closed', 'DECLINED', 1);
    const { root: branchRoot } = await createRoot(alternateBranch, 'other-branch', 'REVERSED', 1);
    const { root: tenantRoot } = await createRoot(alternateTenant, 'other-tenant', 'REVERSED', 1);
    const input = {
      previousId: root.id,
      kind: 'SETTLED' as const,
      commandKey: prefix + '-partial',
      settlementAmountMinor: 417,
      settledOn: correctionDate,
      reason: 'Partial provider settlement',
      slipRef: 'LATER-SLIP',
    };
    const part = await inScope(main, async (db) => {
      const result = await changeProviderRefund(db, main, input, pin);
      expect(await changeProviderRefund(db, main, input, pin)).toEqual(result);
      const journal = await db.financeJournalEntry.findUniqueOrThrow({
        where: { id: result.journalId! },
        include: { lines: { orderBy: { side: 'asc' } } },
      });
      expect(journal.occurredAt).toEqual(new Date(correctionDate));
      expect(
        journal.lines.map(({ accountCode, side, amountMinor }) => ({
          accountCode,
          side,
          amountMinor,
        }))
      ).toEqual([
        { accountCode: 'CARD_REFUNDS_PAYABLE', side: 'DEBIT', amountMinor: 417 },
        { accountCode: 'BANK', side: 'CREDIT', amountMinor: 417 },
      ]);
      return result;
    });
    expect(part).toMatchObject({
      kind: 'SETTLED',
      previousId: root.id,
      settledOn: new Date(correctionDate),
      remainingMinor: 834,
    });
    await inScope(main, async (db) => {
      const accounts = await providerRefundAccounts(db, main);
      expect(accounts.map(({ id }) => id)).toEqual([part.id, closed.id]);
      expect(accounts[0]).toMatchObject({
        id: part.id,
        kind: 'SETTLED',
        remainingMinor: 834,
        amountMinor: 417,
        reference: root.slipRef,
        createdAt: date,
        attemptKey: attempt.attemptKey,
        originalActorId: root.actorId,
        chargeActorId: attempt.actorId,
        terminalConfirmed: true,
      });
      await expect(outstandingProviderRefunds(db, main)).resolves.toEqual([accounts[0]]);
      expect((await providerRefundAccounts(db, alternateBranch)).map(({ id }) => id)).toEqual([
        branchRoot.id,
      ]);
      await expect(providerRefundAccounts(db, alternateTenant)).resolves.toEqual([]);
    });
    expect(
      (await inScope(alternateTenant, (db) => providerRefundAccounts(db, alternateTenant))).map(
        ({ id }) => id
      )
    ).toEqual([tenantRoot.id]);
    for (const scope of [alternateBranch, alternateTenant]) {
      await expect(
        inScope(scope, (db) => changeProviderRefund(db, scope, input, pin))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        inScope(scope, (db) => loadOriginalReview(db, scope, attempt.id))
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(
      inScope(main, (db) =>
        changeProviderRefund(
          db,
          main,
          {
            ...input,
            previousId: part.id,
            commandKey: prefix + '-too-large',
            // P29: each settlement carries its own provider reference.
            slipRef: 'TOO-LARGE-SLIP',
            settlementAmountMinor: 835,
          },
          pin
        )
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const paid = await inScope(main, (db) =>
      changeProviderRefund(
        db,
        main,
        {
          ...input,
          previousId: part.id,
          commandKey: prefix + '-balance',
          // P29: each settlement carries its own provider reference.
          slipRef: 'BALANCE-SLIP',
          settlementAmountMinor: undefined,
        },
        pin
      )
    );
    expect(paid).toMatchObject({ remainingMinor: 0, amountMinor: 834, previousId: part.id });
    await expect(inScope(main, (db) => outstandingProviderRefunds(db, main))).resolves.toEqual([]);
  });
});
