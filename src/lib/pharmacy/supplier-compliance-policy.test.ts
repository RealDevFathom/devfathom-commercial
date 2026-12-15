// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { can } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  enforceSupplierCompliance,
  readSupplierCompliancePolicy,
  readSupplierCompliancePolicyHistory,
  readSupplierCompliancePolicyLastChange,
  readSupplierComplianceSkips,
  recordSupplierComplianceSkip,
  strictLicenceEvidence,
  supplierPolicyAuthority,
  supersededLicenceIds,
  writeSupplierCompliancePolicy,
} from './supplier-compliance-policy';
import {
  SUPPLIER_COMPLIANCE_WARNING,
  supplierComplianceAcknowledgementRecord,
} from './supplier-compliance';

vi.mock('@/lib/abac', () => ({ can: vi.fn() }));

const now = new Date('2030-06-01T23:59:59.999Z');
const scope = { organizationId: 'test-org', actorId: 'test-actor' };
const row = { checksEnabled: false, version: 1, updatedAt: now, updatedByUserId: scope.actorId };
const acknowledgement = { accepted: true, warningVersion: SUPPLIER_COMPLIANCE_WARNING.version };
const turnOff = { checksEnabled: false, expectedVersion: 0, acknowledgement };
const enforced = { checksEnabled: true, version: 0, updatedAt: null, updatedByUserId: null };
const refused = { allowed: false, basis: null };
const user = {
  id: scope.actorId,
  organizationId: scope.organizationId,
  status: 'ACTIVE',
  role: 'EMPLOYEE',
  department: 'test-department',
  organizationRole: { key: 'owner', isSystem: true, organizationId: scope.organizationId },
  permissionOverrides: [],
};

function fixture() {
  const query = vi.fn();
  const execute = vi.fn();
  const findUser = vi.fn();
  const findLicences = vi.fn();
  const db = {
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
    $queryRaw: query,
    $executeRaw: execute,
    user: { findFirst: findUser },
    pharmacySupplierLicence: { findMany: findLicences },
  } as unknown as ScopedDb;
  return { db, query, execute, findUser, findLicences };
}

afterEach(() => vi.resetAllMocks());

describe('readSupplierCompliancePolicy', () => {
  it('defaults on if no policy exists for the bound organization', async () => {
    const { db, query } = fixture();
    query.mockResolvedValue([]);
    await expect(readSupplierCompliancePolicy(db, scope.organizationId)).resolves.toEqual({
      ...enforced,
      source: 'DEFAULT',
    });
    const [sql] = query.mock.calls[0]!;
    expect(sql.values).toEqual([scope.organizationId]);
    expect(sql.text).not.toMatch(/FOR (SHARE|UPDATE)/);
  });

  it.each(['share', 'update'] as const)('reads a stored decision with a %s lock', async (lock) => {
    const { db, query } = fixture();
    query.mockResolvedValue([row]);
    await expect(readSupplierCompliancePolicy(db, scope.organizationId, { lock })).resolves.toEqual(
      {
        ...row,
        source: 'STORED',
      }
    );
    expect(query.mock.calls[0]?.[0].text).toContain(`FOR ${lock.toUpperCase()}`);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])(
    'accepts version %s and normalizes absent metadata',
    async (version) => {
      const { db, query } = fixture();
      query.mockResolvedValue([
        { checksEnabled: true, version, updatedAt: '', updatedByUserId: 42 },
      ]);
      await expect(readSupplierCompliancePolicy(db, scope.organizationId)).resolves.toEqual({
        ...enforced,
        version,
        source: 'STORED',
      });
    }
  );

  it.each([
    ['duplicate rows', [row, row]],
    ['nonboolean flag', [{ ...row, checksEnabled: 'false' }]],
    ...[-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '1'].map(
      (version) => [`version ${version} (${typeof version})`, [{ ...row, version }]] as const
    ),
  ] as const)('enforces on %s', async (_case, rows) => {
    const { db, query } = fixture();
    query.mockResolvedValue(rows);
    await expect(readSupplierCompliancePolicy(db, scope.organizationId)).resolves.toEqual({
      ...enforced,
      source: 'FAIL_CLOSED',
    });
  });

  it('enforces on a database error or an empty organization, without querying the latter', async () => {
    const { db, query } = fixture();
    query.mockRejectedValue(new Error('synthetic read error'));
    for (const organizationId of [scope.organizationId, '']) {
      await expect(readSupplierCompliancePolicy(db, organizationId)).resolves.toEqual({
        ...enforced,
        source: 'FAIL_CLOSED',
      });
    }
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('supplierPolicyAuthority', () => {
  it.each([
    ['OWNER', user],
    ['OWNER', { ...user, role: 'ADMIN' }],
    ['ADMIN', { ...user, role: 'ADMIN', organizationRole: null }],
  ] as const)(
    'returns %s only with the persisted role and central capability',
    async (basis, storedUser) => {
      const { db, findUser, query } = fixture();
      findUser.mockResolvedValue(storedUser);
      vi.mocked(can).mockResolvedValue(true);
      await expect(
        supplierPolicyAuthority(db, scope.organizationId, scope.actorId, { now, lock: true })
      ).resolves.toEqual({ allowed: true, basis });
      expect(query).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          text: expect.stringContaining('FOR SHARE'),
          values: [scope.actorId, scope.organizationId],
        })
      );
      expect(query.mock.invocationCallOrder[0]).toBeLessThan(findUser.mock.invocationCallOrder[0]!);
      expect(findUser).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: { id: scope.actorId, organizationId: scope.organizationId, status: 'ACTIVE' },
          select: expect.objectContaining({
            permissionOverrides: {
              where: {
                capability: { in: ['*', 'pharmacy:*', 'pharmacy:manage', 'pharmacy:procurement'] },
                effect: 'DENY',
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              select: { id: true },
            },
          }),
        })
      );
      expect(can).toHaveBeenCalledExactlyOnceWith(
        { id: scope.actorId, role: storedUser.role, department: user.department, status: 'ACTIVE' },
        'pharmacy:manage',
        undefined,
        { db, now }
      );
    }
  );

  it.each([
    ['missing user', null],
    ['different user', { ...user, id: 'other-user' }],
    ['different business', { ...user, organizationId: 'other-org' }],
    ['inactive user', { ...user, status: 'INACTIVE' }],
    ['live deny', { ...user, permissionOverrides: [{ id: 'deny' }] }],
    ['staff', { ...user, organizationRole: null }],
    ['custom owner', { ...user, organizationRole: { ...user.organizationRole, isSystem: false } }],
    [
      'non-owner system role',
      { ...user, organizationRole: { ...user.organizationRole, key: 'manager' } },
    ],
    [
      'other business role',
      { ...user, organizationRole: { ...user.organizationRole, organizationId: 'other-org' } },
    ],
  ])('refuses %s before checking ABAC', async (_case, storedUser) => {
    const { db, findUser, query } = fixture();
    findUser.mockResolvedValue(storedUser);
    await expect(
      supplierPolicyAuthority(db, scope.organizationId, scope.actorId, { now })
    ).resolves.toEqual(refused);
    expect(can).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses empty identifiers without reads and refuses an owner denied by ABAC', async () => {
    const { db, findUser, query } = fixture();
    for (const [org, actor] of [
      ['', scope.actorId],
      [scope.organizationId, ''],
    ] as const) {
      await expect(supplierPolicyAuthority(db, org, actor, { now, lock: true })).resolves.toEqual(
        refused
      );
    }
    expect(query).not.toHaveBeenCalled();
    expect(findUser).not.toHaveBeenCalled();
    findUser.mockResolvedValue(user);
    vi.mocked(can).mockResolvedValue(false);
    await expect(
      supplierPolicyAuthority(db, scope.organizationId, scope.actorId, { now })
    ).resolves.toEqual(refused);
    expect(can).toHaveBeenCalledTimes(1);
  });
});

describe('policy-aware supplier gate', () => {
  const subject = { operation: 'PURCHASE_ORDER_CREATE', purchaseOrderId: 'test-po' } as const;
  const licence = { id: 'test-licence', expiresAt: now, verifiedAt: now };
  const supplier = { id: 'test-supplier', authorized: true, licences: [licence] };
  const on = { checksEnabled: true, version: 0 };
  const off = { checksEnabled: false, version: 2 };

  it('reads the tenant register once, de-duplicates supersessions, and preserves evidence', async () => {
    const { db, findLicences } = fixture();
    await expect(supersededLicenceIds(db, scope.organizationId, [])).resolves.toEqual(new Set());
    await expect(strictLicenceEvidence(db, scope.organizationId, [])).resolves.toEqual([]);
    expect(findLicences).not.toHaveBeenCalled();
    findLicences.mockResolvedValue([
      { supersedesId: licence.id },
      { supersedesId: null },
      { supersedesId: licence.id },
    ]);
    const unverified = { ...licence, id: 'test-correction', verifiedAt: null };
    await expect(
      strictLicenceEvidence(db, scope.organizationId, [licence, unverified])
    ).resolves.toEqual([
      { timeZone: 'UTC', expiresAt: now, verified: true, superseded: true },
      { timeZone: 'UTC', expiresAt: now, verified: false, superseded: false },
    ]);
    expect(findLicences).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        supersedesId: { in: [licence.id, unverified.id] },
      },
      select: { supersedesId: true },
    });
  });

  it('checks at the last millisecond of the expiry day under a shared policy lock without appending evidence', async () => {
    const { db, query, execute, findLicences } = fixture();
    query.mockResolvedValue([]);
    findLicences.mockResolvedValue([]);
    await expect(enforceSupplierCompliance(db, scope, supplier, now, subject)).resolves.toEqual({
      checked: true,
    });
    expect(query.mock.calls[0]?.[0].text).toContain('FOR SHARE');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['unauthorized', { ...supplier, authorized: false }, now, [], 'SUPPLIER_NOT_AUTHORIZED'],
    ['no evidence', { ...supplier, licences: [] }, now, [], 'SUPPLIER_LICENCE_EXPIRED'],
    [
      'unverified',
      { ...supplier, licences: [{ ...licence, verifiedAt: null }] },
      now,
      [],
      'SUPPLIER_LICENCE_EXPIRED',
    ],
    ['superseded', supplier, now, [{ supersedesId: licence.id }], 'SUPPLIER_LICENCE_EXPIRED'],
    [
      'one millisecond expired',
      supplier,
      new Date(now.getTime() + 1),
      [],
      'SUPPLIER_LICENCE_EXPIRED',
    ],
  ] as const)(
    'refuses %s when checks are on',
    async (_case, candidate, at, superseders, reason) => {
      const { db, query, execute, findLicences } = fixture();
      findLicences.mockResolvedValue(superseders);
      await expect(
        enforceSupplierCompliance(db, scope, candidate, at, subject, { policy: on })
      ).rejects.toMatchObject({ reason });
      expect(query).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  );

  it.each([true, false])(
    'returns the unchecked facts and conditionally records them (record=%s)',
    async (record) => {
      const { db, query, execute } = fixture();
      const outcome = {
        checked: false,
        policyVersion: 2,
        supplierAuthorized: false,
        licenceStatus: 'NONE',
      };
      await expect(
        enforceSupplierCompliance(
          db,
          scope,
          { ...supplier, authorized: false, licences: [] },
          now,
          subject,
          { policy: off, ...(record ? {} : { record: false }) }
        )
      ).resolves.toEqual(outcome);
      expect(query).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(Number(record));
      if (record)
        expect(execute.mock.calls[0]?.[0].values).toEqual([
          scope.organizationId,
          subject.operation,
          supplier.id,
          subject.purchaseOrderId,
          null,
          null,
          2,
          false,
          'NONE',
          scope.actorId,
        ]);
    }
  );

  it('refuses to append evidence with no actor and binds explicit receipt evidence', async () => {
    const { db, execute } = fixture();
    const input = {
      operation: 'GOODS_RECEIPT_POST',
      supplierId: supplier.id,
      goodsReceiptId: 'test-gr',
      reference: 'test-ref',
      outcome: {
        checked: false,
        policyVersion: 0,
        supplierAuthorized: true,
        licenceStatus: 'VALID',
      },
    } as const;
    await expect(
      recordSupplierComplianceSkip(db, { ...scope, actorId: '' }, input)
    ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    expect(execute).not.toHaveBeenCalled();
    await recordSupplierComplianceSkip(db, scope, input);
    expect(execute.mock.calls[0]?.[0].values).toEqual([
      scope.organizationId,
      input.operation,
      supplier.id,
      null,
      input.goodsReceiptId,
      input.reference,
      0,
      true,
      'VALID',
      scope.actorId,
    ]);
  });
});

describe('writeSupplierCompliancePolicy', () => {
  it('inserts once with the current acknowledgement and returns the trigger-written version', async () => {
    const { db, query } = fixture();
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    await expect(writeSupplierCompliancePolicy(db, scope, turnOff)).resolves.toEqual({
      changed: true,
      previous: { ...enforced, source: 'DEFAULT' },
      policy: { ...row, source: 'STORED' },
    });
    expect(query.mock.calls[0]?.[0].text).toContain('FOR UPDATE');
    const [insert] = query.mock.calls[1]!;
    expect(insert.text).toContain('ON CONFLICT ("organizationId") DO NOTHING');
    expect(insert.values).toEqual([
      scope.organizationId,
      false,
      supplierComplianceAcknowledgementRecord(),
      scope.actorId,
    ]);
  });

  it('re-enables via the expected version and clears the previous acknowledgement', async () => {
    const { db, query } = fixture();
    const next = { ...row, checksEnabled: true, version: 2 };
    query.mockResolvedValueOnce([row]).mockResolvedValueOnce([next]);
    await expect(
      writeSupplierCompliancePolicy(db, scope, { checksEnabled: true, expectedVersion: 1 })
    ).resolves.toEqual({
      changed: true,
      previous: { ...row, source: 'STORED' },
      policy: { ...next, source: 'STORED' },
    });
    const [update] = query.mock.calls[1]!;
    expect(update.text).toContain('AND "supplierCompliancePolicyVersion" =');
    expect(update.values).toEqual([true, null, scope.actorId, scope.organizationId, 1]);
  });

  it('does not write or demand acknowledgement for an idempotent stale request', async () => {
    const { db, query } = fixture();
    query.mockResolvedValue([row]);
    const current = { ...row, source: 'STORED' };
    await expect(
      writeSupplierCompliancePolicy(db, scope, { checksEnabled: false, expectedVersion: -1 })
    ).resolves.toEqual({ changed: false, previous: current, policy: current });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['negative version', { ...turnOff, expectedVersion: -1 }, 'VERSION_CONFLICT'],
    ['stale version', { ...turnOff, expectedVersion: 1 }, 'VERSION_CONFLICT'],
    [
      'missing acknowledgement',
      { ...turnOff, acknowledgement: undefined },
      'ACKNOWLEDGEMENT_REQUIRED',
    ],
    [
      'not accepted',
      { ...turnOff, acknowledgement: { ...acknowledgement, accepted: false } },
      'ACKNOWLEDGEMENT_REQUIRED',
    ],
    [
      'stale warning',
      { ...turnOff, acknowledgement: { ...acknowledgement, warningVersion: 'retired-warning' } },
      'STALE_WARNING',
    ],
    [
      'empty warning',
      { ...turnOff, acknowledgement: { ...acknowledgement, warningVersion: '' } },
      'STALE_WARNING',
    ],
  ] as const)('refuses %s without a write', async (_case, input, reason) => {
    const { db, query } = fixture();
    query.mockResolvedValue([]);
    await expect(writeSupplierCompliancePolicy(db, scope, input)).rejects.toMatchObject({ reason });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('reports an unreadable state as a conflict even for an otherwise idempotent request', async () => {
    const { db, query } = fixture();
    query.mockRejectedValue(new Error('synthetic read error'));
    await expect(
      writeSupplierCompliancePolicy(db, scope, { checksEnabled: true, expectedVersion: 0 })
    ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['lost insert race', []],
    ['duplicate return', [row, row]],
    ['malformed state', [{ ...row, version: -1 }]],
    ['opposite setting', [{ ...row, checksEnabled: true }]],
  ] as const)('refuses %s instead of claiming a successful change', async (_case, written) => {
    const { db, query } = fixture();
    query.mockResolvedValueOnce([]).mockResolvedValueOnce(written);
    await expect(writeSupplierCompliancePolicy(db, scope, turnOff)).rejects.toMatchObject({
      reason: 'VERSION_CONFLICT',
    });
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('policy audit readers', () => {
  it('selects only the latest supplier audit for the tenant, with null for no match', async () => {
    const { db, query } = fixture();
    const change = { changedAt: now, actorUserId: scope.actorId };
    query.mockResolvedValueOnce([change]).mockResolvedValueOnce([]);
    await expect(readSupplierCompliancePolicyLastChange(db, scope.organizationId)).resolves.toEqual(
      change
    );
    await expect(readSupplierCompliancePolicyLastChange(db, 'other-org')).resolves.toBeNull();
    expect(query.mock.calls[0]?.[0].text).toMatch(/ORDER BY "changedAt" DESC, "id" DESC\s+LIMIT 1/);
    expect(query.mock.calls[0]?.[0].values).toEqual([
      scope.organizationId,
      'supplierComplianceChecksEnabled',
    ]);
    expect(query.mock.calls[1]?.[0].values).toEqual([
      'other-org',
      'supplierComplianceChecksEnabled',
    ]);
  });

  it.each([
    [undefined, 50],
    [0, 1],
    [-4, 1],
    [1, 1],
    [4.9, 4],
    [200, 200],
    [201, 200],
    [Infinity, 200],
  ] as const)(
    'binds the limit %s as %s consistently in history and skip reads',
    async (limit, take) => {
      const { db, query } = fixture();
      query.mockResolvedValue([]);
      await expect(
        readSupplierCompliancePolicyHistory(db, scope.organizationId, limit)
      ).resolves.toEqual([]);
      await expect(
        readSupplierComplianceSkips(db, scope.organizationId, { supplierId: '' }, limit)
      ).resolves.toEqual([]);
      expect(query.mock.calls[0]?.[0].values).toEqual([
        scope.organizationId,
        'supplierComplianceChecksEnabled',
        take,
      ]);
      expect(query.mock.calls[1]?.[0].values).toEqual([scope.organizationId, take]);
      expect(query.mock.calls[1]?.[0].text).toMatch(/ORDER BY "recordedAt" DESC, "id" DESC/);
    }
  );

  // The exported readers use numeric clamping, but the current clamp passes NaN through to SQL.
  // The router validates its inputs before calling these readers.
  it.fails.each([
    [
      'history',
      (db: ScopedDb) => readSupplierCompliancePolicyHistory(db, scope.organizationId, NaN),
    ],
    ['skips', (db: ScopedDb) => readSupplierComplianceSkips(db, scope.organizationId, {}, NaN)],
  ] as const)('keeps a nonnumeric limit from reaching the %s SQL', async (_case, read) => {
    const { db, query } = fixture();
    query.mockResolvedValue([]);
    await read(db);
    expect(Number.isSafeInteger(query.mock.calls[0]?.[0].values.at(-1))).toBe(true);
  });

  it('intersects optional filters and binds the receipt fallback to the same business', async () => {
    const { db, query } = fixture();
    const filter = {
      supplierId: 'test-supplier',
      purchaseOrderId: 'test-po',
      goodsReceiptId: 'test-gr',
    };
    const evidence = { id: 'test-skip', ...filter, recordedAt: now };
    query.mockResolvedValue([evidence]);
    await expect(readSupplierComplianceSkips(db, scope.organizationId, filter)).resolves.toEqual([
      evidence,
    ]);
    const [sql] = query.mock.calls[0]!;
    expect(sql.text).toMatch(
      /"organizationId" = \$1 AND "supplierId" = \$2 AND "purchaseOrderId" = \$3 AND/
    );
    expect(sql.text).toContain(`"operation" = 'GOODS_RECEIPT_CREATE'`);
    expect(sql.text).toContain('("supplierId", "reference") IN');
    expect(sql.values).toEqual([
      scope.organizationId,
      filter.supplierId,
      filter.purchaseOrderId,
      filter.goodsReceiptId,
      scope.organizationId,
      filter.goodsReceiptId,
      50,
    ]);
  });
});
