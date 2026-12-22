// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { pharmacySalesRouter } from '@/server/routers/pharmacy-sales';
import { BILL_DISCOUNT_CHANGE_REFUSED } from '@/lib/pharmacy/bill-discount-service';
import { MAX_DISCOUNT_CHANGE_REFUSED } from '@/lib/pharmacy/smart-discount-service';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { salesInputs, type Procedure } from './pharmacy-sales.d27.a';
import {
  call,
  caller,
  databaseUrl,
  foreign,
  home,
  missing,
  noRights,
  org,
  otherStaff,
  outcome,
  owner,
  request,
  requestId,
  verifyRoles,
  sibling,
  staff,
  writes,
} from './pharmacy-sales.d27.b';

// Keep refusal audits out of the row-change oracle. The existing audit-policy suite checks them.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
// Stop at the simulator boundary even on an ordinary database where the simulator is disabled.
vi.mock('@/lib/pharmacy/payment-sandbox', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/payment-sandbox')>()),
  executeSandboxPayment: vi.fn(() => {
    throw new Error('D27 stopped before business operation');
  }),
}));
vi.mock('@/lib/pharmacy/receipt-logo', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/receipt-logo')>()),
  uploadReceiptLogo: vi.fn(() => {
    throw new Error('D27 stopped before storage');
  }),
}));

const cases = Object.keys(salesInputs(home, missing, requestId)) as Procedure[];
const mutations = cases.filter(
  (name) => pharmacySalesRouter._def.procedures[name]._def.type === 'mutation'
);
const noBranch = new Set<Procedure>([
  'counterBranches',
  'dayCloseBranches',
  'settlementAccess',
  'refundAccess',
  'counterKeymap',
  'counterSaveKeymap',
]);
const branchCases = cases.filter((name) => !noBranch.has(name));
const ownerRefusals = {
  saveDiscountMaximum: MAX_DISCOUNT_CHANGE_REFUSED,
  saveBillDiscountSetting: BILL_DISCOUNT_CHANGE_REFUSED,
  saveCounterDefaultSaleUnit: 'Only the owner can change the starting sale unit.',
  saveCounterPaymentDetails: 'Only the owner can change the payment details requirement.',
} satisfies Partial<Record<Procedure, string>>;
const ownerSettings = new Set<Procedure>(Object.keys(ownerRefusals) as Procedure[]);
const noCapability = new Set<Procedure>([
  'billDiscountSetting',
  'discountMaximum',
  'counterLotOptions',
  'drawerStatus',
  'substituteProposals',
]);

// These procedures scope the branch to the organization without checking this employee's assignment.
// Stop at the first business operation. No foreign-branch data or provider is used as a demonstration.
const missingAssignment = new Set<Procedure>([
  'discountMaximum',
  'billDiscountSetting',
  'saveManualPaymentSettings',
  'khataReminderSettings',
  'saveKhataReminderSettings',
  'saveDiscountPolicy',
  'sandboxPayment',
  'customerDirectory',
  'counterEvidence',
  'dailyCloseEvidence',
  'counterSaveReceiptFormat',
  'counterUploadReceiptLogo',
]);

function guardOnly(db: ScopedDb): ScopedDb {
  const stop = () => {
    throw new Error('D27 stopped before business operation');
  };
  const scoped = new Proxy(db, {
    get(target, property) {
      if (property === '$transaction') return (run: (tx: ScopedDb) => unknown) => run(scoped);
      if (property === 'user')
        return {
          findFirst: target.user.findFirst.bind(target.user),
          findUnique: target.user.findUnique.bind(target.user),
        };
      if (property === 'pharmacyBranchAssignment')
        return {
          findMany: target.pharmacyBranchAssignment.findMany.bind(target.pharmacyBranchAssignment),
          findFirst: target.pharmacyBranchAssignment.findFirst.bind(
            target.pharmacyBranchAssignment
          ),
        };
      if (property === 'pharmacyBranch')
        return {
          updateMany: stop,
          findMany: (args: Parameters<typeof target.pharmacyBranch.findMany>[0]) =>
            args?.select?.id && Object.keys(args.select).length === 1
              ? target.pharmacyBranch.findMany(args)
              : stop(),
          findFirst: (args: Parameters<typeof target.pharmacyBranch.findFirst>[0]) =>
            args?.select?.id && Object.keys(args.select).length === 1
              ? target.pharmacyBranch.findFirst(args)
              : stop(),
        };
      return stop();
    },
  });
  return scoped;
}

const existingCounterReads = new Set<Procedure>([
  'counterSearch',
  'customerSnapshot',
  'counterLotOptions',
  'drawerStatus',
  'substituteProposals',
  'tenderOutcome',
  'upsellSuggestions',
  'authenticatePack',
]);
const existingForeign = new Set<Procedure>([
  'drawerStatus',
  'openDrawer',
  'drawerMovement',
  'closeDrawer',
  'dailyClose',
  'closePreview',
  'closeDay',
  'tender',
  'refundTender',
]);
const existingGrants = new Set<Procedure>(['upsellSuggestions', 'linkRestockRecoveries']);
const regularSibling = branchCases.filter(
  (name) =>
    !missingAssignment.has(name) &&
    !existingCounterReads.has(name) &&
    name !== 'linkRestockRecoveries'
);

describe.skipIf(!databaseUrl)('D27 pharmacy sales boundaries', () => {
  beforeAll(async () => {
    await verifyRoles();
    expect(cases.toSorted()).toEqual(Object.keys(pharmacySalesRouter._def.procedures).sort());
    expect(cases.toSorted()).toEqual(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((k) => k.startsWith('pharmacySales.'))
        .map((k) => k.slice('pharmacySales.'.length))
        .sort()
    );
    const inputs = salesInputs(home, missing, requestId);
    for (const name of cases) {
      const [schema] = pharmacySalesRouter._def.procedures[name]._def.inputs;
      if (schema && 'safeParse' in schema && typeof schema.safeParse === 'function') {
        const parsed = schema.safeParse(inputs[name]);
        expect(parsed.success, name + ' ' + String(parsed.error ?? '')).toBe(true);
        if (mutations.includes(name)) expect(schema.safeParse(undefined).success, name).toBe(false);
      }
    }
  }, 60000);

  it.each(branchCases.filter((name) => !existingForeign.has(name)))(
    '%s conceals a foreign branch exactly as an absent branch',
    async (name) => {
      await request(owner, async (db, api) => {
        const before = await writes(db);
        const denied = await outcome(call(api, name, foreign));
        expect(denied).toEqual(await outcome(call(caller(guardOnly(db), owner), name, missing)));
        if (name === 'dayReopenAccess') expect(denied).toEqual({ value: { authorized: false } });
        else
          expect(denied).toMatchObject({
            code: expect.stringMatching(/^(FORBIDDEN|BAD_REQUEST)$/),
            message: expect.stringMatching(
              /^(Branch is outside your scope\.|That record is not in this workspace\.)$/
            ),
          });
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  it.each(regularSibling)('%s protects records at an unassigned branch', async (name) => {
    await request(staff, async (db, api) => {
      const before = await writes(db);
      const denied = await outcome(call(api, name, sibling));
      // Owner-only settings read the live owner identity or organization before changes.
      const comparison = ownerSettings.has(name) ? api : caller(guardOnly(db), staff);
      expect(denied).toEqual(await outcome(call(comparison, name, sibling, missing)));
      if (name === 'dayReopenAccess') expect(denied).toEqual({ value: { authorized: false } });
      else if (name === 'lookupReceiptByNumber') expect(denied).toEqual({ value: [] });
      else if (name === 'saleReadiness')
        expect(denied).toEqual({
          value: {
            ready: false,
            blockers: ['BRANCH_NOT_ASSIGNED'],
            warnings: [],
            canFixSetup: false,
          },
        });
      else expect(denied).toMatchObject({ code: 'FORBIDDEN' });
      expect(await writes(db)).toEqual(before);
    });
  });

  describe.each([...missingAssignment])('%s branch assignment', (name) => {
    let actual: Awaited<ReturnType<typeof outcome>>;
    beforeAll(async () => {
      await request(staff, async (db) => {
        const api = caller(guardOnly(db), staff);
        actual = await outcome(call(api, name, sibling));
        const absent = await outcome(call(api, name, sibling, missing));
        expect(absent).toEqual(actual);
        if (actual.code !== 'FORBIDDEN')
          expect(actual.message).toMatch(/^D27 stopped before (business operation|storage)$/);
      });
    });
    // Administration is workspace-wide and the two discount reads are for any member, so the gate
    // reaches the business operation without checking this employee's branch assignment.
    it('is organisation-wide and does not check the branch assignment', () => {
      expect(actual.code).not.toBe('FORBIDDEN');
      expect(actual.message).toMatch(/^D27 stopped before (business operation|storage)$/);
    });
  });

  describe.each(['closePreview', 'dailyClose', 'closeDay', 'dayCloseBranches'] as const)(
    '%s with a delegated close grant',
    (name) => {
      let limited = false;
      beforeAll(async () => {
        await request(staff, async (db) => {
          await db.userPermissionOverride.create({
            data: {
              userId: staff,
              capability: 'pharmacy:close',
              effect: 'ALLOW',
              reason: 'Synthetic close grant',
            },
          });
          const restricted = caller(guardOnly(db), staff);
          if (name === 'dayCloseBranches') {
            const forListing = new Proxy(db, {
              get(target, key) {
                if (key !== 'pharmacyBranch') return Reflect.get(target, key);
                return {
                  findMany: (args: Parameters<typeof db.pharmacyBranch.findMany>[0]) => {
                    const ids = args?.where?.id;
                    if (
                      !ids ||
                      typeof ids !== 'object' ||
                      !Array.isArray(ids.in) ||
                      ids.in.some((id) => id !== home)
                    )
                      throw new Error('D27 stopped before unassigned listing');
                    return db.pharmacyBranch.findMany(args);
                  },
                };
              },
            });
            const res = await outcome(caller(forListing, staff).dayCloseBranches());
            if (res.code === 'FORBIDDEN') limited = true;
            else if (res.value) {
              expect(res.value).toMatchObject({ branches: [{ id: home }] });
              limited = true;
            } else expect(res.message).toBe('D27 stopped before unassigned listing');
          } else {
            const res = await outcome(call(restricted, name, sibling));
            limited = res.code === 'FORBIDDEN';
            if (!limited) expect(res.message).toBe('D27 stopped before business operation');
          }
        });
      });
      // OW5: pharmacy:close says what, never where. Without an assignment (or the owner's
      // all-branches grant) it does not cover an unassigned branch.
      it('covers only the branches the member reaches', () => expect(limited).toBe(true));
    }
  );

  it.each(branchCases.filter((name) => !noCapability.has(name) && !existingGrants.has(name)))(
    '%s refuses a member assigned here without the required right',
    async (name) => {
      await request(noRights, async (db, api) => {
        const before = await writes(db);
        const denied = await outcome(call(api, name, home));
        if (name === 'dayReopenAccess') expect(denied).toEqual({ value: { authorized: false } });
        else expect(denied).toMatchObject({ code: 'FORBIDDEN' });
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  it.each(['closeAnomalyCheck', 'shiftHandoverNote'] as const)(
    '%s refuses an administrator explicitly denied financial reports',
    async (name) => {
      await request(owner, async (db, api) => {
        await db.userPermissionOverride.updateMany({
          where: { userId: owner, capability: 'reports:financial' },
          data: { effect: 'DENY' },
        });
        const before = await writes(db);
        await expect(call(api, name, home)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  it.each(['returnLines', 'returnLine', 'returnAndRefund', 'refundTender'] as const)(
    '%s independently requires refund authority at the counter',
    async (name) => {
      await request(staff, async (db, api) => {
        await db.userPermissionOverride.updateMany({
          where: { userId: staff, capability: 'pharmacy:manage' },
          data: { effect: 'DENY' },
        });
        const before = await writes(db);
        await expect(call(api, name, home)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  it.each(Object.entries(ownerRefusals) as [keyof typeof ownerRefusals, string][])(
    '%s refuses support before owner authentication',
    async (name, message) => {
      await request(
        owner,
        async (db, api) => {
          expect(await caller(db, owner).discountMaximum({ branchId: home })).toMatchObject({
            canChange: true,
          });
          const before = await writes(db);
          await expect(call(api, name, home)).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message,
          });
          expect(await writes(db)).toEqual(before);
        },
        true
      );
    }
  );

  describe.each(mutations.filter((name) => !ownerSettings.has(name)))(
    '%s support policy',
    (name) => {
      let actual: Awaited<ReturnType<typeof outcome>>;
      beforeAll(async () => {
        await request(
          owner,
          async (db, api) => {
            const before = await writes(db);
            // The schema check above establishes that this cannot run the business operation.
            actual = await outcome(api[name](undefined as never));
            expect(['BAD_REQUEST', 'FORBIDDEN']).toContain(actual.code);
            expect(await writes(db)).toEqual(before);
          },
          true
        );
      });
      // The published support policy allows this mutation, so it reaches input validation.
      it('admits support through to input validation', () => {
        expect(actual).toMatchObject({ code: 'BAD_REQUEST' });
        expect(actual.message).not.toBe(SUPPORT_SESSION_REFUSED_MESSAGE);
      });
    }
  );

  it('lists only the active assignments of the signed-in member', async () => {
    for (const [user, branch] of [
      [staff, home],
      [otherStaff, foreign],
    ] as const) {
      await request(user, async (_db, api) => {
        for (const listing of [await api.counterBranches(), await api.dayCloseBranches()]) {
          expect(listing.branches.map((row) => row.id)).toEqual([branch]);
        }
      });
    }
    await request(noRights, async (_db, api) => {
      expect((await api.counterBranches()).branches.map((row) => row.id)).toEqual([home]);
      await expect(api.dayCloseBranches()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  it('returns only the current member’s settlement and refund decisions', async () => {
    await request(noRights, async (_db, api) => {
      expect(await api.settlementAccess()).toEqual({
        userId: noRights,
        organizationId: org,
        authorized: false,
      });
      expect(await api.refundAccess()).toEqual({ authorized: false });
    });
  });

  it('isolates keymap reads and writes by tenant and member across a retry', async () => {
    await request(noRights, async (db, api) => {
      expect((await api.counterKeymap()).stored).toBe(false);
      const before = await db.pharmacyCounterKeymapPreference.findMany({
        where: { userId: staff },
      });
      const input = salesInputs(home, missing, requestId).counterSaveKeymap;
      const saved = await api.counterSaveKeymap(input);
      expect(saved.stored).toBe(true);
      expect(await api.counterSaveKeymap(input)).toEqual(saved);
      expect(await db.pharmacyCounterKeymapPreference.count({ where: { userId: noRights } })).toBe(
        1
      );
      expect(
        await db.pharmacyCounterKeymapPreference.findMany({ where: { userId: staff } })
      ).toEqual(before);
      expect(
        await db.pharmacyCounterKeymapPreference.count({ where: { userId: otherStaff } })
      ).toBe(0);
    });
  });

  it('records one counter demand when the till submits the same request twice', async () => {
    await request(staff, async (db, api) => {
      const input = salesInputs(home, missing, randomUUID()).recordCounterDemand;
      const first = await api.recordCounterDemand(input);
      expect(await api.recordCounterDemand(input)).toEqual(first);
      expect(
        await db.unfulfilledDemandEvent.findMany({
          where: { branchId: home },
          select: { id: true, quantity: true },
        })
      ).toEqual([{ id: first.id, quantity: input.quantity }]);
    });
  });
});
