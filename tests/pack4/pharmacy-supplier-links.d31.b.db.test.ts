// @vitest-environment node
import { expect, it } from 'vitest';
import {
  suite,
  blockSupplierWrites,
  deniedSupport,
  expectOpaque,
  inFixture,
  intercept,
  invalidLink,
  missingToken,
  request,
  snapshot,
  tokenCalls,
} from './pharmacy-supplier-links.d31-fixture';

suite('D31 public supplier-link caller boundaries on PostgreSQL 16', () => {
  for (const [name, call] of Object.entries(tokenCalls)) {
    it(`${name}: the valid supplier token reveals nothing in another signed-in business`, () =>
      inFixture((db, f) =>
        expectOpaque(
          db,
          f,
          () => request(db, f.otherBusiness, (c) => call(c, f.token)),
          () => request(db, f.otherBusiness, (c) => call(c, missingToken)),
          invalidLink
        )
      ));

    it(`${name}: branch-scoped signed-in staff cannot use a token for a different branch`, () =>
      inFixture((db, f) => {
        const actor = { ...f.otherBranch, branch: f.otherBranchId };
        return expectOpaque(
          db,
          f,
          () => request(db, actor, (c) => call(c, f.token)),
          () => request(db, actor, (c) => call(c, missingToken)),
          invalidLink
        );
      }));

    // The public resolver has no signed-in staff assignment check before token access.
    it.fails(
      `${name}: an unscoped signed-in user assigned elsewhere is refused before token access`,
      () =>
        inFixture(async (db, f) => {
          const before = await snapshot(db, f);
          const outcome = await request(
            db,
            f.otherBranch,
            (c) => call(c, f.token),
            (tx) =>
              intercept(
                tx,
                (delegate) => delegate === 'pharmacySupplierActionLink' || delegate === '$queryRaw'
              )
          ).catch((error: unknown) => error);
          expect(await snapshot(db, f)).toEqual(before);
          expect(outcome).toMatchObject(invalidLink);
        })
    );

    it(`${name}: a signed-in user without the bearer right gets the same generic refusal`, () =>
      inFixture((db, f) =>
        expectOpaque(
          db,
          f,
          () => request(db, f.unprivileged, (c) => call(c, missingToken)),
          () => request(db, f.assigned, (c) => call(c, missingToken)),
          invalidLink
        )
      ));
  }

  // Public submit has no support-session refusal metadata and reaches the guarded resolver.
  it.fails(
    'submit: a support session with a supplier token is refused before evidence is written',
    () =>
      inFixture(async (db, f) => {
        const before = await snapshot(db, f);
        const outcome = await request(
          db,
          f.support,
          (c) => tokenCalls.submit(c, f.token),
          blockSupplierWrites
        ).catch((error: unknown) => error);
        expect(await snapshot(db, f)).toEqual(before);
        expect(outcome).toMatchObject(deniedSupport);
      })
  );

  it('get: returns the linked order only with the valid bearer right', () =>
    inFixture(async (db, f) => {
      const before = await snapshot(db, f);
      const page = await request(db, { org: f.assigned.org, branch: f.branch }, (c) =>
        tokenCalls.get(c, f.token)
      );
      expect(page).toMatchObject({ reference: f.linkedOrder, buyerBranch: { name: f.branch } });
      expect(await snapshot(db, f)).toEqual(before);
    }));

  it('submit: anonymous same-key retry returns the original evidence without a second row', () =>
    inFixture(async (db, f) => {
      const anonymous = { org: f.assigned.org, branch: f.branch };
      const first = await request(db, anonymous, (c) => tokenCalls.submit(c, f.token));
      const beforeReplay = await snapshot(db, f);
      expect(first).toEqual({ id: expect.any(String), kind: 'ACKNOWLEDGEMENT', version: 1 });
      expect(
        beforeReplay[0]!.submissions.filter((row) => row.idempotencyKey === 'd31-submit')
      ).toEqual([expect.objectContaining({ id: first.id })]);
      await expect(request(db, anonymous, (c) => tokenCalls.submit(c, f.token))).resolves.toEqual(
        first
      );
      expect(await snapshot(db, f)).toEqual(beforeReplay);
    }));
});
