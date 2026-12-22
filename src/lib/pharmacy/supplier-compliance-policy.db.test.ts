// @vitest-environment node
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  SUPPLIER_COMPLIANCE_WARNING,
  supplierComplianceAcknowledgementRecord,
} from './supplier-compliance';

const runtimeUrl = process.env.TEST_DATABASE_URL;
if (runtimeUrl) {
  const url = new URL(runtimeUrl);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/.test(decodeURIComponent(url.pathname.slice(1))) ||
    [...url.searchParams.keys()].some((key) =>
      ['host', 'hostaddr', 'port', 'dbname', 'db', 'database'].includes(key.toLowerCase())
    )
  ) {
    throw new Error('TEST_DATABASE_URL must identify a loopback, disposable PostgreSQL database.');
  }
  process.env.DATABASE_URL = runtimeUrl;
}

const id = () => `supplier-policy-${randomUUID()}`;
const A = { organizationId: id(), actorId: id(), supplierId: id() };
const B = { organizationId: id(), actorId: id(), supplierId: id() };
const C = { organizationId: id(), actorId: id(), supplierId: id() };
const turnOff = {
  checksEnabled: false,
  expectedVersion: 0,
  acknowledgement: { accepted: true, warningVersion: SUPPLIER_COMPLIANCE_WARNING.version },
};
const at = new Date('2030-06-01T12:00:00.000Z');

let policy: typeof import('./supplier-compliance-policy');
let tenancy: typeof import('@/lib/tenancy/scoped-db');
let disconnect: (() => Promise<void>) | undefined;

function inTenant<T>(
  scope: { organizationId: string; actorId: string },
  work: (db: ScopedDb) => Promise<T>
): Promise<T> {
  return tenancy.withTenantDb(scope.organizationId, work, {
    userId: scope.actorId,
    maxWait: 20_000,
    timeout: 30_000,
  });
}

describe.skipIf(!runtimeUrl)('supplier policy with the restricted PostgreSQL runtime role', () => {
  beforeAll(async () => {
    const client = new pg.Client({ connectionString: runtimeUrl });
    await client.connect();
    try {
      const role = await client.query(
        'SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user'
      );
      expect(role.rows).toEqual([
        { rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false },
      ]);
      const tables = await client.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity
           FROM pg_class
          WHERE oid IN ('pharmacy_owner_policies'::regclass,
                        'pharmacy_owner_policy_audit'::regclass,
                        'pharmacy_supplier_compliance_skips'::regclass)
          ORDER BY relname`
      );
      expect(tables.rows).toEqual(
        [
          'pharmacy_owner_policies',
          'pharmacy_owner_policy_audit',
          'pharmacy_supplier_compliance_skips',
        ].map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true }))
      );
    } finally {
      await client.end();
    }

    tenancy = await import('@/lib/tenancy/scoped-db');
    policy = await import('./supplier-compliance-policy');
    const { seedDepartments } = await import('@/lib/test-support/departments');
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();

    // Unique, synthetic tenants are left in the disposable database, as in the router suite.
    for (const scope of [A, B, C]) {
      await tenancy.withPlatformDb(
        (db) => db.$executeRaw`
        INSERT INTO organizations
          (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        VALUES (${scope.organizationId}, ${scope.organizationId}, 'Synthetic pharmacy',
                'Synthetic pharmacy', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())
      `
      );
      await inTenant(scope, async (db) => {
        await seedDepartments(db, [scope.organizationId], ['LEADERSHIP']);
        const role = await db.organizationRole.create({
          data: {
            name: 'Owner',
            key: 'owner',
            isSystem: true,
            permissions: { create: [{ capability: 'pharmacy:*', effect: 'ALLOW' }] },
          },
        });
        await db.user.create({
          data: {
            id: scope.actorId,
            name: 'Synthetic owner',
            email: `${scope.actorId}@example.test`,
            department: 'LEADERSHIP',
            title: 'Owner',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            organizationRoleId: role.id,
          },
        });
        await db.pharmacySupplier.create({
          data: { id: scope.supplierId, name: 'Synthetic supplier', authorized: false },
        });
      });
    }
  }, 60_000);

  afterAll(async () => disconnect?.());

  it('round-trips versions and the exact acknowledgement, with no audit for a no-op or rollback', async () => {
    await expect(
      inTenant(A, (db) => policy.readSupplierCompliancePolicy(db, A.organizationId))
    ).resolves.toMatchObject({ source: 'DEFAULT', checksEnabled: true, version: 0 });
    const rollback = new Error('intentional fixture rollback');
    await expect(
      inTenant(A, async (db) => {
        await policy.writeSupplierCompliancePolicy(db, A, turnOff);
        throw rollback;
      })
    ).rejects.toBe(rollback);
    await expect(
      inTenant(A, (db) => policy.readSupplierCompliancePolicyHistory(db, A.organizationId))
    ).resolves.toEqual([]);

    const first = await inTenant(A, (db) => policy.writeSupplierCompliancePolicy(db, A, turnOff));
    expect(first).toMatchObject({
      changed: true,
      previous: { source: 'DEFAULT', version: 0 },
      policy: { checksEnabled: false, source: 'STORED', version: 1, updatedByUserId: A.actorId },
    });
    expect(first.policy.updatedAt).toBeInstanceOf(Date);
    await expect(
      inTenant(A, (db) =>
        policy.writeSupplierCompliancePolicy(db, A, {
          checksEnabled: false,
          expectedVersion: 0,
        })
      )
    ).resolves.toMatchObject({ changed: false, policy: first.policy });
    await expect(
      inTenant(A, (db) =>
        policy.writeSupplierCompliancePolicy(db, A, {
          checksEnabled: true,
          expectedVersion: 0,
        })
      )
    ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
    await expect(
      inTenant(A, (db) =>
        policy.writeSupplierCompliancePolicy(db, A, {
          checksEnabled: true,
          expectedVersion: 1,
        })
      )
    ).resolves.toMatchObject({ changed: true, policy: { checksEnabled: true, version: 2 } });

    const history = await inTenant(A, (db) =>
      policy.readSupplierCompliancePolicyHistory(db, A.organizationId)
    );
    expect(history).toEqual([
      expect.objectContaining({
        oldValue: false,
        newValue: true,
        policyVersion: 2,
        acknowledgement: null,
        actorUserId: A.actorId,
      }),
      expect.objectContaining({
        oldValue: true,
        newValue: false,
        policyVersion: 1,
        acknowledgement: supplierComplianceAcknowledgementRecord(),
        actorUserId: A.actorId,
      }),
    ]);
    await expect(
      inTenant(A, (db) => policy.readSupplierCompliancePolicyHistory(db, A.organizationId, 0))
    ).resolves.toEqual([history[0]]);
    await expect(
      inTenant(A, (db) => policy.readSupplierCompliancePolicyLastChange(db, A.organizationId))
    ).resolves.toEqual({ changedAt: history[0]!.changedAt, actorUserId: A.actorId });
    await expect(
      inTenant(B, (db) => policy.readSupplierCompliancePolicyHistory(db, A.organizationId))
    ).resolves.toEqual([]);
    await expect(
      inTenant(B, (db) => policy.readSupplierCompliancePolicyLastChange(db, A.organizationId))
    ).resolves.toBeNull();
  });

  it('honors a live procurement DENY until, but not at, its expiry instant', async () => {
    await inTenant(C, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: C.actorId,
          capability: 'pharmacy:procurement',
          effect: 'DENY',
          reason: 'Synthetic expiring override',
          expiresAt: at,
        },
      })
    );
    await expect(
      inTenant(C, (db) =>
        policy.supplierPolicyAuthority(db, C.organizationId, C.actorId, {
          now: new Date(at.getTime() - 1),
          lock: true,
        })
      )
    ).resolves.toEqual({ allowed: false, basis: null });
    await expect(
      inTenant(C, (db) =>
        policy.supplierPolicyAuthority(db, C.organizationId, C.actorId, {
          now: at,
          lock: true,
        })
      )
    ).resolves.toEqual({ allowed: true, basis: 'OWNER' });
    await expect(
      inTenant(A, (db) =>
        policy.supplierPolicyAuthority(db, C.organizationId, C.actorId, { now: at })
      )
    ).resolves.toEqual({ allowed: false, basis: null });
  });

  it('matches receipt creation by reference and posting by ID, isolating unrelated branch receipts and businesses', async () => {
    const receipt = id();
    const otherReceipt = id();
    const approver = id();
    const reference = 'synthetic-receipt';
    await inTenant(B, async (db) => {
      await policy.writeSupplierCompliancePolicy(db, B, turnOff);
      await db.user.create({
        data: {
          id: approver,
          name: 'Synthetic receiving approver',
          email: `${approver}@example.test`,
          department: 'LEADERSHIP',
          title: 'Approver',
          role: 'EMPLOYEE',
          status: 'ACTIVE',
        },
      });
      const supplier = { id: B.supplierId, authorized: false, licences: [] };
      await policy.enforceSupplierCompliance(db, B, supplier, at, {
        operation: 'GOODS_RECEIPT_CREATE',
        reference,
      });
      for (const [receiptId, code, receiptRef] of [
        [receipt, 'MAIN', reference],
        [otherReceipt, 'OTHER', 'different-synthetic-receipt'],
      ] as const) {
        const branch = await db.pharmacyBranch.create({
          data: {
            code,
            name: code,
            addressLine: 'Synthetic address',
            city: 'Synthetic city',
            provinceCode: 'PB',
          },
        });
        await db.pharmacyGoodsReceipt.create({
          data: {
            id: receiptId,
            branchId: branch.id,
            reference: receiptRef,
            supplierId: B.supplierId,
            supplierInvoiceRef: receiptRef,
            supplierInvoiceDate: at,
            warrantyEvidenceRef: 'synthetic-warranty',
            receivedByUserId: B.actorId,
            receivedAt: at,
            directPurchase: true,
            bypassReason: 'Synthetic direct purchase',
            bypassApprovedByUserId: approver,
            bypassApprovedAt: at,
          },
        });
      }
      await policy.enforceSupplierCompliance(db, B, supplier, at, {
        operation: 'GOODS_RECEIPT_POST',
        goodsReceiptId: receipt,
      });
    });

    const evidence = await inTenant(B, (db) =>
      policy.readSupplierComplianceSkips(db, B.organizationId, {
        goodsReceiptId: receipt,
        supplierId: B.supplierId,
      })
    );
    expect(evidence).toHaveLength(2);
    for (const entry of evidence) {
      expect(entry).toMatchObject({
        supplierId: B.supplierId,
        actorUserId: B.actorId,
        policyVersion: 1,
        supplierAuthorized: false,
        licenceStatus: 'NONE',
      });
    }
    expect(evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: 'GOODS_RECEIPT_CREATE',
          goodsReceiptId: null,
          reference,
        }),
        expect.objectContaining({
          operation: 'GOODS_RECEIPT_POST',
          goodsReceiptId: receipt,
          reference: null,
        }),
      ])
    );
    await expect(
      inTenant(B, (db) =>
        policy.readSupplierComplianceSkips(db, B.organizationId, {
          goodsReceiptId: otherReceipt,
        })
      )
    ).resolves.toEqual([]);
    await expect(
      inTenant(A, (db) =>
        policy.readSupplierComplianceSkips(db, B.organizationId, {
          goodsReceiptId: receipt,
        })
      )
    ).resolves.toEqual([]);
  });
});
