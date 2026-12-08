import { describe, expect, it } from 'vitest';
import { supplierLicenceStatus, type SupplierLicenceEvidence } from './purchasing';

const KARACHI = 'Asia/Karachi';
// A calendar date is stored as its UTC midnight.
const licence: SupplierLicenceEvidence = {
  issuedAt: new Date('2026-03-10T00:00:00.000Z'),
  expiresAt: new Date('2026-06-30T00:00:00.000Z'),
  verified: true,
  superseded: false,
  timeZone: KARACHI,
};
const status = (iso: string) => supplierLicenceStatus([licence], new Date(iso));

describe('supplier licence validity is by calendar day in the business zone', () => {
  it('is valid at 23:59 Karachi on the last day (even after 05:00 Karachi)', () => {
    expect(status('2026-06-30T18:59:00.000Z')).toBe('VALID');
    expect(status('2026-06-30T00:30:00.000Z')).toBe('VALID');
  });
  it('is refused at 00:00 Karachi the next day', () => {
    expect(status('2026-06-30T19:00:00.000Z')).toBe('EXPIRED');
  });
  it('is refused the day before the issue day', () => {
    expect(status('2026-03-09T18:59:00.000Z')).not.toBe('VALID');
  });
  it('is valid on the issue day', () => {
    expect(status('2026-03-09T19:00:00.000Z')).toBe('VALID');
  });
});
