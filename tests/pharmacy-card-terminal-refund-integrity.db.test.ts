// @vitest-environment node
/**
 * P29: card-terminal refund liabilities against a REAL migrated PostgreSQL, as the restricted
 * runtime role (NOSUPERUSER, NOBYPASSRLS, asserted first) with forced row level security. The
 * real review service, Prisma store and refund-correction code write every row.
 *
 * - One slip reference backs one terminal charge: a manager's "refund owed" correction with a
 *   slip and another attempt's review resolved as charged with the same slip book exactly one
 *   liability, whichever runs first and when both run at the same time (DEV-1072).
 * - A provider settlement reference settles a liability once: a retry under a new command key,
 *   from the old or the new head of the decision chain, returns the recorded settlement; the
 *   same reference with another amount is refused.
 *
 * Needs PHARMACY_TEST_OWNER_DATABASE_URL (the migration owner) and TEST_DATABASE_URL (the
 * runtime role) on one local disposable database; skipped otherwise.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

vi.mock('server-only', () => ({}));
const owner = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const runtime = process.env.TEST_DATABASE_URL;
const suffix = randomUUID().slice(0, 8);
const organizationId = 'org_p29_' + suffix;
const branchId = 'branch_p29_' + suffix;
const manager = 'manager_' + suffix;
const reviewer = 'reviewer_' + suffix;
const peer = 'peer_' + suffix;
const scope = { organizationId, branchId, actorId: manager };
let run: <T>(fn: (db: ScopedDb) => Promise<T>) => Promise<T>;

async function loadModules() {
  const [store, service, refunds] = await Promise.all([
    import('@/lib/pharmacy/card-terminal/store'),
    import('@/lib/pharmacy/card-terminal/service'),
    import('@/lib/pharmacy/card-terminal/provider-refunds'),
  ]);
  return { store, service, refunds };
}

describe.skipIf(!owner || !runtime)('P29 card terminal refund integrity', () => {
  let modules: Awaited<ReturnType<typeof loadModules>>;

  beforeAll(async () => {
    for (const url of [owner!, runtime!]) {
      assertDisposableRlsDatabase(url);
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        expect(
          (
            await client.query(
              'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user'
            )
          ).rows
        ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      } finally {
        await client.end();
      }
    }
    const client = new pg.Client({ connectionString: owner });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.current_organization_id',$1,true), set_config('app.is_platform_admin','true',true)",
        [organizationId]
      );
      await client.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"updatedAt") VALUES ($1,$1,'P29 test','P29 test','ACTIVE',now())`,
        [organizationId]
      );
      await client.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        ['dept_' + suffix, organizationId]
      );
      for (const id of [manager, peer, reviewer])
        await client.query(
          `INSERT INTO users (id,"organizationId",name,email,department,title,"updatedAt") VALUES ($1,$2,'Manager',$1,'Pharmacy','Manager',now())`,
          [id, organizationId]
        );
      await client.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt") VALUES ($1,$2,'MAIN','Main','Test','Lahore','PB',now())`,
        [branchId, organizationId]
      );
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
    process.env.DATABASE_URL = runtime;
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    run = (fn) => withTenantDb(organizationId, fn, { userId: manager });
    modules = await loadModules();
  });

  /** A cashier's terminal attempt waiting for review, with no terminal reference: outcome unknown. */
  async function attemptInReview(label: string, amountMinor = 1601, branch = branchId) {
    const id = `p29-${label}-${suffix}`;
    await run(async (db) => {
      await db.pharmacySale.create({
        data: { id, organizationId, branchId: branch, createdByUserId: 'cashier' },
      });
      await db.pharmacyCardTerminalAttempt.create({
        data: {
          id,
          organizationId,
          branchId: branch,
          saleId: id,
          actorId: 'cashier',
          deviceId: 'device',
          terminalId: 'terminal',
          provider: 'FAKE_TERMINAL',
          attemptKey: id,
          amountMinor,
          currency: 'PKR',
          businessDate: new Date('2026-11-18T00:00:00Z'),
        },
      });
      await db.pharmacyCardTerminalAttempt.update({
        where: { id },
        data: { status: 'SENT', sentAt: new Date() },
      });
      await db.pharmacyCardTerminalAttempt.update({
        where: { id },
        data: { status: 'MANUAL_REVIEW', reviewReason: 'No terminal response' },
      });
    });
    return id;
  }

  const resolve = (attemptKey: string, outcome: 'DECLINED' | 'REVERSED', slipRef: string) =>
    modules.service.resolveCardTerminalReview(
      { store: modules.store.prismaCardTerminalAttemptStore(run) },
      scope,
      { attemptKey, outcome, reason: 'Checked the terminal slip', slipRef },
      { pinVerified: true }
    );

  /** Another manager corrects a "nothing was charged" review to "refund owed" with a slip. */
  const correctToOwed = (attemptId: string, slipRef: string) =>
    run((db) =>
      modules.refunds.changeProviderRefund(
        db,
        { ...scope, actorId: peer },
        {
          previousId: 'review:' + attemptId,
          kind: 'OWED',
          commandKey: 'owed-' + attemptId,
          reason: 'Statement shows the charge',
          slipRef,
        },
        { pinVerified: true }
      )
    );

  /** Open liabilities (the head of each chain still owing) backed by this slip. */
  const liabilitiesFor = (slipRef: string) =>
    run(async (db) => {
      const open = await modules.refunds.outstandingProviderRefunds(db, scope);
      const events = await db.pharmacyTerminalRefundEvent.findMany({
        where: { organizationId, slipRef, id: { in: open.map((row) => row.id) } },
      });
      return events;
    });

  it('refuses a review resolved as charged with a slip a refund-owed correction already holds (DEV-1072)', async () => {
    const slip = 'SLIP-X-' + suffix;
    const first = await attemptInReview('a');
    const retry = await attemptInReview('b');
    await resolve(first, 'DECLINED', 'NOCHG-A-' + suffix);
    await correctToOwed(first, slip);
    expect(await liabilitiesFor(slip)).toHaveLength(1);

    await expect(resolve(retry, 'REVERSED', slip)).rejects.toMatchObject({
      reason: 'SLIP_REFERENCE_IN_USE',
    });

    expect(await liabilitiesFor(slip)).toHaveLength(1);
    expect(
      await run((db) => db.pharmacyCardTerminalAttempt.findUniqueOrThrow({ where: { id: retry } }))
    ).toMatchObject({ status: 'MANUAL_REVIEW', resolvedById: null, providerRef: null });
    expect(
      await run((db) => db.pharmacyTerminalRefundEvent.count({ where: { attemptId: retry } }))
    ).toBe(0);
  });

  it('books one liability when the correction and the review with the same slip run at once', async () => {
    const slip = 'SLIP-Y-' + suffix;
    const first = await attemptInReview('c');
    const retry = await attemptInReview('d');
    await resolve(first, 'DECLINED', 'NOCHG-C-' + suffix);

    const outcomes = await Promise.allSettled([
      correctToOwed(first, slip),
      resolve(retry, 'REVERSED', slip),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    expect(await liabilitiesFor(slip)).toHaveLength(1);
  });

  it('still refuses a correction to a slip another review already recorded as charged', async () => {
    const slip = 'SLIP-Z-' + suffix;
    const charged = await attemptInReview('e');
    const other = await attemptInReview('f');
    await resolve(charged, 'REVERSED', slip);
    await resolve(other, 'DECLINED', 'NOCHG-F-' + suffix);

    await expect(correctToOwed(other, slip)).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(await liabilitiesFor(slip)).toHaveLength(1);
  });

  it.each(['update', 'delete'] as const)(
    'ordinary tenant %s leaves the slip claim intact',
    async (operation) => {
      const attempt = await attemptInReview('immutable-' + operation);
      const slipRef = 'immutable-' + operation + suffix;
      await resolve(attempt, 'REVERSED', slipRef);
      const changed = await run((db) =>
        operation === 'update'
          ? db.pharmacyTerminalSlipClaim.updateMany({
              where: { attemptId: attempt },
              data: { slipRef: 'replacement-' + suffix },
            })
          : db.pharmacyTerminalSlipClaim.deleteMany({ where: { attemptId: attempt } })
      );
      expect(changed.count).toBe(0);
      expect(
        await run(
          (db) =>
            db.$queryRaw`SELECT tgenabled::text FROM pg_trigger WHERE tgrelid = 'pharmacy_terminal_slip_claims'::regclass AND tgname = 'terminal_slip_claim_immutable'`
        )
      ).toEqual([{ tgenabled: 'O' }]);
      expect(
        await run((db) =>
          db.pharmacyTerminalSlipClaim.count({ where: { attemptId: attempt, slipRef } })
        )
      ).toBe(1);
    }
  );

  it('releases a mistaken slip only on the audited reviewer correction and preserves its history', async () => {
    const first = await attemptInReview('mistaken');
    const second = await attemptInReview('actual');
    const slip = 'SLIP-release-' + suffix;
    await resolve(first, 'DECLINED', 'NO-charge-' + suffix);
    const owed = await correctToOwed(first, slip);
    await expect(resolve(second, 'REVERSED', slip)).rejects.toMatchObject({
      reason: 'SLIP_REFERENCE_IN_USE',
    });
    const correction = await run((db) =>
      modules.refunds.changeProviderRefund(
        db,
        { ...scope, actorId: reviewer },
        {
          kind: 'DECLINED',
          previousId: owed.id,
          commandKey: 'undo-' + suffix,
          reason: 'Statement identifies another payment',
          slipRef: 'correction-' + suffix,
        },
        { pinVerified: true }
      )
    );
    await resolve(second, 'REVERSED', slip);
    expect(await liabilitiesFor(slip)).toHaveLength(1);
    expect(
      await run((db) =>
        db.auditLog.count({ where: { targetId: correction.id, actorId: reviewer } })
      )
    ).toBe(1);
    expect(
      await run((db) => db.pharmacyTerminalSlipClaim.count({ where: { slipRef: slip } }))
    ).toBe(3);
  });

  it('reclaims a corrected manual reference at a different branch without reading its claim history', async () => {
    const otherBranch = 'other-' + suffix;
    await run((db) =>
      db.pharmacyBranch.create({
        data: {
          id: otherBranch,
          organizationId,
          code: 'OTHER',
          name: 'Other test branch',
          addressLine: 'Test',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      })
    );
    const old = await attemptInReview('incorrect-manual');
    const actual = await attemptInReview('other-manual', 1601, otherBranch);
    const slipRef = 'SLIP-transfer-' + suffix;
    await resolve(old, 'REVERSED', slipRef);
    await run((db) =>
      modules.refunds.changeProviderRefund(
        db,
        { ...scope, actorId: peer },
        {
          kind: 'DECLINED',
          previousId: 'review:' + old,
          commandKey: 'release-manual-' + suffix,
          reason: 'Statement belongs to another branch',
          slipRef: 'correction-' + suffix,
        },
        { pinVerified: true }
      )
    );
    const store = modules.store.prismaCardTerminalAttemptStore((work) =>
      run(async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id', ${otherBranch}, true)`;
        expect(await db.pharmacyTerminalSlipClaim.count({ where: { branchId, slipRef } })).toBe(0);
        return work(db);
      })
    );
    await modules.service.resolveCardTerminalReview(
      { store },
      { ...scope, branchId: otherBranch },
      {
        attemptKey: actual,
        outcome: 'REVERSED',
        reason: 'Verified correct branch on slip',
        slipRef,
      },
      { pinVerified: true }
    );
    const chain = await run((db) =>
      db.pharmacyTerminalSlipClaim.findMany({
        where: { slipRef },
        orderBy: { position: 'asc' },
        select: { attemptId: true, position: true },
      })
    );
    expect(chain).toEqual([
      { attemptId: old, position: 0 },
      { attemptId: old, position: 1 },
      { attemptId: actual, position: 2 },
    ]);
  });

  it('settles a liability once per provider settlement reference, whatever command key a retry carries', async () => {
    const attempt = await attemptInReview('g');
    await resolve(attempt, 'REVERSED', 'SLIP-G-' + suffix);
    const today = await run((db) => modules.refunds.refundCalendarDay(db, organizationId));
    const settle = (previousId: string, commandKey: string, settlementAmountMinor = 600) =>
      run((db) =>
        modules.refunds.changeProviderRefund(
          db,
          scope,
          {
            previousId,
            kind: 'SETTLED',
            commandKey,
            settlementAmountMinor,
            settledOn: today,
            reason: 'Provider settlement statement',
            slipRef: 'STL-' + suffix,
          },
          { pinVerified: true }
        )
      );
    const root = 'review:' + attempt;
    const first = await settle(root, 'settle-1-' + suffix);
    expect(first).toMatchObject({ kind: 'SETTLED', amountMinor: 600, remainingMinor: 1001 });

    // A retry from the new head of the chain under a new command key.
    expect(await settle(first.id, 'settle-2-' + suffix)).toMatchObject({ id: first.id });
    // A retry from the original head under yet another command key.
    expect(await settle(root, 'settle-3-' + suffix)).toMatchObject({ id: first.id });
    // The same provider reference cannot settle another amount.
    await expect(settle(first.id, 'settle-4-' + suffix, 500)).rejects.toMatchObject({
      code: 'CONFLICT',
    });

    const events = await run((db) =>
      db.pharmacyTerminalRefundEvent.findMany({
        where: { organizationId, attemptId: attempt },
        orderBy: { createdAt: 'asc' },
      })
    );
    expect(events.map((event) => [event.kind, event.amountMinor, event.remainingMinor])).toEqual([
      ['OWED', 1601, 1601],
      ['SETTLED', 600, 1001],
    ]);
    const journals = await run((db) =>
      db.financeJournalEntry.count({
        where: { organizationId, id: { in: events.map((event) => event.journalId!) } },
      })
    );
    expect(journals).toBe(2);
    expect(
      await run((db) =>
        db.financeJournalEntry.count({
          where: { organizationId, sourceKind: 'PHARMACY_TERMINAL_REFUND', branchId },
        })
      )
    ).toBeGreaterThanOrEqual(2);
  });
});
