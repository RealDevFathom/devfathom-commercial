import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { cutOver, hashArchiveBytes, PharmacyCutoverError, recordLegacyArchive } from './cutover';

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
