import { TRPCError } from '@trpc/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));

import { priceFromLot } from '@/lib/pharmacy/medicine';
import { failPharmacySale } from './pharmacy-sales';

describe('adding a loose unit whose price would be zero', () => {
  it('is a plain BAD_REQUEST with the pricing message, not a server error', () => {
    let thrown: unknown;
    try {
      priceFromLot({
        printedMrpMinor: 1234,
        canonicalUnitsInPack: 10,
        canonicalUnitsPerSaleUnit: 1,
        roundingIncrementMinor: 500,
        saleUnitLabel: 'tablet',
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeDefined();
    let refusal: unknown;
    try {
      failPharmacySale(thrown);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(TRPCError);
    expect(refusal).toMatchObject({
      code: 'BAD_REQUEST',
      message:
        'The price for one tablet would be zero. Check the printed MRP and rounding increment.',
    });
  });
});
