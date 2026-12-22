// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import type { PharmacyPaymentAdapter } from './settlement';
import type { ProviderRefundRunner } from './provider-refund';

/**
 * DEV-1073: a provider refund is recorded as an attempt and committed before the provider is
 * called, the provider is called with no transaction open, and an interrupted refund is finished
 * by recovery exactly once. Runs against PostgreSQL under a restricted runtime role.
 */
const runtimeUrl = process.env.TEST_DATABASE_URL;
const run = randomUUID().slice(0, 8);
const orgA = `pr-org-a-${run}`;
const orgB = `pr-org-b-${run}`;
const branchA = `pr-branch-a-${run}`;
const branchA2 = `pr-branch-a2-${run}`;
const branchB = `pr-branch-b-${run}`;
const scopeA = { organizationId: orgA, branchId: branchA, actorId: 'manager-a' };
const scopeA2 = { organizationId: orgA, branchId: branchA2, actorId: 'manager-a' };
const scopeB = { organizationId: orgB, branchId: branchB, actorId: 'manager-b' };
const day = new Date('2026-12-08T00:00:00Z');
const later = new Date(Date.now() + 60 * 60_000);

let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let platform: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let provider: typeof import('./provider-refund');
let recovery: typeof import('./provider-refund-recovery');
let settlement: typeof import('./settlement');

const runnerFor =
  (scope: { organizationId: string; actorId: string }): ProviderRefundRunner =>
  (work) =>
    tenant(scope.organizationId, work, { userId: scope.actorId });

async function newTender(scope: typeof scopeA, amountMinor = 1000) {
  const id = `${run}-${randomUUID().slice(0, 8)}`;
  await tenant(scope.organizationId, async (db) => {
    await db.pharmacySale.create({
      data: { id, branchId: scope.branchId, createdByUserId: scope.actorId },
    });
    await db.pharmacyTender.create({
      data: {
        id: `${id}-tender`,
        saleId: id,
        branchId: scope.branchId,
        actorId: scope.actorId,
        deviceId: 'device',
        provider: 'QA_PROVIDER',
        providerRef: `charge-${id}`,
        type: 'CARD',
        amountMinor,
        businessDate: day,
      },
    });
  });
  return `${id}-tender`;
}

function adapter(
  behaviour: 'approve' | 'decline' | 'timeout',
  status?: PharmacyPaymentAdapter['status']
) {
  const execute = vi.fn(async (input: { operationRef: string }) => {
    if (behaviour === 'timeout') throw new Error('timeout');
    return { approved: behaviour === 'approve', providerRef: `refund-${input.operationRef}` };
  });
  return {
    adapter: { name: 'QA_PROVIDER', certified: true, execute, ...(status ? { status } : {}) },
    execute,
  };
}

const input = (originalTenderId: string, amountMinor = 400, idempotencyKey = randomUUID()) => ({
  originalTenderId,
  deviceId: 'device',
  businessDate: day,
  amountMinor,
  reason: 'Customer returned the goods',
  idempotencyKey,
});

const refundsOf = (tenderId: string) =>
  tenant(orgA, (db) => db.pharmacyRefund.count({ where: { originalTenderId: tenderId } }));
const attemptOf = (key: string) =>
  tenant(orgA, (db) =>
    db.pharmacyProviderRefundAttempt.findFirstOrThrow({ where: { operationRef: key } })
  );

/** A runner whose booking transaction rolls back, as a crash or lost connection would. */
function failingBooking(tenderId: string, failures = { left: 1 }): ProviderRefundRunner {
  return (work) =>
    tenant(
      orgA,
      async (db) => {
        const value = await work(db);
        if (
          failures.left > 0 &&
          (await db.pharmacyRefund.count({ where: { originalTenderId: tenderId } })) > 0
        ) {
          failures.left -= 1;
          throw new Error('connection lost before commit');
        }
        return value;
      },
      { userId: scopeA.actorId }
    );
}

describe.skipIf(!runtimeUrl)('provider refunds outside the database transaction', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!, {});
    process.env.DATABASE_URL = runtimeUrl;
    ({ withTenantDb: tenant, withPlatformDb: platform } = await import('@/lib/tenancy/scoped-db'));
    provider = await import('./provider-refund');
    recovery = await import('./provider-refund-recovery');
    settlement = await import('./settlement');
    await assertRlsEnforcingRole(platform);
    for (const [org, branches] of [
      [orgA, [branchA, branchA2]],
      [orgB, [branchB]],
    ] as const) {
      await platform((db) =>
        db.organization.create({
          data: { id: org, slug: org, legalName: 'Synthetic', displayName: 'Synthetic' },
        })
      );
      for (const [index, id] of branches.entries())
        await tenant(org, (db) =>
          db.pharmacyBranch.create({
            data: {
              id,
              code: `PR-${index}`,
              name: 'Synthetic branch',
              addressLine: 'Test',
              city: 'Lahore',
              provinceCode: 'PB',
            },
          })
        );
    }
  });

  it('calls the provider once, after the attempt is committed, and books one refund', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    const key = randomUUID();
    // The attempt is already committed (visible to another connection) when the provider is called.
    execute.mockImplementationOnce(async (call) => {
      const seen = await platform((db) =>
        db.pharmacyProviderRefundAttempt.findFirst({ where: { operationRef: call.operationRef } })
      );
      expect(seen).toMatchObject({ status: 'PENDING' });
      expect(seen?.sentAt).not.toBeNull();
      expect(await refundsOf(tenderId)).toBe(0);
      return { approved: true, providerRef: 'refund-ref-1' };
    });
    const result = await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: a },
      scopeA,
      input(tenderId, 400, key)
    );
    expect(result).toMatchObject({ outcome: 'APPROVED', amountMinor: 400 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ capability: 'REFUND', operationRef: key, amountMinor: 400 })
    );
    expect(await refundsOf(tenderId)).toBe(1);
    const attempt = await attemptOf(key);
    expect(attempt).toMatchObject({ status: 'APPROVED', providerRef: 'refund-ref-1' });
    expect(attempt.refundId).toBeTruthy();
  });

  it('keeps a recoverable attempt when booking rolls back after the provider approved', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    const key = randomUUID();
    const result = await provider.refundPharmacyTenderViaProvider(
      { run: failingBooking(tenderId), adapter: a },
      scopeA,
      input(tenderId, 400, key)
    );
    expect(result.outcome).toBe('UNKNOWN');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(0);
    const stranded = await attemptOf(key);
    expect(stranded).toMatchObject({ status: 'UNKNOWN', providerRef: `refund-${key}` });

    // A retry never sends a second provider refund; it books what the provider approved.
    const retry = await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: a },
      scopeA,
      input(tenderId, 400, key)
    );
    expect(retry.outcome).toBe('APPROVED');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(1);
  });

  it('recovery books exactly one refund for an interrupted approval', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: failingBooking(tenderId), adapter: a },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    // Too fresh: recovery leaves it alone.
    expect(
      await recovery.recoverProviderRefundAttempt(scopeA, id, { resolveAdapter: async () => null })
    ).toBe('UNCHANGED');
    // Old enough: booked, with no provider call and no adapter needed.
    const first = await recovery.recoverProviderRefundAttempt(scopeA, id, {
      now: later,
      resolveAdapter: async () => null,
    });
    const second = await recovery.recoverProviderRefundAttempt(scopeA, id, {
      now: later,
      resolveAdapter: async () => null,
    });
    expect(first).toBe('BOOKED');
    expect(second).toBe('UNCHANGED');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(1);
    expect(await attemptOf(key)).toMatchObject({ status: 'APPROVED' });
  });

  it('a crash after the attempt was recorded but before it was sent is closed, never sent', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    const key = randomUUID();
    const reserved = await tenant(orgA, (db) =>
      settlement.refundPharmacyTender(db, scopeA, {
        ...input(tenderId, 400, key),
        adapter: a,
        providerPhase: { kind: 'RESERVE' },
      })
    );
    expect(reserved).toMatchObject({ providerRefundReserved: true });
    const { id } = await attemptOf(key);
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, { now: later })).toBe(
      'DECLINED'
    );
    expect(await attemptOf(key)).toMatchObject({ status: 'DECLINED', sentAt: null });
    // The late request that would have sent it loses the claim and sends nothing.
    const late = await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: a },
      scopeA,
      input(tenderId, 400, key)
    );
    expect(late.outcome).toBe('DECLINED');
    expect(execute).not.toHaveBeenCalled();
  });

  it('a double submit sends one provider refund and books one refund', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    const key = randomUUID();
    const deps = { run: runnerFor(scopeA), adapter: a };
    const results = await Promise.all([
      provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 400, key)),
      provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 400, key)),
      provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 400, key)),
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(1);
    expect(results.some((r) => r.outcome === 'APPROVED')).toBe(true);
    // Sequential retry after it finished: the same booked refund, nothing new.
    const again = await provider.refundPharmacyTenderViaProvider(
      deps,
      scopeA,
      input(tenderId, 400, key)
    );
    expect(again).toMatchObject({ outcome: 'APPROVED', replayed: true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(1);
  });

  it('records a decline, books nothing, and frees the amount for a new refund', async () => {
    const tenderId = await newTender(scopeA);
    const declined = adapter('decline');
    const key = randomUUID();
    const deps = { run: runnerFor(scopeA), adapter: declined.adapter };
    expect(
      await provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 1000, key))
    ).toMatchObject({ outcome: 'DECLINED' });
    expect(await refundsOf(tenderId)).toBe(0);
    expect(await attemptOf(key)).toMatchObject({ status: 'DECLINED', providerRef: null });
    // The same reference stays declined and never reaches the provider again.
    expect(
      await provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 1000, key))
    ).toMatchObject({ outcome: 'DECLINED' });
    expect(declined.execute).toHaveBeenCalledTimes(1);
    // A declined refund no longer counts against the tender.
    const ok = adapter('approve');
    expect(
      await provider.refundPharmacyTenderViaProvider(
        { run: runnerFor(scopeA), adapter: ok.adapter },
        scopeA,
        input(tenderId, 1000)
      )
    ).toMatchObject({ outcome: 'APPROVED' });
  });

  it('keeps an unknown answer open, counts it against the tender, and never sends again', async () => {
    const tenderId = await newTender(scopeA);
    const t = adapter('timeout');
    const key = randomUUID();
    const deps = { run: runnerFor(scopeA), adapter: t.adapter };
    expect(
      await provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 700, key))
    ).toMatchObject({ outcome: 'UNKNOWN' });
    expect(
      await provider.refundPharmacyTenderViaProvider(deps, scopeA, input(tenderId, 700, key))
    ).toMatchObject({ outcome: 'UNKNOWN' });
    expect(t.execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(0);
    // The 700 may already be out: only 300 is left to refund.
    const other = adapter('approve');
    await expect(
      provider.refundPharmacyTenderViaProvider(
        { run: runnerFor(scopeA), adapter: other.adapter },
        scopeA,
        input(tenderId, 400)
      )
    ).rejects.toMatchObject({ reason: 'REFUND_EXCEEDS_TENDER' });
    expect(other.execute).not.toHaveBeenCalled();
  });

  it('unknown, then the provider says approved: books once', async () => {
    const tenderId = await newTender(scopeA);
    const status = vi.fn(async () => ({ state: 'APPROVED' as const, providerRef: 'late-ref' }));
    const t = adapter('timeout', status);
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: t.adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    const options = { now: later, resolveAdapter: async () => t.adapter };
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, options)).toBe('BOOKED');
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, options)).toBe('UNCHANGED');
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith({ capability: 'REFUND', operationRef: key });
    expect(t.execute).toHaveBeenCalledTimes(1);
    expect(await refundsOf(tenderId)).toBe(1);
    expect(await attemptOf(key)).toMatchObject({ status: 'APPROVED', providerRef: 'late-ref' });
  });

  it('unknown, then the provider says declined: books nothing and frees the amount', async () => {
    const tenderId = await newTender(scopeA);
    const t = adapter(
      'timeout',
      vi.fn(async () => ({ state: 'DECLINED' as const }))
    );
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: t.adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    expect(
      await recovery.recoverProviderRefundAttempt(scopeA, id, {
        now: later,
        resolveAdapter: async () => t.adapter,
      })
    ).toBe('DECLINED');
    expect(await refundsOf(tenderId)).toBe(0);
    expect(await attemptOf(key)).toMatchObject({ status: 'DECLINED' });
  });

  it('still unknown keeps waiting, then goes to review after repeated checks', async () => {
    const tenderId = await newTender(scopeA);
    const status = vi.fn(async () => ({ state: 'UNKNOWN' as const }));
    const t = adapter('timeout', status);
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: t.adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    const options = { now: later, resolveAdapter: async () => t.adapter };
    for (let check = 0; check < 5; check += 1)
      expect(await recovery.recoverProviderRefundAttempt(scopeA, id, options)).toBe('WAITING');
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, options)).toBe('NEEDS_REVIEW');
    expect(await attemptOf(key)).toMatchObject({ status: 'NEEDS_REVIEW' });
  });

  it('with no way to ask the provider, leaves a visible needs-review attempt', async () => {
    const tenderId = await newTender(scopeA);
    const t = adapter('timeout');
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: t.adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, { now: later })).toBe(
      'NEEDS_REVIEW'
    );
    const row = await attemptOf(key);
    expect(row.status).toBe('NEEDS_REVIEW');
    expect(row.reviewReason).toMatch(/Check with them/);
    expect(await refundsOf(tenderId)).toBe(0);
    // A person's review of it is not swept again, and it still counts against the tender.
    expect(await recovery.recoverProviderRefundAttempt(scopeA, id, { now: later })).toBe(
      'UNCHANGED'
    );
    await expect(
      provider.refundPharmacyTenderViaProvider(
        { run: runnerFor(scopeA), adapter: adapter('approve').adapter },
        scopeA,
        input(tenderId, 700)
      )
    ).rejects.toMatchObject({ reason: 'REFUND_EXCEEDS_TENDER' });
  });

  it('the sweep finds old open attempts and reports what it did', async () => {
    const tenderId = await newTender(scopeA);
    const t = adapter('timeout');
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: t.adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    const summary = await recovery.processDueProviderRefundRecovery(later, 500, {
      listDue: async (before) => {
        const rows = await platform((db) =>
          db.pharmacyProviderRefundAttempt.findMany({
            where: { id, status: { in: ['PENDING', 'UNKNOWN'] }, updatedAt: { lte: before } },
            select: {
              id: true,
              organizationId: true,
              branchId: true,
              actorId: true,
              provider: true,
            },
          })
        );
        return rows;
      },
    });
    expect(summary).toMatchObject({ attempts: 1, needsReview: 1, failed: 0 });
  });

  it('never refunds from another tenant or another branch', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    // Another branch of the same organization does not see the tender.
    await expect(
      provider.refundPharmacyTenderViaProvider(
        { run: runnerFor(scopeA2), adapter: a },
        scopeA2,
        input(tenderId)
      )
    ).rejects.toMatchObject({ reason: 'REFUND_EXCEEDS_TENDER' });
    // Another organization does not either.
    await expect(
      provider.refundPharmacyTenderViaProvider(
        { run: runnerFor(scopeB), adapter: a },
        scopeB,
        input(tenderId)
      )
    ).rejects.toMatchObject({ reason: 'REFUND_EXCEEDS_TENDER' });
    expect(execute).not.toHaveBeenCalled();

    // Attempts: another organization, another branch, and recovery under another scope see nothing.
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: adapter('timeout').adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    expect(
      await tenant(orgB, (db) => db.pharmacyProviderRefundAttempt.count({ where: { id } }))
    ).toBe(0);
    expect(
      await tenant(orgA, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchA2}, true)`;
        return db.pharmacyProviderRefundAttempt.count({ where: { id } });
      })
    ).toBe(0);
    expect(
      await tenant(orgA, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchA}, true)`;
        return db.pharmacyProviderRefundAttempt.count({ where: { id } });
      })
    ).toBe(1);
    expect(await recovery.recoverProviderRefundAttempt(scopeA2, id, { now: later })).toBe(
      'SKIPPED'
    );
    expect(await recovery.recoverProviderRefundAttempt(scopeB, id, { now: later })).toBe('SKIPPED');
    expect(await attemptOf(key)).toMatchObject({ status: 'UNKNOWN' });
  });

  it('refuses a certified provider refund that skips the reserve step, without calling it', async () => {
    const tenderId = await newTender(scopeA);
    const { adapter: a, execute } = adapter('approve');
    await expect(
      tenant(orgA, (db) =>
        settlement.refundPharmacyTender(db, scopeA, { ...input(tenderId), adapter: a })
      )
    ).rejects.toMatchObject({ reason: 'PROVIDER_REFUND_NEEDS_ATTEMPT' });
    expect(execute).not.toHaveBeenCalled();
    expect(await refundsOf(tenderId)).toBe(0);
  });

  it('keeps row level security on the attempts table', async () => {
    const forced = await platform(
      (db) =>
        db.$queryRaw<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        SELECT relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname = 'pharmacy_provider_refund_attempts'`
    );
    expect(forced).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const policies = await platform(
      (db) =>
        db.$queryRaw<{ policyname: string }[]>`
        SELECT policyname FROM pg_policies WHERE tablename = 'pharmacy_provider_refund_attempts'`
    );
    expect(policies.map((p) => p.policyname)).toEqual([
      'pharmacy_provider_refund_attempts_tenant_branch',
    ]);

    // Without any tenant context the runtime role sees nothing.
    const raw = await platform(async (db) => {
      await db.$queryRaw`SELECT set_config('app.is_platform_admin', 'false', true)`;
      return db.$queryRaw<
        { n: bigint }[]
      >`SELECT count(*) AS n FROM pharmacy_provider_refund_attempts`;
    });
    expect(Number(raw[0]!.n)).toBe(0);

    // A tenant cannot write a row for another organization, or for another branch's scope.
    const tenderId = await newTender(scopeA);
    const row = (org: string, branch: string) => (db: ScopedDb) =>
      db.pharmacyProviderRefundAttempt.create({
        data: {
          organizationId: org,
          branchId: branch,
          saleId: tenderId.replace('-tender', ''),
          originalTenderId: tenderId,
          operationRef: randomUUID(),
          deviceId: 'device',
          businessDate: day,
          amountMinor: 1,
          reason: 'Test',
          provider: 'QA_PROVIDER',
          priorProviderRef: 'charge',
          actorId: 'x',
          postingAt: new Date(),
        },
      });
    await expect(tenant(orgB, row(orgA, branchA))).rejects.toThrow();
    await expect(
      tenant(orgA, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchA2}, true)`;
        return row(orgA, branchA)(db);
      })
    ).rejects.toThrow();
  });

  it('never deletes an attempt or moves a settled one', async () => {
    const tenderId = await newTender(scopeA);
    const key = randomUUID();
    await provider.refundPharmacyTenderViaProvider(
      { run: runnerFor(scopeA), adapter: adapter('decline').adapter },
      scopeA,
      input(tenderId, 400, key)
    );
    const { id } = await attemptOf(key);
    await expect(
      tenant(orgA, (db) => db.pharmacyProviderRefundAttempt.delete({ where: { id } }))
    ).rejects.toThrow(/never deleted/);
    await expect(
      tenant(orgA, (db) =>
        db.pharmacyProviderRefundAttempt.update({ where: { id }, data: { status: 'PENDING' } })
      )
    ).rejects.toThrow(/cannot move/);
    await expect(
      tenant(orgA, (db) =>
        db.pharmacyProviderRefundAttempt.update({ where: { id }, data: { amountMinor: 1 } })
      )
    ).rejects.toThrow(/identity never changes/);
  });
});
