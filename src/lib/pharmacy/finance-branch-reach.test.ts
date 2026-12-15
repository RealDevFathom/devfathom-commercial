import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { reachFakes, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import {
  reachedBranchFilter,
  reachedBranchIds,
  requireFinanceBranchReach,
} from './finance-branch-reach';

/**
 * OW4: finance, accounts and reports act on one branch at a time. A role ADMIN or an
 * `admin:access` holder reaches only the branches they are assigned to; the owner and a holder of
 * the all-branches grant reach every branch.
 */
const actor = { organizationId: 'org_1', actorId: 'user_1' };
const refusal = { code: 'FORBIDDEN' as const, message: 'Branch is outside your finance scope.' };

function db(kind: ReachKind, assigned: string[] = []) {
  return reachFakes(kind, { branches: ['b1', 'b2'], assigned }) as unknown as ScopedDb;
}

describe('requireFinanceBranchReach', () => {
  it('refuses a role ADMIN assigned to another branch, with the surface’s own refusal', async () => {
    await expect(
      requireFinanceBranchReach(db('admin', ['b1']), actor, 'b2', refusal)
    ).rejects.toMatchObject(refusal);
  });

  it('refuses a role ADMIN with no assignment, and a branch that does not exist alike', async () => {
    const none = await requireFinanceBranchReach(db('admin'), actor, 'b1', refusal).catch(
      (error) => error
    );
    const absent = await requireFinanceBranchReach(
      db('admin', ['b1']),
      actor,
      'nowhere',
      refusal
    ).catch((error) => error);
    expect(none.message).toBe(absent.message);
  });

  it('admits the assigned administrator at their branch only', async () => {
    await expect(
      requireFinanceBranchReach(db('admin', ['b1']), actor, 'b1', refusal)
    ).resolves.toBeUndefined();
    await expect(
      requireFinanceBranchReach(db('staff', ['b1']), actor, 'b2', refusal)
    ).rejects.toMatchObject(refusal);
  });

  it.each(['owner', 'holder'] as const)('admits the %s at any active branch', async (kind) => {
    for (const branch of ['b1', 'b2'])
      await expect(
        requireFinanceBranchReach(db(kind), actor, branch, refusal)
      ).resolves.toBeUndefined();
    await expect(
      requireFinanceBranchReach(db(kind), actor, 'nowhere', refusal)
    ).rejects.toMatchObject(refusal);
  });

  it('refuses a suspended person outright, whatever they are or are assigned to', async () => {
    const suspended = reachFakes('owner', {
      branches: ['b1'],
      status: 'SUSPENDED',
    }) as unknown as ScopedDb;
    await expect(requireFinanceBranchReach(suspended, actor, 'b1', refusal)).rejects.toMatchObject(
      refusal
    );
  });
});

describe('reachedBranchFilter and reachedBranchIds', () => {
  it('offer a mere administrator only their assigned branches', async () => {
    const reaches = await reachedBranchFilter(db('admin', ['b2']), actor);
    expect(['b1', 'b2'].filter(reaches)).toEqual(['b2']);
    expect(await reachedBranchIds(db('admin', ['b2']), actor)).toEqual(['b2']);
  });

  it.each(['owner', 'holder'] as const)('offer the %s every active branch', async (kind) => {
    const reaches = await reachedBranchFilter(db(kind), actor);
    expect(['b1', 'b2'].filter(reaches)).toEqual(['b1', 'b2']);
    expect(await reachedBranchIds(db(kind), actor)).toEqual(['b1', 'b2']);
  });
});
