import { expect, it, vi } from 'vitest';
import { joinPharmacyWallet } from './pharmacy-enrollment';
import { writePatientConsent } from '@/lib/pharmacy/consent-writer';
vi.mock('@/lib/pharmacy/consent-writer', () => ({ writePatientConsent: vi.fn() }));
vi.mock('@/lib/pharmacy/loyalty-card', () => ({
  issueLoyaltyCard: async () => ({ code: 'DFLCABCDEFGHIJKLMNOPQRSTUVWXYZ' }),
}));
vi.mock('@/lib/pharmacy/customer-loyalty', () => ({ customerPointsBalance: async () => 0 }));
vi.mock('./carriers', () => ({ enrollPharmacyCard: async () => [] }));
it('writes exactly the loyalty shell fields on a first phone join', async () => {
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    pharmacyPatient: { create: vi.fn().mockResolvedValue({ id: 'patient' }) },
    pharmacyCustomer: { create: vi.fn().mockResolvedValue({ id: 'customer' }) },
  };
  const phone = '+923000000001';
  await joinPharmacyWallet(db as never, 'shop', phone);
  expect(db.pharmacyPatient.create.mock.calls).toEqual([
    [
      {
        data: { organizationId: 'shop', displayName: 'Loyalty member', phone },
        select: { id: true },
      },
    ],
  ]);
  expect(vi.mocked(writePatientConsent).mock.calls).toEqual([
    [
      db,
      'shop',
      'wallet:customer',
      { patientId: 'patient', purpose: 'LOYALTY', channel: 'PHONE', granted: true, source: 'QR' },
    ],
  ]);
});
