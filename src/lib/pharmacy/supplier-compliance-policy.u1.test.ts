import { can } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUPPLIER_COMPLIANCE_WARNING,
  supplierComplianceAcknowledgementRecord,
} from './supplier-compliance';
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
  type SupplierCompliancePolicyChange,
  type SupplierComplianceSkipRecord,
} from './supplier-compliance-policy';

vi.mock('@/lib/abac', () => ({ can: vi.fn() }));

const organizationId = 'u1-org';
const supplierId = 'u1-supplier';
const scope = Object.freeze({ organizationId, actorId: 'u1-actor' });
const subject = Object.freeze({ operation: 'PURCHASE_ORDER_CREATE' as const });
const max = Number.MAX_SAFE_INTEGER;
const dateInputs = new Map<Date, number>();

// Frozen containers catch property/array mutations. Date setters can still change frozen Dates.
function frozen<T>(value: T): T {
  if (value instanceof Date) dateInputs.set(value, value.getTime());
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) frozen(item);
    Object.freeze(value);
  }
  return value;
}

afterEach(() => {
  try {
    for (const [date, timestamp] of dateInputs) expect(date.getTime()).toBe(timestamp);
  } finally {
    dateInputs.clear();
    vi.resetAllMocks();
  }
});

function scopedDb() {
  const query = vi.fn();
  const execute = vi.fn();
  const findUser = vi.fn();
  const findSuperseding = vi.fn().mockResolvedValue([]);
  // The organisation's own wall clock judges the licence days; the pilot workspace is Karachi.
  const findOrganization = vi.fn().mockResolvedValue({ timezone: 'Asia/Karachi' });
  const db = frozen({
    $queryRaw: query,
    $executeRaw: execute,
    user: { findFirst: findUser },
    organization: { findUnique: findOrganization },
    pharmacySupplierLicence: { findMany: findSuperseding },
  }) as unknown as ScopedDb;
  return { db, query, execute, findUser, findSuperseding, findOrganization };
}

function sqlCall(mock: ReturnType<typeof vi.fn>, index = 0) {
  return mock.mock.calls[index]?.[0] as { text: string; values: unknown[] };
}

function policyRow(version: unknown = 1, checksEnabled: unknown = true) {
  return frozen({ version, checksEnabled, updatedAt: null, updatedByUserId: null });
}

describe('readSupplierCompliancePolicy', () => {
  it.each([
    { name: 'an empty result', rows: [], source: 'DEFAULT', version: 0, enabled: true },
    {
      name: 'an explicit stored false',
      rows: [policyRow(max, false)],
      source: 'STORED',
      version: max,
      enabled: false,
    },
    {
      name: 'an unsafe version',
      rows: [policyRow(max + 1, false)],
      source: 'FAIL_CLOSED',
      version: 0,
      enabled: true,
    },
    {
      name: 'an ambiguous result',
      rows: [policyRow(), policyRow(2, false)],
      source: 'FAIL_CLOSED',
      version: 0,
      enabled: true,
    },
    {
      name: 'a null setting',
      rows: [policyRow(1, null)],
      source: 'FAIL_CLOSED',
      version: 0,
      enabled: true,
    },
  ])('resolves $name without modifying the returned rows', async (testCase) => {
    const { db, query } = scopedDb();
    query.mockResolvedValue(frozen(testCase.rows));
    await expect(readSupplierCompliancePolicy(db, organizationId, undefined)).resolves.toEqual({
      source: testCase.source,
      version: testCase.version,
      checksEnabled: testCase.enabled,
      updatedAt: null,
      updatedByUserId: null,
    });
    expect(sqlCall(query).values).toEqual([organizationId]);
    expect(sqlCall(query).text).not.toMatch(/FOR (SHARE|UPDATE)/);
  });

  it.each(['share', 'update'] as const)('binds the tenant and takes the %s lock', async (lock) => {
    const { db, query } = scopedDb();
    query.mockResolvedValue(frozen([]));
    await readSupplierCompliancePolicy(db, organizationId, frozen({ lock }));
    expect(sqlCall(query).text).toMatch(new RegExp(`FOR ${lock.toUpperCase()}$`));
    expect(sqlCall(query).values).toEqual([organizationId]);
  });

  it.each(['empty tenant', 'unreadable row'])('enforces for %s', async (scenario) => {
    const { db, query } = scopedDb();
    const missing = scenario === 'empty tenant';
    query.mockRejectedValue(new Error('synthetic read failure'));
    await expect(readSupplierCompliancePolicy(db, missing ? '' : organizationId)).resolves.toEqual({
      source: 'FAIL_CLOSED',
      version: 0,
      checksEnabled: true,
      updatedAt: null,
      updatedByUserId: null,
    });
    expect(query).toHaveBeenCalledTimes(missing ? 0 : 1);
  });
});

describe('supplierPolicyAuthority', () => {
  it.each([
    { org: '', userId: scope.actorId },
    { org: organizationId, userId: '' },
  ])('does not query for an empty identifier ($org, $userId)', async ({ org, userId }) => {
    const { db, query, findUser } = scopedDb();
    await expect(supplierPolicyAuthority(db, org, userId, undefined)).resolves.toEqual({
      allowed: false,
      basis: null,
    });
    expect(query).not.toHaveBeenCalled();
    expect(findUser).not.toHaveBeenCalled();
    expect(can).not.toHaveBeenCalled();
  });

  const user = {
    id: scope.actorId,
    organizationId,
    status: 'ACTIVE',
    role: 'ADMIN',
    department: null,
    organizationRole: null,
    permissionOverrides: [] as { id: string }[],
  };

  it.each([
    { name: 'no matching user', row: null, callsAbac: false, allowed: false },
    {
      name: 'a scoped user with a live denial',
      row: { ...user, permissionOverrides: [{ id: 'u1-denial' }] },
      callsAbac: false,
      allowed: false,
    },
    { name: 'an ABAC refusal', row: user, callsAbac: true, allowed: false },
    { name: 'an ABAC grant', row: user, callsAbac: true, allowed: true },
  ])('locks and checks $name', async ({ row, callsAbac, allowed }) => {
    const { db, query, findUser } = scopedDb();
    const now = new Date('2026-06-01T08:00:00+05:00');
    findUser.mockResolvedValue(frozen(row));
    vi.mocked(can).mockResolvedValue(allowed);
    await expect(
      supplierPolicyAuthority(db, organizationId, scope.actorId, frozen({ now, lock: true }))
    ).resolves.toEqual(
      allowed ? { allowed: true, basis: 'ADMIN' } : { allowed: false, basis: null }
    );
    expect(sqlCall(query).text).toMatch(/FOR SHARE\s*$/);
    expect(sqlCall(query).values).toEqual([scope.actorId, organizationId]);
    expect(query.mock.invocationCallOrder[0]).toBeLessThan(findUser.mock.invocationCallOrder[0]!);
    expect(findUser).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: scope.actorId, organizationId, status: 'ACTIVE' },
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
    if (callsAbac) {
      expect(can).toHaveBeenCalledExactlyOnceWith(
        { id: scope.actorId, role: 'ADMIN', department: null, status: 'ACTIVE' },
        'pharmacy:manage',
        undefined,
        { db, now }
      );
    } else {
      expect(can).not.toHaveBeenCalled();
    }
  });
});

describe('strict licence lookups', () => {
  it.each([
    { ids: [], rows: [], superseded: [] },
    {
      ids: ['u1-old', 'u1-live'],
      rows: [{ supersedesId: null }, { supersedesId: 'u1-old' }, { supersedesId: 'u1-old' }],
      superseded: ['u1-old'],
    },
  ])('deduplicates supersession for $ids and short-circuits empty input', async (testCase) => {
    const { db, findSuperseding } = scopedDb();
    findSuperseding.mockResolvedValue(frozen(testCase.rows));
    await expect(supersededLicenceIds(db, organizationId, frozen(testCase.ids))).resolves.toEqual(
      new Set(testCase.superseded)
    );
    if (testCase.ids.length) {
      expect(findSuperseding).toHaveBeenCalledExactlyOnceWith({
        where: { organizationId, supersedesId: { in: testCase.ids } },
        select: { supersedesId: true },
      });
    } else {
      expect(findSuperseding).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])('maps evidence without modifying filings (empty: %s)', async (empty) => {
    const { db, findSuperseding, findOrganization } = scopedDb();
    const expiresAt = new Date('2026-06-30T00:00:00.000Z');
    const filings = frozen(
      empty
        ? []
        : [
            { id: 'u1-new', expiresAt, verifiedAt: null },
            { id: 'u1-old', expiresAt, verifiedAt: new Date('2026-06-01T00:00:00+05:00') },
          ]
    );
    findSuperseding.mockResolvedValue(frozen([{ supersedesId: 'u1-old' }]));
    await expect(strictLicenceEvidence(db, organizationId, filings)).resolves.toEqual(
      empty
        ? []
        : [
            { expiresAt, timeZone: 'Asia/Karachi', verified: false, superseded: false },
            { expiresAt, timeZone: 'Asia/Karachi', verified: true, superseded: true },
          ]
    );
    expect(findSuperseding).toHaveBeenCalledTimes(empty ? 0 : 1);
    expect(findOrganization).toHaveBeenCalledWith({
      where: { id: organizationId },
      select: { timezone: true },
    });
  });

  it.each([null, undefined])(
    'leaves the zone off the evidence when the organisation has none (%s)',
    async (timezone) => {
      const { db, findOrganization } = scopedDb();
      findOrganization.mockResolvedValue(timezone === undefined ? null : { timezone });
      const expiresAt = new Date('2026-06-30T00:00:00.000Z');
      await expect(
        strictLicenceEvidence(
          db,
          organizationId,
          frozen([{ id: 'u1-new', expiresAt, verifiedAt: null }])
        )
      ).resolves.toEqual([{ expiresAt, verified: false, superseded: false }]);
    }
  );
});

function filing() {
  return {
    id: 'u1-licence',
    issuedAt: new Date('2026-06-01T00:00:00.000Z'),
    verifiedAt: new Date('2026-06-01T00:00:00+05:00'),
    // Calendar expiry stored as UTC midnight by the supplier form.
    expiresAt: new Date('2026-06-30T00:00:00.000Z'),
  };
}

describe('enforceSupplierCompliance', () => {
  it.each([
    {
      name: 'a suspended supplier with a current licence',
      authorized: false,
      licences: [filing()],
      at: '2026-06-02T12:00:00+05:00',
      reason: 'SUPPLIER_NOT_AUTHORIZED',
    },
    {
      name: 'missing licence documents',
      authorized: true,
      licences: [],
      at: '2026-06-02T12:00:00+05:00',
      reason: 'SUPPLIER_LICENCE_EXPIRED',
    },
    {
      name: 'an expired licence',
      authorized: true,
      licences: [filing()],
      at: '2026-07-01T00:00:00+05:00',
      reason: 'SUPPLIER_LICENCE_EXPIRED',
    },
  ])('refuses $name under the default policy without recording a skip', async (testCase) => {
    const { db, query, execute } = scopedDb();
    query.mockResolvedValue(frozen([]));
    const supplier = frozen({
      id: supplierId,
      authorized: testCase.authorized,
      licences: testCase.licences,
    });
    const at = frozen(new Date(testCase.at));
    await expect(
      enforceSupplierCompliance(db, scope, supplier, at, subject, undefined)
    ).rejects.toMatchObject({ reason: testCase.reason });
    expect(sqlCall(query).text).toMatch(/FOR SHARE$/);
    expect(execute).not.toHaveBeenCalled();
  });

  const validDays = [
    {
      name: 'the first Karachi day at midnight',
      at: '2026-06-01T00:00:00+05:00',
    },
    {
      name: 'the last Karachi day at its final millisecond',
      at: '2026-06-30T23:59:59.999+05:00',
    },
  ];

  for (const { name, at } of validDays) {
    // Date-only licence days are judged on the organisation's calendar, whole first and last day.
    it(`accepts a verified licence on ${name}`, async () => {
      const { db, execute } = scopedDb();
      const supplier = frozen({ id: supplierId, authorized: true, licences: [filing()] });
      await expect(
        enforceSupplierCompliance(
          db,
          scope,
          supplier,
          frozen(new Date(at)),
          subject,
          frozen({
            policy: { checksEnabled: true, version: 0 },
          })
        )
      ).resolves.toEqual({ checked: true });
      expect(execute).not.toHaveBeenCalled();
    });
  }

  it.each([
    { record: undefined, expectedWrites: 1, creditLimitMinor: max - 1 },
    { record: false, expectedWrites: 0, creditLimitMinor: max },
  ])(
    'keeps caller-owned paisa and policy version exact with record=$record',
    async ({ record, expectedWrites, creditLimitMinor }) => {
      const { db, query, execute } = scopedDb();
      // Caller metadata is not part of the policy contract and must not affect or enter the audit.
      const supplier = frozen({
        id: supplierId,
        authorized: true,
        licences: [filing()],
        creditLimitMinor,
      });
      await expect(
        enforceSupplierCompliance(
          db,
          scope,
          supplier,
          frozen(new Date('2026-06-01T00:00:00+05:00')),
          subject,
          frozen({
            policy: { checksEnabled: false, version: max },
            record,
          })
        )
      ).resolves.toEqual({
        checked: false,
        policyVersion: max,
        supplierAuthorized: true,
        licenceStatus: 'VALID',
      });
      expect(supplier.creditLimitMinor).toBe(creditLimitMinor);
      expect(query).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(expectedWrites);
      if (expectedWrites) {
        expect(sqlCall(execute).values).toEqual([
          organizationId,
          subject.operation,
          supplierId,
          null,
          null,
          null,
          max,
          true,
          'VALID',
          scope.actorId,
        ]);
      }
    }
  );
});

describe('recordSupplierComplianceSkip', () => {
  const outcome = frozen({
    checked: false as const,
    policyVersion: max,
    supplierAuthorized: true,
    licenceStatus: 'VALID' as const,
  });

  it.each([
    { purchaseOrderId: null, goodsReceiptId: undefined, reference: undefined },
    { purchaseOrderId: undefined, goodsReceiptId: 'u1-receipt', reference: 'u1-reference' },
  ])(
    'binds optional identifiers and reference as audit fields ($goodsReceiptId)',
    async (fields) => {
      const { db, execute } = scopedDb();
      await recordSupplierComplianceSkip(
        db,
        scope,
        frozen({ ...fields, operation: 'GOODS_RECEIPT_CREATE', supplierId, outcome })
      );
      expect(sqlCall(execute).text).toContain('INSERT INTO "pharmacy_supplier_compliance_skips"');
      expect(sqlCall(execute).values).toEqual([
        organizationId,
        'GOODS_RECEIPT_CREATE',
        supplierId,
        null,
        fields.goodsReceiptId ?? null,
        fields.reference ?? null,
        max,
        true,
        'VALID',
        scope.actorId,
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  );

  it('refuses an empty actor before writing evidence', async () => {
    const { db, execute } = scopedDb();
    await expect(
      recordSupplierComplianceSkip(
        db,
        frozen({ ...scope, actorId: '' }),
        frozen({ ...subject, supplierId, outcome })
      )
    ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('writeSupplierCompliancePolicy', () => {
  it.each([
    { name: 'the first insert loses its race', rows: [], statement: 'INSERT INTO', version: 0 },
    {
      name: 'the compare-and-set update loses its race',
      rows: [policyRow(max - 1, false)],
      statement: 'UPDATE',
      version: max - 1,
    },
  ])('reports VERSION_CONFLICT when $name', async ({ rows, statement, version }) => {
    const { db, query } = scopedDb();
    const firstWrite = statement === 'INSERT INTO';
    const acknowledgement = firstWrite
      ? { accepted: true, warningVersion: SUPPLIER_COMPLIANCE_WARNING.version }
      : undefined;
    query.mockResolvedValueOnce(frozen(rows)).mockResolvedValueOnce(frozen([]));
    await expect(
      writeSupplierCompliancePolicy(
        db,
        scope,
        frozen({
          checksEnabled: !firstWrite,
          expectedVersion: version,
          acknowledgement,
        })
      )
    ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
    expect(sqlCall(query).text).toMatch(/FOR UPDATE$/);
    expect(sqlCall(query, 1).text).toContain(statement + ' "pharmacy_owner_policies"');
    expect(sqlCall(query, 1).values).toEqual(
      firstWrite
        ? [organizationId, false, supplierComplianceAcknowledgementRecord(), scope.actorId]
        : [true, null, scope.actorId, organizationId, max - 1]
    );
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('rejects a stored-policy read failure even when asking to keep checks on', async () => {
    const { db, query } = scopedDb();
    query.mockRejectedValueOnce(new Error('synthetic read failure'));
    await expect(
      writeSupplierCompliancePolicy(
        db,
        scope,
        frozen({
          checksEnabled: true,
          expectedVersion: 0,
        })
      )
    ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('supplier policy audit readers', () => {
  it.each([null, 'u1-auditor', undefined])(
    'returns the latest supplier change (actor %s)',
    async (actorUserId) => {
      const { db, query } = scopedDb();
      const row =
        actorUserId === undefined
          ? null
          : frozen({ actorUserId, changedAt: new Date('2026-06-02T00:00:00+05:00') });
      query.mockResolvedValue(frozen(row ? [row] : []));
      await expect(readSupplierCompliancePolicyLastChange(db, organizationId)).resolves.toEqual(
        row
      );
      expect(sqlCall(query).text).toMatch(/ORDER BY "changedAt" DESC, "id" DESC\s+LIMIT 1$/);
      expect(sqlCall(query).values).toEqual([organizationId, 'supplierComplianceChecksEnabled']);
    }
  );

  it.each([
    { limit: undefined, take: 50 },
    { limit: 0, take: 1 },
    { limit: 3.9, take: 3 },
    { limit: max, take: 200 },
  ])(
    'bounds history limit $limit to $take without altering audit rows',
    async ({ limit, take }) => {
      const { db, query } = scopedDb();
      const rows = frozen<SupplierCompliancePolicyChange[]>(
        limit === 0
          ? []
          : [
              {
                id: 'u1-change',
                oldValue: null,
                newValue: true,
                policyVersion: null,
                acknowledgement: null,
                actorUserId: null,
                changedAt: new Date('2026-06-02T00:00:00+05:00'),
              },
            ]
      );
      query.mockResolvedValue(rows);
      await expect(readSupplierCompliancePolicyHistory(db, organizationId, limit)).resolves.toEqual(
        rows
      );
      expect(sqlCall(query).text).toMatch(/ORDER BY "changedAt" DESC, "id" DESC\s+LIMIT \$3$/);
      expect(sqlCall(query).values).toEqual([
        organizationId,
        'supplierComplianceChecksEnabled',
        take,
      ]);
    }
  );

  it.each([
    { filter: {}, limit: undefined, values: [organizationId, 50] },
    {
      filter: { supplierId, purchaseOrderId: 'u1-order', goodsReceiptId: undefined },
      limit: 0,
      values: [organizationId, supplierId, 'u1-order', 1],
    },
    {
      filter: { goodsReceiptId: 'u1-receipt' },
      limit: max,
      values: [organizationId, 'u1-receipt', organizationId, 'u1-receipt', 200],
    },
  ])('scopes skip evidence using $filter (limit $limit)', async ({ filter, limit, values }) => {
    const { db, query } = scopedDb();
    const rows = frozen<SupplierComplianceSkipRecord[]>([]);
    query.mockResolvedValue(rows);
    await expect(
      readSupplierComplianceSkips(db, organizationId, frozen(filter), limit)
    ).resolves.toEqual([]);
    const sql = sqlCall(query);
    expect(sql.values).toEqual(values);
    expect(sql.text).toMatch(/WHERE "organizationId" = \$1/);
    expect(sql.text).toContain('ORDER BY "recordedAt" DESC, "id" DESC');
    if (filter.goodsReceiptId) {
      expect(sql.text).toContain('"goodsReceiptId" IS NULL');
      expect(sql.text).toContain('"operation" = \'GOODS_RECEIPT_CREATE\'');
      expect(sql.text).toContain('("supplierId", "reference")');
      expect(sql.text).toContain('WHERE r."organizationId" = $3');
    }
  });
});
