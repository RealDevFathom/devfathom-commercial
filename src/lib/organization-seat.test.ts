import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import {
  lockOrganizationSeat,
  lockPlatformOrganizationSeat,
  OrganizationSeatLimitError,
} from './organization-seat';

function fixture() {
  const lock = vi.fn().mockResolvedValue([{ id: 'org_a', seatLimit: 2, platformAdmin: 'true' }]);
  const findFirst = vi.fn().mockResolvedValue(null);
  const count = vi.fn().mockResolvedValue(2);
  const aggregate = vi.fn().mockResolvedValue({ _max: { seatLimit: 3 } });
  const tx = {
    $queryRaw: lock,
    user: { findFirst, count },
    platformContract: { aggregate },
  } as unknown as Prisma.TransactionClient;
  return { tx, lock, findFirst, count, aggregate };
}

describe('organization seat reservation', () => {
  it('checks a new tenant user under the organization lock using the effective limit', async () => {
    const { tx, lock, count, aggregate } = fixture();
    await lockOrganizationSeat(tx, 'org_a', 3);
    expect(lock.mock.calls[0]![0].join('')).toContain('FOR UPDATE');
    expect(lock.mock.calls[0]![1]).toBe('org_a');
    expect(lock).toHaveBeenCalledBefore(count);
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('does not exempt a user from another tenant, even with platform visibility', async () => {
    const { tx, lock, findFirst, count, aggregate } = fixture();
    aggregate.mockResolvedValue({ _max: { seatLimit: null } });
    await expect(lockPlatformOrganizationSeat(tx, 'org_a', 'org_b_user')).rejects.toBeInstanceOf(
      OrganizationSeatLimitError
    );
    expect(lock).toHaveBeenCalledBefore(findFirst);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'org_b_user', organizationId: 'org_a' },
      select: { status: true },
    });
    expect(count).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'org_a', status: { in: ['ACTIVE', 'ON_LEAVE', 'INVITED'] } },
    });
  });

  it.each(['ACTIVE', 'ON_LEAVE', 'INVITED'])(
    'reuses a locked %s seat at capacity',
    async (status) => {
      const { tx, findFirst, count } = fixture();
      findFirst.mockResolvedValue({ status });
      await lockOrganizationSeat(tx, 'org_a', 2, 'member');
      expect(count).not.toHaveBeenCalled();
    }
  );

  it('checks INACTIVE against the current live contracts on the same platform client', async () => {
    const { tx, findFirst, aggregate, count } = fixture();
    findFirst.mockResolvedValue({ status: 'INACTIVE' });
    await lockPlatformOrganizationSeat(tx, 'org_a', 'member');
    expect(aggregate).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: 'org_a',
        status: { in: ['ACTIVE', 'GRACE', 'RENEWAL_DUE'] },
        startDate: { lte: expect.any(Date) },
        OR: [{ endDate: { gte: expect.any(Date) } }, { graceUntil: { gte: expect.any(Date) } }],
      },
      _max: { seatLimit: true },
    });
    expect(count).toHaveBeenCalledOnce();
  });

  it('keeps the organization baseline when a contract grants fewer seats', async () => {
    const { tx, count, aggregate } = fixture();
    count.mockResolvedValue(1);
    aggregate.mockResolvedValue({ _max: { seatLimit: 1 } });
    await lockPlatformOrganizationSeat(tx, 'org_a');
  });

  it('refuses to check platform contracts without platform visibility', async () => {
    const { tx, lock, aggregate } = fixture();
    lock.mockResolvedValue([{ id: 'org_a', seatLimit: 2, platformAdmin: 'false' }]);
    await expect(lockPlatformOrganizationSeat(tx, 'org_a')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(aggregate).not.toHaveBeenCalled();
  });

  it('refuses a missing organization before counting', async () => {
    const { tx, lock, count } = fixture();
    lock.mockResolvedValue([]);
    await expect(lockOrganizationSeat(tx, 'org_a', 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(count).not.toHaveBeenCalled();
  });
});
