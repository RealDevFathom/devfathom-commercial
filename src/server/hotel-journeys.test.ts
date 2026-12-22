import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HotelJourneyTemplate, HotelProperty } from '@/generated/prisma/client';
import { defaultJourneyTemplateSeeds } from '@/lib/hotel/journey-templates';
import { runGuestJourney } from './hotel-journeys';

vi.mock('server-only', () => ({}));
const where = { organizationId: 'org1', branchId: 'property1' };
const p = {
  ...where,
  name: 'Testing',
  businessDate: new Date('2026-10-20'),
  timezone: 'Asia/Karachi',
  bookingEngineSlug: 'demo',
  journeySettings: {},
} as HotelProperty;
const consent = {
  purpose: 'MARKETING',
  channel: 'WHATSAPP' as const,
  language: 'UR' as const,
  version: 2,
  granted: true,
  revokedAt: null,
};
const stay = {
  status: 'CHECKED_IN' as const,
  id: 'stay',
  confirmationNumber: 'HLH-1',
  currency: 'PKR',
  arrivalDate: new Date('2026-10-19'),
  departureDate: new Date('2026-10-21'),
  room: { number: '102', roomType: { name: 'Standard' } },
  primaryGuest: { id: 'guest', firstName: 'Samia', lastName: 'Khan', consentEvents: [consent] },
  offers: [],
};
const templates = defaultJourneyTemplateSeeds()
  .filter((t) => t.moment === 'IN_STAY')
  .map(
    (t, index) => ({ ...t, id: 'template' + index, status: 'APPROVED' }) as HotelJourneyTemplate
  );
const db = { hotelJourneyMessage: { findMany: vi.fn(), create: vi.fn() } };
const noon = new Date('2026-10-20T07:00:00Z');
const run = (now = noon, s = stay, t = templates) =>
  runGuestJourney(db as never, p, 'agent', s, t, true, now);
beforeEach(() => {
  vi.clearAllMocks();
  db.hotelJourneyMessage.findMany.mockResolvedValue([]);
});

describe('Journey sandbox', () => {
  it('renders only the opted-in language, captures the consent version, and suppresses replays', async () => {
    expect(await run()).toMatchObject({ rendered: 1 });
    const data = db.hotelJourneyMessage.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      ...where,
      consentVersion: 2,
      dispatchKey: 'IN_STAY:WHATSAPP:stay',
      reservationId: 'stay',
    });
    expect(data.body).toContain('Samia Khan');
    expect(data.body).toContain('102');
    expect(data.body).not.toContain('{{');
    expect(data.body).toMatch(/[\u0600-\u06ff]/);
    db.hotelJourneyMessage.findMany.mockResolvedValue([{ dispatchKey: data.dispatchKey }]);
    expect(await run()).toMatchObject({ rendered: 0, alreadySent: 1 });
    expect(db.hotelJourneyMessage.create).toHaveBeenCalledOnce();
  });
  it('does not render in quiet hours, after revocation, without consent, or from an unapproved draft', async () => {
    expect(await run(new Date('2026-10-20T18:00:00Z'))).toMatchObject({ deferred: 1, rendered: 0 });
    for (const consentEvents of [
      [],
      [consent, { ...consent, granted: false, version: 3 }],
      [{ ...consent, purpose: 'SERVICE' }],
    ]) {
      expect(
        await run(noon, { ...stay, primaryGuest: { ...stay.primaryGuest, consentEvents } })
      ).toMatchObject({ rendered: 0 });
    }
    expect(
      await run(
        noon,
        stay,
        templates.map((t) => ({ ...t, status: 'DRAFT' }))
      )
    ).toMatchObject({ rendered: 0 });
    expect(db.hotelJourneyMessage.create).not.toHaveBeenCalled();
  });
});
