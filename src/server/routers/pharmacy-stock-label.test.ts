// @vitest-environment node
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  audit: vi.fn(),
  limit: vi.fn(),
  assigned: vi.fn(),
}));
vi.mock('@/lib/pharmacy/stock-label-reader', () => ({ readStockLabel: mocks.read }));
vi.mock('@/lib/rate-limit', () => ({ rateLimit: mocks.limit }));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  createTenantDb: vi.fn(() => ({})),
  withTenantDb: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: mocks.audit,
}));
import { router, type TRPCContext } from '../trpc';
import { pharmacyInventoryRouter } from './pharmacy-inventory';

const root = router({ pharmacyInventory: pharmacyInventoryRouter });
const input = { branchId: 'branch', photo: { contentType: 'image/png' as const, dataBase64: '' } };
function caller() {
  return root.createCaller({
    session: { user: { id: 'actor', role: 'EMPLOYEE', status: 'ACTIVE', organizationId: 'org' } },
    entitlements: {
      organizationId: 'org',
      enabledModules: ['pharmacy-inventory'],
      modules: [],
      activeSeats: 1,
      seatLimit: 4,
      limits: {},
    },
    organization: { id: 'org' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
    db: {
      user: {
        findUnique: async () => ({
          organizationRole: {
            permissions: [{ capability: 'pharmacy:inventory', effect: 'ALLOW' }],
          },
          permissionOverrides: [],
        }),
        findFirst: async () => null,
      },
      pharmacyBranch: { findMany: async () => [{ id: 'branch' }] },
      pharmacyBranchAssignment: { findFirst: mocks.assigned },
    },
  } as unknown as TRPCContext).pharmacyInventory;
}

beforeEach(async () => {
  vi.resetAllMocks();
  mocks.assigned.mockResolvedValue({ id: 'member' });
  mocks.limit.mockResolvedValue({ ok: true });
  const png = await sharp({ create: { width: 2100, height: 50, channels: 3, background: 'white' } })
    .withExif({ IFD0: { Artist: 'private-fixture' } })
    .png()
    .toBuffer();
  input.photo.dataBase64 = png.toString('base64');
});
describe('pharmacyInventory.readStockLabel', () => {
  it('bounds and strips the photo, preserves printed month precision and separates PKR from GTIN', async () => {
    mocks.read.mockResolvedValue({
      batch: 'A17',
      expiry: 'EXP 06/2029',
      price: 'MRP Rs 1,220.29',
      gtin: '01234567890128',
      serialPrinted: true,
    });
    await expect(caller().readStockLabel(input)).resolves.toEqual({
      batch: 'A17',
      expiry: '2029-06',
      priceMinor: 122029,
      gtin: '01234567890128',
      invalidGtin: false,
      serialPrinted: true,
    });
    const jpeg = mocks.read.mock.calls[0]![0] as Buffer;
    expect(await sharp(jpeg).metadata()).toMatchObject({ format: 'jpeg', width: 2000 });
    expect(jpeg.includes('private-fixture')).toBe(false);
    expect(mocks.limit).toHaveBeenCalledTimes(2);
    const detail = mocks.audit.mock.calls[0]![0].ctx.audit.detail;
    expect(detail).toMatchObject({ skipInput: true, metadata: { branchId: 'branch' } });
    expect(JSON.stringify(detail)).not.toContain('A17');
    expect(JSON.stringify(detail)).not.toContain(input.photo.dataBase64);
  });
  it('leaves ambiguous, non-retail and invalid check-digit values empty', async () => {
    mocks.read.mockResolvedValue({
      batch: null,
      expiry: 'EXP 02/03/2029',
      price: 'Trade price Rs 350',
      gtin: '01234567890129',
      serialPrinted: false,
    });
    await expect(caller().readStockLabel(input)).resolves.toMatchObject({
      batch: null,
      expiry: null,
      priceMinor: null,
      gtin: null,
      invalidGtin: true,
    });
  });
  it('refuses malformed files and suppresses input even on validation failure', async () => {
    for (const dataBase64 of ['', 'bad', 'aGVsbG8=']) {
      await expect(
        caller().readStockLabel({ ...input, photo: { ...input.photo, dataBase64 } })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledTimes(3);
    for (const [entry] of mocks.audit.mock.calls)
      expect(entry.ctx.audit.detail.skipInput).toBe(true);
  });
  it('stops on quota and never includes engine diagnostics in an error', async () => {
    mocks.limit.mockResolvedValueOnce({ ok: false });
    await expect(caller().readStockLabel(input)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mocks.read).not.toHaveBeenCalled();
    mocks.read.mockRejectedValueOnce(new Error('private diagnostics'));
    await expect(caller().readStockLabel(input)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: expect.not.stringContaining('private'),
    });
  });
});
