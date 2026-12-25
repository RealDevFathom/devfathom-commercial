import { describe, expect, it } from 'vitest';
import {
  eligibleJourneyMoments,
  guestConsentInput,
  hotelOfferPrice,
  latestGuestConsents,
} from './guest-journeys';

describe('Guest journey policy', () => {
  const d = '2026-11-12';
  it('does not mix up pre-arrival, in-house, departure and closed stays', () => {
    expect(eligibleJourneyMoments('CONFIRMED', d, '2026-11-15', d)).toContain('SELF_CHECKIN');
    expect(eligibleJourneyMoments('CONFIRMED', '2026-11-14', '2026-11-15', d)).not.toContain(
      'SELF_CHECKIN'
    );
    expect(eligibleJourneyMoments('CHECKED_IN', d, '2026-11-15', d)).toEqual([
      'WELCOME',
      'IN_STAY',
    ]);
    expect(eligibleJourneyMoments('CHECKED_IN', '2026-11-10', d, d)).toEqual(['EXPRESS_CHECKOUT']);
    expect(eligibleJourneyMoments('CHECKED_OUT', '2026-11-03', '2026-11-05', d)).toEqual([
      'INVOICE',
      'REVIEW_REQUEST',
    ]);
    expect(eligibleJourneyMoments('CHECKED_OUT', '2026-11-03', '2026-11-04', d)).toEqual([]);
    for (const status of ['CANCELLED', 'NO_SHOW', 'HOLD'] as const)
      expect(eligibleJourneyMoments(status, d, '2026-11-13', d)).toEqual([]);
  });
  it('requires evidence and isolates the latest consent per purpose and channel', () => {
    const grant = {
      purpose: 'SERVICE',
      channel: 'EMAIL' as const,
      language: 'UR' as const,
      version: 1,
      granted: true,
    };
    expect(
      guestConsentInput.safeParse({ ...grant, evidence: '', expectedVersion: 0 }).success
    ).toBe(false);
    expect(
      latestGuestConsents([
        { ...grant, version: 3, granted: false },
        grant,
        { ...grant, purpose: 'MARKETING' },
        { ...grant, channel: 'WHATSAPP' },
      ])
    ).toEqual([
      { ...grant, version: 3, granted: false },
      { ...grant, purpose: 'MARKETING' },
      { ...grant, channel: 'WHATSAPP' },
    ]);
  });
  it('prices one add-on from the approved offer price and tax, rejecting inactive or invalid catalog rows', () => {
    const extra = {
      active: true,
      recurring: 'NONE',
      upsellable: true,
      priceMinor: 10000,
      upsellPriceMinor: 5555,
      postingRule: { taxBasisPoints: 1000 },
    };
    expect(hotelOfferPrice(extra)).toMatchObject({
      netMinor: 5555,
      taxMinor: 556,
      grossMinor: 6111,
    });
    expect(hotelOfferPrice({ ...extra, upsellPriceMinor: null })?.grossMinor).toEqual(11000);
    expect(hotelOfferPrice({ ...extra, postingRule: { taxBasisPoints: '10' } })).toBeNull();
    expect(hotelOfferPrice({ ...extra, postingRule: {} })).toBeNull();
    expect(hotelOfferPrice({ ...extra, postingRule: { taxBasisPoints: 0 } })?.taxMinor).toBe(0);
    expect(hotelOfferPrice({ ...extra, recurring: 'DAILY' })).toBeNull();
    expect(hotelOfferPrice({ ...extra, active: false })).toBeNull();
    expect(hotelOfferPrice({ ...extra, upsellable: false })).toBeNull();
  });
});
