import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
const suffix = randomBytes(6).toString('hex');
const orgId = 'org_n6_' + suffix;
const local = 'main_' + suffix;
const remote = 'annex_' + suffix;
const shared = 'guest_' + suffix;
const other = 'other_' + suffix;
const noHistory = 'no_history_' + suffix;
const actorId = (persona: string) => `n6_${persona}_${suffix}`;
let createCaller: ReturnType<typeof buildRouter>['createCaller'];
let terminalCustomers: typeof import('./terminal-customers');
const at = new Date('2026-12-01T12:00:00Z');
let scoped: typeof import('@/lib/tenancy/scoped-db');
let customers: typeof import('./customers');
let privacy: typeof import('./customer-privacy');
let delivery: typeof import('./delivery');
function tenant<T>(work: (tx: ScopedDb) => Promise<T>) {
  return scoped.withTenantDb(orgId, work);
}

function buildRouter(
  trpc: typeof import('@/server/trpc'),
  customersRouter: typeof import('@/server/routers/restaurant-customers')
) {
  return trpc.router({ restaurantCustomers: customersRouter.restaurantCustomersRouter });
}

function caller(db: ScopedDb, persona: 'owner' | 'administrator' | 'manager') {
  return createCaller({
    db,
    session: {
      expires: 'later',
      user: {
        id: actorId(persona),
        organizationId: orgId,
        role: persona === 'owner' ? 'ADMIN' : 'EMPLOYEE',
        department: 'ops',
        status: 'ACTIVE',
      },
    },
    organization: null,
    support: null,
    entitlements: {
      organizationId: orgId,
      enabledModules: ['restaurant-core', 'restaurant-loyalty'],
      modules: [],
      limits: {},
      activeSeats: 3,
      seatLimit: 10,
    },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } as unknown as TRPCContext).restaurantCustomers;
}

describe.skipIf(!ownerUrl || !runtimeUrl)('N6 customer privacy and branch scope', () => {
  beforeAll(async () => {
    const roles = await Promise.all(
      [ownerUrl, runtimeUrl].map(async (connectionString) => {
        const client = new Client({ connectionString });
        await client.connect();
        try {
          const { rows } = await client.query(
            'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
          );
          expect(rows[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
          return rows[0].role as string;
        } finally {
          await client.end();
        }
      })
    );
    expect(roles[0]).not.toBe(roles[1]);
    const [db, customerService, privacyService, deliveryService, router, terminal, trpc] =
      await Promise.all([
        import('@/lib/tenancy/scoped-db'),
        import('./customers'),
        import('./customer-privacy'),
        import('./delivery'),
        import('@/server/routers/restaurant-customers'),
        import('./terminal-customers'),
        import('@/server/trpc'),
      ]);
    scoped = db;
    customers = customerService;
    privacy = privacyService;
    delivery = deliveryService;
    terminalCustomers = terminal;
    createCaller = buildRouter(trpc, router).createCaller;
    await scoped.withPlatformDb((tx) =>
      tx.organization.create({
        data: { id: orgId, slug: 'n6-' + suffix, legalName: 'Fixture', displayName: 'Fixture' },
      })
    );
    await tenant(async (tx) => {
      await tx.restaurantCustomer.createMany({
        data: [{ id: shared }, { id: other }, { id: noHistory }],
      });
      const staff = await tx.restaurantStaffProfile.create({ data: { displayName: 'Fixture' } });
      for (const branchId of [local, remote]) {
        await tx.restaurantBranch.create({ data: { id: branchId, name: branchId } });
        const device = await tx.restaurantRegisteredDevice.create({
          data: { branchId, name: 'Fixture', deviceSecretHash: branchId },
        });
        const order = {
          branchId,
          businessDate: at,
          status: 'OPEN' as const,
          openedAt: at,
          channel: 'TAKEAWAY' as const,
          deviceId: device.id,
          staffProfileId: staff.id,
        };
        await tx.restaurantOrder.createMany({
          data: [
            { ...order, id: 'open_' + branchId, orderNumber: 1 },
            { ...order, id: 'attach_' + branchId, orderNumber: 3 },
            { ...order, id: 'shared_' + branchId, orderNumber: 2, customerId: shared },
          ],
        });
        await tx.customerInteraction.create({
          data: {
            branchId,
            customerId: shared,
            idempotencyKey: 'shared_' + branchId,
            type: 'VISIT',
          },
        });
      }
      await tx.organizationDepartment.create({ data: { key: 'ops', name: 'Operations' } });
      for (const persona of ['owner', 'administrator', 'manager']) {
        const capabilities = ['customers:read', 'customers:manage'];
        if (persona !== 'manager') capabilities.push('restaurant:configure');
        const role = await tx.organizationRole.create({
          data: {
            key: persona,
            name: persona,
            isSystem: persona === 'owner',
            permissions: {
              create: capabilities.map((capability) => ({ capability, effect: 'ALLOW' })),
            },
          },
        });
        await tx.user.create({
          data: {
            id: actorId(persona),
            name: persona,
            email: actorId(persona) + '@test.invalid',
            role: persona === 'owner' ? 'ADMIN' : 'EMPLOYEE',
            department: 'ops',
            title: 'Fixture',
            organizationRoleId: role.id,
          },
        });
        if (persona !== 'owner') {
          await tx.restaurantStaffProfile.create({
            data: { userId: actorId(persona), displayName: persona, primaryBranchId: local },
          });
        }
      }
      await tx.customerInteraction.create({
        data: {
          branchId: remote,
          customerId: other,
          idempotencyKey: 'other_' + suffix,
          type: 'VISIT',
        },
      });
      for (const customerId of [shared, other]) {
        await tx.restaurantCustomerAddress.create({
          data: {
            customerId,
            label: 'Home',
            recipientName: 'Guest',
            normalizedPhone: '+12025550101',
            addressLine1: '1 Fixture Street',
            locality: 'Fixture',
            countryCode: 'US',
            latitude: '1.25',
            longitude: '2.5',
          },
        });
      }
    });
  });

  it('exports the saved address with its coordinates', async () => {
    const result = await tenant((tx) => privacy.exportCustomerData(tx, shared));
    expect(result).toMatchObject({
      addresses: [
        { label: 'Home', addressLine1: '1 Fixture Street', latitude: '1.25', longitude: '2.5' },
      ],
    });
  });

  it('limits the directory, detail history and address book to authorized branches', async () => {
    await tenant(async (tx) => {
      const page = await customers.listCustomers(tx, { branchIds: [local] });
      expect(page.customers.map((row) => row.id)).toEqual([shared]);
      expect(page.customers[0]!.interactions.map((row) => row.branchId)).toEqual([local]);
      const detail = await customers.getCustomer(tx, shared, [local]);
      const exported = await privacy.exportCustomerData(tx, shared, [local]);
      expect(exported.orders.map((row) => row.branchId)).toEqual([local]);
      expect(exported.interactions.map((row) => row.branchId)).toEqual([local]);
      await expect(privacy.exportCustomerData(tx, other, [local])).rejects.toMatchObject({
        reason: 'NOT_FOUND',
      });
      for (const cursor of [other, 'absent_' + suffix]) {
        await expect(
          customers.listCustomers(tx, { branchIds: [local], cursor })
        ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
      }
      expect(detail.orders.map((row) => row.branchId)).toEqual([local]);
      expect(detail.interactions.map((row) => row.branchId)).toEqual([local]);
      await expect(customers.getCustomer(tx, other, [local])).rejects.toMatchObject({
        reason: 'NOT_FOUND',
      });
      expect(await delivery.listDeliveryAddresses(tx, orgId, shared, [local])).toHaveLength(1);
      expect(await delivery.listDeliveryAddresses(tx, orgId, other, [local])).toEqual([]);
    });
  });

  it('scopes expiring lots by earn branch and manual adjustments to all-branch readers', async () => {
    await tenant(async (tx) => {
      const { expireAccountLoyaltyPoints } = await import('./loyalty-expiry');
      const { adjustLoyaltyPoints } = await import('./loyalty');
      const expiry = new Date(at.getTime() + 86400000);
      const account = await tx.loyaltyAccount.create({ data: { customerId: shared } });
      const program = await tx.loyaltyProgramVersion.create({
        data: { versionNumber: 1, effectiveFrom: at, earnRate: '1', redemptionValue: '1' },
      });
      for (const branchId of [local, remote]) {
        const order = await tx.restaurantOrder.findUniqueOrThrow({
          where: { id: 'shared_' + branchId },
        });
        const bill = await tx.restaurantBill.create({
          data: {
            orderId: order.id,
            branchId,
            businessDate: at,
            openerStaffProfileId: order.staffProfileId,
            deviceId: order.deviceId,
            subtotal: '12',
            taxTotal: '0',
            grandTotal: '12',
          },
        });
        await tx.loyaltyPointsEntry.create({
          data: {
            accountId: account.id,
            programVersionId: program.id,
            kind: 'EARN',
            points: branchId === local ? 5 : 7,
            occurredAt: at,
            expiresAt: expiry,
            billId: bill.id,
            idempotencyKey: 'earn_' + branchId,
          },
        });
      }
      const detail = await customers.getCustomer(tx, shared, [local]);
      expect(detail.loyaltySummary?.balance).toBe(5);
      const exported = await privacy.exportCustomerData(tx, shared, [local]);
      expect(exported.loyaltyLedger.map((entry) => entry.points)).toEqual([5]);

      expect(await expireAccountLoyaltyPoints(tx, account.id, expiry)).toEqual({
        entries: 2,
        points: 12,
      });
      const adjustment = await adjustLoyaltyPoints(tx, {
        accountId: account.id,
        actorId: actorId('administrator'),
        points: 3,
        reason: 'Account correction',
        idempotencyKey: 'correction_' + suffix,
        at: new Date(expiry.getTime() + 1000),
      });
      const manager = caller(tx, 'manager');
      const scopedDetail = await manager.detail({ customerId: shared });
      expect(scopedDetail.loyaltySummary?.balance).toBe(0);
      const scopedExport = await manager.export({ customerId: shared });
      expect(scopedExport.loyaltyLedger).toEqual([
        expect.objectContaining({ kind: 'EARN', points: 5 }),
        expect.objectContaining({
          kind: 'EXPIRY',
          points: -5,
          reversesEntryId: exported.loyaltyLedger[0]!.id,
        }),
      ]);

      for (const branchIds of [[local, remote], undefined]) {
        const full = await customers.getCustomer(tx, shared, branchIds);
        expect(full.loyaltySummary?.balance).toBe(3);
        const ledger = (await privacy.exportCustomerData(tx, shared, branchIds)).loyaltyLedger;
        expect(ledger).toHaveLength(5);
        expect(ledger.at(-1)).toMatchObject({ id: adjustment.id, kind: 'ADJUSTMENT', points: 3 });
      }
    });
  });

  it('attaches the customer to an open order in the permitted branch', async () => {
    const attached = await tenant((tx) =>
      customers.attachCustomerToOrder(tx, {
        orderId: 'attach_' + remote,
        customerId: other,
        branchIds: [remote],
      })
    );
    expect(attached).toMatchObject({ branchId: remote, customerId: other });
  });

  it('uses the same order refusal for missing and out-of-scope references', async () => {
    for (const orderId of ['open_' + remote, 'missing_' + suffix]) {
      const expected = { reason: 'NOT_FOUND', message: 'Order does not exist.' };
      await expect(
        tenant((tx) =>
          customers.attachCustomerToOrder(tx, { orderId, customerId: shared, branchIds: [local] })
        )
      ).rejects.toMatchObject(expected);
      await expect(
        tenant((tx) =>
          customers.appendCustomerInteraction(
            tx,
            {
              orderId,
              customerId: shared,
              branchId: local,
              type: 'VISIT',
              idempotencyKey: orderId,
            },
            [local]
          )
        )
      ).rejects.toMatchObject(expected);
    }
    const order = await tenant((tx) =>
      tx.restaurantOrder.findUniqueOrThrow({ where: { id: 'open_' + remote } })
    );
    expect(order.customerId).toBeNull();
  });

  it('attaches a guest registered at another branch to a local terminal order', async () => {
    await tenant(async (tx) => {
      const guest = await customers.createCustomer(tx, {
        displayName: 'Registration fixture',
        branchId: remote,
      });
      expect((await customers.getCustomer(tx, guest.id, [remote])).id).toBe(guest.id);
      await expect(customers.getCustomer(tx, guest.id, [local])).rejects.toMatchObject({
        reason: 'NOT_FOUND',
      });
      await expect(
        terminalCustomers.attachCustomerForBranch(tx, {
          customerId: guest.id,
          orderId: 'open_' + local,
          branchId: local,
        })
      ).resolves.toMatchObject({ customerId: guest.id, orderId: 'open_' + local, branchId: local });
    });
  });

  it('includes customers with no branch history for an all-branch administrator', async () => {
    await tenant(async (tx) => {
      const api = caller(tx, 'administrator');
      expect((await api.list({})).customers.map((row) => row.id)).toContain(noHistory);
      expect((await api.detail({ customerId: noHistory })).id).toBe(noHistory);
      const exported = await api.export({ customerId: noHistory });
      expect(exported.profile.id).toBe(noHistory);
      expect(exported).not.toHaveProperty('scopeNotice');
    });
  });

  it('gives a tenant owner without a staff profile access to the directory, detail and export', async () => {
    await tenant(async (tx) => {
      expect(await tx.restaurantStaffProfile.count({ where: { userId: actorId('owner') } })).toBe(
        0
      );
      const api = caller(tx, 'owner');
      expect((await api.list({})).customers.map((row) => row.id)).toContain(noHistory);
      expect((await api.detail({ customerId: noHistory })).id).toBe(noHistory);
      expect((await api.export({ customerId: noHistory })).profile.id).toBe(noHistory);
    });
  });

  it('marks the privacy export as partial for a branch-limited manager', async () => {
    await tenant(async (tx) => {
      const api = caller(tx, 'manager');
      const listed = (await api.list({})).customers.map((row) => row.id);
      expect(listed).toContain(shared);
      expect(listed).not.toContain(other);
      expect(listed).not.toContain(noHistory);
      await expect(api.detail({ customerId: noHistory })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      const exported = await api.export({ customerId: shared });
      expect(exported.orders.map((row) => row.branchId)).toEqual([local]);
      expect(exported.interactions.map((row) => row.branchId)).toEqual([local]);
      expect(exported).toHaveProperty('scopeNotice', 'This export omits data from other branches.');
    });
  });

  it('clears saved and soft-deleted addresses, including on an anonymization retry', async () => {
    await tenant(async (tx) => {
      const address = await tx.restaurantCustomerAddress.findFirstOrThrow({
        where: { customerId: shared },
      });
      const target = await customers.createCustomer(tx, { branchId: local });
      const { id: sourceId, ...source } = address;
      const copy = { ...source, customerId: target.id };
      const { id } = await tx.restaurantCustomerAddress.create({ data: copy });
      expect(id).not.toBe(sourceId);
      await tx.restaurantCustomerAddress.create({ data: { ...copy, deletedAt: at } });
      await privacy.anonymizeCustomer(tx, { customerId: target.id, at });
      expect(await tx.restaurantCustomerAddress.count({ where: { customerId: target.id } })).toBe(
        0
      );
      expect(await tx.restaurantCustomerAddress.count({ where: { customerId: other } })).toBe(1);
      // Model an already-anonymized profile with a retained address from the old behavior.
      await tx.restaurantCustomerAddress.create({ data: { ...copy, id } });
      expect((await privacy.exportCustomerData(tx, target.id, [local])).addresses).toEqual([]);
      expect(await delivery.listDeliveryAddresses(tx, orgId, target.id, [local])).toEqual([]);
      expect(await privacy.anonymizeCustomer(tx, { customerId: target.id })).toEqual({
        customerId: target.id,
        anonymizedAt: at,
      });
      expect(await tx.restaurantCustomerAddress.count({ where: { customerId: target.id } })).toBe(
        0
      );
    });
  });
});
