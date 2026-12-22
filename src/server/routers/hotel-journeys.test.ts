import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { hotelJourneysRouter, hotelMarketingRouter } from './hotel-journeys';

const mocks = vi.hoisted(() => ({ scope: vi.fn(), journal: vi.fn(), audit: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('../trpc', async () => {
  const { initTRPC } = await import('@trpc/server');
  const t = initTRPC.context().create();
  return { router: t.router, capabilityProcedure: () => t.procedure };
});
vi.mock('../hotel-property-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hotel-property-scope')>()),
  requireHotelPropertyScope: mocks.scope,
}));
vi.mock('@/lib/hotel/audit', () => ({ recordHotelAudit: mocks.audit }));
vi.mock('../hotel-accounting', () => ({
  businessDate: () => '2026-11-03',
  journalCharge: mocks.journal,
  iso: (d: Date) => d.toISOString().slice(0, 10),
}));

const branchId = 'property',
  organizationId = 'workspace';
const ref = { branchId, reservationId: 'stay' };
const offer = {
  id: 'offer',
  name: 'Breakfast',
  currency: 'PKR',
  netMinor: 500,
  taxMinor: 50,
  extraId: 'extra',
  extra: { active: true, upsellable: true, recurring: 'NONE' },
  decidedAt: null,
  expiresAt: new Date('2099-01-01'),
};
const guest = { id: 'guest', consentEvents: [] };
const stay = {
  id: 'stay',
  status: 'CONFIRMED',
  arrivalDate: new Date('2026-11-03'),
  primaryGuest: guest,
  offers: [offer],
};
const db = {
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
  hotelProperty: { findFirst: vi.fn() },
  hotelReservation: { findFirst: vi.fn() },
  hotelGuestConsent: { create: vi.fn() },
  hotelGuestOffer: { updateMany: vi.fn() },
  hotelFolio: { findFirst: vi.fn() },
  hotelFolioEntry: { create: vi.fn() },
  hotelJourneyTemplate: { findFirst: vi.fn() },
};
const context = (enabledModules = ['hotel-core', 'hotel-upsell', 'hotel-folio']) => ({
  db,
  session: { user: { id: 'owner', organizationId } },
  entitlements: { organizationId, enabledModules },
});
const caller = (modules?: string[]) => hotelJourneysRouter.createCaller(context(modules) as never);
beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation((run: (tx: typeof db) => Promise<unknown>) => run(db));
  db.hotelProperty.findFirst.mockResolvedValue({ organizationId, branchId });
  db.hotelReservation.findFirst.mockResolvedValue(stay);
  db.hotelGuestConsent.create.mockResolvedValue({ id: 'consent' });
  db.hotelGuestOffer.updateMany.mockResolvedValue({ count: 1 });
  db.hotelFolio.findFirst.mockResolvedValue({ id: 'folio' });
  db.hotelFolioEntry.create.mockResolvedValue({ id: 'charge' });
  mocks.scope.mockResolvedValue({ branchId, organizationId });
});

describe('Property-scoped journey writes', () => {
  const input = {
    ...ref,
    channel: 'EMAIL' as const,
    purpose: 'SERVICE' as const,
    language: 'UR' as const,
    granted: true,
    expectedVersion: 0,
    evidence: 'Signed form',
  };
  it('appends only after the property lock and refuses stale or cross-branch consent writes', async () => {
    await caller().consent(input);
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.scope.mock.invocationCallOrder[0]
    );
    expect(db.hotelGuestConsent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId,
        branchId,
        guestId: 'guest',
        version: 1,
        granted: true,
        createdById: 'owner',
      }),
    });
    db.hotelReservation.findFirst.mockResolvedValue({
      ...stay,
      primaryGuest: { ...guest, consentEvents: [{ ...input, version: 1 }] },
    });
    await expect(caller().consent(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    mocks.scope.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
    await expect(caller().consent({ ...input, branchId: 'elsewhere' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(db.hotelGuestConsent.create).toHaveBeenCalledTimes(1);
  });
  it('requires a second folio grant, posts only the server quote and replays an accepted offer without a second charge', async () => {
    const command = { ...ref, offerId: 'offer', accept: true };
    mocks.scope
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN' }));
    await expect(caller().decide(command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.hotelFolioEntry.create).not.toHaveBeenCalled();
    await caller().decide(command);
    expect(db.hotelFolioEntry.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId,
        branchId,
        netMinor: 500,
        taxMinor: 50,
        grossMinor: 550,
        sourceKey: 'offer:offer',
      }),
    });
    expect(mocks.journal).toHaveBeenCalledWith(
      db,
      { organizationId, branchId, actorId: 'owner' },
      'charge'
    );
    db.hotelReservation.findFirst.mockResolvedValue({
      ...stay,
      offers: [{ ...offer, decidedAt: new Date(), folioEntryId: 'charge' }],
    });
    await caller().decide(command);
    await expect(caller().decide({ ...command, accept: false })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(db.hotelFolioEntry.create).toHaveBeenCalledTimes(1);
  });
  it('separates campaign grants and rejects revoked or expired offers', async () => {
    await expect(caller(['hotel-core']).consent(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      hotelMarketingRouter.createCaller(context() as never).preview({ branchId, templateId: 'x' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const changes of [
      { expiresAt: new Date(0) },
      { extra: { ...offer.extra, upsellable: false } },
      { extra: { ...offer.extra, recurring: 'DAILY' } },
    ]) {
      db.hotelReservation.findFirst.mockResolvedValue({
        ...stay,
        offers: [{ ...offer, ...changes }],
      });
      await expect(
        caller().decide({ ...ref, offerId: 'offer', accept: true })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    expect(db.hotelJourneyTemplate.findFirst).not.toHaveBeenCalled();
    expect(db.hotelFolioEntry.create).not.toHaveBeenCalled();
  });
});
