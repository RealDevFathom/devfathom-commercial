import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  enrollPharmacyCounter,
  isPharmacyDeviceSecret,
  pharmacyDeviceSecretDueForRenewal,
  pharmacyDeviceSecretExpired,
  resolvePharmacyCounterBySecret,
  revokePharmacyCounter,
  rotatePharmacyCounterSecret,
  touchPharmacyCounter,
} from './offline-devices';

const scope = { organizationId: 'org-test', branchId: 'branch-test', actorId: 'actor-test' };
const id = 'device-test';
const now = new Date('2026-10-31T18:04:12.345Z');
const expiry = new Date('2026-11-30T18:04:12.345Z');
const day = 86_400_000;
const where = { organizationId_id: { organizationId: scope.organizationId, id } };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const current = {
  id,
  status: 'ACTIVE',
  revokedAt: null,
  deviceSecretHash: hash('pcd_old-fixture'),
  secretExpiresAt: new Date(now.getTime() + 1),
};

function mockDb() {
  const devices = {
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findFirstOrThrow: vi.fn(),
  };
  const query = vi.fn();
  const tx = { pharmacyRegisteredDevice: devices, $queryRaw: query };
  const transaction = vi.fn((work: (client: typeof tx) => unknown) => work(tx));
  const db = { ...tx, $transaction: transaction } as unknown as ScopedDb;
  return { db, devices, query, transaction };
}

describe('enrollPharmacyCounter', () => {
  it('trims a name at the caller limit and persists the hash, never the raw secret', async () => {
    const { db, devices } = mockDb();
    const device = { id };
    const name = 'C'.repeat(100);
    devices.create.mockResolvedValue(device);

    const enrolled = await enrollPharmacyCounter(db, scope, { name: ` ${name}\t` });

    expect(enrolled.device).toBe(device);
    expect(enrolled.secret).toMatch(/^pcd_[A-Za-z0-9_-]{43}$/);
    expect(devices.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        name,
        kind: 'PHARMACY_COUNTER',
        deviceSecretHash: hash(enrolled.secret),
        enrolledByActorId: scope.actorId,
      },
    });
  });

  it.each(['', ' \t\n'])('refuses a blank name %j before writing', async (name) => {
    const { db, devices } = mockDb();
    await expect(enrollPharmacyCounter(db, scope, { name })).rejects.toMatchObject({
      name: 'PharmacyDeviceError',
      reason: 'INVALID_NAME',
    });
    expect(devices.create).not.toHaveBeenCalled();
  });
});

describe('resolvePharmacyCounterBySecret', () => {
  it.each(['', 'pcd_', 'rdk_fixture', 'PCD_fixture'])('rejects %j before lookup', async (token) => {
    const { db, devices } = mockDb();
    expect(isPharmacyDeviceSecret(token)).toBe(false);
    expect(await resolvePharmacyCounterBySecret(db, token)).toBeNull();
    expect(devices.findUnique).not.toHaveBeenCalled();
  });

  it.each([null, { id, status: 'ACTIVE' }, { id, status: 'REVOKED' }])(
    'passes through %j from a fresh lookup by hash',
    async (row) => {
      const { db, devices } = mockDb();
      devices.findUnique.mockResolvedValue(row);
      const token = 'pcd_fixture';
      expect(isPharmacyDeviceSecret(token)).toBe(true);
      expect(await resolvePharmacyCounterBySecret(db, token)).toBe(row);
      expect(devices.findUnique).toHaveBeenCalledExactlyOnceWith({
        where: { deviceSecretHash: hash(token) },
      });
    }
  );
});

describe('rotatePharmacyCounterSecret', () => {
  it.each([
    ['a counter 1 ms before expiry', current.secretExpiresAt, true],
    ['a manager at expiry', now, false],
  ] as const)(
    'rotates for %s, replacing the hash and extending expiry from server time',
    async (_label, secretExpiresAt, requireUnexpired) => {
      const { db, devices, query, transaction } = mockDb();
      query.mockResolvedValue([{ ...current, secretExpiresAt }]);
      devices.update.mockResolvedValue({ id, secretExpiresAt: expiry });

      const result = await rotatePharmacyCounterSecret(db, scope, id, current.deviceSecretHash, {
        now,
        requireUnexpired,
      });

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.slice(1)).toEqual([id, scope.organizationId, scope.branchId]);
      expect(query.mock.calls[0]?.[0].join(' ')).toMatch(/FOR UPDATE/);
      expect(result).toMatchObject({ device: { id, secretExpiresAt: expiry } });
      expect(result.secret).toMatch(/^pcd_[A-Za-z0-9_-]{43}$/);
      expect(devices.update).toHaveBeenCalledExactlyOnceWith({
        where,
        data: { deviceSecretHash: hash(result.secret), secretExpiresAt: expiry },
      });
    }
  );

  it.each([
    ['no matching row', [], current.deviceSecretHash, 'NOT_FOUND'],
    ['revoked status', [{ ...current, status: 'REVOKED' }], current.deviceSecretHash, 'REVOKED'],
    ['revocation stamp', [{ ...current, revokedAt: now }], current.deviceSecretHash, 'REVOKED'],
    ['stale hash', [current], hash('pcd_previous-fixture'), 'STALE_ROTATION'],
    ['exact expiry', [{ ...current, secretExpiresAt: now }], current.deviceSecretHash, 'EXPIRED'],
    [
      'past expiry',
      [{ ...current, secretExpiresAt: new Date(now.getTime() - 1) }],
      current.deviceSecretHash,
      'EXPIRED',
    ],
  ] as const)('refuses %s without updating the row', async (_label, rows, expectedHash, reason) => {
    const { db, devices, query } = mockDb();
    query.mockResolvedValue(rows);
    await expect(
      rotatePharmacyCounterSecret(db, scope, id, expectedHash, { now, requireUnexpired: true })
    ).rejects.toMatchObject({ name: 'PharmacyDeviceError', reason });
    expect(devices.update).not.toHaveBeenCalled();
  });
});

describe('device check-in and revocation', () => {
  it('writes server time to lastSeenAt on the tenant composite key', async () => {
    const { db, devices } = mockDb();
    await expect(touchPharmacyCounter(db, scope, id, now)).resolves.toBeUndefined();
    expect(devices.update).toHaveBeenCalledExactlyOnceWith({ where, data: { lastSeenAt: now } });
  });

  it.each([0, 1])('returns the durable row when revocation updates %i rows', async (count) => {
    const { db, devices } = mockDb();
    const persisted = { id, status: 'REVOKED', revokedAt: new Date(now.getTime() - (1 - count)) };
    devices.findFirst.mockResolvedValue({ id });
    devices.updateMany.mockResolvedValue({ count });
    devices.findFirstOrThrow.mockResolvedValue(persisted);
    expect(await revokePharmacyCounter(db, scope, id, now)).toBe(persisted);
    expect(devices.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id, organizationId: scope.organizationId, branchId: scope.branchId },
      select: { id: true },
    });
    expect(devices.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id, organizationId: scope.organizationId, revokedAt: null },
      data: { status: 'REVOKED', revokedAt: now },
    });
    expect(devices.findFirstOrThrow).toHaveBeenCalledExactlyOnceWith({
      where: { id, organizationId: scope.organizationId },
    });
  });

  it('does not write when no device matches the revocation scope', async () => {
    const { db, devices } = mockDb();
    devices.findFirst.mockResolvedValue(null);
    await expect(revokePharmacyCounter(db, scope, '', now)).rejects.toMatchObject({
      reason: 'NOT_FOUND',
    });
    expect(devices.updateMany).not.toHaveBeenCalled();
  });
});

describe('credential time boundaries', () => {
  it.each([
    [-1, true, false],
    [0, true, false],
    [1, false, true],
    [7 * day, false, true],
    [7 * day + 1, false, false],
  ])('at %i ms remaining, expired=%s and renew=%s', (remaining, expired, renew) => {
    const device = { secretExpiresAt: new Date(now.getTime() + remaining) };
    expect(pharmacyDeviceSecretExpired(device, now)).toBe(expired);
    expect(pharmacyDeviceSecretDueForRenewal(device, now)).toBe(renew);
  });
});
