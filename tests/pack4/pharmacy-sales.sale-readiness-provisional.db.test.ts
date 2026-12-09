// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { retirePharmacyRegulatoryRules } from '@/lib/test-support/pharmacy-regulatory';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';
import {
  databaseUrl,
  foreign,
  home,
  otherStaff,
  outcome,
  request,
  staff,
  verifyRoles,
} from './pharmacy-sales.d27.b';

// Keep refusal audits out of this suite, as the D27 suite does.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

// Rule sets are global and append-only. Rows of the shape `rules_<x>` / `TEST-<x>` are the
// synthetic ones the other pharmacy database suites also leave behind (and that
// regulatory.db.test.ts sets aside), so each case uses one rule set of that shape, retired
// afterwards, and a branch province equal to its code.
const suffix = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
const provisionalOnly = `TEST-ZP${suffix}`;
const confirmed = `TEST-ZC${suffix}`;
const ruleSetIds = [`rules_ZP${suffix}`, `rules_ZC${suffix}`];

function ruleSet(code: string, provisional: boolean) {
  return {
    id: `rules_${code.slice(5)}`,
    code,
    version: 1,
    effectiveFrom: new Date('2020-01-01T00:00:00.000Z'),
    licenceCategories: { provisional, values: provisional ? [] : ['PHARMACY'] },
    permittedSchedules: { provisional, values: provisional ? [] : ['OTC', 'RX'] },
    prescriptionOnlyClasses: { provisional, values: [] },
    prescriptionRetentionDays: { provisional, values: {} },
    controlledRegisterFlags: { provisional, values: {} },
    pharmacistCoverageRule: { provisional, values: {} },
    recordRetentionByClass: { provisional, values: {} },
  };
}

async function setProvince(db: Parameters<Parameters<typeof request>[1]>[0], provinceCode: string) {
  await db.pharmacyBranch.update({ where: { id: home }, data: { provinceCode } });
}

describe.skipIf(!databaseUrl)(
  'saleReadiness reports a provisional rule set (real database)',
  () => {
    beforeAll(async () => {
      await verifyRoles();
      await withPlatformDb(async (db) => {
        await db.jurisdictionRuleSet.create({ data: ruleSet(provisionalOnly, true) });
        await db.jurisdictionRuleSet.create({ data: ruleSet(confirmed, false) });
      });
    }, 60000);

    afterAll(async () => {
      if (!databaseUrl) return;
      await retirePharmacyRegulatoryRules((work) => withPlatformDb(work), ruleSetIds);
    });

    it('flags PROFILE_MISSING with ruleSetProvisional when the in-force rule set is pending review', async () => {
      await request(staff, async (db, api) => {
        await setProvince(db, provisionalOnly);
        const readiness = await api.saleReadiness({ branchId: home });
        expect(readiness.ready).toBe(false);
        expect(readiness.blockers).toContain('PROFILE_MISSING');
        expect(readiness).toMatchObject({ ruleSetProvisional: true, canFixSetup: false });
      });
    });

    it('reads the province with its PK- prefix removed, as the guard does', async () => {
      await request(staff, async (db, api) => {
        await setProvince(db, `PK-${provisionalOnly}`);
        const readiness = await api.saleReadiness({ branchId: home });
        expect(readiness.blockers).toContain('PROFILE_MISSING');
        expect(readiness).toMatchObject({ ruleSetProvisional: true });
      });
    });

    it('omits the flag once the in-force rule set is confirmed', async () => {
      await request(staff, async (db, api) => {
        await setProvince(db, confirmed);
        const readiness = await api.saleReadiness({ branchId: home });
        expect(readiness.ready).toBe(false);
        expect(readiness.blockers).toContain('PROFILE_MISSING');
        expect(readiness).not.toHaveProperty('ruleSetProvisional');
      });
    });

    it('gives a member of another organization nothing for this branch', async () => {
      await request(otherStaff, async (db, api) => {
        const refused = await outcome(api.saleReadiness({ branchId: home }));
        expect(refused).toEqual(await outcome(api.saleReadiness({ branchId: `${home}_absent` })));
        expect(refused).toMatchObject({
          code: 'FORBIDDEN',
          message: 'Branch is outside your scope.',
        });
        expect(JSON.stringify(refused)).not.toContain('ruleSetProvisional');
        // The member's own branch is read from its own province, not from this organization's.
        await db.pharmacyBranch.update({
          where: { id: foreign },
          data: { provinceCode: confirmed },
        });
        const own = await api.saleReadiness({ branchId: foreign });
        expect(own.blockers).toContain('PROFILE_MISSING');
        expect(own).not.toHaveProperty('ruleSetProvisional');
      });
    });
  }
);
