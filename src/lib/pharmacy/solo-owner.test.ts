import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { actorIsPharmacyOwner } from './procurement-access';
import { isSoloPharmacyOwner } from './solo-owner';

vi.mock('./procurement-access', () => ({
  actorIsPharmacyOwner: vi.fn(),
}));

const input = {
  organizationId: 'synthetic-pharmacy',
  actorOrganizationId: 'synthetic-pharmacy',
  actorId: 'synthetic-owner',
};

function fixture(liveOwner: boolean, memberIds: string[]) {
  const members = vi.fn().mockResolvedValue(memberIds.map((id) => ({ id })));
  const db = { user: { findMany: members } } as unknown as ScopedDb;
  const lookupOwner = vi.mocked(actorIsPharmacyOwner).mockReset().mockResolvedValue(liveOwner);
  return { db, members, lookupOwner };
}

describe('isSoloPharmacyOwner', () => {
  it.each(['other-pharmacy', '', null, undefined])(
    'refuses session organization %s without any database lookup',
    async (actorOrganizationId) => {
      const { db, members, lookupOwner } = fixture(true, [input.actorId]);

      await expect(isSoloPharmacyOwner(db, { ...input, actorOrganizationId })).resolves.toBe(false);
      expect(lookupOwner).not.toHaveBeenCalled();
      expect(members).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-owner even when the session role is ADMIN and skips the member lookup', async () => {
    const { db, members, lookupOwner } = fixture(false, [input.actorId]);

    await expect(isSoloPharmacyOwner(db, { ...input, role: 'ADMIN' })).resolves.toBe(false);
    expect(lookupOwner).toHaveBeenCalledExactlyOnceWith(db, input.organizationId, input.actorId);
    expect(members).not.toHaveBeenCalled();
  });

  it('accepts the only active member when live data identifies the actor as an owner', async () => {
    const { db, members, lookupOwner } = fixture(true, [input.actorId]);

    await expect(isSoloPharmacyOwner(db, { ...input, role: 'EMPLOYEE' })).resolves.toBe(true);
    expect(lookupOwner).toHaveBeenCalledExactlyOnceWith(db, input.organizationId, input.actorId);
    expect(members).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: input.organizationId, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
      select: { id: true },
      take: 2,
    });
  });

  it.each([
    { label: 'zero rows', ids: [] },
    { label: 'only a different member', ids: ['other-member'] },
    { label: 'two members with the actor first', ids: [input.actorId, 'other-member'] },
    { label: 'two members with the actor second', ids: ['other-member', input.actorId] },
  ])('refuses $label', async ({ ids }) => {
    const { db } = fixture(true, ids);

    await expect(isSoloPharmacyOwner(db, input)).resolves.toBe(false);
  });
});
