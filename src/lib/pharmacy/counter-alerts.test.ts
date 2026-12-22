import { describe, expect, it } from 'vitest';

import {
  counterAlertsFor,
  hasBlockingAlert,
  type CounterAlertLine,
  type CounterAlertMedicine,
} from './counter-alerts';
import { expiryInstant } from './stock-ledger';
import { hasKnownExpiryPassed } from './unrecorded-batch';

const AT = new Date('2026-09-02T09:00:00.000Z');

function medicine(overrides: Partial<CounterAlertMedicine> = {}): CounterAlertMedicine {
  return {
    medicineId: 'med-1',
    displayName: 'Panadol',
    rx: false,
    controlled: false,
    restricted: false,
    highAlert: false,
    lasa: false,
    coldChain: false,
    ...overrides,
  };
}

function line(overrides: Partial<CounterAlertLine> = {}): CounterAlertLine {
  return {
    ref: 'line-1',
    medicine: medicine(),
    blocked: [],
    prescription: null,
    requestedCanonicalUnits: 10,
    nearestSafeExpiry: null,
    discountMinor: 0,
    ...overrides,
  };
}

describe('counterAlertsFor (POS-09)', () => {
  it('raises nothing for a plain over-the-counter line', () => {
    expect(counterAlertsFor([line()], { at: AT })).toEqual([]);
  });

  it('blocks a prescription-only line with no prescription attached', () => {
    const alerts = counterAlertsFor([line({ medicine: medicine({ rx: true }) })], { at: AT });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.severity).toBe('SAFETY_BLOCK');
    expect(alerts[0]!.code).toBe('RX_WITHOUT_PRESCRIPTION');
    expect(alerts[0]!.remedy).toBeTruthy();
    expect(hasBlockingAlert(alerts)).toBe(true);
  });

  it('names a controlled medicine distinctly from an ordinary Rx item', () => {
    const alerts = counterAlertsFor([line({ medicine: medicine({ controlled: true }) })], {
      at: AT,
    });
    expect(alerts[0]!.code).toBe('CONTROLLED_WITHOUT_PRESCRIPTION');
  });

  it('lets a recorded emergency controlled supply be paid, keeping the follow-up notice', () => {
    const alerts = counterAlertsFor(
      [line({ medicine: medicine({ controlled: true }), emergencySupply: true })],
      { at: AT }
    );
    expect(hasBlockingAlert(alerts)).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: 'CLINICAL_ADVICE',
      code: 'CONTROLLED_EMERGENCY_SUPPLY',
      saleLineRef: 'line-1',
    });
  });

  it('does not let the emergency flag excuse a non-controlled Rx line', () => {
    const alerts = counterAlertsFor(
      [line({ medicine: medicine({ rx: true }), emergencySupply: true })],
      { at: AT }
    );
    expect(hasBlockingAlert(alerts)).toBe(true);
    expect(alerts[0]!.code).toBe('RX_WITHOUT_PRESCRIPTION');
  });

  it('clears once a verified, in-date, sufficient prescription is attached', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ rx: true }),
          prescription: {
            id: 'rx-1',
            verified: true,
            validFrom: new Date('2026-01-01T00:00:00.000Z'),
            validUntil: new Date('2026-12-01T00:00:00.000Z'),
            remainingAuthorizedUnits: 30,
          },
        }),
      ],
      { at: AT }
    );
    expect(alerts).toEqual([]);
  });

  it('blocks an unverified, expired, or over-drawn prescription separately', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ rx: true }),
          requestedCanonicalUnits: 40,
          prescription: {
            id: 'rx-1',
            verified: false,
            validFrom: new Date('2025-12-01T00:00:00.000Z'),
            validUntil: new Date('2026-01-01T00:00:00.000Z'),
            remainingAuthorizedUnits: 30,
          },
        }),
      ],
      { at: AT }
    );
    expect(alerts.map((alert) => alert.code).sort()).toEqual([
      'PRESCRIPTION_EXPIRED',
      'PRESCRIPTION_NOT_VERIFIED',
      'PRESCRIPTION_QUANTITY_EXCEEDED',
    ]);
    expect(alerts.every((alert) => alert.severity === 'SAFETY_BLOCK')).toBe(true);
  });

  it.each([
    ['Asia/Karachi', '2026-10-21T18:59:59.999Z', true],
    ['Asia/Karachi', '2026-10-21T19:00:00.000Z', false],
    ['Asia/Karachi', '2026-10-22T12:00:00.000Z', false],
    ['Asia/Karachi', '2026-10-22T18:59:59.999Z', false],
    ['Asia/Karachi', '2026-10-22T19:00:00.000Z', true],
    ['America/Los_Angeles', '2026-10-23T06:59:59.999Z', false],
    ['America/Los_Angeles', '2026-10-23T07:00:00.000Z', true],
    ['PKT', '2026-10-22T23:59:59.999Z', false],
    [undefined, '2026-10-23T00:00:00.000Z', true],
  ])('checks calendar validity in %s at %s', (timeZone, at, blocked) => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ rx: true }),
          prescription: {
            id: 'rx-1',
            verified: true,
            validFrom: new Date('2026-10-22T00:00:00.000Z'),
            validUntil: new Date('2026-10-22T00:00:00.000Z'),
            remainingAuthorizedUnits: 30,
          },
        }),
      ],
      { at: new Date(at), timeZone }
    );

    expect(hasBlockingAlert(alerts)).toBe(blocked);
    expect(alerts.map((alert) => alert.code)).toEqual(blocked ? ['PRESCRIPTION_EXPIRED'] : []);
  });

  it('never offers acknowledgement as a way past a block', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ rx: true }),
          prescription: {
            id: 'rx-1',
            verified: false,
            validFrom: new Date('2026-01-01T00:00:00.000Z'),
            validUntil: new Date('2026-12-01T00:00:00.000Z'),
            remainingAuthorizedUnits: 30,
          },
        }),
      ],
      { at: AT }
    );
    for (const alert of alerts) {
      expect(alert.remedy).not.toMatch(/are you sure|acknowledge|confirm to continue/i);
    }
  });

  it('separates clinical advice from commercial notices', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ lasa: true, coldChain: true }),
          nearestSafeExpiry: new Date('2026-10-01T00:00:00.000Z'),
        }),
      ],
      { at: AT }
    );
    const bySeverity = Object.fromEntries(alerts.map((alert) => [alert.code, alert.severity]));
    expect(bySeverity.LOOK_ALIKE_SOUND_ALIKE).toBe('CLINICAL_ADVICE');
    expect(bySeverity.COLD_CHAIN_HANDLING).toBe('CLINICAL_ADVICE');
    expect(bySeverity.NEAR_EXPIRY_BATCH).toBe('COMMERCIAL');
    expect(hasBlockingAlert(alerts)).toBe(false);
  });

  it('turns every INV-03 hard block into a safety block', () => {
    const alerts = counterAlertsFor([line({ blocked: ['EXPIRED', 'RECALLED'] })], { at: AT });
    expect(alerts.map((alert) => alert.code).sort()).toEqual(['STOCK_EXPIRED', 'STOCK_RECALLED']);
    expect(alerts.every((alert) => alert.severity === 'SAFETY_BLOCK')).toBe(true);
  });

  it('deduplicates the same alert across four lines of one medicine', () => {
    const lines = ['a', 'b', 'c', 'd'].map((ref) =>
      line({ ref, medicine: medicine({ controlled: true }) })
    );
    const alerts = counterAlertsFor(lines, { at: AT });
    expect(alerts).toHaveLength(1);
    // The surviving alert still points at a real cart line.
    expect(alerts[0]!.saleLineRef).toBe('a');
  });

  it('keeps distinct medicines distinct', () => {
    const alerts = counterAlertsFor(
      [
        line({ ref: 'a', medicine: medicine({ medicineId: 'med-1', controlled: true }) }),
        line({
          ref: 'b',
          medicine: medicine({ medicineId: 'med-2', displayName: 'Morphine', controlled: true }),
        }),
      ],
      { at: AT }
    );
    expect(alerts).toHaveLength(2);
  });

  it('orders safety blocks ahead of advice and commercial notices', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ rx: true, lasa: true }),
          nearestSafeExpiry: new Date('2026-09-20T00:00:00.000Z'),
        }),
      ],
      { at: AT }
    );
    expect(alerts.map((alert) => alert.severity)).toEqual([
      'SAFETY_BLOCK',
      'CLINICAL_ADVICE',
      'COMMERCIAL',
    ]);
  });

  it('flags a discount on a regulated item as commercial, not as a block', () => {
    const alerts = counterAlertsFor(
      [
        line({
          medicine: medicine({ restricted: true }),
          discountMinor: 500,
          prescription: {
            id: 'rx-1',
            verified: true,
            validFrom: new Date('2026-01-01T00:00:00.000Z'),
            validUntil: new Date('2026-12-01T00:00:00.000Z'),
            remainingAuthorizedUnits: 30,
          },
        }),
      ],
      { at: AT }
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.code).toBe('REGULATED_DISCOUNT_REFUSED');
    expect(alerts[0]!.severity).toBe('COMMERCIAL');
  });

  it('does not warn about an expiry well beyond the near-expiry window', () => {
    const alerts = counterAlertsFor(
      [line({ nearestSafeExpiry: new Date('2028-01-01T00:00:00.000Z') })],
      { at: AT }
    );
    expect(alerts).toEqual([]);
  });

  it('honours a configured near-expiry window', () => {
    const alerts = counterAlertsFor(
      [line({ nearestSafeExpiry: new Date('2026-09-20T00:00:00.000Z') })],
      { at: AT, nearExpiryDays: 5 }
    );
    expect(alerts).toEqual([]);
  });
});

describe('counterAlertsFor duplicate active salt (#724)', () => {
  const paracetamol = { ingredientId: 'ing-pcm', name: 'Paracetamol' };

  it('warns, without blocking, when two paracetamol brands share a bill', () => {
    const alerts = counterAlertsFor(
      [
        line({
          ref: 'line-1',
          medicine: medicine({
            medicineId: 'panadol',
            displayName: 'Panadol',
            activeIngredients: [paracetamol],
          }),
        }),
        line({
          ref: 'line-2',
          medicine: medicine({
            medicineId: 'calpol',
            displayName: 'Calpol',
            activeIngredients: [paracetamol],
          }),
        }),
      ],
      { at: AT }
    );
    expect(alerts).toEqual([
      {
        key: 'duplicate-salt:paracetamol',
        severity: 'CLINICAL_ADVICE',
        code: 'DUPLICATE_ACTIVE_INGREDIENT',
        message:
          'Panadol, Calpol both contain Paracetamol. Check the patient is not double-dosing.',
        saleLineRef: 'line-1',
        remedy: 'Confirm each is intended, then acknowledge. The sale is not blocked.',
        acknowledgement: {
          kind: 'DUPLICATE_ACTIVE_INGREDIENT',
          ingredientKey: 'paracetamol',
          medicines: [
            { medicineId: 'panadol', displayName: 'Panadol', ref: 'line-1' },
            { medicineId: 'calpol', displayName: 'Calpol', ref: 'line-2' },
          ],
        },
      },
    ]);
    expect(hasBlockingAlert(alerts)).toBe(false);
  });

  it('keeps existing blocks ahead of the duplicate-salt advice', () => {
    const alerts = counterAlertsFor(
      [
        line({
          ref: 'line-1',
          medicine: medicine({ medicineId: 'a', rx: true, activeIngredients: [paracetamol] }),
        }),
        line({
          ref: 'line-2',
          medicine: medicine({ medicineId: 'b', activeIngredients: [paracetamol] }),
        }),
      ],
      { at: AT }
    );
    expect(alerts.map((alert) => alert.code)).toEqual([
      'RX_WITHOUT_PRESCRIPTION',
      'DUPLICATE_ACTIVE_INGREDIENT',
    ]);
    expect(hasBlockingAlert(alerts)).toBe(true);
  });

  it('raises nothing for one medicine on two lines, or when ingredient data is absent', () => {
    expect(
      counterAlertsFor(
        [
          line({ ref: 'line-1', medicine: medicine({ activeIngredients: [paracetamol] }) }),
          line({ ref: 'line-2', medicine: medicine({ activeIngredients: [paracetamol] }) }),
        ],
        { at: AT }
      )
    ).toEqual([]);
    expect(
      counterAlertsFor(
        [
          line({ ref: 'line-1', medicine: medicine({ medicineId: 'a' }) }),
          line({ ref: 'line-2', medicine: medicine({ medicineId: 'b' }) }),
        ],
        { at: AT }
      )
    ).toEqual([]);
  });
});

describe('near-expiry notice counts calendar days', () => {
  // What production stores for a pack printed to expire on that date (Karachi midnight after it).
  const stored = (printed: string) => expiryInstant(new Date(`${printed}T00:00:00.000Z`), 'DAY');
  const near = (nearestSafeExpiry: Date, at: Date, timeZone?: string) =>
    counterAlertsFor([line({ nearestSafeExpiry })], { at, timeZone }).find(
      (alert) => alert.code === 'NEAR_EXPIRY_BATCH'
    );

  it('flags a lot printed to expire today as 0 days, until it can no longer be sold', () => {
    const expiry = stored('2026-09-02'); // 2026-09-02T19:00Z
    for (const now of [
      '2026-09-01T19:00:00.000Z',
      '2026-09-02T07:00:00.000Z',
      '2026-09-02T18:59:59.999Z',
    ]) {
      expect(hasKnownExpiryPassed(expiry, new Date(now))).toBe(false);
      expect(near(expiry, new Date(now), 'Asia/Karachi')?.message).toContain(
        'expiring in 0 day(s). 30-day near-expiry alert.'
      );
    }
  });

  // The last sellable instant is 23:59 in Karachi and already the next day in Kolkata.
  it.each([
    ['2026-10-02', 'Asia/Karachi', 30, 30],
    ['2026-10-02', 'Asia/Kolkata', 31, 60],
    ['2026-11-01', 'Asia/Karachi', 60, 60],
    ['2026-11-01', 'Asia/Kolkata', 61, 90],
    ['2026-12-01', 'Asia/Karachi', 90, 90],
  ])('uses the tightest tier for %s in %s with %i days left', (printed, zone, days, tier) => {
    expect(near(stored(printed), AT, zone)?.message).toContain(
      `expiring in ${days} day(s). ${tier}-day near-expiry alert.`
    );
  });

  it('keeps a notice beyond 90 days in a wider window without assigning a tier', () => {
    const alerts = counterAlertsFor([line({ nearestSafeExpiry: stored('2026-12-02') })], {
      at: AT,
      timeZone: 'Asia/Karachi',
      nearExpiryDays: 120,
    });
    expect(alerts).toMatchObject([
      {
        code: 'NEAR_EXPIRY_BATCH',
        message: 'Panadol dispenses from a batch expiring in 91 day(s).',
      },
    ]);
  });

  it('does not flag a lot that is already expired and sale-blocked', () => {
    const printedToday = stored('2026-09-02');
    const printedYesterday = stored('2026-09-01');
    const now = new Date('2026-09-02T19:00:00.000Z');
    expect(hasKnownExpiryPassed(printedToday, now)).toBe(true);
    expect(near(printedToday, now, 'Asia/Karachi')).toBeUndefined();
    for (const at of ['2026-09-02T07:00:00.000Z', '2026-09-02T18:59:00.000Z']) {
      expect(hasKnownExpiryPassed(printedYesterday, new Date(at))).toBe(true);
      expect(near(printedYesterday, new Date(at), 'Asia/Karachi')).toBeUndefined();
    }
  });

  it('follows the same rule in a negative-offset zone and a half-hour zone', () => {
    const expiry = stored('2026-09-02');
    for (const zone of ['America/Los_Angeles', 'Asia/Kolkata']) {
      expect(near(expiry, new Date('2026-09-02T18:59:59.999Z'), zone), zone).toBeDefined();
      expect(near(expiry, new Date('2026-09-02T19:00:00.000Z'), zone), zone).toBeUndefined();
    }
  });
});
