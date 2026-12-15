import { describe, expect, it, vi } from 'vitest';

import type { PrismaClient } from '@/generated/prisma/client';

vi.mock('./regulatory', () => ({
  assertStoredBranchMayOperate: vi.fn(async () => undefined),
  storedBranchMayOperateQuietly: vi.fn(async () => true),
  BranchOperationDeniedError: class extends Error {},
}));

import { capabilityMatches, EXACT_GRANT_ONLY_ACTIONS } from '@/lib/abac/capabilities';
import { roleTemplatesForVertical } from '@/lib/vertical-catalog';

import {
  branchLicenceSummary,
  evaluatePharmacyReadiness,
  PHARMACY_ONBOARDING_STEPS,
} from './onboarding';

const standardRoleKeys = [
  'owner',
  'pharmacist',
  'manager',
  'cashier',
  'procurement',
  'inventory',
  'finance',
  'auditor',
];

function readinessDb(
  roles: Record<string, string[]>,
  counts: { publication?: number; packLevel?: number } = {}
) {
  const countPacks = vi.fn(async () => counts.packLevel ?? 1);
  const countRoles = vi.fn(
    async ({ where }: { where: { organizationId: string; key: { in: string[] } } }) =>
      (roles[where.organizationId] ?? []).filter((key) => where.key.in.includes(key)).length
  );
  const db = {
    organization: {
      findUnique: vi.fn(async () => ({ packageId: 'pharmacy', package: { vertical: 'PHARMACY' } })),
    },
    pharmacyOnboardingGateState: {
      findMany: vi.fn(async () =>
        PHARMACY_ONBOARDING_STEPS.map(({ gate }) => ({
          gate,
          status: 'PASSED',
          evidenceRef: `test-evidence://${gate}`,
          actorId: 'test-operator',
          recordedAt: new Date('2026-09-12T00:00:00Z'),
        }))
      ),
    },
    pharmacyBranch: { findMany: vi.fn(async () => [{ id: 'branch-1' }]) },
    branchRegulatoryProfile: {
      findFirst: vi.fn(async () => ({ branchId: 'branch-1' })),
      findMany: vi.fn(async () => [{ branchId: 'branch-1' }]),
    },
    organizationRole: { count: countRoles },
    medicinePublicationEntry: { count: vi.fn(async () => counts.publication ?? 1) },
    packLevel: { count: countPacks },
    pharmacyInventoryLot: { count: vi.fn(async () => 1) },
    pharmacySupplier: { count: vi.fn(async () => 1) },
  } as unknown as PrismaClient;
  return { db, countRoles, countPacks };
}

describe('optional pharmacy Owner / Operator readiness', () => {
  it('allows activation with only the original eight roles', async () => {
    const { db, countRoles } = readinessDb({ standard: standardRoleKeys });
    const result = await evaluatePharmacyReadiness(db, 'standard');
    expect(result.ready).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(countRoles).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'standard', key: { in: standardRoleKeys } },
    });
    expect(db.branchRegulatoryProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ branch: { active: true } }) })
    );
  });

  it('leaves every gate unchanged when the optional role is also present', async () => {
    const standard = readinessDb({ pharmacy: standardRoleKeys });
    const combined = readinessDb({ pharmacy: [...standardRoleKeys, 'owner-operator'] });
    await expect(evaluatePharmacyReadiness(combined.db, 'pharmacy')).resolves.toEqual(
      await evaluatePharmacyReadiness(standard.db, 'pharmacy')
    );
  });

  it.each(standardRoleKeys)(
    'still blocks missing standard role %s even with Owner / Operator',
    async (missing) => {
      const { db } = readinessDb({
        incomplete: [...standardRoleKeys.filter((key) => key !== missing), 'owner-operator'],
      });
      const result = await evaluatePharmacyReadiness(db, 'incomplete');
      expect(result.ready).toBe(false);
      expect(result.blocking).toEqual(['OWNER_AND_ROLE_TEMPLATES']);
    }
  );

  it('keeps concurrent organizations independent when only one has the required roles', async () => {
    const { db, countRoles } = readinessDb({
      standard: standardRoleKeys,
      incomplete: ['owner-operator'],
    });
    const [standard, incomplete] = await Promise.all([
      evaluatePharmacyReadiness(db, 'standard'),
      evaluatePharmacyReadiness(db, 'incomplete'),
    ]);
    expect(standard.ready).toBe(true);
    expect(incomplete.ready).toBe(false);
    expect(incomplete.blocking).toEqual(['OWNER_AND_ROLE_TEMPLATES']);
    expect(countRoles).toHaveBeenCalledTimes(2);
  });
});

describe('medicine catalogue readiness needs a saleable pack with a barcode (DEV-18)', () => {
  const at = new Date('2026-10-01T00:00:00Z');

  it.each([
    ['a published medicine whose packs carry no barcode', { publication: 1, packLevel: 0 }],
    ['a barcoded pack without a published medicine', { publication: 0, packLevel: 1 }],
  ])('blocks only the catalogue gate for %s', async (_case, counts) => {
    const { db } = readinessDb({ standard: standardRoleKeys }, counts);
    const result = await evaluatePharmacyReadiness(db, 'standard', at);
    expect(result.ready).toBe(false);
    expect(result.blocking).toEqual(['MEDICINE_CATALOG_READINESS']);
  });

  it('counts only effective packs of saleable medicines that carry a barcode', async () => {
    const { db, countPacks } = readinessDb({ standard: standardRoleKeys });
    await expect(evaluatePharmacyReadiness(db, 'standard', at)).resolves.toMatchObject({
      ready: true,
    });
    expect(countPacks).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: 'standard',
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
        barcodes: { some: { organizationId: 'standard' } },
        presentation: { medicine: { saleable: true } },
      },
    });
  });
});

describe('licences gate starts on the workspace calendar day (DEV-298)', () => {
  it('selects a profile dated today from 00:00 PKT and passes the zone to the guard', async () => {
    const { db } = readinessDb({ standard: standardRoleKeys });
    (db.organization.findUnique as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      packageId: 'pharmacy',
      package: { vertical: 'PHARMACY' },
      timezone: 'Asia/Karachi',
    });
    const { assertStoredBranchMayOperate } = await import('./regulatory');
    const at = new Date('2026-10-20T19:00:00.000Z');
    const dayStart = new Date('2026-10-21T00:00:00.000Z');

    await evaluatePharmacyReadiness(db, 'standard', at);

    expect(db.branchRegulatoryProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          effectiveFrom: { lte: dayStart },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: dayStart } }],
        }),
      })
    );
    expect(assertStoredBranchMayOperate).toHaveBeenLastCalledWith(db, 'standard', 'branch-1', {
      name: 'ONBOARDING_READINESS',
      at,
      timeZone: 'Asia/Karachi',
      requiresQualifiedPerson: true,
    });
  });
});

describe('Owner / Operator template grants (#975)', () => {
  const ownerOperator = roleTemplatesForVertical('PHARMACY').find(
    (role) => role.key === 'owner-operator'
  )!;
  const allows = (action: string) =>
    ownerOperator.capabilities.some((grant) => capabilityMatches(grant, action));

  it.each([
    'pharmacy:procurement',
    'pharmacy:inventory',
    'pharmacy:counter',
    'pharmacy:close',
    'pharmacy:manage',
  ])('lets the proprietor run %s without another role', (action) => {
    expect(ownerOperator.capabilities).toContain(action);
    expect(allows(action)).toBe(true);
  });

  it('keeps every separation-of-duties grant exact rather than wildcard', () => {
    expect(ownerOperator.capabilities.some((grant) => grant.includes('*'))).toBe(false);
    for (const action of ['pharmacy:dispense', 'pharmacy:catalogue-review', 'pharmacy:safety']) {
      expect(EXACT_GRANT_ONLY_ACTIONS.has(action)).toBe(true);
      expect(ownerOperator.capabilities).toContain(action);
    }
  });

  it('keeps the original six grants', () => {
    expect(ownerOperator.capabilities).toEqual(
      expect.arrayContaining([
        'reports:operational',
        'reports:financial',
        'pharmacy:orders',
        'pharmacy:dispense',
        'pharmacy:catalogue-review',
        'pharmacy:safety',
      ])
    );
  });
});

const EVERY_BRANCH = { everyBranch: true } as const;

describe('licences gate judges every active branch (QA 11.09)', () => {
  function twoBranchDb(profileBranchIds: string[]) {
    const { db } = readinessDb({ standard: standardRoleKeys });
    (db.pharmacyBranch.findMany as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'branch-1' },
      { id: 'branch-2' },
    ]);
    (db.branchRegulatoryProfile.findMany as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(
      profileBranchIds.map((branchId) => ({ branchId }))
    );
    return db;
  }

  it('is not done while one active branch has no licence record, and counts n of m', async () => {
    const result = await evaluatePharmacyReadiness(
      twoBranchDb(['branch-1']),
      'standard',
      undefined,
      EVERY_BRANCH
    );
    expect(result.blocking).toEqual(['PREMISES_AND_LICENCES']);
    expect(result.branchLicence).toEqual({ operating: 1, total: 2 });
    expect(branchLicenceSummary(result.branchLicence!)).toBe('1 of 2 branches');
  });

  it('is done only when every active branch may operate', async () => {
    const result = await evaluatePharmacyReadiness(
      twoBranchDb(['branch-1', 'branch-2']),
      'standard',
      undefined,
      EVERY_BRANCH
    );
    expect(result.ready).toBe(true);
    expect(result.branchLicence).toEqual({ operating: 2, total: 2 });
  });

  it('does not let a newer licence on one branch flip the others back', async () => {
    const both = await evaluatePharmacyReadiness(
      twoBranchDb(['branch-1', 'branch-2']),
      'standard',
      undefined,
      EVERY_BRANCH
    );
    const onlyNewest = await evaluatePharmacyReadiness(
      twoBranchDb(['branch-2']),
      'standard',
      undefined,
      EVERY_BRANCH
    );
    expect(both.blocking).toEqual([]);
    expect(onlyNewest.branchLicence).toEqual({ operating: 1, total: 2 });
    expect(onlyNewest.blocking).toEqual(['PREMISES_AND_LICENCES']);
  });

  it('leaves activation, approval and setup on the one-branch answer', async () => {
    // Two active branches, only one licensed: before this change an organization
    // like this could be activated, and it still can.
    const result = await evaluatePharmacyReadiness(twoBranchDb(['branch-1']), 'standard');
    expect(result.ready).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(result.branchLicence).toBeUndefined();
  });

  it('does not write denial audit rows when counting branches for display', async () => {
    const regulatory = await import('./regulatory');
    vi.mocked(regulatory.assertStoredBranchMayOperate).mockClear();
    await evaluatePharmacyReadiness(
      twoBranchDb(['branch-1', 'branch-2']),
      'standard',
      undefined,
      EVERY_BRANCH
    );
    expect(regulatory.assertStoredBranchMayOperate).not.toHaveBeenCalled();
    expect(regulatory.storedBranchMayOperateQuietly).toHaveBeenCalledTimes(2);
  });
});
