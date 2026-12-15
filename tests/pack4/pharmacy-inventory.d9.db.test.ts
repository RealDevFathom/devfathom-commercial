import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { RECALL_ACKNOWLEDGE_REFUSAL } from '@/lib/pharmacy/recall-branch-reach';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';

import {
  call,
  checkDatabase,
  names,
  guardScenario as scenario,
  writes,
  type Name,
} from './pharmacy-inventory.d9.a';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const permission = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const branchRefusal = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
const workspaceRefusal = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
// These two keep the tenant-only scope lookup first, so another tenant's branch reads the same.
// Both then also need branch reach: quarantinePart (OW5, asserted below with the not-found refusal)
// and acknowledgeRecall (RC3, asserted below with its plain-words refusal).
const tenantOnlyScope = ['quarantinePart', 'acknowledgeRecall'];
const tenantOnlyRefusal = {
  code: 'BAD_REQUEST',
  message: 'That record is not in this workspace.',
};

const tenantWide: Name[] = [
  'ingestDrapManual',
  'ingestDrapFile',
  'confirmDrapPrice',
  'drapRecallQueue',
  'confirmDrapRecall',
  'dismissDrapRecall',
  'drapRecallActions',
  'drapRecallUntrackedStock',
  'reverseDrapRecall',
  'registerBatch',
  'setBatchState',
  'branchTransferSettings',
  'setBranchTransfersEnabled',
  'createRecall',
  'closeRecall',
  'recallTrace',
];
const wholePharmacy: Name[] = ['acknowledgeRecall', 'quarantinePart'];
const safety: Name[] = [
  'ingestDrapManual',
  'ingestDrapFile',
  'confirmDrapPrice',
  'drapRecallQueue',
  'confirmDrapRecall',
  'dismissDrapRecall',
  'drapRecallActions',
  'drapRecallUntrackedStock',
  'reverseDrapRecall',
  'setBatchState',
  'quarantinePart',
  'releaseSafetyQuarantine',
  'createRecall',
  'recallTrace',
  'acknowledgeRecall',
  'closeRecall',
];
const reads: Name[] = [
  'nearExpiryBoard',
  'inventoryLotPage',
  'stockValuation',
  'onHand',
  'temperatureZoneStatuses',
  'expiryBoardLots',
  'stockSignalDashboard',
  'stockSignalDigest',
];
const queries: Name[] = [
  ...reads,
  'drapRecallQueue',
  'drapRecallActions',
  'drapRecallUntrackedStock',
  'recallTrace',
  'coldChainSensors',
  'branchTransferSettings',
  'dailyCycleCountList',
  'shelfLabels',
  'transferBoard',
];
const supportProtected: Name[] = [
  'enrollColdChainSensor',
  'rotateColdChainSensorSecret',
  'revokeColdChainSensor',
];
const mutationNames = names.filter((name) => !queries.includes(name));
const branchNames = names.filter((name) => !tenantWide.includes(name));

describe.skipIf(!url)('D9 inventory procedure boundaries on PostgreSQL', () => {
  beforeAll(checkDatabase);
  afterAll(async () => {
    const { db } = await import('@/lib/db');
    await db.$disconnect();
  });

  it('covers the installed procedures, their kinds and the named gate inventory', async () => {
    const { pharmacyInventoryRouter: router } = await import('@/server/routers/pharmacy-inventory');
    const installed = router._def.procedures;
    expect(Object.keys(installed).sort()).toEqual([...names].sort());
    expect(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((key) => key.startsWith('pharmacyInventory.'))
        .map((key) => key.split('.')[1])
        .sort()
    ).toEqual([...names].sort());
    expect(names.filter((name) => installed[name]._def.type === 'mutation').sort()).toEqual(
      [...mutationNames].sort()
    );
  });

  it.each(names.filter((name) => !reads.includes(name)))(
    '%s refuses a member missing its named capability',
    async (name) => {
      await scenario(async ({ db, api, branch, target, org }) => {
        // Give the member the other stock authority. Swapping inventory for safety
        // in either direction must fail this test. The OR gate needs neither.
        const member =
          name === 'quarantineExpiring'
            ? 'neither'
            : safety.includes(name)
              ? 'inventory'
              : 'safety';
        const before = await writes(db);
        for (const id of [target, 'd9-absent']) {
          await expect(
            call(api(member), name, branch, id, org + '-' + member)
          ).rejects.toMatchObject(permission);
        }
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  it.each(branchNames)(
    '%s keeps another tenant’s branch opaque and writes nothing',
    async (name) => {
      await scenario(async ({ db, api, branch, target, org }) => {
        const before = await writes(db);
        for (const [b, id] of [
          [branch, target],
          ['d9-absent', 'd9-absent'],
        ] as const) {
          await expect(call(api('other'), name, b, id, org + '-other')).rejects.toMatchObject(
            tenantOnlyScope.includes(name) ? tenantOnlyRefusal : workspaceRefusal
          );
        }
        expect(await writes(db)).toEqual(before);
      }, true);
    }
  );

  it.each(branchNames.filter((name) => name !== 'acknowledgeRecall'))(
    '%s hides both existing and absent stock records at an unassigned branch',
    async (name) => {
      await scenario(async ({ db, api, branch, target, org }) => {
        const before = await writes(db);
        for (const id of [target, 'd9-absent']) {
          await expect(
            call(api('unassigned'), name, branch, id, org + '-unassigned')
          ).rejects.toMatchObject(branchRefusal);
        }
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  describe.each(wholePharmacy.filter((name) => name !== 'acknowledgeRecall'))(
    '%s branch admission',
    (name) => {
      let outcome: unknown;
      let ledgerCalls = -1;
      beforeAll(async () => {
        const ledger = await import('@/lib/pharmacy/inventory-operations');
        const stopped = 'D9 stopped before ledger access';
        const stop = vi
          .spyOn(ledger, name as 'acknowledgeRecall' | 'quarantinePart')
          .mockRejectedValue(new Error(stopped));
        try {
          await scenario(async ({ api, db, branch, target, org }) => {
            const before = await writes(db);
            outcome = await call(
              api('unassigned'),
              name,
              branch,
              target,
              org + '-unassigned'
            ).catch((e: unknown) => e);
            ledgerCalls = stop.mock.calls.length;
            if (stop.mock.calls.length) expect(outcome).toMatchObject({ message: stopped });
            expect(await writes(db)).toEqual(before);
          });
        } finally {
          stop.mockRestore();
        }
      });
      // OW5: a safety holder who does not reach the branch is refused before the ledger runs.
      it('refuses before the ledger receives any input', () => {
        expect(outcome).toMatchObject(branchRefusal);
        expect(ledgerCalls).toBe(0);
      });
    }
  );

  // RC3: acknowledging a recall needs reach over the branch (the owner and an all-branches holder
  // reach every branch), so an unassigned member is refused in plain words before the ledger runs.
  describe('acknowledgeRecall branch admission', () => {
    let outcome: unknown;
    let ledgerCalls = -1;
    beforeAll(async () => {
      const ledger = await import('@/lib/pharmacy/inventory-operations');
      const stopped = 'D9 stopped before ledger access';
      const stop = vi.spyOn(ledger, 'acknowledgeRecall').mockRejectedValue(new Error(stopped));
      try {
        await scenario(async ({ api, db, branch, target, org }) => {
          const before = await writes(db);
          outcome = await call(
            api('unassigned'),
            'acknowledgeRecall',
            branch,
            target,
            org + '-unassigned'
          ).catch((e: unknown) => e);
          ledgerCalls = stop.mock.calls.length;
          expect(await writes(db)).toEqual(before);
        });
      } finally {
        stop.mockRestore();
      }
    });
    it('refuses before the ledger receives any input', () => {
      expect(ledgerCalls).toBe(0);
      expect(outcome).toMatchObject({ code: 'FORBIDDEN', message: RECALL_ACKNOWLEDGE_REFUSAL });
    });
  });

  describe('branch identifier opacity', () => {
    let outcome: unknown;
    beforeAll(async () => {
      const refs = await import('@/server/org-refs');
      const original = refs.assertInOrganization;
      const scope = vi
        .spyOn(refs, 'assertInOrganization')
        .mockImplementation((_delegate, org, ids, options) =>
          original({ findMany: async () => [] }, org, ids, options)
        );
      try {
        await scenario(async ({ api, db }) => {
          const before = await writes(db);
          outcome = await api('unassigned')
            .transferBoard({ branchId: 'd9-absent' })
            .catch((e: unknown) => e);
          expect(await writes(db)).toEqual(before);
        });
      } finally {
        scope.mockRestore();
      }
    });
    it('uses the ordinary outside-scope refusal for an invisible branch', () =>
      expect(outcome).toMatchObject(branchRefusal));
  });

  describe.each([
    ['drapRecallActions', 'pharmacy_recall_quarantine_actions'],
    ['drapRecallQueue', 'pharmacy_stock_balances'],
  ] as const)('%s branch stock', (name, relation) => {
    let outsideUnits: number;
    beforeAll(async () => {
      await scenario(async ({ db, api, sibling, branch, target, org }) => {
        // Only synthetic results cross this boundary. Never run an unscoped
        // stock/contact query to verify whether it actually returns private rows.
        const safeDb = new Proxy(db, {
          get(tx, key) {
            if (key !== '$queryRaw') return Reflect.get(tx, key);
            return (query: { sql?: string; values?: unknown[] }, ...args: unknown[]) => {
              if (!query.sql?.includes(relation))
                return Reflect.apply(tx.$queryRaw, tx, [query, ...args]);
              const scoped =
                query.values?.includes(sibling) ||
                query.values?.includes(org + '-unassigned') ||
                query.sql.includes('app.current_user_id');
              if (scoped) return [];
              return name === 'drapRecallQueue'
                ? [{ batchId: target, units: 7 }]
                : [
                    {
                      branchId: branch,
                      inventoryLotId: target,
                      quarantinedUnits: 7,
                      patientName: null,
                      patientPhone: null,
                    },
                  ];
            };
          },
        });
        const caller = api('unassigned', false, safeDb);
        if (name === 'drapRecallQueue') {
          const queue = await caller.drapRecallQueue();
          outsideUnits = queue.pending
            .flatMap((row) => row.batches)
            .reduce((sum, b) => sum + b.availableUnits, 0);
        } else {
          const actions = await caller.drapRecallActions({ recallNoticeId: target });
          outsideUnits = actions
            .filter((a) => a.branchId === branch)
            .reduce((sum, a) => sum + a.quarantinedUnits, 0);
        }
      });
    });
    // RC3: the query is limited to the member's own branches, so an unassigned member reads none.
    it('shows zero units from an unassigned branch', () => expect(outsideUnits).toBe(0));
  });

  it.each(supportProtected)('%s refuses support before any business write', async (name) => {
    await scenario(async ({ db, api, branch, target, org }) => {
      const before = await writes(db);
      await expect(
        call(api('both', true), name, branch, target, org + '-both')
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE });
      expect(await writes(db)).toEqual(before);
    });
  });

  // J23: the stock reads the inventory page makes need pharmacy:inventory, not just a branch.
  it.each([
    'nearExpiryBoard',
    'inventoryLotPage',
    'stockValuation',
    'expiryBoardLots',
    'temperatureZoneStatuses',
  ] as const)(
    '%s refuses a member with neither stock right and serves pharmacy:inventory or pharmacy:safety',
    async (name) => {
      await scenario(async ({ db, api, branch, target, org }) => {
        const before = await writes(db);
        await expect(
          call(api('neither'), name, branch, target, org + '-neither')
        ).rejects.toMatchObject(permission);
        for (const member of ['inventory', 'safety'] as const) {
          await expect(
            call(api(member), name, branch, target, org + '-' + member)
          ).resolves.toBeDefined();
        }
        expect(await writes(db)).toEqual(before);
      });
    }
  );

  describe.each(mutationNames.filter((name) => !supportProtected.includes(name)))(
    '%s support session',
    (name) => {
      let refusal: unknown;
      beforeAll(async () => {
        await scenario(async ({ api, db, branch, target, org }) => {
          const before = await writes(db);
          // The ordinary member has neither stock right. Even when the support guard
          // is missing, the real ABAC gate refuses before this resolver can run.
          try {
            await call(api('neither', true), name, branch, target, org + '-neither');
          } catch (error) {
            refusal = error;
          }
          expect(refusal).toMatchObject({ code: 'FORBIDDEN' });
          expect(await writes(db)).toEqual(before);
        });
      });
      // Intended: support may run every other pharmacyInventory mutation (tests/fixtures/support-session-mutation-policy.ts:258-259), so the capability gate decides.
      it('leaves a support session without stock rights to the capability gate', () => {
        expect(refusal).toMatchObject({
          code: 'FORBIDDEN',
          message: 'You do not have permission for this action.',
        });
        expect(refusal).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
      });
    }
  );

  it.each(reads)('%s requires a signed-in member even for an assigned branch', async (name) => {
    // An anonymous refusal belongs to the platform audit sink, outside tenant fixtures.
    const audit = await import('@/server/audit');
    const sink = vi.spyOn(audit, 'recordTrpcAudit').mockImplementation(() => undefined);
    try {
      await scenario(async ({ db, api, branch, target, org }) => {
        const before = await writes(db);
        await expect(
          call(api('anonymous'), name, branch, target, org + '-neither')
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You must be logged in to access this resource',
        });
        expect(await writes(db)).toEqual(before);
      });
    } finally {
      sink.mockRestore();
    }
  });
  it('keeps stock values private on the operational expiry board', async () => {
    await scenario(async ({ api, db, branch, target }) => {
      const before = await writes(db);
      const board = await api('inventory').expiryBoardLots({ branchId: branch });
      expect(board).toMatchObject({
        costVisible: false,
        riskBuckets: [],
        rows: [expect.objectContaining({ inventoryLotId: target, valueAtRiskMinor: null })],
      });
      expect(board.rows[0]).not.toHaveProperty('unitCostMinor');
      expect(await writes(db)).toEqual(before);
    });
  });
  it('requires the owner to change transfer settings and procurement to draft requisitions and claims', async () => {
    await scenario(async ({ api, db, branch, target }) => {
      const before = await writes(db);
      await expect(
        api('inventory').setBranchTransfersEnabled({ enabled: true })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Only the owner can switch branch transfers on or off.',
      });
      const drafts = [
        {
          kind: 'DRAFT_REQUISITION' as const,
          branchId: branch,
          signalId: target,
          reference: 'D9-req',
          medicineId: target,
          packLevelId: target,
          canonicalUnitsPerPack: 10,
          quantityPacks: 1,
        },
        {
          kind: 'DRAFT_CLAIM' as const,
          branchId: branch,
          signalId: target,
          reference: 'D9-claim',
          supplierId: target,
          lines: [
            {
              inventoryLotId: target,
              stockLocationId: target,
              quantityUnits: 1,
              reason: 'D9 claim',
              returnWindowEndsAt: new Date(),
              expectedCreditMinor: 100,
            },
          ],
        },
      ];
      for (const draft of drafts)
        await expect(api('inventory').createDraftAction(draft)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Draft capability is not authorized.',
        });
      expect(await writes(db)).toEqual(before);
    });
  });

  it.each([
    'registerBatch',
    'confirmDrapPrice',
    'confirmDrapRecall',
    'dismissDrapRecall',
    'reverseDrapRecall',
    'setBatchState',
    'createRecall',
    'closeRecall',
    'recallTrace',
  ] as const)('%s makes a foreign record indistinguishable from an absent record', async (name) => {
    await scenario(async ({ db, api, branch, target, org }) => {
      const before = await writes(db);
      const refusal = async (id: string) => {
        try {
          await call(api('other'), name, branch, id, org + '-other');
        } catch (error) {
          const { code, message } = error as { code: string; message: string };
          return { code, message };
        }
        throw new Error('Expected a refusal');
      };
      const absent = await refusal('d9-absent');
      expect(absent).toEqual(tenantRefusals[name]);
      expect(await refusal(target)).toEqual(absent);
      expect(await writes(db)).toEqual(before);
    }, true);
  });

  it('keeps the notice queue, recall actions and transfer setting inside the reader’s business', async () => {
    await scenario(async ({ api, db, target, org }) => {
      const { withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
      const { confirmDrapRecall } = await import('@/lib/pharmacy/drap-monitoring');
      const victimId = org.slice(0, -'-other'.length);
      const recall = await withOrganizationDefaults(db, victimId, async (victim) => {
        await victim.organization.update({
          where: { id: victimId },
          data: { pharmacyBranchTransfersEnabled: true },
        });
        const confirmed = await confirmDrapRecall(
          victim,
          { organizationId: victimId, actorId: victimId + '-safety' },
          target
        );
        expect(
          await victim.pharmacyRecallQuarantineAction.count({
            where: { recallNoticeId: confirmed.recallNoticeId! },
          })
        ).toBeGreaterThan(0);
        return confirmed.recallNoticeId!;
      });
      const before = await writes(db);
      expect(await api('other').drapRecallQueue()).toEqual({ pending: [], decided: [] });
      expect(await api('other').drapRecallActions({ recallNoticeId: recall })).toEqual([]);
      expect(await api('other').branchTransferSettings()).toEqual({
        enabled: false,
        canChange: false,
      });
      expect(await writes(db)).toEqual(before);
    }, true);
  });
  it.each(['ingestDrapManual', 'ingestDrapFile', 'setBranchTransfersEnabled'] as const)(
    '%s writes only in the acting tenant',
    async (name) => {
      await scenario(async ({ api, db, branch, target, org }) => {
        const member = name === 'setBranchTransfersEnabled' ? 'owner' : 'safety';
        await call(api(member), name, branch, target, org + '-' + member);
        if (name === 'setBranchTransfersEnabled') {
          expect(await api('owner').branchTransferSettings()).toEqual({
            enabled: true,
            canChange: true,
          });
        } else {
          expect(
            await db.pharmacyDrapIngest.findMany({ select: { organizationId: true } })
          ).toEqual([{ organizationId: org }]);
        }
        const { withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
        await withOrganizationDefaults(db, org.slice(0, -'-other'.length), async (victim) => {
          expect(await victim.pharmacyDrapIngest.findMany({ select: { id: true } })).toEqual([
            { id: target },
          ]);
          expect(
            (
              await victim.organization.findUniqueOrThrow({
                where: { id: org.slice(0, -'-other'.length) },
              })
            ).pharmacyBranchTransfersEnabled
          ).toBe(false);
        });
      }, true);
    }
  );
});

const absent = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
const tenantRefusals = {
  registerBatch: { code: 'FORBIDDEN', message: 'Medicine is outside this workspace.' },
  confirmDrapPrice: { code: 'NOT_FOUND', message: 'Price notice not found' },
  confirmDrapRecall: absent,
  dismissDrapRecall: absent,
  reverseDrapRecall: absent,
  setBatchState: absent,
  createRecall: absent,
  closeRecall: { code: 'BAD_REQUEST', message: 'INVALID_STATE' },
  recallTrace: absent,
};
