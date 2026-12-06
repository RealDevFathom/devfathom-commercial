/**
 * G85: a day close is for today or an earlier business day on the branch clock. Karachi is UTC+5,
 * so local midnight of 2 Nov is 2026-11-01T19:00:00Z.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn(async () => undefined) }));

import { readPharmacyClose } from './day-close';
import { PharmacySettlementError, requirePharmacyDayStarted } from './settlement';

const SCOPE = { organizationId: 'org_a', branchId: 'branch_a', actorId: 'actor_a' };
const NOV_1 = new Date('2026-11-01T00:00:00.000Z');
const NOV_2 = new Date('2026-11-02T00:00:00.000Z');
const NOV_3 = new Date('2026-11-03T00:00:00.000Z');
const BEFORE_MIDNIGHT = new Date('2026-11-01T18:59:59.000Z'); // 23:59:59 on 1 Nov in Karachi
const AFTER_MIDNIGHT = new Date('2026-11-01T19:00:00.000Z'); // 00:00:00 on 2 Nov in Karachi

function db() {
  return {
    $queryRaw: vi.fn(async () => []),
    organization: { findUnique: vi.fn(async () => ({ timezone: 'Asia/Karachi' })) },
    pharmacyBranch: { findFirst: vi.fn(async () => ({ businessDayEndsAtHistory: [] })) },
  } as unknown as ScopedDb;
}

const refusal = { reason: 'BUSINESS_DAY_NOT_STARTED' };

describe('requirePharmacyDayStarted', () => {
  it('lets yesterday and today through', async () => {
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_1, AFTER_MIDNIGHT)
    ).resolves.toBeUndefined();
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_2, AFTER_MIDNIGHT)
    ).resolves.toBeUndefined();
  });

  it('refuses tomorrow', async () => {
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_3, AFTER_MIDNIGHT)
    ).rejects.toMatchObject(refusal);
  });

  it('follows the branch zone just before and just after local midnight', async () => {
    // Still 1 Nov locally (though already 1 Nov UTC too): 2 Nov has not started.
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_2, BEFORE_MIDNIGHT)
    ).rejects.toBeInstanceOf(PharmacySettlementError);
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_1, BEFORE_MIDNIGHT)
    ).resolves.toBeUndefined();
    // One second later it is 2 Nov locally, the UTC date being still 1 Nov.
    await expect(
      requirePharmacyDayStarted(db(), SCOPE, NOV_2, AFTER_MIDNIGHT)
    ).resolves.toBeUndefined();
  });
});

describe('readPharmacyClose', () => {
  it('refuses a future day before locking or reading anything', async () => {
    const target = db();
    await expect(readPharmacyClose(target, SCOPE, NOV_3, AFTER_MIDNIGHT)).rejects.toMatchObject(
      refusal
    );
    expect(target.$queryRaw).not.toHaveBeenCalled();
  });
});
