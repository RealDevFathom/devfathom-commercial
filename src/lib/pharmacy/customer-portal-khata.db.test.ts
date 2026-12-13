// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * PT1: the portal home reads the family khata under forced row-level security. The
 * branch context comes from the verified session row, never from the request.
 */
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suite = url ? describe : describe.skip;
const suffix = randomBytes(5).toString('hex');
const orgA = `org_pt1_a_${suffix}`;
const orgB = `org_pt1_b_${suffix}`;
const actorId = `owner_${suffix}`;
const OCCURRED = new Date('2026-10-01T00:00:00.000Z');

let scoped: typeof import('@/lib/tenancy/scoped-db');
let portal: typeof import('./customer-portal');

type Fixture = {
  organizationId: string;
  branchId: string;
  customerId: string;
  accountId: string;
};

async function fixture(organizationId: string, label: string, balance: number): Promise<Fixture> {
  return scoped.withTenantDb(organizationId, async (db) => {
    await db.organization.upsert({
      where: { id: organizationId },
      update: {},
      create: {
        id: organizationId,
        slug: organizationId,
        legalName: organizationId,
        displayName: organizationId,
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
    await db.$queryRawUnsafe("SELECT set_config('app.current_branch_id', $1, true)", row.id);
    const patient = await db.pharmacyPatient.create({
      data: { organizationId, displayName: `${label} payer` },
    });
    const customer = await db.pharmacyCustomer.create({
      data: { organizationId, patientId: patient.id, displayName: `${label} payer` },
    });
    const account = await db.pharmacyFamilyAccount.create({
      data: {
        organizationId,
        branchId: row.id,
        payerCustomerId: customer.id,
        displayName: `${label} Family Khata`,
      },
    });
    const member = await db.pharmacyFamilyMember.create({
      data: {
        organizationId,
        branchId: row.id,
        familyAccountId: account.id,
        customerId: customer.id,
      },
    });
    await db.pharmacyKhataEvent.create({
      data: {
        organizationId,
        branchId: row.id,
        familyAccountId: account.id,
        memberId: member.id,
        kind: 'CHARGE',
        amountMinor: balance,
        occurredAt: OCCURRED,
        dueAt: OCCURRED,
        actorId,
      },
    });
    return { organizationId, branchId: row.id, customerId: customer.id, accountId: account.id };
  });
}

/** The way the portal route calls it: tenant only, no branch context set by the caller. */
function home(f: Fixture, branchId = f.branchId, customerId = f.customerId) {
  return scoped.withTenantDb(f.organizationId, (db: ScopedDb) =>
    portal.readPortalHome(db, {
      sessionId: 'unused',
      organizationId: f.organizationId,
      branchId,
      customerId,
    })
  );
}

beforeAll(async () => {
  if (!url) return;
  scoped = await import('@/lib/tenancy/scoped-db');
  portal = await import('./customer-portal');
  const { db } = await import('@/lib/db');
  const roles = await db.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>`
    SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
  `;
  // A superuser or BYPASSRLS runtime would read through the policies, so every
  // row-security assertion below would pass for the wrong reason.
  expect(roles[0]).toEqual({ rolsuper: false, rolbypassrls: false });
}, 120_000);
afterAll(() => undefined);

suite('PT1 portal home shows the family khata under row-level security (PostgreSQL)', () => {
  it("shows the signed-in customer's own family khata balance", async () => {
    const main = await fixture(orgA, 'Main', 7_850);
    const result = await home(main);
    expect(result.khataAccounts).toEqual([
      expect.objectContaining({ id: main.accountId, balanceMinor: 7_850 }),
    ]);
  });

  it("does not show another family's, branch's or organisation's khata", async () => {
    const main = await fixture(orgA, 'Main two', 1_000);
    const annex = await fixture(orgA, 'Annex two', 22_000);
    const foreign = await fixture(orgB, 'Foreign', 99_000);
    // Another family in the same branch has its own payer.
    const sibling = await scoped.withTenantDb(orgA, async (db) => {
      await db.$queryRawUnsafe(
        "SELECT set_config('app.current_branch_id', $1, true)",
        main.branchId
      );
      const patient = await db.pharmacyPatient.create({
        data: { organizationId: orgA, displayName: 'Other family payer' },
      });
      const customer = await db.pharmacyCustomer.create({
        data: { organizationId: orgA, patientId: patient.id, displayName: 'Other family payer' },
      });
      const account = await db.pharmacyFamilyAccount.create({
        data: {
          organizationId: orgA,
          branchId: main.branchId,
          payerCustomerId: customer.id,
          displayName: 'Other family khata',
        },
      });
      const member = await db.pharmacyFamilyMember.create({
        data: {
          organizationId: orgA,
          branchId: main.branchId,
          familyAccountId: account.id,
          customerId: customer.id,
        },
      });
      await db.pharmacyKhataEvent.create({
        data: {
          organizationId: orgA,
          branchId: main.branchId,
          familyAccountId: account.id,
          memberId: member.id,
          kind: 'CHARGE',
          amountMinor: 55_555,
          occurredAt: OCCURRED,
          dueAt: OCCURRED,
          actorId,
        },
      });
      return { customerId: customer.id, accountId: account.id };
    });

    const own = await home(main);
    expect(own.khataAccounts.map((a) => [a.id, a.balanceMinor])).toEqual([[main.accountId, 1_000]]);

    // The other family's payer sees only their own balance.
    const theirs = await home(main, main.branchId, sibling.customerId);
    expect(theirs.khataAccounts.map((a) => [a.id, a.balanceMinor])).toEqual([
      [sibling.accountId, 55_555],
    ]);

    // A session linked to the annex never sees the main branch's account, and vice versa.
    const annexHome = await home(annex);
    expect(annexHome.khataAccounts.map((a) => a.id)).toEqual([annex.accountId]);
    const crossBranch = await home(main, annex.branchId);
    expect(crossBranch.khataAccounts).toEqual([]);

    // Another organisation's branch and customer stay invisible under this tenant.
    await expect(home({ ...main }, foreign.branchId, foreign.customerId)).rejects.toThrow(
      'CUSTOMER_NOT_FOUND'
    );
  });

  it('hides the family khata from row-level security until the verified branch is bound', async () => {
    const main = await fixture(orgA, 'Rls main', 3_300);
    const annex = await fixture(orgA, 'Rls annex', 4_400);
    const foreign = await fixture(orgB, 'Rls foreign', 5_500);
    const count = (organizationId: string, branchId: string | null) =>
      scoped.withTenantDb(organizationId, async (db) => {
        if (branchId !== null)
          await db.$queryRawUnsafe(
            "SELECT set_config('app.current_branch_id', $1, true)",
            branchId
          );
        const [accounts] = await db.$queryRawUnsafe<Array<{ n: number }>>(
          'SELECT count(*)::int AS n FROM pharmacy_family_accounts WHERE id = $1',
          main.accountId
        );
        const [events] = await db.$queryRawUnsafe<Array<{ n: number }>>(
          'SELECT count(*)::int AS n FROM pharmacy_khata_events WHERE "familyAccountId" = $1',
          main.accountId
        );
        return { accounts: accounts!.n, events: events!.n };
      });

    // The other branch cannot see it.
    expect(await count(orgA, annex.branchId)).toEqual({ accounts: 0, events: 0 });
    // No branch bound: the policy hides it, so the portal's own binding is what shows the balance.
    expect(await count(orgA, null)).toEqual({ accounts: 0, events: 0 });
    // Another organisation's context cannot see it, with or without a branch.
    expect(await count(orgB, foreign.branchId)).toEqual({ accounts: 0, events: 0 });
    expect(await count(orgB, main.branchId)).toEqual({ accounts: 0, events: 0 });
    // The correct branch does.
    expect(await count(orgA, main.branchId)).toEqual({ accounts: 1, events: 1 });
  });

  it('lets the portal create a khata payment request for its own account', async () => {
    const main = await fixture(orgA, 'Pay', 9_000);
    await scoped.withTenantDb(orgA, (db) =>
      db.pharmacyBranch.update({
        where: { id: main.branchId },
        data: {
          manualPaymentSettings: {
            RAAST: { destination: 'PK00TEST000000', allowReferenceSkip: false },
          } as never,
        },
      })
    );
    const session = {
      sessionId: 'unused',
      organizationId: orgA,
      branchId: main.branchId,
      customerId: main.customerId,
    };
    const created = await scoped.withTenantDb(orgA, (db) =>
      portal.createPortalRequest(db, session, {
        kind: 'KHATA_PAYMENT',
        familyAccountId: main.accountId,
        amountMinor: 1_000,
        payerReference: 'REF-1',
      })
    );
    expect(created).toMatchObject({ kind: 'KHATA_PAYMENT', amountMinor: 1_000 });
  });

  it('rolls the request back with its transaction when a later write fails', async () => {
    const main = await fixture(orgA, 'Rollback', 100);
    const marker = `rollback-${suffix}`;
    await expect(
      scoped.withTenantDb(orgA, async (db) => {
        await portal.createPortalRequest(
          db,
          {
            sessionId: 'unused',
            organizationId: orgA,
            branchId: main.branchId,
            customerId: main.customerId,
          },
          { kind: 'RX_ORDER', prescriptionFileRef: '/fixture', note: marker }
        );
        throw new Error('audit write rejected');
      })
    ).rejects.toThrow('audit write rejected');
    const left = await scoped.withTenantDb(orgA, (db) =>
      db.pharmacyCustomerPortalRequest.count({ where: { note: marker } })
    );
    expect(left).toBe(0);
  });

  it('accepts the portal upload audit row under the tenant policy', async () => {
    const main = await fixture(orgA, 'Audit', 100);
    const requestId = `req_${suffix}`;
    const { recordAudit } = await import('@/server/audit');
    const rows = await scoped.withTenantDb(orgA, async (db) => {
      await db.$queryRawUnsafe(
        "SELECT set_config('app.current_branch_id', $1, true)",
        main.branchId
      );
      // The real writer, as the upload route calls it, in the request's own transaction.
      await recordAudit(
        {
          organizationId: orgA,
          actorType: 'ANONYMOUS',
          actorName: `portal-customer:${main.customerId}`,
          source: 'REST_API',
          category: 'PHARMACY',
          operation: 'CREATE',
          action: 'pharmacyPortal.uploadPrescription',
          description: 'Patient uploaded a prescription through the portal',
          targetType: 'PharmacyCustomerPortalRequest',
          targetId: requestId,
          httpMethod: 'POST',
          path: '/api/pharmacy/portal/prescription-upload',
          ip: '127.0.0.1',
          metadata: { branchId: main.branchId, customerId: main.customerId, kind: 'RX_ORDER' },
        },
        db
      );
      return db.auditLog.findMany({ where: { organizationId: orgA, targetId: requestId } });
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: orgA,
      actorType: 'ANONYMOUS',
      action: 'pharmacyPortal.uploadPrescription',
      outcome: 'SUCCESS',
    });
  });
});
