import { Prisma } from '@/generated/prisma/client';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isDemoTenant: vi.fn(),
  openOrder: vi.fn(),
  closeOrder: vi.fn(),
  transitionDeliveryFulfillment: vi.fn(),
  applyTender: vi.fn(),
  refundTender: vi.fn(),
}));
vi.mock('@/lib/demo/isolation', () => ({ isDemoTenant: mocks.isDemoTenant }));
vi.mock('@/lib/restaurant/bills', () => ({ cutBills: () => ({ billIds: ['bill'] }) }));
vi.mock('@/lib/restaurant/checkout-routes', () => ({
  getOrderSettlementForBranch: () => ({ bills: [{ id: 'bill', grandTotal: '100' }] }),
}));
vi.mock('@/lib/restaurant/daily-close', () => ({ cutClose: () => ({ dailyCloseId: 'close' }) }));
vi.mock('@/lib/restaurant/delivery', () => ({
  createDeliveryZone: () => ({ id: 'zone' }),
  createDeliveryAddress: () => ({ id: 'address' }),
  createDeliveryFulfillment: () => ({ id: 'fulfillment' }),
  transitionDeliveryFulfillment: mocks.transitionDeliveryFulfillment,
}));
vi.mock('@/lib/restaurant/devices', () => ({ enrollDevice: () => ({ device: { id: 'device' } }) }));
vi.mock('@/lib/restaurant/drawer-sessions', () => ({
  openDrawerSession: () => ({ drawerSessionId: 'drawer' }),
  closeDrawerSession: (_db: unknown, { countedCash }: { countedCash: Prisma.Decimal }) => ({
    expectedCash: countedCash,
  }),
}));
vi.mock('@/lib/restaurant/orders', () => ({
  openOrder: mocks.openOrder,
  closeOrder: mocks.closeOrder,
  addItem: () => ({ itemId: 'item' }),
  sendOrder: () => ({ tickets: [] }),
  advanceItem: vi.fn(),
}));
vi.mock('@/lib/restaurant/refunds', () => ({ refundTender: mocks.refundTender }));
vi.mock('@/lib/restaurant/tax-publication', () => ({
  initializeDemoTaxProfile: () => ({ kind: 'created', profile: { id: 'tax' } }),
}));
vi.mock('@/lib/restaurant/tenders', () => ({ applyTender: mocks.applyTender }));
vi.mock('@/server/routers/restaurant-menus', () => ({ buildEffectiveMenu: vi.fn() }));

import { safeDemoCardAmount, seedDemoRestaurantHistory } from './seed-history';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import type { DemoRestaurantSeed } from './seed-data';
import type { DemoRestaurantCatalogIds } from './seed-catalog';
import type { DemoRestaurantOperationsIds } from './seed-operations';

describe('history tax fixture tenant guard', () => {
  it.each([
    ['wrong seat', 'org_demo_restaurant_seat_2', true, true],
    ['production organization', 'org_demo_restaurant_seat_1', false, true],
    ['RLS scope does not resolve a demo tenant', 'org_demo_restaurant_seat_1', true, false],
  ])('rejects %s before publishing history', async (_label, id, isDemo, tenantIsDemo) => {
    const findMany = vi.fn();
    const db = { restaurantBranchMenuPublication: { findMany } } as unknown as ScopedDb;
    mocks.isDemoTenant.mockResolvedValue(tenantIsDemo);
    await expect(
      seedDemoRestaurantHistory(
        db,
        { identity: { organizationId: 'org_demo_restaurant_seat_1' } } as DemoRestaurantSeed,
        {} as DemoRestaurantCatalogIds,
        { db, organization: { id, isDemo } } as TRPCContext,
        {
          managerStaffProfileId: 'manager',
          approverStaffProfileId: 'approver',
        } as DemoRestaurantOperationsIds
      )
    ).rejects.toThrow(
      'History fixture tax profiles may only be published for the active demo tenant.'
    );
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('safeDemoCardAmount', () => {
  it('keeps safe card amounts and moves MOCK decline cents to cash', () => {
    expect(safeDemoCardAmount(new Prisma.Decimal('1250.00'))?.toString()).toBe('1250');
    expect(safeDemoCardAmount(new Prisma.Decimal('1250.12'))?.toString()).toBe('1250.12');

    for (const cents of ['13', '51', '54']) {
      expect(safeDemoCardAmount(new Prisma.Decimal(`1250.${cents}`))?.toString()).toBe('1250');
      expect(safeDemoCardAmount(new Prisma.Decimal(`0.${cents}`))).toBeNull();
    }
  });
});

describe('historical demo order settlement', () => {
  function history(channel: 'DINE_IN' | 'TAKEAWAY' | 'DELIVERY', status: string) {
    vi.clearAllMocks();
    const organization = { id: 'org_demo_restaurant_seat_1', isDemo: true };
    const findUniqueOrThrow = vi.fn().mockResolvedValue({ status });
    const db = {
      restaurantBranchMenuPublication: {
        findMany: () => [{ id: 'menu', branchId: 'secondary', status: 'PUBLISHED' }],
      },
      restaurantOrder: { findUniqueOrThrow },
    } as unknown as ScopedDb;
    const date = '2026-09-01';
    const at = date + 'T12:00:00Z';
    const day = { branchId: 'branch', businessDate: date };
    const lines = [{ id: 'line', variantId: 'variant', quantity: 1, modifiers: [] }];
    const seed = {
      identity: { organizationId: organization.id, seatNumber: 1 },
      historicalBusinessDates: [date],
      generatedAt: at,
      branches: [{ id: 'branch' }],
      workforce: {
        staff: [
          { id: 'first', branchId: 'other', role: 'BRANCH_MANAGER' },
          { id: 'second', branchId: 'branch', role: 'BRANCH_MANAGER' },
        ],
      },
      loyalty: { customers: [{ id: 'customer' }] },
      sales: {
        historicalOrders: [{ ...day, id: 'order', channel, placedAt: at, completedAt: at, lines }],
        dailyCloses: [{ ...day, id: 'close', closedAt: at, corrections: [] }],
        bills: [{ id: 'bill', orderId: 'order' }],
        settlements: [{ id: 'payment', orderId: 'order', method: 'CARD' }],
        refunds: [
          {
            id: 'refund',
            orderId: 'order',
            settlementId: 'payment',
            refundedAt: at,
            reason: 'Adjustment',
          },
        ],
        liveOrders: [
          {
            ...day,
            id: 'live',
            channel: 'DINE_IN',
            openedAt: at,
            status: 'PAYMENT_PENDING',
            lines,
            bill: { id: 'live-bill' },
          },
        ],
      },
    } as unknown as DemoRestaurantSeed;
    mocks.isDemoTenant.mockResolvedValue(true);
    mocks.openOrder
      .mockResolvedValueOnce({ orderId: 'historical' })
      .mockResolvedValue({ orderId: 'live' });
    mocks.applyTender.mockResolvedValue({
      tenderId: 'settled-tender',
      type: 'CARD',
      amount: new Prisma.Decimal(100),
      remainingDue: new Prisma.Decimal(0),
    });
    mocks.refundTender.mockResolvedValue({ refundId: 'adjustment' });
    const result = seedDemoRestaurantHistory(
      db,
      seed,
      {
        branch: { branch: 'secondary' },
        station: { 'branch:HOT_KITCHEN': 'hot' },
        menuItem: { variant: 'item' },
        floor: {},
        table: {},
        product: {},
        variant: {},
        modifierGroup: {},
        modifierOption: {},
        unit: {},
        ingredient: {},
        recipe: {},
        stockLocation: {},
        stockItem: {},
      },
      { db, organization, entitlements: { limits: {} } } as TRPCContext,
      {
        staff: { first: 'operator', second: 'branch-manager' },
        customer: { customer: 'guest' },
        promotion: {},
        managerStaffProfileId: 'operator',
        approverStaffProfileId: 'approver',
      }
    );
    return { result, db, findUniqueOrThrow };
  }

  it.each(['DINE_IN', 'TAKEAWAY', 'DELIVERY'] as const)(
    'closes the %s order exactly once before refunding',
    async (channel) => {
      const { result, db, findUniqueOrThrow } = history(channel, 'CLOSED');
      await expect(result).resolves.toMatchObject({ refund: { refund: 'adjustment' } });
      for (const [, input] of mocks.openOrder.mock.calls) {
        expect(input).toMatchObject({
          branchId: 'secondary',
          serverStaffProfileId: 'branch-manager',
          actor: { staffProfileId: 'operator' },
        });
      }
      expect(mocks.closeOrder.mock.calls.map(([, input]) => input.orderId)).toEqual([
        'historical',
        'live',
      ]);
      expect(mocks.closeOrder.mock.calls[0]![1].actor.staffProfileId).toBe('operator');
      expect(mocks.applyTender).toHaveBeenCalledExactlyOnceWith(
        db,
        expect.objectContaining({
          branchId: 'secondary',
          actor: expect.objectContaining({ staffProfileId: 'operator' }),
        })
      );
      if (channel === 'DELIVERY') {
        expect(
          mocks.transitionDeliveryFulfillment.mock.calls.map(([, input]) => input.status)
        ).toEqual(['DISPATCHED', 'DELIVERED']);
        expect(mocks.applyTender).toHaveBeenCalledBefore(mocks.transitionDeliveryFulfillment);
        expect(mocks.transitionDeliveryFulfillment.mock.invocationCallOrder[1]).toBeLessThan(
          mocks.closeOrder.mock.invocationCallOrder[0]!
        );
      } else {
        expect(mocks.transitionDeliveryFulfillment).not.toHaveBeenCalled();
        expect(mocks.closeOrder).toHaveBeenCalledBefore(mocks.applyTender);
      }
      expect(findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'historical' },
        select: { status: true },
      });
      expect(mocks.closeOrder).toHaveBeenCalledBefore(findUniqueOrThrow);
      expect(mocks.applyTender).toHaveBeenCalledBefore(findUniqueOrThrow);
      expect(findUniqueOrThrow).toHaveBeenCalledBefore(mocks.refundTender);
      expect(mocks.refundTender).toHaveBeenCalledExactlyOnceWith(
        db,
        expect.objectContaining({
          originalTenderId: 'settled-tender',
          amount: new Prisma.Decimal(25),
          branchId: 'secondary',
          actor: expect.objectContaining({ staffProfileId: 'operator' }),
          approvingStaffProfileId: 'approver',
        })
      );
    }
  );

  it('refuses refunds if the final tender did not close the order', async () => {
    await expect(history('DINE_IN', 'PAYMENT_PENDING').result).rejects.toThrow(
      'did not close after settlement'
    );
    expect(mocks.refundTender).not.toHaveBeenCalled();
  });
});
