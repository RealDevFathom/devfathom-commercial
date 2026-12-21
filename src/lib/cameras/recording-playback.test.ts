// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TenantActor } from '@/lib/tenancy/tenant-actor';
import { playbackState } from './recording-playback';

vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: async () => ({ organizationId: 'org', vertical: 'PHARMACY' }),
  hasModule: () => true,
}));
vi.mock('./camera-gateway-runtime', () => ({
  cameraGatewayRuntime: {
    mode: 'mediamtx',
    transport: {
      recordingSettings: ({ cameraId }: { cameraId: string }) => ({
        configured: true,
        counterDeviceId: cameraId === 'counter' ? undefined : cameraId,
      }),
    },
  },
}));

const owner = {
  id: 'owner',
  organizationId: 'org',
  role: 'ADMIN',
  status: 'ACTIVE',
  organizationRole: { isSystem: true, key: 'owner', permissions: [] },
  permissionOverrides: [],
};
const actor = {
  organization: { id: 'org', vertical: 'PHARMACY', isDemo: false },
  session: { user: owner },
} as unknown as TenantActor;

async function cameraFor(entry: Record<string, unknown>) {
  const db = {
    user: { findFirst: async () => owner, findUnique: async () => owner },
    pharmacyBranch: { findMany: async () => [{ id: 'branch' }] },
    auditLog: {
      findFirst: async ({ select }: { select: Record<string, boolean> }) => {
        const row = { createdAt: new Date(), metadata: { branchId: 'branch' }, ...entry };
        return Object.fromEntries(Object.entries(row).filter(([key]) => select[key]));
      },
    },
    pharmacySale: { findFirst: async () => ({ receiptDeviceId: 'sale-till' }) },
    camera: {
      findMany: async () =>
        ['counter', 'sale-till', 'refund-till'].map((id) => ({
          id,
          name: id,
          gatewayId: 'gateway',
          preset: id === 'counter' ? 'COUNTER' : null,
        })),
    },
    cameraGateway: { findMany: async () => [{ id: 'gateway', baseUrl: 'https://example.test/' }] },
  } as unknown as ScopedDb;
  const state = await playbackState(db, actor, { source: 'audit', id: 'entry' });
  return state?.camera?.id;
}

it('selects the payout till for a return with a nested refund', async () => {
  expect(
    await cameraFor({
      action: 'pharmacySales.returnAndRefund',
      input: { refund: { deviceId: 'refund-till' } },
    })
  ).toBe('refund-till');
});

it('uses the recorded return till or the branch counter, never the original purchase till', async () => {
  const sale = { targetType: 'PharmacySale', targetId: 'sale' };
  const group = { ...sale, action: 'pharmacySales.returnLines' };
  expect(
    await cameraFor({ ...group, metadata: { branchId: 'branch', counterDeviceId: 'refund-till' } })
  ).toBe('refund-till');
  expect(await cameraFor(group)).toBe('counter');
  expect(await cameraFor({ ...sale, action: 'pharmacySales.pay' })).toBe('sale-till');
});

it('keeps the refund till inside the admitted branch', async () => {
  expect(
    await cameraFor({
      action: 'pharmacySales.returnAndRefund',
      metadata: { branchId: 'other' },
      input: { refund: { deviceId: 'refund-till' } },
    })
  ).toBeUndefined();
});
