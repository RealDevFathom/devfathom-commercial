import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const originalTimezone = process.env.TZ;
process.env.TZ = 'UTC';
const suite = url ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const orgA = `org_khata_a_${suffix}`;
const orgB = `org_khata_b_${suffix}`;
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let khata: typeof import('./family-khata');
let searchRepayments: typeof import('./khata-repayment').searchKhataRepaymentAccounts;
type Fixture = {
  organizationId: string;
  branchId: string;
  actorId: string;
  saleId: string;
  familyAccountId: string;
  memberId: string;
};
let a: Fixture, sibling: Fixture, foreign: Fixture;
async function fixture(
  organizationId: string,
  label: string,
  dueAt = new Date()
): Promise<Fixture> {
  return tenant(organizationId, async (db: ScopedDb) => {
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
    const branch = await db.pharmacyBranch.create({
      data: {
        organizationId,
        code: label,
        name: label,
        addressLine: '1 Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await db.$queryRawUnsafe("SELECT set_config('app.current_branch_id', $1, true)", branch.id);
    const patient = await db.pharmacyPatient.create({
      data: { organizationId, displayName: 'Private clinical name' },
    });
    const customer = await db.pharmacyCustomer.create({
      data: { organizationId, patientId: patient.id, displayName: 'Retail name' },
    });
    const family = await db.pharmacyFamilyAccount.create({
      data: {
        organizationId,
        branchId: branch.id,
        payerCustomerId: customer.id,
        displayName: 'Family',
        creditLimitMinor: 1000,
      },
    });
    const member = await db.pharmacyFamilyMember.create({
      data: {
        organizationId,
        branchId: branch.id,
        familyAccountId: family.id,
        customerId: customer.id,
      },
    });
    const sale = await db.pharmacySale.create({
      data: {
        organizationId,
        branchId: branch.id,
        customerId: customer.id,
        createdByUserId: 'owner',
      },
    });
    // More than ten entries proves that no ten-sale snapshot is used.
    for (let index = 0; index < 12; index++)
      await db.pharmacyKhataEvent.create({
        data: {
          organizationId,
          branchId: branch.id,
          familyAccountId: family.id,
          kind: 'CHARGE',
          memberId: member.id,
          dueAt,
          amountMinor: 50,
          actorId: 'owner',
        },
      });
    return {
      organizationId,
      branchId: branch.id,
      actorId: 'owner',
      saleId: sale.id,
      familyAccountId: family.id,
      memberId: member.id,
    };
  });
}
function inScope<T>(scope: Fixture, run: (db: ScopedDb) => Promise<T>) {
  return tenant(scope.organizationId, async (db) => {
    await db.$queryRawUnsafe(
      "SELECT set_config('app.current_branch_id', $1, true)",
      scope.branchId
    );
    return run(db);
  });
}
beforeAll(async () => {
  if (!url) return;
  tenant = (await import('@/lib/tenancy/scoped-db')).withTenantDb;
  khata = await import('./family-khata');
  ({ searchKhataRepaymentAccounts: searchRepayments } = await import('./khata-repayment'));
  a = await fixture(orgA, 'A');
  sibling = await fixture(orgA, 'Sibling');
  foreign = await fixture(orgB, 'Foreign');
});
afterAll(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});
suite('family Khata restricted PostgreSQL', () => {
  it('runs under LOGIN NOSUPERUSER NOBYPASSRLS', async () => {
    const roles = await inScope(a, (db) =>
      db.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>>(
        'SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname=current_user'
      )
    );
    expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: true }]);
  });
  it('uses all twelve ledger entries and allows the exact limit', async () => {
    await inScope(a, async (db) => {
      expect(await khata.readKhataBalance(db, a, a.familyAccountId)).toBe(600);
      await khata.authorizeKhataCharge(db, a, { ...a, amountMinor: 400 }, { authorized: false });
      const statement = await khata.readSaleKhataStatement(db, a, a.saleId, a.familyAccountId);
      expect(statement.entries).toHaveLength(12);
      expect(JSON.stringify(statement)).not.toContain('Private clinical name');
    });
  });
  it('finds the exact family beyond the default picker limit without crossing branch or tenant', async () => {
    await inScope(a, async (db) => {
      const account = await db.pharmacyFamilyAccount.findUniqueOrThrow({
        where: { id: a.familyAccountId },
      });
      await db.pharmacyFamilyAccount.createMany({
        data: Array.from({ length: 20 }, (_, index) => ({
          organizationId: a.organizationId,
          branchId: a.branchId,
          payerCustomerId: account.payerCustomerId,
          displayName: `Earlier family ${index}`,
        })),
      });
      expect(await searchRepayments(db, a, '')).not.toContainEqual(
        expect.objectContaining({ id: a.familyAccountId })
      );
      await expect(searchRepayments(db, a, '', a.familyAccountId)).resolves.toEqual([
        {
          id: a.familyAccountId,
          displayName: 'Family',
          creditLimitMinor: 1000,
          phoneLast4: null,
          balanceMinor: 600,
        },
      ]);
      for (const other of [sibling, foreign]) {
        await expect(searchRepayments(db, a, '', other.familyAccountId)).resolves.toEqual([]);
      }
    });
  });
  it('rejects sibling-branch substitution and enforces tenant RLS even without a tenant predicate', async () => {
    await inScope(a, async (db) => {
      expect(await khata.readSaleKhataAccounts(db, a, sibling.saleId)).toEqual([]);
      expect(await khata.readKhataBalance(db, a, sibling.familyAccountId)).toBe(0);
      expect(
        await db.pharmacyKhataEvent.findMany({
          where: { familyAccountId: foreign.familyAccountId },
        })
      ).toEqual([]);
    });
    await expect(
      inScope(a, (db) => khata.readSaleKhataStatement(db, a, a.saleId, sibling.familyAccountId))
    ).rejects.toMatchObject({ reason: 'ACCOUNT_NOT_FOUND' });
  });
  it('rejects stale override and rolls back the limit and audit together', async () => {
    await expect(
      inScope(a, (db) =>
        khata.authorizeKhataCharge(
          db,
          a,
          { ...a, amountMinor: 401, ownerOverride: true },
          { authorized: true, passwordAuthenticatedAt: Date.now() - 301000 }
        )
      )
    ).rejects.toMatchObject({ reason: 'OWNER_ACTION_REQUIRED' });
    await inScope(a, async (db) => {
      expect(
        (await db.pharmacyFamilyAccount.findFirst({ where: { id: a.familyAccountId } }))!
          .creditLimitMinor
      ).toBe(1000);
      expect(
        await db.pharmacyKhataLimitDecision.count({ where: { familyAccountId: a.familyAccountId } })
      ).toBe(0);
    });
  });
  it('serializes competing charges at the family limit', async () => {
    const charge = () =>
      inScope(a, async (db) => {
        await khata.authorizeKhataCharge(db, a, { ...a, amountMinor: 300 }, { authorized: false });
        await db.pharmacyKhataEvent.create({
          data: {
            organizationId: orgA,
            branchId: a.branchId,
            familyAccountId: a.familyAccountId,
            kind: 'CHARGE',
            memberId: a.memberId,
            dueAt: new Date(),
            amountMinor: 300,
            actorId: a.actorId,
          },
        });
      });
    const results = await Promise.allSettled([charge(), charge()]);
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((row) => row.status === 'rejected')).toHaveLength(1);
    expect(await inScope(a, (db) => khata.readKhataBalance(db, a, a.familyAccountId))).toBe(900);
  });
  it('audits a fresh owner override and preserves append-only history', async () => {
    await inScope(a, (db) =>
      khata.authorizeKhataCharge(
        db,
        a,
        { ...a, amountMinor: 200, ownerOverride: true, overrideReason: 'Paying on Friday' },
        { authorized: true, passwordAuthenticatedAt: Date.now() }
      )
    );
    const decision = await inScope(a, (db) =>
      db.pharmacyKhataLimitDecision.findFirst({ where: { familyAccountId: a.familyAccountId } })
    );
    expect(decision).toMatchObject({
      appliedLimitMinor: 1100,
      ownerActorId: 'owner',
      reasons: expect.objectContaining({
        ownerAuthorizedByUserId: 'owner',
        overrideReason: 'Paying on Friday',
      }),
    });
    await expect(
      inScope(a, (db) =>
        db.pharmacyKhataEvent.updateMany({
          where: { familyAccountId: a.familyAccountId },
          data: { amountMinor: 1 },
        })
      )
    ).rejects.toThrow();
    await expect(
      inScope(a, (db) =>
        db.pharmacyKhataEvent.deleteMany({ where: { familyAccountId: a.familyAccountId } })
      )
    ).rejects.toThrow();
  });
});

suite('khata reminder PostgreSQL balance and idempotency', () => {
  it('keeps cross-branch payments scoped and derives overdue dates from outstanding charges', async () => {
    expect(process.env.TZ).toBe('UTC');
    const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { readDueKhataAccounts } = await import('./whatsapp/khata-reminders');
    const scope = await fixture(orgA, 'Reminder', new Date('2026-11-01T00:00:00.000Z'));
    const now = new Date('2026-10-21T08:00:00.000Z');
    const oldest = new Date('2026-10-01T00:00:00.000Z');
    const next = new Date('2026-10-10T00:00:00.000Z');
    const charges = await inScope(scope, async (db) => {
      return db.pharmacyKhataEvent.createManyAndReturn({
        data: [oldest, next, new Date('2026-11-01T00:00:00.000Z')].map((dueAt) => ({
          organizationId: orgA,
          branchId: scope.branchId,
          familyAccountId: scope.familyAccountId,
          kind: 'CHARGE' as const,
          memberId: scope.memberId,
          dueAt,
          amountMinor: 20_000,
          actorId: scope.actorId,
        })),
      });
    });
    const charge = charges.find((row) => row.dueAt?.getTime() === oldest.getTime())!;
    // A payment physically written at a different branch cannot bypass the
    // account/charge composite FKs, even under a platform scan context.
    await expect(
      withPlatformDb((db) =>
        db.pharmacyKhataEvent.create({
          data: {
            organizationId: orgA,
            branchId: sibling.branchId,
            familyAccountId: scope.familyAccountId,
            kind: 'PAYMENT',
            amountMinor: 20_000,
            settlesChargeId: charge.id,
            actorId: scope.actorId,
          },
        })
      )
    ).rejects.toThrow();
    expect(
      await inScope(scope, (db) => khata.readKhataBalance(db, scope, scope.familyAccountId))
    ).toBe(60_600);
    const beforePayment = await withPlatformDb((db) => readDueKhataAccounts(db, orgA, now, 1));
    expect(beforePayment[0].oldestOverdueAt.toISOString()).toBe(oldest.toISOString());
    await expect(
      inScope(scope, (db) =>
        db.pharmacyKhataEvent.create({
          data: {
            organizationId: orgA,
            branchId: scope.branchId,
            familyAccountId: scope.familyAccountId,
            kind: 'PAYMENT',
            amountMinor: 20_000,
            actorId: scope.actorId,
          },
        })
      )
    ).rejects.toThrow();
    await inScope(scope, (db) =>
      db.pharmacyKhataEvent.create({
        data: {
          organizationId: orgA,
          branchId: scope.branchId,
          familyAccountId: scope.familyAccountId,
          kind: 'PAYMENT',
          amountMinor: 20_000,
          settlesChargeId: charge.id,
          actorId: scope.actorId,
        },
      })
    );
    const statement = await inScope(scope, (db) =>
      khata.readSaleKhataStatement(db, scope, scope.saleId, scope.familyAccountId)
    );
    expect(statement.account.balanceMinor).toBe(40_600);
    // Existing accounts have earlier overdue charges but balances below the
    // floor. They must not consume the single available result slot.
    const rows = await withPlatformDb((db) => readDueKhataAccounts(db, orgA, now, 1));
    expect(rows).toHaveLength(1);
    expect(rows[0].familyAccountId).toBe(scope.familyAccountId);
    expect(Number(rows[0].balanceMinor)).toBe(statement.account.balanceMinor);
    expect(rows[0].oldestOverdueAt.toISOString()).toBe(next.toISOString());
    const second = charges.find((row) => row.dueAt?.getTime() === next.getTime())!;
    await inScope(scope, (db) =>
      db.pharmacyKhataEvent.create({
        data: {
          organizationId: orgA,
          branchId: scope.branchId,
          familyAccountId: scope.familyAccountId,
          kind: 'PAYMENT',
          amountMinor: 19_999,
          settlesChargeId: second.id,
          actorId: scope.actorId,
        },
      })
    );
    const partial = await withPlatformDb((db) => readDueKhataAccounts(db, orgA, now, 1));
    expect(partial[0].oldestOverdueAt.toISOString()).toBe(next.toISOString());
    expect(Number(partial[0].balanceMinor)).toBe(20_601);
    await inScope(scope, (db) =>
      db.pharmacyKhataEvent.create({
        data: {
          organizationId: orgA,
          branchId: scope.branchId,
          familyAccountId: scope.familyAccountId,
          kind: 'PAYMENT',
          amountMinor: 1,
          settlesChargeId: second.id,
          actorId: scope.actorId,
        },
      })
    );
    const settled = await withPlatformDb((db) => readDueKhataAccounts(db, orgA, now, 100));
    expect(settled.find((row) => row.familyAccountId === scope.familyAccountId)).toBeUndefined();
  });

  it('filters balances before the 500-account cap', async () => {
    const scope = await fixture(orgB, 'Cap');
    await inScope(scope, async (db) => {
      const account = await db.pharmacyFamilyAccount.findFirstOrThrow({
        where: { id: scope.familyAccountId },
      });
      const accounts = Array.from({ length: 501 }, (_, index) => ({
        id: `cap_${suffix}_${index}`,
        organizationId: orgB,
        branchId: scope.branchId,
        payerCustomerId: account.payerCustomerId,
        displayName: 'Cap family',
      }));
      await db.pharmacyFamilyAccount.createMany({ data: accounts });
      await db.pharmacyFamilyMember.createMany({
        data: accounts.map((account) => ({
          id: `member_${account.id}`,
          organizationId: orgB,
          branchId: scope.branchId,
          familyAccountId: account.id,
          customerId: account.payerCustomerId,
        })),
      });
      await db.pharmacyKhataEvent.createMany({
        data: accounts.map((account, index) => ({
          organizationId: orgB,
          branchId: scope.branchId,
          familyAccountId: account.id,
          memberId: `member_${account.id}`,
          kind: 'CHARGE' as const,
          amountMinor: index === 500 ? 20_000 : 1,
          dueAt: new Date(index === 500 ? '2026-10-10T00:00:00Z' : '2026-10-01T00:00:00Z'),
          actorId: scope.actorId,
        })),
      });
    });
    const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { readDueKhataAccounts } = await import('./whatsapp/khata-reminders');
    const rows = await withPlatformDb((db) =>
      readDueKhataAccounts(db, orgB, new Date('2026-10-21T08:00:00Z'), 500)
    );
    expect(rows.map((row) => row.familyAccountId)).toEqual([`cap_${suffix}_500`]);
  });

  it('DEV-76: applies each branch owner schedule and the recent-reminder cadence in the scan', async () => {
    const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    const { readDueKhataAccounts } = await import('./whatsapp/khata-reminders');
    const orgC = `org_khata_c_${suffix}`;
    const now = new Date();
    const scope = await fixture(orgC, 'Schedule', new Date(now.getTime() - 30 * 86_400_000));
    await inScope(scope, (db) =>
      db.pharmacyKhataEvent.create({
        data: {
          organizationId: orgC,
          branchId: scope.branchId,
          familyAccountId: scope.familyAccountId,
          kind: 'CHARGE',
          memberId: scope.memberId,
          dueAt: new Date(now.getTime() - 10 * 86_400_000),
          amountMinor: 20_000,
          actorId: scope.actorId,
        },
      })
    );
    const due = async () =>
      (await withPlatformDb((db) => readDueKhataAccounts(db, orgC, now, 100))).map(
        (row) => row.familyAccountId
      );
    const schedule = (data: {
      khataReminderEnabled?: boolean;
      khataReminderCadenceDays?: number;
      khataReminderMinBalanceMinor?: number;
    }) => inScope(scope, (db) => db.pharmacyBranch.update({ where: { id: scope.branchId }, data }));
    const rows = await withPlatformDb((db) => readDueKhataAccounts(db, orgC, now, 100));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cadenceDays: 7, minBalanceMinor: 10_000 });

    // The owner's floor (20,600 owed) and the on/off switch are enforced in SQL.
    await schedule({ khataReminderMinBalanceMinor: 30_000 });
    expect(await due()).toEqual([]);
    await schedule({ khataReminderMinBalanceMinor: 20_000, khataReminderEnabled: false });
    expect(await due()).toEqual([]);
    // An owner's one-account send (DEV-730) is not held back by the schedule switch.
    const owner = await withPlatformDb((db) =>
      readDueKhataAccounts(db, orgC, now, 1, undefined, {
        branchId: scope.branchId,
        familyAccountId: scope.familyAccountId,
      })
    );
    expect(owner.map((row) => row.familyAccountId)).toEqual([scope.familyAccountId]);
    await schedule({ khataReminderEnabled: true });
    expect(await due()).toEqual([scope.familyAccountId]);
    await expect(schedule({ khataReminderCadenceDays: 0 })).rejects.toThrow();
    await expect(schedule({ khataReminderMinBalanceMinor: 99 })).rejects.toThrow();

    const log = (dedupeKey: string, status: string, daysAgo: number) =>
      inScope(scope, (db) =>
        db.pharmacyMessageLog.create({
          data: {
            organizationId: orgC,
            branchId: scope.branchId,
            direction: 'OUTBOUND',
            kind: 'KHATA_REMINDER',
            status,
            dedupeKey,
            createdAt: new Date(now.getTime() - daysAgo * 86_400_000),
          },
        })
      );
    // A permanently failed send does not count as a reminder.
    await log(`khata:${scope.familyAccountId}:failed`, 'FAILED', 1);
    expect(await due()).toEqual([scope.familyAccountId]);
    // An SMS reminder two days ago holds the account back for a weekly cadence...
    await log(`sms:khata:${scope.familyAccountId}:w1`, 'SENT', 2);
    expect(await due()).toEqual([]);
    // ...but not once the owner chooses a two-day cadence.
    await schedule({ khataReminderCadenceDays: 2 });
    expect(await due()).toEqual([scope.familyAccountId]);
    await log(`khata:${scope.familyAccountId}:c2:1`, 'SENT', 1);
    expect(await due()).toEqual([]);
  });

  it('allows only one concurrent customer/day claim, even with different account keys', async () => {
    const { claimMessageLogInTransaction } = await import('./whatsapp/message-log');
    const customerId = await inScope(
      sibling,
      async (db) =>
        (
          await db.pharmacyFamilyAccount.findFirstOrThrow({
            where: { id: sibling.familyAccountId },
          })
        ).payerCustomerId
    );
    const claim = (account: string, day: string) =>
      tenant(orgA, (db) =>
        claimMessageLogInTransaction(db, {
          organizationId: orgA,
          customerId,
          kind: 'KHATA_REMINDER',
          direction: 'OUTBOUND',
          status: 'PENDING',
          dedupeKey: `test:${suffix}:${account}`,
          customerDayKey: `khata:${customerId}:${day}`,
        })
      );
    const claims = await Promise.all([claim('a', '2026-10-21'), claim('b', '2026-10-21')]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await claim('c', '2026-10-22')).toBeTruthy();
  });
});

suite('DEV-1046 search', () => {
  beforeAll(async () => {
    await inScope(a, async (db) => {
      const sale = await db.pharmacySale.findFirstOrThrow({ where: { id: a.saleId } });
      const payerCustomerId = sale.customerId!;
      await db.pharmacyCustomer.update({
        where: { id: payerCustomerId },
        data: { phoneLast4: '9876' },
      });
      const accounts = Array.from({ length: 1000 }, (_, i) => ({
        id: `search_${suffix}_${i}`,
        displayName: `Synthetic ${String(i).padStart(4, '0')}`,
        organizationId: a.organizationId,
        branchId: a.branchId,
        payerCustomerId,
        creditLimitMinor: 2000,
      }));
      await db.pharmacyFamilyAccount.createMany({ data: accounts });
      await db.pharmacyFamilyMember.createMany({
        data: accounts.map((account) => ({
          organizationId: a.organizationId,
          branchId: a.branchId,
          familyAccountId: account.id,
          customerId: payerCustomerId,
        })),
      });
    });
  }, 60_000);
  it('finds an eligible family by the middle of a consented phone number and returns only its mask', async () => {
    await inScope(a, async (db) => {
      const customer = await db.pharmacyCustomer.findFirstOrThrow({
        where: { sales: { some: { id: a.saleId } } },
      });
      await db.pharmacyPatient.update({
        where: { id: customer.patientId },
        data: { phone: '+923001239876' },
      });
      const { writePatientConsent } = await import('./consent-writer');
      const consent = {
        patientId: customer.patientId,
        purpose: 'LOYALTY' as const,
        channel: 'IN_PERSON' as const,
      };
      await writePatientConsent(db, a.organizationId, a.actorId, { ...consent, granted: true });
      const found = await khata.readSaleKhataAccounts(db, a, a.saleId, { query: '300123' });
      expect(found).toHaveLength(10);
      expect(found[0]?.maskedPhone).toBe('•••• 9876');
      expect(JSON.stringify(found)).not.toContain('300123');
      expect(await khata.readSaleKhataAccounts(db, a, a.saleId, { query: '03211119876' })).toEqual(
        []
      );
      await writePatientConsent(db, a.organizationId, a.actorId, { ...consent, granted: false });
      expect(await khata.readSaleKhataAccounts(db, a, a.saleId, { query: '300123' })).toEqual([]);
    });
  });
  it.each([
    { position: 'beyond', displayName: 'Thetic', first: 0 },
    { position: 'within', displayName: 'Thetic 099', first: 990 },
  ])(
    '#2397 ranks an exact family name $position the first page',
    async ({ displayName, first }) => {
      await inScope(a, async (db) => {
        // "Thetic" matches inside "Synthetic" but sorts after it. Narrowing to 099 leaves nine peers.
        const id = (index: number) => `search_${suffix}_${index}`;
        const where = { id: id(999), organizationId: a.organizationId, branchId: a.branchId };
        await db.pharmacyFamilyAccount.update({ where, data: { displayName } });
        const results = await khata.readSaleKhataAccounts(db, a, a.saleId, {
          query: displayName.toUpperCase(),
        });
        await db.pharmacyFamilyAccount.update({ where, data: { displayName: 'Synthetic 0999' } });

        expect(results.map((row) => row.id)).toEqual([
          id(999),
          ...Array.from({ length: 9 }, (_, i) => id(first + i)),
        ]);
        expect(results[0]).toMatchObject({ displayName, maskedPhone: '•••• 9876' });
      });
    }
  );
  it('#2397 treats percent, underscore and backslash as literal family name characters', async () => {
    await inScope(a, async (db) => {
      const names = ['K%ta', 'K_ta', 'K\\ta'];
      const labels = [...names, ...names.map((name) => `A ${name}`), 'Kxta'];
      const id = (i: number) => `search_${suffix}_${i}`;
      const rename = (i: number, displayName: string) =>
        db.pharmacyFamilyAccount.update({
          where: { id: id(i), organizationId: a.organizationId, branchId: a.branchId },
          data: { displayName },
        });
      const matches: string[][] = [];
      for (const [i, label] of labels.entries()) await rename(i, label);
      for (const name of names) {
        const rows = await khata.readSaleKhataAccounts(db, a, a.saleId, {
          query: name.toUpperCase(),
        });
        matches.push(rows.map((row) => row.id));
      }
      for (const i of labels.keys()) await rename(i, `Synthetic 000${i}`);
      expect(matches).toEqual(names.map((_, i) => [id(i), id(i + names.length)]));
    });
  });
  it('returns one masked page from 1,000 eligible accounts and resolves a later account by ID', async () => {
    await inScope(a, async (db) => {
      const start = performance.now();
      const results = await khata.readSaleKhataAccounts(db, a, a.saleId, { query: 'Synthetic' });
      expect(results).toHaveLength(10);
      expect(results[0]).toMatchObject({ displayName: 'Synthetic 0000', maskedPhone: '•••• 9876' });
      expect(await khata.readSaleKhataAccounts(db, a, a.saleId, { query: '987' })).toHaveLength(10);
      const last = await khata.readSaleKhataAccounts(db, a, a.saleId, { query: '0999' });
      expect(last.map((row) => row.id)).toEqual([`search_${suffix}_999`]);
      expect(
        await khata.readSaleKhataStatement(db, a, a.saleId, `search_${suffix}_999`)
      ).toMatchObject({
        account: { id: `search_${suffix}_999` },
      });
      expect(results[0]).not.toHaveProperty('phone');
      expect(results[0]).not.toHaveProperty('payer');
      console.info(
        'DEV-1046: three capped searches plus exact statement, milliseconds',
        Math.round(performance.now() - start)
      );
    });
  });
});
