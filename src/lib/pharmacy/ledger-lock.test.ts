import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { lockPharmacyLedgerScope, pharmacyLedgerLockKey } from './ledger-lock';

const scope = { organizationId: 'org-synthetic', branchId: 'branch-synthetic' };

describe('pharmacyLedgerLockKey', () => {
  it('uses the same namespaced key for the same scope and separates both dimensions', () => {
    expect(pharmacyLedgerLockKey(scope)).toBe('pharmacy-ledger:org-synthetic:branch-synthetic');
    expect(pharmacyLedgerLockKey({ ...scope })).toBe(pharmacyLedgerLockKey(scope));
    expect(pharmacyLedgerLockKey({ ...scope, branchId: 'branch-other' })).not.toBe(
      pharmacyLedgerLockKey(scope)
    );
    expect(pharmacyLedgerLockKey({ ...scope, organizationId: 'org-other' })).not.toBe(
      pharmacyLedgerLockKey(scope)
    );
  });

  it('preserves both positions for empty identifiers and a maximum-length tenant identifier', () => {
    expect(pharmacyLedgerLockKey({ organizationId: '', branchId: '' })).toBe('pharmacy-ledger::');
    const organizationId = 'o'.repeat(128);
    expect(pharmacyLedgerLockKey({ organizationId, branchId: scope.branchId })).toBe(
      `pharmacy-ledger:${organizationId}:branch-synthetic`
    );
  });
});

describe('lockPharmacyLedgerScope', () => {
  it.each([
    ['default', undefined, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))'],
    ['exclusive', 'exclusive', 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))'],
    [
      'shared',
      'shared',
      'SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))::text AS locked',
    ],
  ] as const)('binds the same key using the %s transaction lock', async (_label, mode, text) => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    await expect(
      lockPharmacyLedgerScope({ $queryRaw: queryRaw } as unknown as ScopedDb, scope, mode)
    ).resolves.toBeUndefined();
    expect(queryRaw).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text,
        values: ['pharmacy-ledger:org-synthetic:branch-synthetic'],
      })
    );
  });

  it('propagates a database refusal to the posting transaction', async () => {
    const refusal = new Error('Synthetic lock timeout');
    const queryRaw = vi.fn().mockRejectedValue(refusal);
    await expect(
      lockPharmacyLedgerScope({ $queryRaw: queryRaw } as unknown as ScopedDb, scope)
    ).rejects.toBe(refusal);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});
