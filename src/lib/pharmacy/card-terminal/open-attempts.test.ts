import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  anyCardTerminalTender,
  countOpenCardTerminalAttempts,
  OPEN_ATTEMPT_STATUSES,
} from './open-attempts';

const scope = { organizationId: 'synthetic-business', branchId: 'synthetic-branch' };
const statuses = [
  'CREATED',
  'SENT',
  'UNKNOWN',
  'APPROVED',
  'MANUAL_REVIEW',
  'LATE_APPROVAL_REVIEW',
];

function mockCount(value: number) {
  const count = vi.fn().mockResolvedValue(value);
  return { count, db: { pharmacyCardTerminalAttempt: { count } } as unknown as ScopedDb };
}

describe('countOpenCardTerminalAttempts', () => {
  it('shares an immutable list of just the states that hold a bill', () => {
    expect(OPEN_ATTEMPT_STATUSES).toEqual(statuses);
    expect(Object.isFrozen(OPEN_ATTEMPT_STATUSES)).toBe(true);
  });

  it.each([0, 1, 2147483647])(
    'returns %d for the exact branch, tenant and business date',
    async (value) => {
      const { count, db } = mockCount(value);
      const businessDate = new Date('2026-11-18T00:00:00Z');
      await expect(countOpenCardTerminalAttempts(db, scope, businessDate)).resolves.toBe(value);
      expect(count).toHaveBeenCalledExactlyOnceWith({
        where: { ...scope, businessDate, status: { in: statuses } },
      });
    }
  );
});

describe('anyCardTerminalTender', () => {
  const excluded = [
    { id: 'manual-card', type: 'CARD', provider: 'MANUAL_TERMINAL' },
    { id: 'manual-wallet', type: 'WALLET', provider: 'MANUAL_MERCHANT' },
    { id: 'manual-provider', type: 'CARD', provider: 'MANUAL_MERCHANT' },
    { id: 'sandbox', type: 'CARD', provider: 'LOCAL_TOKEN_SANDBOX' },
    { id: 'prepaid', type: 'CARD', provider: 'CUSTOMER_PREPAID' },
    { id: 'mock', type: 'CARD', provider: 'MOCK' },
    { id: 'cash', type: 'CASH', provider: 'FAKE_TERMINAL' },
    { id: 'wallet-with-provider', type: 'WALLET', provider: 'FAKE_TERMINAL' },
    { id: 'missing-type', provider: 'FAKE_TERMINAL' },
    { id: 'null-type', type: null, provider: 'FAKE_TERMINAL' },
    { id: 'missing-provider', type: 'CARD' },
    { id: 'null-provider', type: 'CARD', provider: null },
  ];

  it('short-circuits without a database lookup for an empty list', async () => {
    const { count, db } = mockCount(1);
    await expect(anyCardTerminalTender(db, scope, [])).resolves.toBe(false);
    expect(count).not.toHaveBeenCalled();
  });

  it.each(excluded)('excludes $id without querying', async (tender) => {
    const { count, db } = mockCount(1);
    await expect(anyCardTerminalTender(db, scope, [tender])).resolves.toBe(false);
    expect(count).not.toHaveBeenCalled();
  });

  it.each([
    [0, false],
    [1, true],
    [2, true],
  ] as const)('requires a scoped link and maps a count of %d to %s', async (value, expected) => {
    const { count, db } = mockCount(value);
    await expect(
      anyCardTerminalTender(db, scope, [
        ...excluded,
        { id: 'candidate-a', type: 'CARD', provider: 'FAKE_TERMINAL' },
        { id: 'candidate-b', type: 'CARD', provider: 'FAKE_TERMINAL_OTHER' },
      ])
    ).resolves.toBe(expected);
    expect(count).toHaveBeenCalledExactlyOnceWith({
      where: { ...scope, tenderId: { in: ['candidate-a', 'candidate-b'] } },
    });
  });
});
