import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  cutOver,
  cutoverWindowTransactionCount,
  hashArchiveBytes,
  PharmacyCutoverError,
  recordLegacyArchive,
  rollBack,
} from './cutover';

const scope = {
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  actorId: 'synthetic-actor',
};

describe('cutover archive identity', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ])('hashes %j as standard SHA-256 for both strings and bytes', (text, digest) => {
    expect(hashArchiveBytes(text)).toBe(digest);
    expect(hashArchiveBytes(Buffer.from(text, 'utf8'))).toBe(digest);
  });

  it('hashes only the view bytes and preserves UTF-8 content byte for byte', () => {
    const bytes = Uint8Array.from([0x78, 0xc3, 0xa9, 0x79]);
    expect(hashArchiveBytes(bytes.subarray(1, 3))).toBe(hashArchiveBytes('é'));
    expect(hashArchiveBytes(bytes)).not.toBe(hashArchiveBytes('é'));
    expect(hashArchiveBytes('e\u0301')).not.toBe(hashArchiveBytes('é'));
  });

  it.each([
    { bytes: '', size: BigInt(0) },
    { bytes: 'Aé🚀', size: BigInt(7) },
    { bytes: Uint8Array.from([10, 0, 255, 23]).subarray(1, 3), size: BigInt(2) },
  ])(
    'records an archive reference with byteSize $size, never archive contents',
    async ({ bytes, size }) => {
      const created = { id: 'synthetic-archive' };
      const findFirst = vi.fn().mockResolvedValue(null);
      const create = vi.fn().mockResolvedValue(created);
      const db = { pharmacyLegacyArchive: { findFirst, create } } as unknown as ScopedDb;
      const label = 'Synthetic handover';
      const storageLocation = '/synthetic/archive.bak';
      const contentHash = hashArchiveBytes(bytes);
      await expect(recordLegacyArchive(db, scope, { bytes, label, storageLocation })).resolves.toBe(
        created
      );
      expect(findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { organizationId: scope.organizationId, contentHash },
      });
      expect(create).toHaveBeenCalledExactlyOnceWith({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          label,
          storageLocation,
          byteSize: size,
          contentHash,
          archivedByActorId: scope.actorId,
        },
      });
    }
  );
});

describe('cutover window input', () => {
  it.each([0, -1])(
    'rejects a %i ms rollback window before making database queries',
    async (windowMs) => {
      const findMany = vi.fn();
      const findFirst = vi.fn();
      const create = vi.fn();
      const db = {
        pharmacyCutoverEvent: { findMany, create },
        pharmacyLegacyArchive: { findFirst },
      } as unknown as ScopedDb;
      const effectiveAt = new Date('2026-09-10T00:00:00.000Z');
      const result = cutOver(db, scope, {
        effectiveAt,
        rollbackDeadline: new Date(effectiveAt.getTime() + windowMs),
        legacyArchiveId: 'synthetic-archive',
        reason: 'Synthetic go-live',
      });
      await expect(result).rejects.toBeInstanceOf(PharmacyCutoverError);
      await expect(result).rejects.toMatchObject({ reason: 'INVALID_WINDOW' });
      expect(findMany).not.toHaveBeenCalled();
      expect(findFirst).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );
});

describe('rollback and window bounds', () => {
  afterEach(() => vi.useRealTimers());

  const effectiveAt = new Date('2026-09-10T00:00:00.000Z');
  const cutoverRow = {
    id: 'synthetic-cutover',
    kind: 'CUTOVER',
    effectiveAt,
    rollbackDeadline: new Date('2026-09-20T00:00:00.000Z'),
    legacyArchiveId: 'synthetic-archive',
  };

  it('refuses a rollback dated before the cutover took effect, writing nothing', async () => {
    const create = vi.fn();
    const db = {
      pharmacyCutoverEvent: { findMany: vi.fn().mockResolvedValue([cutoverRow]), create },
    } as unknown as ScopedDb;
    const result = rollBack(db, scope, {
      at: new Date(effectiveAt.getTime() - 1),
      reason: 'Synthetic rollback',
    });
    await expect(result).rejects.toMatchObject({ reason: 'ROLLBACK_BEFORE_CUTOVER' });
    await expect(result).rejects.toThrow('before the cutover');
    expect(create).not.toHaveBeenCalled();
  });

  it('still allows a rollback at the exact cutover instant', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'synthetic-rollback' });
    const db = {
      pharmacyCutoverEvent: { findMany: vi.fn().mockResolvedValue([cutoverRow]), create },
    } as unknown as ScopedDb;
    await rollBack(db, scope, { at: effectiveAt, reason: 'Synthetic rollback' });
    expect(create).toHaveBeenCalledOnce();
  });

  it('bounds the open window at now when no rollback exists', async () => {
    const now = new Date('2026-09-15T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const count = vi.fn().mockResolvedValue(3);
    const findFirst = vi.fn().mockResolvedValueOnce(cutoverRow).mockResolvedValueOnce(null);
    const db = {
      pharmacyCutoverEvent: { findFirst },
      pharmacySale: { count },
    } as unknown as ScopedDb;
    await expect(cutoverWindowTransactionCount(db, scope, cutoverRow.id)).resolves.toBe(3);
    expect(count.mock.calls[0]?.[0].where.createdAt).toEqual({ gte: effectiveAt, lte: now });
  });
});
