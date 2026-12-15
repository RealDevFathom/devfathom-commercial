import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

import { readCounterPatientPanel } from './counter-prescriptions';
import { prescriptionCalendarDate } from './prescription-calendar';

describe('counter prescription calendar validity', () => {
  it.each([
    ['Asia/Karachi', '2026-10-21T18:59:59.999Z', false],
    ['Asia/Karachi', '2026-10-21T19:00:00.000Z', true],
    ['Asia/Karachi', '2026-10-22T12:00:00.000Z', true],
    ['Asia/Karachi', '2026-10-22T18:59:59.999Z', true],
    ['Asia/Karachi', '2026-10-22T19:00:00.000Z', false],
    ['America/Los_Angeles', '2026-10-23T06:59:59.999Z', true],
    ['America/Los_Angeles', '2026-10-23T07:00:00.000Z', false],
    ['PKT', '2026-10-22T23:59:59.999Z', true],
    [null, '2026-10-23T00:00:00.000Z', false],
  ])('uses the organization day in %s at %s', async (timezone, at, inDate) => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'patient-a',
      displayName: 'Synthetic patient',
      cnic: null,
      phone: null,
      dateOfBirth: null,
      address: null,
      prescriptions: [
        {
          id: 'rx-a',
          sourceKind: 'PAPER_IMAGE',
          custodyState: 'NOT_HELD',
          validFrom: prescriptionCalendarDate('2026-10-22'),
          validUntil: prescriptionCalendarDate('2026-10-22'),
          authorizedRepeats: 0,
          prescriber: { name: 'Synthetic prescriber' },
          lines: [],
        },
      ],
    });
    const findUnique = vi.fn().mockResolvedValue({ timezone });
    const db = {
      pharmacyPatient: { findFirst },
      patientConsent: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique },
    } as unknown as ScopedDb;

    const panel = await readCounterPatientPanel(db, 'org-a', 'patient-a', new Date(at));

    expect(panel.prescriptions[0]).toMatchObject({
      validFrom: '2026-10-22T00:00:00.000Z',
      validUntil: '2026-10-22T00:00:00.000Z',
      inDate,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'patient-a', organizationId: 'org-a' },
      })
    );
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 'org-a' },
      select: { timezone: true },
    });
  });
});

describe('counter prescription line verification (DEV-1071)', () => {
  const decision = (id: string, kind: string, at: string, signed = false) => ({
    id,
    kind,
    actorUserId: `pharmacist-${id}`,
    signedAt: kind === 'SIGN' ? new Date(at) : null,
    overrideSignedAt: kind === 'OVERRIDE' && signed ? new Date(at) : null,
    createdAt: new Date(at),
  });
  async function verifiedWith(items: Array<{ decisions: ReturnType<typeof decision>[] }>) {
    const db = {
      pharmacyPatient: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'patient-a',
          displayName: 'Synthetic patient',
          cnic: null,
          phone: null,
          dateOfBirth: null,
          address: null,
          prescriptions: [
            {
              id: 'rx-a',
              sourceKind: 'PAPER_IMAGE',
              custodyState: 'NOT_HELD',
              validFrom: prescriptionCalendarDate('2026-10-01'),
              validUntil: prescriptionCalendarDate('2026-12-31'),
              authorizedRepeats: 1,
              prescriber: { name: 'Synthetic prescriber' },
              lines: [
                {
                  id: 'rx-line-a',
                  lineNumber: 1,
                  medicineId: 'medicine-a',
                  presentationId: 'presentation-a',
                  directions: 'Once daily',
                  authorizedCanonicalUnits: 30,
                  medicine: { productName: 'Synthetic medicine' },
                  presentation: { presentation: 'Tablet' },
                  fills: [],
                  pharmacistReviewItems: items.map((item) => ({
                    decisions: [...item.decisions].reverse(),
                  })),
                },
              ],
            },
          ],
        }),
      },
      patientConsent: { findMany: vi.fn().mockResolvedValue([]) },
      organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'Asia/Karachi' }) },
    } as unknown as ScopedDb;
    const panel = await readCounterPatientPanel(db, 'org-a', 'patient-a');
    return panel.prescriptions[0]!.lines[0]!.verified;
  }

  it('is verified only while the latest decision on the line is a signature', async () => {
    const signed = decision('a', 'SIGN', '2026-11-01T10:00:00.000Z');
    const refused = decision('b', 'REFUSE', '2026-11-01T11:00:00.000Z');
    expect(await verifiedWith([{ decisions: [signed] }])).toBe(true);
    // Signed on one bill, refused later on another bill of the same prescription line.
    expect(await verifiedWith([{ decisions: [signed] }, { decisions: [refused] }])).toBe(false);
    const override = decision('c', 'OVERRIDE', '2026-11-01T12:00:00.000Z', true);
    expect(await verifiedWith([{ decisions: [signed] }, { decisions: [refused, override] }])).toBe(
      true
    );
    // A clinical note after the refusal does not verify the line.
    const note = decision('d', 'COUNSEL', '2026-11-01T13:00:00.000Z');
    expect(await verifiedWith([{ decisions: [refused, note] }])).toBe(false);
  });
});

describe('counter prescription panel dispensing consent', () => {
  const patient = {
    id: 'patient-a',
    displayName: 'Synthetic patient',
    cnic: null,
    phone: null,
    dateOfBirth: null,
    address: null,
    prescriptions: [],
  };
  const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 12, minutes));

  it.each([
    [
      'a newer refusal on another channel blocks, as the server dispensing gate does',
      [
        { granted: false, revokedAt: at(4), recordedAt: at(4) },
        { granted: true, revokedAt: null, recordedAt: at(3) },
      ],
      false,
    ],
    [
      'an older refusal on another channel does not',
      [
        { granted: false, revokedAt: at(2), recordedAt: at(2) },
        { granted: true, revokedAt: null, recordedAt: at(3) },
      ],
      true,
    ],
    ['no decision at all', [], false],
  ])('%s', async (_name, current, expected) => {
    const findMany = vi.fn().mockResolvedValue(current);
    const db = {
      pharmacyPatient: { findFirst: vi.fn().mockResolvedValue(patient) },
      patientConsent: { findMany },
      organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'Asia/Karachi' }) },
    } as unknown as ScopedDb;

    const panel = await readCounterPatientPanel(db, 'org-a', 'patient-a', at(10));

    expect(panel.dispensingConsent).toBe(expected);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-a', patientId: 'patient-a', purpose: 'DISPENSING' },
        distinct: ['channel'],
      })
    );
  });
});
