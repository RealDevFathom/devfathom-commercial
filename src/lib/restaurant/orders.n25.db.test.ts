import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTenantDb, withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { Prisma } from '@/generated/prisma/client';
import type { TRPCContext } from '@/server/trpc';
import { restaurantOrdersRouter } from '@/server/routers/restaurant-orders';
import { cancelOrder, lockRestaurantOrder, openOrder, removeItem, sendOrder } from './orders';

vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
});

vi.mock('server-only', () => ({}));
vi.mock('@/lib/restaurant/session-staff', () => ({
  requireSessionStaffProfileId: async () => staffProfileId,
}));
vi.mock('@/server/restaurant-branch-scope', () => ({
  requireRestaurantBranchScope: async () => undefined,
}));
vi.mock('@/lib/abac', async (original) => ({
  ...(await original<typeof import('@/lib/abac')>()),
  can: async () => true,
}));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  isAuditExcludedPath: () => true,
}));

const organizationId = 'org_n25_' + randomUUID();
const branchId = randomUUID();
const deviceId = randomUUID();
const staffProfileId = randomUUID();
const productId = randomUUID();
const businessDate = new Date('2026-12-01T00:00:00Z');
const actor = () => ({ deviceId, staffProfileId, idempotencyKey: randomUUID() });
const db = createTenantDb(organizationId);
let orderNumber = 100;

function backOffice() {
  const audit = { detail: {} };
  const caller = restaurantOrdersRouter.createCaller({
    db,
    audit,
    entitlements: { organizationId, enabledModules: ['restaurant-pos'] },
    session: { user: { id: staffProfileId, status: 'ACTIVE', role: 'EMPLOYEE' } },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
  } as unknown as TRPCContext);
  return { caller, audit };
}

async function orderWithItem(status: 'OPEN' | 'READY' | 'SERVED' = 'OPEN') {
  return withTenantDb(organizationId, async (tx) => {
    const order = await tx.restaurantOrder.create({
      data: {
        branchId,
        orderNumber: ++orderNumber,
        businessDate,
        status,
        channel: 'DINE_IN',
        staffProfileId,
        deviceId,
      },
    });
    const item = await tx.restaurantOrderItem.create({
      data: {
        orderId: order.id,
        name: 'Fixture soup',
        productId,
        unitPrice: '8.00',
        seatNumber: 3,
        status: status === 'SERVED' ? 'SERVED' : status === 'READY' ? 'PREPARED' : 'HELD',
      },
    });
    return { orderId: order.id, itemId: item.id };
  });
}

function bill(orderId: string, status: 'OPEN' | 'VOID' | 'SETTLED', taxTotal = '0') {
  return db.restaurantBill.create({
    data: {
      orderId,
      branchId,
      businessDate,
      status,
      subtotal: '8.00',
      grandTotal: new Prisma.Decimal('8.00').plus(taxTotal),
      taxTotal,
      openerStaffProfileId: staffProfileId,
      deviceId,
    },
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('N25 restaurant order invariants', () => {
  beforeAll(async () => {
    await withPlatformDb((tx) =>
      tx.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'N25 Kitchen',
          displayName: 'N25 Kitchen',
        },
      })
    );
    await withTenantDb(organizationId, async (tx) => {
      await tx.restaurantBranch.create({ data: { id: branchId, name: 'Test branch' } });
      await tx.restaurantStaffProfile.create({
        data: { id: staffProfileId, primaryBranchId: branchId, displayName: 'Fixture server' },
      });
      await tx.restaurantRegisteredDevice.create({
        data: { id: deviceId, branchId, name: 'Fixture till', deviceSecretHash: randomUUID() },
      });
      await tx.restaurantProduct.create({ data: { id: productId, name: 'Fixture soup' } });
    });
  });

  it('sums tax on live bills and excludes void bills', async () => {
    const { orderId } = await orderWithItem();
    await bill(orderId, 'OPEN', '1.30');
    await bill(orderId, 'SETTLED', '0.45');
    await bill(orderId, 'VOID', '6.50');
    expect((await backOffice().caller.getOrder({ orderId })).totals.tax).toBe('1.75');
  });

  it('preserves the seat on a quantity change and accepts an explicit clear', async () => {
    const ids = await orderWithItem();
    const { caller } = backOffice();
    await caller.adjustItem({ ...ids, quantity: 2, actor: actor() });
    const item = () => db.restaurantOrderItem.findUniqueOrThrow({ where: { id: ids.itemId } });
    expect(await item()).toMatchObject({ quantity: 2, seatNumber: 3 });
    await caller.adjustItem({ ...ids, seatNumber: null, actor: actor() });
    expect((await item()).seatNumber).toBeNull();
  });

  it('audits payment pending when a served order still owes payment', async () => {
    const { orderId } = await orderWithItem('SERVED');
    const { caller, audit } = backOffice();
    await caller.close({ orderId, actor: actor() });
    expect(await db.restaurantOrder.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
      status: 'PAYMENT_PENDING',
      closedAt: null,
    });
    expect(audit.detail).toMatchObject({
      description: expect.stringMatching(/payment pending|awaiting payment/i),
    });
  });

  it.each(['settled bill', 'tender'] as const)('retains an order with a %s', async (kind) => {
    const { orderId } = await orderWithItem();
    const receipt = await bill(orderId, kind === 'tender' ? 'OPEN' : 'SETTLED');
    if (kind === 'tender')
      await db.restaurantTender.create({
        data: {
          billId: receipt.id,
          type: 'CASH',
          amount: '1',
          businessDate,
          staffProfileId,
          deviceId,
        },
      });
    await expect(
      cancelOrder(db, { orderId, reason: 'Guest request', actor: actor() })
    ).rejects.toMatchObject({ reason: 'NOT_CLOSABLE' });
    expect((await db.restaurantOrder.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'OPEN'
    );
  });

  it('voids an unpaid open bill with the cancelled order', async () => {
    const { orderId } = await orderWithItem();
    const receipt = await bill(orderId, 'OPEN');
    await cancelOrder(db, { orderId, reason: 'Guest request', actor: actor() });
    expect(await db.restaurantBill.findUniqueOrThrow({ where: { id: receipt.id } })).toMatchObject({
      status: 'VOID',
      voidReason: 'Guest request',
    });
  });

  it('requires a recorded disposition for prepared food', async () => {
    const { orderId } = await orderWithItem('READY');
    const approver = await db.restaurantStaffProfile.create({
      data: { displayName: 'Fixture supervisor', primaryBranchId: branchId },
    });
    await expect(
      cancelOrder(db, {
        orderId,
        reason: 'Kitchen error',
        approvingStaffProfileId: approver.id,
        actor: actor(),
      })
    ).rejects.toMatchObject({ reason: 'DISPOSITION_REQUIRED' });
  });

  it.each(['sectionId', 'serverStaffProfileId'] as const)(
    'checks the supplied %s before opening',
    async (field) => {
      await expect(
        openOrder(db, {
          branchId,
          organizationId,
          channel: 'DINE_IN',
          entitlementLimits: { 'pos.orders.monthly': 1000 },
          [field]: randomUUID(),
          actor: actor(),
        })
      ).rejects.toMatchObject({ reason: 'INVALID' });
    }
  );

  it('accepts an active local section and server, and rejects inactive or other-branch assignments', async () => {
    const visit = (sectionId: string, serverStaffProfileId: string) =>
      openOrder(db, {
        branchId,
        organizationId,
        channel: 'DINE_IN',
        sectionId,
        serverStaffProfileId,
        entitlementLimits: { 'pos.orders.monthly': 1000 },
        actor: actor(),
      });
    const localSection = await db.restaurantServerSection.create({
      data: { branchId, name: 'Window seats' },
    });
    const opened = await visit(localSection.id, staffProfileId);
    expect(
      await db.restaurantOrder.findUniqueOrThrow({ where: { id: opened.orderId } })
    ).toMatchObject({ sectionId: localSection.id, serverStaffProfileId: staffProfileId });

    const other = await db.restaurantBranch.create({ data: { name: 'Annex' } });
    const otherSection = await db.restaurantServerSection.create({
      data: { branchId: other.id, name: 'Patio' },
    });
    const otherServer = await db.restaurantStaffProfile.create({
      data: { primaryBranchId: other.id, displayName: 'Annex server' },
    });
    await expect(visit(otherSection.id, staffProfileId)).rejects.toMatchObject({
      reason: 'INVALID',
    });
    await expect(visit(localSection.id, otherServer.id)).rejects.toMatchObject({
      reason: 'INVALID',
    });

    await db.restaurantStaffProfile.update({
      where: { id: otherServer.id },
      data: { primaryBranchId: branchId, status: 'SUSPENDED' },
    });
    await expect(visit(localSection.id, otherServer.id)).rejects.toMatchObject({
      reason: 'INVALID',
    });
    await db.restaurantServerSection.update({
      where: { id: localSection.id },
      data: { active: false },
    });
    await expect(visit(localSection.id, staffProfileId)).rejects.toMatchObject({
      reason: 'INVALID',
    });
  });

  it('refuses to replay a legacy key without a bound payload', async () => {
    const { orderId } = await orderWithItem();
    const commandActor = actor();
    await db.restaurantOrderIdempotencyKey.create({
      data: {
        deviceId,
        key: commandActor.idempotencyKey,
        commandType: 'order.send',
        resultRef: orderId,
      },
    });
    await expect(sendOrder(db, { orderId, actor: commandActor })).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
  });

  it.each(['remove', 'send'] as const)(
    'serializes %s before evaluating current kitchen state',
    async (command) => {
      const ids = await orderWithItem('SERVED');
      await withTenantDb(organizationId, async (holder) => {
        await lockRestaurantOrder(holder, ids.orderId);
        const contender = withTenantDb(organizationId, async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '150ms'`;
          return command === 'remove'
            ? removeItem(tx, { ...ids, actor: actor() })
            : sendOrder(tx, { orderId: ids.orderId, actor: actor() });
        });
        await expect(contender).rejects.toThrow(/lock timeout/i);
      });
    }
  );
});
