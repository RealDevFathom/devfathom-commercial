// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { ALL_BRANCHES_ACTION } from './branch-reach';
import { photoPayment, savePaymentPhoto } from './payment-photo';
import { requirePharmacyDayOpen } from './settlement';

vi.mock('./settlement', () => ({ requirePharmacyDayOpen: vi.fn() }));
vi.mock('@/server/audit', () => ({ categoryForPath: () => 'Pharmacy', recordAudit: vi.fn() }));

const admin = { id: 'admin', organizationId: 'org', role: 'ADMIN', status: 'ACTIVE' };
const tender = { id: 't1', branchId: 'shop', actorId: 'cashier', businessDate: new Date() };

// Both branch reach and ABAC consult the same live membership on every check.
function setup(...grants: string[]) {
  const permissionOverrides = grants.map((capability) => ({ capability, effect: 'ALLOW' }));
  const member = { ...admin, organizationRole: null, permissionOverrides };
  const assignments = vi.fn().mockResolvedValue([{ branchId: tender.branchId }]);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const db = {
    user: { findFirst: async () => member, findUnique: async () => member },
    pharmacyBranchAssignment: { findMany: assignments },
    pharmacyBranch: { findMany: async () => [{ id: tender.branchId }] },
    pharmacyTender: { findFirst: async () => tender },
    uploadedFile: { updateMany },
  } as unknown as ScopedDb;
  return { db, permissionOverrides, assignments, updateMany };
}

beforeEach(() => {
  vi.clearAllMocks();
});

it('denies a roleless administrator another taker’s photo in an assigned branch', async () => {
  const { db } = setup();
  await expect(photoPayment(db, admin, tender.id)).resolves.toBeNull();
});

it('does not treat an all-branches grant as ownership or Finance access', async () => {
  const { db } = setup(ALL_BRANCHES_ACTION);
  await expect(photoPayment(db, admin, tender.id)).resolves.toBeNull();
});

it.each(['finance:read', 'pharmacy:manage'])(
  'rechecks %s before removing a photo, even for an administrator',
  async (grant) => {
    const { db, permissionOverrides, updateMany } = setup(grant);
    await expect(photoPayment(db, admin, tender.id)).resolves.toEqual(tender);
    permissionOverrides.length = 0;
    await expect(savePaymentPhoto(db, admin, tender.id, null)).resolves.toBe(false);
    expect(requirePharmacyDayOpen).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  }
);

it('rechecks branch assignment before a Finance reader replaces a photo', async () => {
  const { db, assignments, updateMany } = setup('finance:read');
  await expect(photoPayment(db, admin, tender.id)).resolves.toEqual(tender);
  assignments.mockResolvedValue([{ branchId: 'elsewhere' }]);
  await expect(savePaymentPhoto(db, admin, tender.id, 'new.jpg')).resolves.toBe(false);
  expect(requirePharmacyDayOpen).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});
