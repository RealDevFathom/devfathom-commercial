import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { listConvertedBranchAccess } from './converted-branch-access';

function dbFor(actor: { role: string }) {
  const overrides = vi.fn(async () => []);
  const members = vi.fn(async () => []);
  const db = {
    user: {
      findFirst: vi.fn(async () => ({
        id: 'actor',
        status: 'ACTIVE',
        role: actor.role,
        organizationRole: { key: 'owner', isSystem: true, permissions: [] },
        permissionOverrides: [],
      })),
      findMany: members,
    },
    userPermissionOverride: { findMany: overrides },
  };
  return { db: db as never, overrides, members };
}
const input = { organizationId: 'org', actorId: 'actor', supportSession: false };

describe('listConvertedBranchAccess owner definition', () => {
  it('shows nothing to all-capability access that is not role ADMIN', async () => {
    const { db, overrides, members } = dbFor({ role: 'EMPLOYEE' });
    await expect(listConvertedBranchAccess(db, input)).resolves.toEqual({
      converted: [],
      notConverted: [],
      withoutBranchLimit: [],
    });
    expect(overrides).not.toHaveBeenCalled();
    expect(members).not.toHaveBeenCalled();
  });

  it('reads the review for the owner (all-capability access and role ADMIN)', async () => {
    const { db, overrides } = dbFor({ role: 'ADMIN' });
    await listConvertedBranchAccess(db, input);
    expect(overrides).toHaveBeenCalled();
  });
});
