import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  activeFillUsage,
  assertRxLinesPrescribed,
  nextFillSequence,
  PharmacyRxReferenceError,
  recordCompletedPrescriptionReference,
  resolvePrescriptionReference,
  reverseSaleFills,
} from './rx-prescription-reference';

const SCOPE = { organizationId: 'org_a', branchId: 'branch_a', actorId: 'user_a' };
const VALID_DAY = new Date('2026-10-22T00:00:00.000Z');

function referenceDb(timezone: string | null) {
  const db = {
    $queryRaw: vi.fn(),
    prescriptionLine: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'rx_line',
        authorizedCanonicalUnits: 30,
        prescription: {
          patientId: 'patient-a',
          validFrom: VALID_DAY,
          validUntil: VALID_DAY,
          authorizedRepeats: 1,
        },
        fills: [],
      }),
    },
    pharmacySale: { findFirst: vi.fn().mockResolvedValue({ customer: null }) },
    prescriptionFill: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone }) },
  };
  return { db, scoped: db as unknown as ScopedDb };
}

// #526: a prescription valid on 22 Oct is current for the whole of 22 Oct in the organization's
// timezone, not from 00:00 UTC to 00:00 UTC. An unset or unknown zone falls back to UTC.
const CASES: Array<[timezone: string | null, now: string, current: boolean]> = [
  ['Asia/Karachi', '2026-10-21T18:59:59.999Z', false],
  ['Asia/Karachi', '2026-10-21T19:00:00.000Z', true],
  ['Asia/Karachi', '2026-10-22T18:59:59.999Z', true],
  ['Asia/Karachi', '2026-10-22T19:00:00.000Z', false],
  ['America/Los_Angeles', '2026-10-23T06:59:59.999Z', true],
  ['America/Los_Angeles', '2026-10-23T07:00:00.000Z', false],
  [null, '2026-10-23T00:00:00.000Z', false],
  ['PKT', '2026-10-23T00:00:00.000Z', false],
];

describe('prescription reference validity in the organization timezone', () => {
  it.each(CASES)('resolve under %s at %s is current: %s', async (timezone, now, current) => {
    const { db, scoped } = referenceDb(timezone);
    const result = resolvePrescriptionReference(
      scoped,
      SCOPE,
      {
        prescriptionLineId: 'rx_line',
        patientId: 'patient-a',
        saleId: 'sale',
        medicineId: 'med',
        presentationId: 'pres',
        units: 10,
      },
      new Date(now)
    );
    if (current)
      await expect(result).resolves.toEqual({
        prescriptionLineId: 'rx_line',
        patientId: 'patient-a',
      });
    else await expect(result).rejects.toMatchObject({ reason: 'PRESCRIPTION_NOT_IN_DATE' });
    expect(db.organization.findUnique).toHaveBeenCalledWith({
      where: { id: SCOPE.organizationId },
      select: { timezone: true },
    });
  });

  it.each(CASES)('completion under %s at %s is current: %s', async (timezone, now, current) => {
    const { db, scoped } = referenceDb(timezone);
    const result = recordCompletedPrescriptionReference(
      scoped,
      SCOPE,
      {
        id: 'sale_line',
        organizationId: SCOPE.organizationId,
        branchId: SCOPE.branchId,
        medicineId: 'med',
        presentationId: 'pres',
        canonicalUnits: 10,
        prescriptionLineId: 'rx_line',
        prescriptionPatientId: 'patient-a',
        saleId: 'sale',
      },
      new Date(now)
    );
    if (current) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ reason: 'PRESCRIPTION_NOT_IN_DATE' });
    expect(db.organization.findUnique).toHaveBeenCalledWith({
      where: { id: SCOPE.organizationId },
      select: { timezone: true },
    });
    expect(db.prescriptionFill.create).toHaveBeenCalledTimes(current ? 1 : 0);
  });
});

describe('assertRxLinesPrescribed (DEV-629)', () => {
  const otc = { rx: false, restricted: false, controlled: false };
  const reviewDb = (signed: boolean) => {
    const findFirst = vi
      .fn()
      .mockResolvedValue(signed ? { id: 'decision-1', kind: 'SIGN', signedAt: new Date() } : null);
    return {
      db: {
        // DEV-1071: no prescription line is refused on another bill.
        pharmacyPharmacistReviewDecision: { findFirst, findMany: vi.fn(async () => []) },
        pharmacyPharmacistReviewItem: { findMany: vi.fn(async () => []) },
        $executeRaw: vi.fn(async () => 1),
      } as unknown as ScopedDb,
      findFirst,
    };
  };

  it.each([
    ['prescription-only', { ...otc, rx: true }],
    ['restricted', { ...otc, restricted: true }],
  ])('refuses a %s line with no prescription reference', async (_label, medicine) => {
    const { db, findFirst } = reviewDb(true);
    await expect(
      assertRxLinesPrescribed(db, [
        { id: 'otc-line', prescriptionLineId: null, medicine: otc },
        { id: 'rx-line', prescriptionLineId: null, medicine },
      ])
    ).rejects.toMatchObject({
      name: 'PharmacyRxReferenceError',
      reason: 'PRESCRIPTION_REQUIRED',
    } satisfies Partial<PharmacyRxReferenceError>);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('refuses an attached prescription that no pharmacist has signed for this sale line', async () => {
    const { db, findFirst } = reviewDb(false);
    await expect(
      assertRxLinesPrescribed(db, [
        { id: 'rx-line', prescriptionLineId: 'rx_line', medicine: { ...otc, rx: true } },
      ])
    ).rejects.toMatchObject({
      name: 'PharmacyDispensingError',
      code: 'PHARMACIST_APPROVAL_REQUIRED',
    });
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        reviewItem: { saleLineId: 'rx-line' },
        OR: [
          { kind: 'REFUSE' },
          { kind: 'SIGN', signedAt: { not: null } },
          { kind: 'OVERRIDE', overrideSignedAt: { not: null } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { kind: 'asc' }, { id: 'desc' }],
      take: 1,
      select: {
        id: true,
        kind: true,
        signedAt: true,
        overrideSignedAt: true,
        actorUserId: true,
        reviewItem: { select: { saleLineId: true } },
      },
    });
  });

  it('admits signed Rx lines, OTC lines and controlled lines (which keep their register gate)', async () => {
    const { db, findFirst } = reviewDb(true);
    await expect(
      assertRxLinesPrescribed(db, [
        { id: 'rx-line', prescriptionLineId: 'rx_line', medicine: { ...otc, rx: true } },
        { id: 'otc-line', prescriptionLineId: null, medicine: otc },
        {
          id: 'controlled-line',
          prescriptionLineId: null,
          medicine: { ...otc, rx: true, controlled: true },
        },
      ])
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledOnce();
  });
});

describe('fills reversed by a voided sale', () => {
  const reversed = new Date('2026-10-22T00:00:00.000Z');

  it('count only the fills that still stand', () => {
    expect(
      activeFillUsage([
        { quantityCanonicalUnits: 10, reversedAt: reversed },
        { quantityCanonicalUnits: 4, reversedAt: null },
        { quantityCanonicalUnits: 6 },
      ])
    ).toEqual({ filled: 10, events: 2 });
    expect(activeFillUsage([])).toEqual({ filled: 0, events: 0 });
    expect(activeFillUsage([{ quantityCanonicalUnits: 10, reversedAt: reversed }])).toEqual({
      filled: 0,
      events: 0,
    });
  });

  it('never give a fill number back', () => {
    expect(nextFillSequence([])).toBe(1);
    expect(nextFillSequence([{ fillSequence: 1 }, { fillSequence: 2 }])).toBe(3);
    // The highest number was reversed: the next one is still above it.
    expect(nextFillSequence([{ fillSequence: 2 }, { fillSequence: 1 }])).toBe(3);
  });

  it('are released through one update bound to the sale, branch and organisation', async () => {
    const executeRaw = vi.fn().mockResolvedValue(1);
    const db = { $executeRaw: executeRaw } as unknown as ScopedDb;
    await expect(reverseSaleFills(db, SCOPE, 'sale_a')).resolves.toBe(1);
    const query = executeRaw.mock.calls[0]![0] as { sql: string; values: unknown[] };
    expect(query.sql).toContain('"reversedAt" IS NULL');
    expect(query.values).toEqual(expect.arrayContaining(['user_a', 'org_a', 'branch_a', 'sale_a']));
  });

  it('let a reversed fill free its quantity and repeat when a sale line is added', async () => {
    const { db, scoped } = referenceDb(null);
    db.prescriptionLine.findFirst.mockResolvedValue({
      id: 'rx_line',
      authorizedCanonicalUnits: 10,
      prescription: {
        patientId: 'patient-a',
        validFrom: new Date('2026-10-01T00:00:00.000Z'),
        validUntil: new Date('2026-12-31T00:00:00.000Z'),
        authorizedRepeats: 0,
      },
      fills: [{ quantityCanonicalUnits: 10, fillSequence: 1, reversedAt: reversed }],
    });
    await expect(
      resolvePrescriptionReference(
        scoped,
        SCOPE,
        {
          prescriptionLineId: 'rx_line',
          patientId: 'patient-a',
          medicineId: 'med',
          presentationId: 'pres',
          saleId: 'sale_a',
          units: 10,
        },
        new Date('2026-11-01T00:00:00.000Z')
      )
    ).resolves.toMatchObject({ prescriptionLineId: 'rx_line' });
    db.prescriptionLine.findFirst.mockResolvedValue({
      id: 'rx_line',
      authorizedCanonicalUnits: 10,
      prescription: {
        patientId: 'patient-a',
        validFrom: new Date('2026-10-01T00:00:00.000Z'),
        validUntil: new Date('2026-12-31T00:00:00.000Z'),
        authorizedRepeats: 0,
      },
      fills: [{ quantityCanonicalUnits: 10, fillSequence: 1, reversedAt: null }],
    });
    await expect(
      resolvePrescriptionReference(
        scoped,
        SCOPE,
        {
          prescriptionLineId: 'rx_line',
          patientId: 'patient-a',
          medicineId: 'med',
          presentationId: 'pres',
          saleId: 'sale_a',
          units: 10,
        },
        new Date('2026-11-01T00:00:00.000Z')
      )
    ).rejects.toMatchObject({ reason: 'PRESCRIPTION_EXHAUSTED' });
  });
});
