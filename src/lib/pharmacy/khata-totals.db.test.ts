// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * P34 (R1.1, R1.2, S7.1, S7.6, H7.3, R19.2): Khata money read and written under the
 * restricted runtime role with forced row-level security.
 */
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const originalTimezone = process.env.TZ;
process.env.TZ = 'UTC';
const suite = url ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const orgA = `org_p34_a_${suffix}`;
const orgB = `org_p34_b_${suffix}`;
const actorId = `owner_${suffix}`;
const NOW = new Date('2026-11-15T10:00:00.000Z');
const PAST = new Date('2026-10-01T00:00:00.000Z');
const FUTURE = new Date('2027-01-01T00:00:00.000Z');

let scoped: typeof import('@/lib/tenancy/scoped-db');
let khata: typeof import('./family-khata');

type Branch = { organizationId: string; branchId: string; actorId: string; customerId: string };

function inScope<T>(
  scope: { organizationId: string; branchId: string },
  run: (db: ScopedDb) => Promise<T>
) {
  return scoped.withTenantDb(scope.organizationId, async (db) => {
    await db.$queryRawUnsafe(
      "SELECT set_config('app.current_branch_id', $1, true)",
      scope.branchId
    );
    return run(db);
  });
}

async function branch(organizationId: string, label: string): Promise<Branch> {
  return scoped.withTenantDb(organizationId, async (db) => {
    await db.organization.upsert({
      where: { id: organizationId },
      update: {},
      create: {
        id: organizationId,
        slug: organizationId,
        legalName: label,
        displayName: label,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        currency: 'PKR',
      },
    });
    const row = await db.pharmacyBranch.create({
      data: {
        organizationId,
        code: `${label}-${suffix}`,
        name: label,
        addressLine: '1 Synthetic Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    const patient = await db.pharmacyPatient.create({
      data: { organizationId, displayName: 'Synthetic payer' },
    });
    const customer = await db.pharmacyCustomer.create({
      data: { organizationId, patientId: patient.id, displayName: 'Synthetic payer' },
    });
    return { organizationId, branchId: row.id, actorId, customerId: customer.id };
  });
}

type Event = {
  kind: 'CHARGE' | 'PAYMENT' | 'DISHONOURED_CHEQUE';
  amountMinor: number;
  dueAt?: Date;
  /** Index into this account's earlier events. */
  settles?: number;
};

/** Accounts with ids `${prefix}_${index}` and their events, written in order. */
async function seed(
  scope: Branch,
  prefix: string,
  accounts: Array<{ name: string; active?: boolean; events: Event[] }>
) {
  await inScope(scope, async (db) => {
    const ids = accounts.map((_, index) => `${prefix}_${suffix}_${index}`);
    await db.pharmacyFamilyAccount.createMany({
      data: accounts.map((account, index) => ({
        id: ids[index]!,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        payerCustomerId: scope.customerId,
        displayName: account.name,
        active: account.active ?? true,
      })),
    });
    await db.pharmacyFamilyMember.createMany({
      data: ids.map((id) => ({
        id: `m_${id}`,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        familyAccountId: id,
        customerId: scope.customerId,
      })),
    });
    const rows = accounts.flatMap((account, index) =>
      account.events.map((event, position) => ({
        id: `e_${ids[index]}_${position}`,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        familyAccountId: ids[index]!,
        memberId: event.kind === 'CHARGE' ? `m_${ids[index]}` : null,
        kind: event.kind,
        amountMinor: event.amountMinor,
        dueAt: event.dueAt ?? null,
        settlesChargeId: event.settles === undefined ? null : `e_${ids[index]}_${event.settles}`,
        occurredAt: PAST,
        actorId,
      }))
    );
    // Settling rows reference earlier rows, so write in order.
    await db.pharmacyKhataEvent.createMany({ data: rows.filter((row) => !row.settlesChargeId) });
    for (const row of rows.filter((row) => row.settlesChargeId))
      await db.pharmacyKhataEvent.create({ data: row });
  });
}

beforeAll(async () => {
  if (!url) return;
  scoped = await import('@/lib/tenancy/scoped-db');
  khata = await import('./family-khata');
}, 120_000);
afterAll(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});

suite('P34 Khata branch totals, reminder amount and repayment references (PostgreSQL)', () => {
  it('runs under LOGIN NOSUPERUSER NOBYPASSRLS', async () => {
    const roles = await scoped.withTenantDb(orgA, (db) =>
      db.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>>(
        'SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname=current_user'
      )
    );
    expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: true }]);
  });

  it('R1.2/S7.1: branch totals count account 501, past the 500-row page', async () => {
    const main = await branch(orgA, 'Totals');
    const other = await branch(orgA, 'Totals other');
    // 500 accounts that sort first by name owe PKR 1.00 each, not yet due. The 501st,
    // last by name, owes PKR 77.77 that is overdue.
    await seed(main, 'big', [
      ...Array.from({ length: 500 }, (_, index) => ({
        name: `Acct ${String(index).padStart(3, '0')}`,
        events: [{ kind: 'CHARGE' as const, amountMinor: 100, dueAt: FUTURE }],
      })),
      { name: 'Zz last family', events: [{ kind: 'CHARGE', amountMinor: 7_777, dueAt: PAST }] },
      // An inactive account is not on the owner's list and is not counted.
      {
        name: 'Closed',
        active: false,
        events: [{ kind: 'CHARGE', amountMinor: 9_999, dueAt: PAST }],
      },
    ]);
    // Another branch of the same tenant never leaks into this branch's totals.
    await seed(other, 'other', [
      { name: 'Other', events: [{ kind: 'CHARGE', amountMinor: 123_456, dueAt: PAST }] },
    ]);

    const scope = { organizationId: orgA, branchId: main.branchId, actorId };
    const [ledger, totals] = await inScope(
      main,
      async (db) =>
        [
          await khata.listKhataLedger(db, scope, NOW),
          await khata.readKhataBranchTotals(db, scope, NOW),
        ] as const
    );
    expect(ledger.truncated).toBe(true);
    expect(ledger.accounts.some((row) => row.displayName === 'Zz last family')).toBe(false);
    expect(totals).toEqual({ owedMinor: 500 * 100 + 7_777, owingCount: 501, overdueCount: 1 });

    // Forced RLS: a session bound to the other branch sees none of these rows, even
    // when it asks for this branch by id.
    const leaked = await inScope(other, (db) => khata.readKhataBranchTotals(db, scope, NOW));
    expect(leaked).toEqual({ owedMinor: 0, owingCount: 0, overdueCount: 0 });
  });

  it('H7.3/S7.6: branch totals agree with the account list on every ledger shape', async () => {
    const main = await branch(orgA, 'Parity');
    await seed(main, 'par', [
      // Overdue charge fully paid; a later charge not yet due: owing, not overdue.
      {
        name: 'Paid then future',
        events: [
          { kind: 'CHARGE', amountMinor: 1_000, dueAt: PAST },
          { kind: 'PAYMENT', amountMinor: 1_000, settles: 0 },
          { kind: 'CHARGE', amountMinor: 2_000, dueAt: FUTURE },
        ],
      },
      // Partly paid overdue charge: owing and overdue.
      {
        name: 'Partly paid',
        events: [
          { kind: 'CHARGE', amountMinor: 3_000, dueAt: PAST },
          { kind: 'PAYMENT', amountMinor: 2_999, settles: 0 },
        ],
      },
      // A bounced cheque re-opens the charge its payment settled: overdue again.
      {
        name: 'Bounced',
        events: [
          { kind: 'CHARGE', amountMinor: 4_000, dueAt: PAST },
          { kind: 'PAYMENT', amountMinor: 4_000, settles: 0 },
          { kind: 'DISHONOURED_CHEQUE', amountMinor: 4_000, settles: 1 },
        ],
      },
      // A bounce linked to nothing is owed now.
      {
        name: 'Unlinked bounce',
        events: [{ kind: 'DISHONOURED_CHEQUE', amountMinor: 500 }],
      },
      // Fully settled: nothing owed.
      {
        name: 'Clear',
        events: [
          { kind: 'CHARGE', amountMinor: 600, dueAt: PAST },
          { kind: 'PAYMENT', amountMinor: 600, settles: 0 },
        ],
      },
      { name: 'No events', events: [] },
    ]);
    const scope = { organizationId: orgA, branchId: main.branchId, actorId };
    const [ledger, totals] = await inScope(
      main,
      async (db) =>
        [
          await khata.listKhataLedger(db, scope, NOW),
          await khata.readKhataBranchTotals(db, scope, NOW),
        ] as const
    );
    expect(ledger.truncated).toBe(false);
    const owing = ledger.accounts.filter((row) => row.balanceMinor > 0);
    expect(totals).toEqual({
      owedMinor: owing.reduce((sum, row) => sum + row.balanceMinor, 0),
      owingCount: owing.length,
      overdueCount: owing.filter((row) => row.oldestOverdueAt).length,
    });
    expect(totals).toEqual({ owedMinor: 2_000 + 1 + 4_000 + 500, owingCount: 4, overdueCount: 3 });
  });

  it('R1.1: a reminder names only the overdue amount, never a future-dated charge', async () => {
    const main = await branch(orgB, 'Reminder');
    await seed(main, 'rem', [
      {
        name: 'Future and past',
        events: [
          { kind: 'CHARGE', amountMinor: 20_000, dueAt: PAST },
          { kind: 'CHARGE', amountMinor: 50_000, dueAt: FUTURE },
        ],
      },
      // Only future-dated debt: nothing is due, so nothing is called due.
      { name: 'Only future', events: [{ kind: 'CHARGE', amountMinor: 90_000, dueAt: FUTURE }] },
    ]);
    const { readDueKhataAccounts, khataReminderAmountMinor } =
      await import('./whatsapp/khata-reminders');
    const rows = await scoped.withPlatformDb((db) => readDueKhataAccounts(db, orgB, NOW, 100, 1));
    expect(rows.map((row) => row.familyAccountId)).toEqual([`rem_${suffix}_0`]);
    expect(Number(rows[0]!.balanceMinor)).toBe(70_000);
    expect(Number(rows[0]!.overdueMinor)).toBe(20_000);
    expect(rows[0]!.oldestOverdueAt.toISOString()).toBe(PAST.toISOString());
    expect(khataReminderAmountMinor(rows[0]!)).toBe(20_000);
  });

  it('R19.2: a transfer reference submitted twice reduces the balance once', async () => {
    const main = await branch(orgB, 'Repay');
    await seed(main, 'pay', [
      { name: 'Repaying', events: [{ kind: 'CHARGE', amountMinor: 10_000, dueAt: PAST }] },
      { name: 'Other payer', events: [{ kind: 'CHARGE', amountMinor: 10_000, dueAt: PAST }] },
    ]);
    const { recordKhataRepayment } = await import('./khata-repayment');
    const scope = { organizationId: orgB, branchId: main.branchId, actorId };
    const familyAccountId = `pay_${suffix}_0`;
    const notice = (
      idempotencyKey: string,
      // The portal carries the last 4-6 digits of the Raast transaction ID.
      payerReference = '123456',
      account = familyAccountId,
      amountMinor = 4_000
    ) =>
      inScope(main, (db) =>
        recordKhataRepayment(db, scope, {
          familyAccountId: account,
          amountMinor,
          tender: 'RAAST',
          payerReference,
          businessDate: new Date(),
          idempotencyKey,
        })
      );
    const balance = (account = familyAccountId) =>
      inScope(main, (db) => khata.readKhataBalance(db, scope, account));
    const receipts = () =>
      inScope(main, (db) =>
        db.pharmacyBookkeepingTransaction.count({
          where: { organizationId: orgB, branchId: main.branchId, kind: 'CUSTOMER_RECEIPT' },
        })
      );

    const first = await notice(`portal-request:a-${suffix}`);
    expect(first.replayed).toBe(false);
    expect(await balance()).toBe(6_000);
    // The same submit retried keeps its own idempotent replay.
    await expect(notice(`portal-request:a-${suffix}`)).resolves.toMatchObject({ replayed: true });
    // A second notice for the same transfer on the same account and amount, under a new
    // request id, with stray spaces, or as a shorter or longer tail of the same Raast ID,
    // is refused and moves no money.
    for (const [key, reference] of [
      [`portal-request:b-${suffix}`, '123456'],
      [`portal-request:c-${suffix}`, ' 123456 '],
      [`portal-request:d-${suffix}`, '3456'],
      [`portal-request:e-${suffix}`, '9123456'],
    ] as const)
      await expect(notice(key, reference)).rejects.toMatchObject({
        reason: 'REFERENCE_ALREADY_RECORDED',
      });
    expect(await balance()).toBe(6_000);
    expect(await receipts()).toBe(1);
    // Short references collide across unrelated transfers, so they are not unique branch
    // wide: another account, or another amount on this account, still records.
    await notice(`portal-request:f-${suffix}`, '123456', `pay_${suffix}_1`);
    expect(await balance(`pay_${suffix}_1`)).toBe(6_000);
    await notice(`portal-request:g-${suffix}`, '123456', familyAccountId, 1_000);
    expect(await balance()).toBe(5_000);
    // A different transfer still records.
    await notice(`portal-request:h-${suffix}`, '654321');
    expect(await balance()).toBe(1_000);
    expect(await receipts()).toBe(4);
  });
});
