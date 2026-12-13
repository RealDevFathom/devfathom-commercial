// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTenantDb, withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { ensurePlatformModule, seedDepartments } from '@/lib/test-support/departments';
import { pharmacyMarketingRouter } from '@/server/routers/pharmacy-marketing';
import { pharmacySalesRouter } from '@/server/routers/pharmacy-sales';
import type { TRPCContext } from '@/server/trpc';
import { applyBillDiscount } from './bill-discount-service';
import {
  assertVoucherIssuerRights,
  mayIssueVoucher,
  VoucherIssuerRevoked,
} from './voucher-controls';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const organizationId = 't4_' + randomUUID();
const branchId = randomUUID();
const owner = randomUUID();
const cashier = randomUUID();
const manager = randomUUID();
const mereAdmin = randomUUID();
const saleId = randomUUID();

function context(id: string, role: 'ADMIN' | 'EMPLOYEE') {
  return {
    db: createTenantDb(organizationId, id),
    organization: { id: organizationId, vertical: 'PHARMACY' },
    entitlements: { organizationId, enabledModules: ['pharmacy-counter', 'pharmacy-crm'] },
    session: { expires: 'later', user: { id, role, status: 'ACTIVE', organizationId } },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
}

const issue = (actor = context(owner, 'ADMIN')) =>
  pharmacyMarketingRouter.createCaller(actor).issueVoucher({
    branchId,
    code: randomUUID(),
    name: 'Shop voucher',
    body: 'Save on selected shop items. Reply STOP to opt out.',
    maxUses: 1,
    discountMinor: 10,
    reviewed: true,
    validUntil: new Date(Date.now() + 86400000),
  });
const discount = (actorId: string) =>
  withTenantDb(organizationId, (db) =>
    applyBillDiscount(
      db,
      { organizationId, branchId, actorId },
      {
        saleId,
        request: { kind: 'AMOUNT', minor: 1 },
        approval: { approvedByUserId: owner, approvalPolicy: 'MANAGER_PIN', selfApproved: false },
      }
    )
  );

describe.skipIf(!url)('T4 voucher and bill guards', () => {
  beforeAll(async () => {
    await withPlatformDb(async (db) => {
      await db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Fixture shop',
          displayName: 'Fixture shop',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          pharmacyBillDiscountEnabled: true,
        },
      });
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
      const crm = await ensurePlatformModule(db, 'pharmacy-crm', {
        name: 'Pharmacy CRM',
        category: 'Pharmacy',
      });
      await db.organizationModule.create({
        data: { organizationId, moduleId: crm.id, startsAt: new Date('2020-01-01') },
      });
    });
    await withTenantDb(organizationId, async (db) => {
      for (const [id, role] of [
        [owner, 'ADMIN'],
        [cashier, 'EMPLOYEE'],
        [manager, 'EMPLOYEE'],
        [mereAdmin, 'ADMIN'],
      ] as const)
        await db.user.create({
          data: {
            id,
            role,
            organizationId,
            email: id + '@fixture.test',
            name: role,
            title: role,
            status: 'ACTIVE',
            department: 'LEADERSHIP',
          },
        });
      // OW3: the ADMIN issuer works across branches by the personal grant, not by role ADMIN.
      await db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: owner,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW',
          reason: 'OW3 personal all-branches grant',
        },
      });
      await db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: cashier,
          capability: 'pharmacy:counter',
          effect: 'ALLOW',
          reason: 'Fixture cashier',
        },
      });
      await db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: manager,
          capability: 'pharmacy:manage',
          effect: 'ALLOW',
          reason: 'Fixture manager',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId,
          code: 'A',
          name: 'A',
          addressLine: 'Fixture',
          city: 'Fixture',
          provinceCode: 'PB',
        },
      });
      await db.pharmacySale.create({
        data: { id: saleId, organizationId, branchId, createdByUserId: owner },
      });
    });
  });

  it('honours an explicit issuer denial when checking an issued voucher', async () => {
    const { voucher } = await issue();
    await withTenantDb(organizationId, async (db) => {
      const deny = await db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: owner,
          capability: 'admin:access',
          effect: 'DENY',
          reason: 'Revoked for fixture',
        },
      });
      await expect(
        assertVoucherIssuerRights(db, organizationId, branchId, voucher)
      ).rejects.toBeInstanceOf(VoucherIssuerRevoked);
      await db.userPermissionOverride.delete({ where: { id: deny.id } });
    });
  });

  it('lets the holder of the all-branches grant issue at the branch, and a mere ADMIN not', async () => {
    const may = (actorId: string) =>
      withTenantDb(organizationId, (db) => mayIssueVoucher(db, organizationId, branchId, actorId));
    await expect(may(owner)).resolves.toBe(true);
    await expect(may(mereAdmin)).resolves.toBe(false);
  });

  it('keeps an administrative marketing grant alone from issuing a voucher', async () => {
    const grant = await withTenantDb(organizationId, (db) =>
      db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: cashier,
          capability: 'admin:access',
          effect: 'ALLOW',
          reason: 'Fixture marketing access',
        },
      })
    );
    // OW4: marketing also needs the branch to be one the person reaches, so the cashier works at
    // branch A for this case: the grant alone still does not make them the owner.
    const assignment = await withTenantDb(organizationId, (db) =>
      db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId, userId: cashier },
      })
    );
    try {
      await expect(issue(context(cashier, 'EMPLOYEE'))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'An active workspace owner is required to issue vouchers.',
      });
    } finally {
      await withTenantDb(organizationId, (db) =>
        db.pharmacyBranchAssignment.delete({ where: { id: assignment.id } })
      );
      await withTenantDb(organizationId, (db) =>
        db.userPermissionOverride.delete({ where: { id: grant.id } })
      );
    }
  });

  it('refuses the same administrative marketing grant at a branch the cashier does not work at', async () => {
    const grant = await withTenantDb(organizationId, (db) =>
      db.userPermissionOverride.create({
        data: {
          organizationId,
          userId: cashier,
          capability: 'admin:access',
          effect: 'ALLOW',
          reason: 'Fixture marketing access',
        },
      })
    );
    try {
      await expect(issue(context(cashier, 'EMPLOYEE'))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message:
          'An active pharmacy branch is required. Activate a branch or ask for access to one.',
      });
    } finally {
      await withTenantDb(organizationId, (db) =>
        db.userPermissionOverride.delete({ where: { id: grant.id } })
      );
    }
  });

  it('refuses a branch A voucher to a cashier without admission to branch A', async () => {
    const { voucher } = await issue();
    await expect(
      pharmacySalesRouter.createCaller(context(cashier, 'EMPLOYEE')).addLine({
        branchId,
        saleId,
        voucherId: voucher.id,
        medicineId: randomUUID(),
        presentationId: randomUUID(),
        packLevelId: randomUUID(),
        saleUnit: 'UNIT',
        quantity: 1,
        canonicalUnitsPerSaleUnit: 1,
        idempotencyKey: randomUUID(),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
    const saved = await withTenantDb(organizationId, (db) =>
      db.pharmacyVoucher.findUniqueOrThrow({ where: { id: voucher.id } })
    );
    expect(saved.usedCount).toBe(0);
  });

  it('refuses another cashier even with a discount approval', async () => {
    await expect(discount(cashier)).rejects.toMatchObject({ reason: 'NOT_BILL_OWNER' });
  });

  it('refuses a first discount after the bill has taken a payment', async () => {
    await withTenantDb(organizationId, (db) =>
      db.pharmacyTender.create({
        data: {
          organizationId,
          branchId,
          saleId,
          type: 'BANK_TRANSFER',
          amountMinor: 1,
          actorId: owner,
          deviceId: 'fixture',
          businessDate: new Date('2026-12-04'),
          providerRef: 'fixture-transfer',
        },
      })
    );
    for (const actor of [owner, manager])
      await expect(discount(actor)).rejects.toMatchObject({
        reason: 'BILL_DISCOUNT_AFTER_PAYMENT',
      });
    expect(
      await withTenantDb(organizationId, (db) =>
        db.pharmacySaleEvent.count({ where: { saleId, kind: 'BILL_DISCOUNT' } })
      )
    ).toBe(0);
  });
});
