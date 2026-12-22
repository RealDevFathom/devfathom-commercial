import { describe, expect, it, vi } from 'vitest';
import { checkoutChargeCutoff, dueNights, pendingStayCharges } from './hotel-accounting';

vi.mock('server-only', () => ({}));

describe('accommodation due at checkout', () => {
  const arrival = new Date('2026-12-31');
  const nightlyRates = ['2026-12-31', '2027-01-01', '2027-01-02'].map((date) => ({
    date,
    netMinor: '10000',
    taxMinor: '1500',
    totalMinor: '11500',
  }));
  const stay = [{ id: 'room', nightlyRates }];

  it('charges only the first booked night for an arrival-day departure', () => {
    const due = dueNights(stay, checkoutChargeCutoff('2026-12-31', arrival).nightEndExclusive);
    expect(due).toEqual([
      {
        date: '2026-12-31',
        sourceKey: 'night:room:2026-12-31',
        netMinor: BigInt(10000),
        taxMinor: BigInt(1500),
        totalMinor: BigInt(11500),
      },
    ]);
  });

  it('keeps the single rate due for a day-use slot', () => {
    const slot = [{ id: 'slot', nightlyRates: nightlyRates.slice(0, 1) }];
    expect(
      dueNights(slot, checkoutChargeCutoff('2026-12-31', arrival).nightEndExclusive)
    ).toHaveLength(1);
  });

  it('excludes the departure day on subsequent business dates', () => {
    expect(
      dueNights(stay, checkoutChargeCutoff('2027-01-01', arrival).nightEndExclusive)
    ).toHaveLength(1);
    expect(
      dueNights(stay, checkoutChargeCutoff('2027-01-02', arrival).nightEndExclusive)
    ).toHaveLength(2);
    expect(
      dueNights(stay, checkoutChargeCutoff('2027-01-03', arrival).nightEndExclusive)
    ).toHaveLength(3);
  });

  const reservation = {
    adults: 2,
    children: 1,
    slotStart: null,
    stayUnits: [{ ...stay[0], ratePlan: { billingCycle: 'NIGHTLY' } }],
  };

  it('refuses to close an occupied stay if its rate snapshot is empty', () => {
    const missing = {
      ...reservation,
      stayUnits: [{ ...reservation.stayUnits[0], nightlyRates: [] }],
    };
    expect(() =>
      pendingStayCharges(
        missing,
        { entries: [], stayExtras: [] },
        checkoutChargeCutoff('2027-01-01', arrival)
      )
    ).toThrow(/No booked rate/);
  });

  const service = {
    id: 'breakfast',
    organizationId: 'hotel',
    branchId: 'property',
    folioId: 'bill',
    catalogItemId: 'meal',
    description: 'Breakfast',
    recurrence: 'PER_PERSON' as const,
    unitMinor: 100,
    taxBasisPoints: 1500,
    startDate: arrival,
    stopDate: null,
    createdById: 'desk',
    createdAt: arrival,
  };

  it('includes a late service once per guest after accommodation was already posted', () => {
    const folio = {
      entries: [{ sourceKey: 'night:room:2026-12-31' }],
      stayExtras: [service],
    };
    const cutoff = checkoutChargeCutoff('2026-12-31', arrival);
    const pending = pendingStayCharges(reservation, folio, cutoff);
    expect(pending).toMatchObject([
      {
        kind: 'EXTRA',
        sourceKey: 'service:breakfast:2026-12-31',
        quantity: 3,
        netMinor: BigInt(300),
        taxMinor: BigInt(45),
        totalMinor: BigInt(345),
      },
    ]);
    folio.entries.push({ sourceKey: pending[0].sourceKey });
    expect(pendingStayCharges(reservation, folio, cutoff)).toEqual([]);
  });

  it('includes active one-time services on an early departure day without charging another night', () => {
    const day = '2027-01-01';
    const breakfast = { ...service, startDate: new Date(day) };
    const pending = pendingStayCharges(
      reservation,
      {
        entries: [{ sourceKey: 'night:room:2026-12-31' }],
        stayExtras: [
          breakfast,
          { ...breakfast, id: 'transport', recurrence: 'PER_STAY' },
          { ...breakfast, id: 'cancelled', stopDate: new Date(day) },
          { ...breakfast, id: 'linen', recurrence: 'PER_NIGHT' },
          { ...breakfast, id: 'future', startDate: new Date('2027-01-02') },
        ],
      },
      checkoutChargeCutoff(day, arrival)
    );
    expect(pending).toMatchObject([
      { sourceKey: 'service:breakfast:2027-01-01', quantity: 3 },
      { sourceKey: 'service:transport:2027-01-01', quantity: 1 },
    ]);
  });
});
