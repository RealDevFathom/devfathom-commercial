import { describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '@/server/trpc';
import { findShopMedicines, ownerSettings, saveShop, type ShopChange } from './settings';

const organizationId = 'north';
const shopKey = '00000000-0000-4000-8000-000000000001';
const publish: ShopChange = {
  shopKey,
  revision: 0,
  shopName: '  Sample pharmacy  ',
  branchIds: ['main'],
  hiddenFamilies: ['DEVICE'],
  hiddenMedicineIds: ['hidden'],
  enabled: true,
  confirmPublish: true,
};
const offline: ShopChange = { shopKey, revision: 0, enabled: false, takeOffline: true };
const owner = {
  status: 'ACTIVE',
  role: 'ADMIN',
  organizationRole: { key: 'owner', isSystem: true, permissions: [] },
  permissionOverrides: [],
};

// Keep the real session and branch-owner decisions. The live user can differ
// from the one who first opened the settings screen.
function fixture() {
  const shop = { ...publish, enabled: false, branchIds: [] };
  const db = {
    user: { findFirst: vi.fn().mockResolvedValue(owner) },
    pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyBranch: {
      findMany: vi.fn().mockResolvedValue([{ id: 'main', name: 'Main' }]),
      count: vi.fn().mockResolvedValue(1),
    },
    pharmacyShop: {
      findUnique: vi.fn().mockResolvedValue(shop),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    medicine: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(1),
    },
    auditLog: { create: vi.fn() },
  };
  const ctx = {
    organization: { id: organizationId, vertical: 'PHARMACY', status: 'ACTIVE', isDemo: false },
    session: { user: { id: 'actor', organizationId, status: 'ACTIVE', role: 'ADMIN' } },
    entitlements: {
      organizationId,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core', 'pharmacy-counter'],
    },
    db: { $transaction: (run: (tx: typeof db) => Promise<unknown>) => run(db) },
  } as unknown as TRPCContext;
  return { ctx, db, shop };
}

describe('online store owner access', () => {
  it.each([
    { mustChangePassword: true },
    { sessionRevoked: true },
    { status: 'INACTIVE' },
    { isSupportSession: true },
    { organizationId: 'other' },
  ])('refuses settings, search and publication for %o', async (claims) => {
    const { ctx, db } = fixture();
    Object.assign(ctx.session!.user, claims);
    expect(await ownerSettings(ctx)).toBeNull();
    expect(await findShopMedicines(ctx, shopKey, 'sample')).toBeNull();
    expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
    expect(await saveShop(ctx, offline)).toMatchObject({ saved: false });
    expect(db.pharmacyShop.findUnique).not.toHaveBeenCalled();
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: 'other' },
    { enabledModules: ['pharmacy-core'] },
    { enabledModules: ['pharmacy-counter'] },
    { vertical: 'HOTEL' },
  ])('requires matching pharmacy entitlements for %o', async (changes) => {
    const { ctx, db } = fixture();
    Object.assign(ctx.entitlements, changes);
    expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
  });

  it('does not grant branch ownership to a non-admin with the system Owner template', async () => {
    const { ctx, db } = fixture();
    db.user.findFirst.mockResolvedValue({ ...owner, role: 'EMPLOYEE' });
    expect(await ownerSettings(ctx)).toBeNull();
    expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
    expect(await saveShop(ctx, offline)).toMatchObject({ saved: false });
    expect(db.pharmacyShop.findUnique).not.toHaveBeenCalled();
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
  });

  it('defaults only a new private shop to its single active branch', async () => {
    const { ctx, db, shop } = fixture();
    expect(await ownerSettings(ctx)).toMatchObject({ enabled: false, branchIds: ['main'] });
    db.pharmacyShop.findUnique.mockResolvedValue({ ...shop, revision: 1 });
    expect(await ownerSettings(ctx)).toMatchObject({ branchIds: [] });
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
  });

  it('binds product search to the original shop and pages past the first twelve matches', async () => {
    const { ctx, db } = fixture();
    await findShopMedicines(ctx, shopKey, 'sample', 2);
    expect(db.pharmacyShop.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, shopKey } })
    );
    expect(db.medicine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId, saleable: true }),
        select: expect.objectContaining({ manufacturer: true }),
        skip: 12,
        take: 13,
      })
    );
    db.pharmacyShop.findUnique.mockResolvedValue(null);
    expect(await findShopMedicines(ctx, shopKey, 'sample')).toBeNull();
    expect(db.medicine.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('online store publication', () => {
  it.each([{ isDemo: true }, { status: 'ONBOARDING' }, { status: 'SUSPENDED' }])(
    'does not publish a workspace with %o',
    async (changes) => {
      const { ctx, db } = fixture();
      Object.assign(ctx.organization!, changes);
      expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
      expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
    }
  );

  it.each([{ confirmPublish: false }, { branchIds: [] }, { revision: 1 }])(
    'rejects unconfirmed, branchless or stale activation %o',
    async (changes) => {
      const { ctx, db } = fixture();
      expect(await saveShop(ctx, { ...publish, ...changes })).toMatchObject({ saved: false });
      expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
      expect(db.auditLog.create).not.toHaveBeenCalled();
    }
  );

  it.each(['pharmacyBranch', 'medicine'] as const)('rejects an out-of-scope %s', async (model) => {
    const { ctx, db } = fixture();
    db[model].count.mockResolvedValue(0);
    expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
  });

  it('checks tenant membership and saves one audited publication at the expected revision', async () => {
    const { ctx, db } = fixture();
    expect(await saveShop(ctx, publish)).toEqual({ saved: true, revision: 1 });
    expect(db.pharmacyBranch.count).toHaveBeenCalledWith({
      where: { organizationId, active: true, id: { in: ['main'] } },
    });
    expect(db.medicine.count).toHaveBeenCalledWith({
      where: { organizationId, id: { in: ['hidden'] } },
    });
    expect(db.pharmacyShop.updateMany).toHaveBeenCalledWith({
      where: { organizationId, shopKey, revision: 0 },
      data: {
        enabled: true,
        revision: { increment: 1 },
        shopName: 'Sample pharmacy',
        branchIds: ['main'],
        hiddenFamilies: ['DEVICE'],
        hiddenMedicineIds: ['hidden'],
      },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId,
        actorId: 'actor',
        targetId: shopKey,
        metadata: expect.objectContaining({ wasEnabled: false, enabled: true, revision: 1 }),
      }),
    });
  });

  it('never records success after a concurrent settings update', async () => {
    const { ctx, db } = fixture();
    db.pharmacyShop.updateMany.mockResolvedValue({ count: 0 });
    expect(await saveShop(ctx, publish)).toMatchObject({ saved: false });
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('takes a shop offline without writing or validating any catalogue fields', async () => {
    const { ctx, db } = fixture();
    db.pharmacyShop.findUnique.mockResolvedValue(publish);
    db.pharmacyBranch.findMany.mockResolvedValue([]);
    db.pharmacyBranch.count.mockResolvedValue(0);
    db.medicine.count.mockResolvedValue(0);
    expect(await saveShop(ctx, offline)).toEqual({ saved: true, revision: 1 });
    expect(db.pharmacyBranch.count).not.toHaveBeenCalled();
    expect(db.medicine.count).not.toHaveBeenCalled();
    expect(db.pharmacyShop.updateMany).toHaveBeenCalledWith({
      where: { organizationId, shopKey, revision: 0, enabled: true },
      data: { enabled: false, revision: { increment: 1 } },
    });
    expect(db.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId,
        actorId: 'actor',
        targetId: shopKey,
        metadata: { wasEnabled: true, enabled: false, revision: 1 },
      }),
    });
  });

  it('refuses offline requests for private shops, stale revisions or concurrent changes', async () => {
    const { ctx, db } = fixture();
    expect(await saveShop(ctx, offline)).toMatchObject({ saved: false });
    db.pharmacyShop.findUnique.mockResolvedValue(publish);
    expect(await saveShop(ctx, { ...offline, revision: 1 })).toMatchObject({ saved: false });
    expect(db.pharmacyShop.updateMany).not.toHaveBeenCalled();
    db.pharmacyShop.updateMany.mockResolvedValue({ count: 0 });
    expect(await saveShop(ctx, offline)).toMatchObject({ saved: false });
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });

  it('can take a published shop offline without keeping an active branch', async () => {
    const { ctx, db } = fixture();
    db.pharmacyShop.findUnique.mockResolvedValue(publish);
    expect(
      await saveShop(ctx, { ...publish, enabled: false, branchIds: [], confirmPublish: false })
    ).toEqual({ saved: true, revision: 1 });
    expect(db.pharmacyShop.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ enabled: false, branchIds: [] }) })
    );
  });
});
