// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { calculatePharmacyTax, publishPharmacyTaxProfile } from './tax-profiles';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const describeDb = runtimeUrl ? describe : describe.skip;
let scoped: typeof import('@/lib/tenancy/scoped-db');

describeDb('pharmacy tax versioning in PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
  }, 120_000);

  it('keeps adjacent versions, approvals and rules isolated by branch and business', async () => {
    const rollback = new Error('rollback synthetic tax fixtures');
    const suffix = randomUUID();
    await expect(
      scoped.withPlatformDb(async (db) => {
        const organization = (label: string) =>
          db.organization.create({
            data: {
              slug: `fixture-tax-${label}-${suffix}`,
              legalName: 'Tax fixture',
              displayName: 'Tax fixture',
              vertical: 'PHARMACY',
            },
            select: { id: true },
          });
        const business = await organization('primary');
        const foreign = await organization('foreign');
        const makeBranch = (tenant: typeof db, organizationId: string, code: string) =>
          tenant.pharmacyBranch.create({
            data: {
              organizationId,
              code,
              name: code,
              city: 'Fixture',
              provinceCode: 'PB',
              addressLine: 'Test',
            },
          });
        const base = {
          name: 'Fixture profile',
          approvalReference: 'Fixture approval',
          idempotencyKey: 'fixture-first',
          effectiveFrom: '2026-01-01',
          effectiveTo: '2026-02-01',
          rules: [
            { productClass: 'MEDICINE', pctHsCode: '3004', priceMode: 'EXCLUSIVE', rate: '0.10' },
          ],
        } satisfies Parameters<typeof publishPharmacyTaxProfile>[2];
        const zone = 'Asia/Karachi';
        const actorId = 'fixture-approver';

        const outside = await scoped.withOrganizationDefaults(db, foreign.id, async (tenant) => {
          const branch = await makeBranch(tenant, foreign.id, 'MAIN');
          const scope = { organizationId: foreign.id, branchId: branch.id, actorId };
          const profile = await publishPharmacyTaxProfile(tenant, scope, base, zone);
          return { scope, profile };
        });
        await scoped.withOrganizationDefaults(db, business.id, async (tenant) => {
          const main = await makeBranch(tenant, business.id, 'MAIN');
          const annex = await makeBranch(tenant, business.id, 'ANNEX');
          const empty = await makeBranch(tenant, business.id, 'EMPTY');
          const scope = { organizationId: business.id, branchId: main.id, actorId };
          const first = await publishPharmacyTaxProfile(tenant, scope, base, zone);
          expect(first.id).not.toBe(outside.profile.id);
          expect(first).toMatchObject({
            versionNumber: 1,
            approvedByUserId: actorId,
            approvalReference: base.approvalReference,
          });
          expect(first.rules).toMatchObject([
            { rate: expect.anything(), sroProvisional: true, roundingScale: 2 },
          ]);
          expect(first.rules[0]!.rate.toString()).toBe('0.1');
          await expect(publishPharmacyTaxProfile(tenant, scope, base, zone)).resolves.toEqual(
            first
          );
          await expect(
            publishPharmacyTaxProfile(
              tenant,
              scope,
              { ...base, idempotencyKey: 'fixture-overlap' },
              zone
            )
          ).rejects.toMatchObject({ reason: 'OVERLAP' });

          const annexProfile = await publishPharmacyTaxProfile(
            tenant,
            { ...scope, branchId: annex.id },
            { ...base, idempotencyKey: 'fixture-annex', rules: [{ ...base.rules[0]!, rate: '0' }] },
            zone
          );
          const second = await publishPharmacyTaxProfile(
            tenant,
            scope,
            {
              ...base,
              idempotencyKey: 'fixture-second',
              effectiveFrom: base.effectiveTo,
              effectiveTo: undefined,
              rules: [{ ...base.rules[0]!, priceMode: 'INCLUSIVE', rate: '1', roundingScale: 4 }],
            },
            zone
          );
          expect(annexProfile.versionNumber).toBe(1);
          expect(second.versionNumber).toBe(2);
          const boundary = new Date('2026-01-31T19:00:00Z');
          expect(first.effectiveTo).toEqual(boundary);
          expect(second.effectiveFrom).toEqual(boundary);
          expect(second.effectiveTo).toBeNull();

          const request = {
            ...scope,
            productClass: 'MEDICINE',
            pctHsCode: '3004',
            consideration: '0.0011',
          } as const;
          const before = await calculatePharmacyTax(tenant, {
            ...request,
            at: new Date(boundary.getTime() - 1),
            consideration: '5.05',
          });
          expect([before.profileVersionId, before.ruleVersionId, String(before.tax)]).toEqual([
            first.id,
            first.rules[0]!.id,
            '0.51',
          ]);
          const at = await calculatePharmacyTax(tenant, { ...request, at: boundary });
          expect([
            at.profileVersionId,
            at.ruleVersionId,
            ...[at.net, at.tax, at.gross].map(String),
          ]).toEqual([second.id, second.rules[0]!.id, '0.0006', '0.0005', '0.0011']);
          const annexTax = await calculatePharmacyTax(tenant, {
            ...request,
            branchId: annex.id,
            at: new Date(boundary.getTime() - 1),
            consideration: '5.05',
          });
          expect([annexTax.profileVersionId, String(annexTax.tax)]).toEqual([annexProfile.id, '0']);
          await expect(
            calculatePharmacyTax(tenant, { ...request, branchId: empty.id, at: boundary })
          ).rejects.toMatchObject({ reason: 'MISSING' });
          await expect(
            calculatePharmacyTax(tenant, { ...request, ...outside.scope, at: first.effectiveFrom })
          ).rejects.toMatchObject({ reason: 'MISSING' });
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  }, 30_000);
});
