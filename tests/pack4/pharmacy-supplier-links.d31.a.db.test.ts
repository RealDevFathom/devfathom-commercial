// @vitest-environment node
import { expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  suite,
  blockSupplierWrites,
  deniedBranch,
  deniedCapability,
  deniedSupport,
  expectOpaque,
  inFixture,
  intercept,
  invalidLink,
  request,
  snapshot,
  staff,
  stoppedBeforeWrite,
} from './pharmacy-supplier-links.d31-fixture';

suite('D31 staff supplier-link caller boundaries on PostgreSQL 16', () => {
  for (const [name, call] of Object.entries(staff)) {
    it(`${name}: other business sees the same refusal as missing references`, () =>
      inFixture((db, f) =>
        expectOpaque(
          db,
          f,
          () => request(db, f.otherBusiness, (c) => call(c, f)),
          () => request(db, f.otherBusiness, (c) => call(c, f, true)),
          name === 'revoke' ? invalidLink : deniedBranch
        )
      ));

    it(`${name}: staff assigned elsewhere cannot act on this branch`, () =>
      inFixture((db, f) => {
        // Scope the lookup for revoke so this case does not execute the potential
        // existence disclosure in an unscoped request. See the guarded lookup case below.
        const actor =
          name === 'revoke' ? { ...f.otherBranch, branch: f.otherBranchId } : f.otherBranch;
        return expectOpaque(
          db,
          f,
          () => request(db, actor, (c) => call(c, f)),
          () => request(db, actor, (c) => call(c, f, true)),
          name === 'revoke' ? invalidLink : deniedBranch
        );
      }));

    it(`${name}: branch assignment alone does not grant procurement`, () =>
      inFixture((db, f) =>
        expectOpaque(
          db,
          f,
          () => request(db, f.unprivileged, (c) => call(c, f)),
          () => request(db, f.unprivileged, (c) => call(c, f, true)),
          deniedCapability
        )
      ));

    if (name === 'issue' || name === 'revoke') {
      it(`${name}: refuses a support session before reaching the resolver`, () =>
        inFixture((db, f) =>
          expectOpaque(
            db,
            f,
            () => request(db, f.support, (c) => call(c, f), blockSupplierWrites),
            () => request(db, f.support, (c) => call(c, f, true), blockSupplierWrites),
            deniedSupport
          )
        ));
    } else {
      // The support-session mutation policy lists this mutation as allowed, so a support
      // session reaches the guarded writer instead of being refused centrally.
      it(`${name}: a support session is allowed through to the writer`, () =>
        inFixture(async (db, f) => {
          const before = await snapshot(db, f);
          const outcome = await request(
            db,
            f.support,
            (c) => call(c, f),
            blockSupplierWrites
          ).catch((error: unknown) => error);
          expect(await snapshot(db, f)).toEqual(before);
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toBe(stoppedBeforeWrite);
          expect(outcome).not.toMatchObject(deniedSupport);
        })
      );
    }
  }

  // Revoke resolves a tenant-only link lookup before the caller's branch assignment is enforced.
  it.fails(
    'revoke: unscoped callers must not resolve link existence before applying branch visibility',
    () =>
      inFixture(async (db, f) => {
        const before = await snapshot(db, f);
        const guardedLookup = (tx: ScopedDb) =>
          intercept(
            tx,
            (delegate, operation, input) =>
              delegate === 'pharmacySupplierActionLink' &&
              operation === 'findFirst' &&
              !(input as { where?: { branchId?: unknown } }).where?.branchId
          );
        // No lookup is permitted against a real link: the guard stops the tenant-only query
        // before asking PostgreSQL whether even this deliberately absent link exists.
        const outcome = await request(
          db,
          f.otherBranch,
          (c) => staff.revoke(c, f, true),
          guardedLookup
        ).catch((error: unknown) => error);
        expect(await snapshot(db, f)).toEqual(before);
        expect(outcome).toMatchObject(invalidLink);
      })
  );

  for (const name of ['createRelationship', 'issue'] as const) {
    it(`${name}: an identical retry leaves the first write intact`, () =>
      inFixture(async (db, f) => {
        const table = name === 'issue' ? 'links' : 'relationships';
        const before = await snapshot(db, f);
        await request(db, f.assigned, (c) => staff[name](c, f));
        const beforeReplay = await snapshot(db, f);
        expect(beforeReplay[0]![table]).toHaveLength(before[0]![table].length + 1);
        await expect(request(db, f.assigned, (c) => staff[name](c, f))).rejects.toMatchObject({
          code: 'CONFLICT',
        });
        expect(await snapshot(db, f)).toEqual(beforeReplay);
      }));
  }

  // A second revocation overwrites revokedAt rather than preserving the initial revocation.
  // The clock is advanced explicitly so the overwrite is visible without waiting.
  it.fails('revoke: an identical retry preserves the first revocation timestamp', () =>
    inFixture(async (db, f) => {
      const first = await request(db, f.assigned, (c) => staff.revoke(c, f));
      expect(first.revokedAt).toBeInstanceOf(Date);
      const beforeReplay = await snapshot(db, f);
      vi.useFakeTimers({ toFake: ['Date'], now: first.revokedAt!.getTime() + 60_000 });
      try {
        await request(db, f.assigned, (c) => staff.revoke(c, f));
      } finally {
        vi.useRealTimers();
      }
      expect(await snapshot(db, f)).toEqual(beforeReplay);
    })
  );

  // Manual evidence relies on the unique key but never returns the original row on replay.
  it.fails(
    'recordManual: a same-key replay returns the original evidence and appends nothing',
    () =>
      inFixture(async (db, f) => {
        const first = await request(db, f.assigned, (c) => staff.recordManual(c, f));
        const beforeReplay = await snapshot(db, f);
        expect(
          beforeReplay[0]!.submissions.filter((row) => row.idempotencyKey === 'd31-manual')
        ).toEqual([expect.objectContaining({ id: first.id })]);
        const replay = await request(db, f.assigned, (c) => staff.recordManual(c, f)).catch(
          (error: unknown) => error
        );
        expect(await snapshot(db, f)).toEqual(beforeReplay);
        expect(replay).toEqual(first);
      })
  );

  // Approval has no replay check, so retrying records two approval rows for one decision.
  it.fails('approveProposal: retrying the same decision leaves one approval', () =>
    inFixture(async (db, f) => {
      const before = await snapshot(db, f);
      await request(db, f.assigned, (c) => staff.approveProposal(c, f));
      const beforeReplay = await snapshot(db, f);
      expect(beforeReplay[0]!.approvals).toHaveLength(before[0]!.approvals.length + 1);
      await request(db, f.assigned, (c) => staff.approveProposal(c, f));
      expect(await snapshot(db, f)).toEqual(beforeReplay);
    })
  );
});
