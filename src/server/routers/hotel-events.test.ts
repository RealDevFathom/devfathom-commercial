import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hotelEventsRouter } from './hotel-events';
import { eventQuoteInput, eventWindow, hotelEventSummary, priceEvent } from '../hotel-events';

const h = vi.hoisted(() => ({
  scope: vi.fn(),
  post: vi.fn(),
  insert: vi.fn(),
  availability: vi.fn(),
  space: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context<Record<string, unknown>>().create();
  return { router: t.router, capabilityProcedure: () => t.procedure };
});
vi.mock('@/lib/finance/journal', () => ({ postJournalEntry: h.post }));
vi.mock('@/lib/hotel/audit', () => ({ recordHotelAudit: vi.fn() }));
vi.mock('./hotel-function-spaces', () => ({ functionSpacesEnabled: () => true }));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/lib/hotel/function-spaces', () => ({
  getFunctionSpace: h.space,
  spaceAvailability: h.availability,
  insertSpaceBooking: h.insert,
}));
vi.mock('../hotel-property-scope', async (original) => ({
  ...(await original<typeof import('../hotel-property-scope')>()),
  requireHotelPropertyScope: h.scope,
}));

const where = { organizationId: 'org', branchId: 'venue' };
const tax = {
  priceMode: 'EXCLUSIVE',
  province: 'ICT',
  productClass: 'HOTEL',
  roomServicesTaxBps: 500,
  levies: [],
  eventServicesTaxBps: 1000,
};
const p = {
  ...where,
  currency: 'PKR',
  auditTime: '02:00',
  businessDate: new Date('2025-11-10'),
  timezone: 'Asia/Karachi',
  taxConfiguration: tax,
};
const space = {
  id: 'hall',
  name: 'Ballroom',
  active: true,
  pricing: { hourlyMinor: 100000, minimumSpendMinor: 180000 },
  layouts: [{ layout: 'Theatre', capacity: 100 }],
};
const request = eventQuoteInput.parse({
  branchId: 'venue',
  spaceId: 'hall',
  date: '2025-11-10',
  start: '10:30',
  end: '12:00',
  layout: 'Theatre',
  attendance: 90,
  tariff: 'hourlyMinor',
  extras: [{ id: 'lunch', quantity: 90 }],
});
const lunch = { id: 'lunch', name: 'Buffet', priceMinor: 1000 };
const current = { branchId: 'venue', id: 'event', version: 1 };
const booking = {
  ...where,
  id: 'event',
  eventDate: new Date(request.date),
  status: 'CONFIRMED',
  version: 1,
  spaceId: 'hall',
  bookingId: 'claim',
  currency: 'PKR',
  endsAt: new Date('2025-11-10T07:00Z'),
  totalMinor: 319000,
  netMinor: 290000,
  taxMinor: 29000,
};
const receipt = {
  id: 'receipt',
  amountMinor: 100000,
  tender: 'CASH',
  refundsPaymentId: null,
  createdAt: new Date(),
};
const settlement = {
  ...current,
  amountMinor: 100000,
  idempotencyKey: 'cc174255-44df-4632-beb0-31f18ceb6d74',
};
const db = {
  $queryRaw: vi.fn(),
  hotelProperty: { findFirst: vi.fn() },
  hotelExtra: { findMany: vi.fn() },
  hotelOperationIdempotencyKey: { findFirst: vi.fn(), create: vi.fn() },
  hotelEvent: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), aggregate: vi.fn() },
  hotelEventPayment: { create: vi.fn(), findMany: vi.fn() },
  hotelSpaceBooking: { deleteMany: vi.fn() },
};
const caller = hotelEventsRouter.createCaller({
  db: { ...db, $transaction: async (run: (tx: typeof db) => unknown) => run(db) },
  session: { user: { id: 'member' } },
  entitlements: { organizationId: 'org' },
} as never);

beforeEach(() => {
  vi.resetAllMocks();
  db.hotelProperty.findFirst.mockResolvedValue(p);
  h.availability.mockResolvedValue({ available: true });
  h.space.mockResolvedValue(space);
  h.insert.mockResolvedValue({ id: 'claim' });
  db.hotelExtra.findMany.mockResolvedValue([lunch]);
  db.hotelEvent.findFirst.mockResolvedValue({ ...booking, payments: [receipt] });
  db.hotelEvent.create.mockResolvedValue(booking);
  db.hotelEvent.update.mockResolvedValue({
    ...booking,
    status: 'COMPLETED',
    updatedAt: new Date(),
  });
  db.hotelEventPayment.create.mockResolvedValue(receipt);
  db.hotelSpaceBooking.deleteMany.mockResolvedValue({ count: 1 });
});

describe('Venue sales and settlements', () => {
  it('charges whole started hours, configured services tax and extras at catalog prices', () => {
    const quote = priceEvent(request, space, 5400000, [lunch], tax);
    expect(quote).toMatchObject({
      quantity: 2,
      baseMinor: 200000,
      extrasMinor: 90000,
      netMinor: 290000,
      taxMinor: 29000,
      totalMinor: 319000,
    });
    expect(priceEvent({ ...request, extras: [] }, space, 1800000, [], tax)).toMatchObject({
      minimumAdjustmentMinor: 80000,
      totalMinor: 198000,
    });
    expect(() =>
      priceEvent(request, space, 5400000, [lunch], { ...tax, eventServicesTaxBps: null })
    ).toThrow(/tax rate/);
    expect(() => eventQuoteInput.parse({ ...request, totalMinor: 1 })).toThrow();
  });
  it('uses the property clock, rejects mismatched dates and enforces capacity', () => {
    expect(eventWindow(request, p).startsAt.toISOString()).toBe('2025-11-10T05:30:00.000Z');
    expect(() => eventWindow({ ...request, date: '2025-11-09' }, p)).toThrow(/business date/);
    expect(() => eventWindow({ ...request, end: '08:00' }, p)).toThrow(/End time/);
    expect(() => priceEvent({ ...request, attendance: 101 }, space, 3600000, [lunch], tax)).toThrow(
      /capacity/
    );
  });
  it('rechecks buffered conflicts and price drift inside the property lock', async () => {
    const { quoteKey } = await caller.quote(request);
    const input = { request, quoteKey, title: 'Community meetup', organizer: 'Organizer' };
    h.availability.mockResolvedValueOnce({ available: false });
    await expect(caller.book(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    db.hotelExtra.findMany.mockResolvedValueOnce([{ ...lunch, priceMinor: 2000 }]);
    await expect(caller.book(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.insert).not.toHaveBeenCalled();
    await caller.book(input);
    expect(h.insert).toHaveBeenCalledWith(
      db,
      'org',
      'venue',
      'member',
      expect.objectContaining({ kind: 'FUNCTION', spaceId: 'hall' })
    );
    expect(db.hotelEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ...where, totalMinor: 319000, bookingId: 'claim' }),
    });
  });
  it('checks payment scope and records an advance as a liability, without premature revenue', async () => {
    await caller.collect({ ...settlement, tender: 'CASH' });
    expect(h.scope).toHaveBeenCalledWith(expect.anything(), 'venue', 'hotel:banquets');
    expect(h.scope).toHaveBeenCalledWith(expect.anything(), 'venue', 'hotel:payments');
    expect(h.post).toHaveBeenCalledWith(
      db,
      { ...where, actorId: 'member' },
      expect.objectContaining({
        sourceKind: 'HOTEL_EVENT',
        lines: [
          { accountCode: 'CASH', amountMinor: 100000, branchId: 'venue', side: 'DEBIT' },
          {
            accountCode: 'CUSTOMER_PREPAID',
            amountMinor: 100000,
            branchId: 'venue',
            side: 'CREDIT',
          },
        ],
      })
    );
    const saved = db.hotelOperationIdempotencyKey.create.mock.calls[0][0].data;
    db.hotelOperationIdempotencyKey.findFirst.mockResolvedValue(saved);
    await caller.collect({ ...settlement, tender: 'CASH' });
    expect(h.post).toHaveBeenCalledTimes(1);
    await expect(
      caller.collect({ ...settlement, tender: 'CASH', amountMinor: 1 })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('rejects overcollection, overrefund and cancellation with unapplied money', async () => {
    await expect(
      caller.collect({ ...settlement, tender: 'CASH', amountMinor: 220000 })
    ).rejects.toThrow(/balance/);
    await expect(
      caller.refund({
        ...settlement,
        refundsPaymentId: 'receipt',
        amountMinor: 100001,
        reason: 'Rescheduled',
      })
    ).rejects.toThrow(/remaining payment/);
    await expect(caller.cancel({ ...current, reason: 'Rescheduled' })).rejects.toThrow(/Refund/);
    expect(h.post).not.toHaveBeenCalled();
    expect(db.hotelSpaceBooking.deleteMany).not.toHaveBeenCalled();
    db.hotelEvent.findFirst.mockResolvedValueOnce({ ...booking, payments: [] });
    await caller.cancel({ ...current, reason: 'Rescheduled' });
    expect(db.hotelSpaceBooking.deleteMany).toHaveBeenCalledWith({
      where: { ...where, id: 'claim', spaceId: 'hall', kind: 'FUNCTION' },
    });
  });
  it('recognizes revenue only on completion and includes advances in business-day reports', async () => {
    await expect(caller.complete(current)).rejects.toThrow(/balance/);
    db.hotelEvent.findFirst.mockResolvedValueOnce({
      ...booking,
      payments: [{ ...receipt, amountMinor: 319000 }],
    });
    await caller.complete(current);
    expect(h.post.mock.calls[0][2].lines).toEqual([
      { accountCode: 'CUSTOMER_PREPAID', branchId: 'venue', amountMinor: 319000, side: 'DEBIT' },
      { accountCode: 'SALES_REVENUE', branchId: 'venue', amountMinor: 290000, side: 'CREDIT' },
      { accountCode: 'HOTEL_TAX_PAYABLE', branchId: 'venue', amountMinor: 29000, side: 'CREDIT' },
    ]);
    db.hotelEvent.aggregate.mockResolvedValue({
      _count: 1,
      _sum: { attendance: 90, taxMinor: 29000, netMinor: 290000 },
    });
    db.hotelEventPayment.findMany
      .mockResolvedValueOnce([receipt, { ...receipt, refundsPaymentId: 'prior', amountMinor: 800 }])
      .mockResolvedValueOnce([receipt]);
    await expect(hotelEventSummary(db as never, where, request.date)).resolves.toMatchObject({
      eventCount: 1,
      attendance: 90,
      taxMinor: '29000',
      netMinor: '290000',
      cashMinor: '99200',
      refundsMinor: '800',
      guestCreditMinor: '100000',
    });
  });
});
