// @vitest-environment node
/** Run on the local migrated pharmacy test database as the restricted runtime role. */
import { randomUUID } from 'node:crypto';
import { createTRPCUntypedClient, httpBatchLink, httpLink } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { seedDepartments } from '@/lib/test-support/departments';
import type { TRPCContext } from '@/server/trpc';

// Exercise the real HTTP adapter and middleware with only the reports router mounted.
const resolveTenantActor = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor }));
vi.mock('@/lib/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async (organizationId: string) => ({
    organizationId,
    enabledModules: ['pharmacy-reports'],
    modules: [],
  }),
}));
vi.mock('@/server/routers/_app', async () => {
  const { router } = await import('@/server/trpc');
  const { pharmacyReportsRouter } = await import('@/server/routers/pharmacy-reports');
  return { appRouter: router({ pharmacyReports: pharmacyReportsRouter }) };
});

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const org = `winback_${randomUUID()}`;
const foreign = `${org}_foreign`;
const branchA = `${org}_a`;
const branchB = `${org}_b`;
const foreignBranch = `${foreign}_a`;
const paged = `${org}_paged`;
const pagedBranch = `${paged}_a`;
const now = new Date('2026-12-06T08:00:00Z');
const OFFER = 'Save on personal-care essentials this week. Reply STOP to opt out.';
const DRUG_NAME = 'Panadol Synthetic';

let scoped: typeof import('@/lib/tenancy/scoped-db');
let reader: typeof import('./winback-preview');

async function seedOrg(
  db: import('@/lib/tenancy/scoped-db').ScopedDb,
  id: string,
  branches: string[]
) {
  await db.organization.create({
    data: {
      id,
      slug: id,
      legalName: id,
      displayName: id,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  await seedDepartments(db, [id], ['LEADERSHIP']);
  await db.user.create({
    data: {
      id: `${id}_user`,
      name: 'Synthetic',
      email: `${id.toLowerCase()}@example.test`,
      role: 'ADMIN',
      status: 'ACTIVE',
      department: 'LEADERSHIP',
      title: 'Owner',
    },
  });
  for (const branch of branches)
    await db.pharmacyBranch.create({
      data: {
        id: branch,
        organizationId: id,
        code: branch.slice(-12),
        name: branch,
        addressLine: 'Test',
        city: 'Test',
        provinceCode: 'PB',
      },
    });
  await db.$executeRaw`INSERT INTO pharmacy_medicines(id,"organizationId","productName","productFamily","updatedAt") VALUES (${id + '_drug'},${id},${DRUG_NAME},'PHARMACEUTICAL',now())`;
  await db.$executeRaw`INSERT INTO pharmacy_medicines(id,"organizationId","productName","productFamily","updatedAt") VALUES (${id + '_shop'},${id},'Synthetic soap','FRONT_SHOP',now())`;
  for (const kind of ['drug', 'shop']) {
    const key = `${id}_${kind}`;
    await db.$executeRaw`INSERT INTO pharmacy_presentations(id,"organizationId","medicineId",presentation,"updatedAt") VALUES (${key},${id},${key},'Unit',now())`;
    await db.$executeRaw`INSERT INTO pharmacy_pack_levels(id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom") VALUES (${key},${id},${key},${key},1,'UNIT',1,'2020-01-01')`;
  }
}

async function seedCustomer(
  db: import('@/lib/tenancy/scoped-db').ScopedDb,
  input: {
    id: string;
    organizationId: string;
    branchId: string;
    optIn: boolean | null;
    consent?: { purpose: 'REMINDERS' | 'MARKETING'; granted: boolean };
    bought: 'drug' | 'shop';
    refillDue?: boolean;
    score?: number;
    dateOfBirth?: Date;
  }
) {
  const { organizationId, branchId } = input;
  await db.$queryRaw`SELECT set_config('app.current_branch_id',${branchId},true)`;
  const patient = await db.pharmacyPatient.create({
    data: {
      id: `${input.id}_p`,
      organizationId,
      displayName: `Patient ${input.id}`,
      dateOfBirth: input.dateOfBirth,
    },
  });
  const customer = await db.pharmacyCustomer.create({
    data: {
      id: input.id,
      organizationId,
      patientId: patient.id,
      displayName: `Customer ${input.id}`,
      whatsappOptIn: input.optIn,
    },
  });
  if (input.consent)
    await db.patientConsent.create({
      data: {
        organizationId,
        patientId: patient.id,
        purpose: input.consent.purpose,
        channel: 'WHATSAPP',
        version: 1,
        granted: input.consent.granted,
        recordedByUserId: 'synthetic',
        recordedAt: new Date('2026-01-01T00:00:00Z'),
        ...(input.consent.granted ? {} : { revokedAt: new Date('2026-02-01T00:00:00Z') }),
      },
    });
  const sale = await db.pharmacySale.create({
    data: {
      organizationId,
      branchId,
      status: 'COMPLETED',
      createdByUserId: 'synthetic',
      customerId: customer.id,
      businessDate: new Date('2026-08-10'),
      completedAt: new Date('2026-08-10T10:00:00Z'),
    },
  });
  const key = `${organizationId}_${input.bought}`;
  await db.pharmacySaleLine.create({
    data: {
      organizationId,
      branchId,
      saleId: sale.id,
      medicineId: key,
      presentationId: key,
      packLevelId: key,
      saleUnit: 'PACK',
      quantity: 1,
      canonicalUnitsPerSaleUnit: 1,
      canonicalUnits: 1,
      unitPriceMinor: 500,
      grossMinor: 500,
      proRataCeilingMinor: 500,
      unitCostMinor: 100,
      idempotencyKey: `${input.id}_line`,
    },
  });
  await db.pharmacyCustomerChurnScore.create({
    data: {
      organizationId,
      branchId,
      customerId: customer.id,
      score: input.score ?? 80,
      recencyScore: 1,
      frequencyScore: 2,
      monetaryScore: 2,
      daysSinceLastReceipt: 118,
      receiptCount: 3,
      monetaryMinor: BigInt(250_000),
      businessDate: new Date('2026-12-06'),
      computedAt: now,
    },
  });
  if (input.refillDue)
    await seedSubscription(db, {
      organizationId,
      branchId,
      customerId: customer.id,
      product: input.bought,
    });
}

async function seedSubscription(
  db: import('@/lib/tenancy/scoped-db').ScopedDb,
  input: {
    organizationId: string;
    branchId: string;
    customerId: string;
    product: 'drug' | 'shop';
    nextDueAt?: Date;
    status?: 'ACTIVE' | 'PAUSED';
  }
) {
  const { organizationId, branchId, customerId } = input;
  const key = `${organizationId}_${input.product}`;
  await db.$queryRaw`SELECT set_config('app.current_branch_id',${branchId},true)`;
  await db.pharmacyRefillSubscription.create({
    data: {
      organizationId,
      branchId,
      customerId,
      medicineId: key,
      presentationId: key,
      packLevelId: key,
      packsPerCycle: 1,
      cycleDays: 30,
      reminderLeadDays: 3,
      fulfillment: 'COLLECT',
      paymentMode: 'PREPAY',
      nextDueAt: input.nextDueAt ?? new Date('2026-12-07T00:00:00Z'),
      status: input.status ?? 'ACTIVE',
      createdByUserId: `${organizationId}_user`,
    },
  });
}

describe.skipIf(!url)('win-back preview on restricted PostgreSQL', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    reader = await import('./winback-preview');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withTenantDb(org, async (db) => {
      await seedOrg(db, org, [branchA, branchB]);
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId: org,
          branchId: branchA,
          name: 'Offer',
          channel: 'WHATSAPP',
          body: OFFER,
          approvedByUserId: 'owner',
          approvedAt: new Date('2026-10-01'),
        },
      });
      // Newer, but names a drug: must never be chosen.
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId: org,
          branchId: branchA,
          name: 'Unsafe',
          channel: 'WHATSAPP',
          body: `Save on ${DRUG_NAME} paracetamol. Reply STOP to opt out.`,
          approvedByUserId: 'owner',
          approvedAt: new Date('2026-11-01'),
        },
      });
      await db.ingredient.create({ data: { organizationId: org, name: 'Zyrtecin' } });
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId: org,
          branchId: branchA,
          name: 'New catalogue match',
          channel: 'WHATSAPP',
          body: 'Save on Zy rtecin. Reply STOP to opt out.',
          approvedByUserId: 'owner',
          approvedAt: new Date('2026-11-02'),
        },
      });
      const shop = { organizationId: org, branchId: branchA, bought: 'shop' as const };
      await seedCustomer(db, {
        ...shop,
        id: `${org}_offer`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
      await seedCustomer(db, {
        ...shop,
        id: `${org}_minor`,
        optIn: true,
        dateOfBirth: new Date('2008-12-07'),
        consent: { purpose: 'MARKETING', granted: true },
      });
      await seedCustomer(db, { ...shop, id: `${org}_noconsent`, optIn: true });
      await seedCustomer(db, {
        ...shop,
        id: `${org}_denied`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: false },
      });
      await seedCustomer(db, {
        ...shop,
        id: `${org}_stop`,
        optIn: false,
        consent: { purpose: 'MARKETING', granted: true },
      });
      await seedCustomer(db, {
        ...shop,
        id: `${org}_low`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
        score: 20,
      });
      const drug = { organizationId: org, branchId: branchA, bought: 'drug' as const };
      await seedCustomer(db, {
        ...drug,
        id: `${org}_refill`,
        optIn: true,
        consent: { purpose: 'REMINDERS', granted: true },
        refillDue: true,
      });
      await seedCustomer(db, {
        ...drug,
        id: `${org}_drugmkt`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
      await seedCustomer(db, {
        ...drug,
        id: `${org}_drugstop`,
        optIn: false,
        consent: { purpose: 'REMINDERS', granted: true },
        refillDue: true,
      });
      await seedCustomer(db, {
        organizationId: org,
        branchId: branchB,
        bought: 'shop',
        id: `${org}_otherbranch`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
      // Churn-scored and consented in branch A, but the only drug sale was at branch B of the
      // same organisation: no offer in A's preview.
      await seedCustomer(db, {
        organizationId: org,
        branchId: branchB,
        bought: 'drug',
        id: `${org}_drugelsewhere`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${branchA},true)`;
      await db.pharmacyCustomerChurnScore.create({
        data: {
          organizationId: org,
          branchId: branchA,
          customerId: `${org}_drugelsewhere`,
          score: 90,
          recencyScore: 1,
          frequencyScore: 2,
          monetaryScore: 2,
          daysSinceLastReceipt: 118,
          receiptCount: 3,
          monetaryMinor: BigInt(250_000),
          businessDate: new Date('2026-12-06'),
          computedAt: now,
        },
      });
    });
    await scoped.withTenantDb(foreign, async (db) => {
      await seedOrg(db, foreign, [foreignBranch]);
      await seedCustomer(db, {
        organizationId: foreign,
        branchId: foreignBranch,
        bought: 'shop',
        id: `${foreign}_c`,
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
    });
  }, 60_000);

  const preview = (organizationId: string, branchId: string, page = 1, projectionMonths?: number) =>
    scoped.withTenantDb(organizationId, (db) =>
      reader.readWinBackPreview(db, organizationId, {
        branchId,
        page,
        ...(projectionMonths !== undefined && { projectionMonths }),
        now,
        timeZone: 'Asia/Karachi',
      })
    );

  it('lists consented offers and due refills only, with the exact reviewed text', async () => {
    const result = await preview(org, branchA);
    expect(
      result.items.map((item) => [item.customerId.slice(org.length + 1), item.kind]).sort()
    ).toEqual([
      ['offer', 'NON_DRUG_MARKETING'],
      ['refill', 'REFILL_DUE_UTILITY'],
    ]);
    expect(result.projectionMonths).toBe(3);
    const offer = result.items.find((item) => item.kind === 'NON_DRUG_MARKETING')!;
    expect(offer).toMatchObject({
      text: OFFER,
      includesOffer: true,
      lastPurchaseDate: '2026-08-10',
      observedValueMinor: 250_000,
      estimatedClvMinor: 312_500,
      clvIsEstimate: true,
    });
    const refill = result.items.find((item) => item.kind === 'REFILL_DUE_UTILITY')!;
    expect(refill.includesOffer).toBe(false);
    for (const item of result.items) expect(item.text).not.toMatch(/panadol|paracetamol/i);
    expect(result.total).toBe(2);
    expect(result.scoredCustomers).toBe(10);
    expect(Object.values(result.segmentCounts).reduce((a, b) => a + b, 0)).toBe(10);
  });

  async function grantReportAccess(
    db: import('@/lib/tenancy/scoped-db').ScopedDb,
    organizationId: string,
    branches: string[]
  ) {
    const userId = `${organizationId}_user`;
    await db.pharmacyBranchAssignment.createMany({
      data: branches.map((branchId) => ({ organizationId, branchId, userId })),
    });
    await db.userPermissionOverride.createMany({
      data: ['reports:operational', 'reports:financial'].map((capability) => ({
        organizationId,
        userId,
        capability,
        effect: 'ALLOW' as const,
        reason: 'Win-back preview fixture',
      })),
    });
  }

  async function reportsPage(organizationId: string, branchId: string) {
    const { pharmacyReportsRouter } = await import('@/server/routers/pharmacy-reports');
    const userId = `${organizationId}_user`;
    const db = scoped.createTenantDb(organizationId, userId);
    await grantReportAccess(db, organizationId, [branchId]);
    const caller = pharmacyReportsRouter.createCaller({
      db,
      organization: { id: organizationId, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
      entitlements: { organizationId, enabledModules: ['pharmacy-reports'], modules: [] },
      session: {
        expires: 'later',
        user: { id: userId, organizationId, role: 'ADMIN', status: 'ACTIVE' },
      },
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    } as unknown as TRPCContext);
    return { db, refresh: () => caller.winBackPreview({ branchId, page: 1 }) };
  }

  async function httpFixture(link: typeof httpLink | typeof httpBatchLink) {
    // Freeze Date only so the batch link can still dispatch on its real timer.
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.setSystemTime(now);

    const organizationId = `winback_http_${randomUUID()}`;
    const branches = [`${organizationId}_a`, `${organizationId}_b`];
    const userId = `${organizationId}_user`;
    await scoped.withTenantDb(organizationId, async (db) => {
      await seedOrg(db, organizationId, branches);
      await grantReportAccess(db, organizationId, branches);
    });
    resolveTenantActor.mockResolvedValue({
      session: {
        expires: new Date(Date.now() + 3_600_000).toISOString(),
        user: {
          id: userId,
          organizationId,
          role: 'ADMIN',
          status: 'ACTIVE',
          department: 'LEADERSHIP',
        },
      },
      support: null,
    });
    const { GET } = await import('@/app/api/trpc/[trpc]/route');
    const routeFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.method).toBe('GET');
      return GET(request);
    });
    const client = createTRPCUntypedClient<AnyTRPCRouter>({
      links: [
        link({
          url: 'http://app.localhost/api/trpc',
          headers: { host: 'app.localhost' },
          transformer: superjson,
          fetch: routeFetch,
        }),
      ],
    });
    const query = (branchId: string) =>
      client.query('pharmacyReports.winBackPreview', { branchId });
    return { organizationId, branches, query, routeFetch };
  }

  it('HTTP preview keeps the original snapshot until the next GET after an opt-out', async () => {
    const {
      organizationId,
      branches: [branchId],
      query,
    } = await httpFixture(httpLink);
    const id = `${organizationId}_offer`;
    await scoped.withTenantDb(organizationId, async (db) => {
      await seedCustomer(db, {
        organizationId,
        branchId,
        id,
        bought: 'shop',
        optIn: true,
        consent: { purpose: 'MARKETING', granted: true },
      });
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId,
          branchId,
          name: 'Offer',
          channel: 'WHATSAPP',
          body: OFFER,
          approvedByUserId: `${organizationId}_user`,
          approvedAt: new Date(),
        },
      });
    });

    const catalogue = await import('./medicine-names');
    const readNames = catalogue.readTenantMedicineNames;
    const names = vi
      .spyOn(catalogue, 'readTenantMedicineNames')
      .mockImplementationOnce(async (...args) => {
        // Commit on a second connection between the template and eligibility reads.
        await scoped.withTenantDb(organizationId, (db) =>
          db.pharmacyCustomer.update({
            where: { organizationId_id: { organizationId, id } },
            data: { whatsappOptIn: false },
          })
        );
        return readNames(...args);
      });
    try {
      expect(await query(branchId)).toMatchObject({
        branchId,
        total: 1,
        items: [{ customerId: id, kind: 'NON_DRUG_MARKETING', text: OFFER }],
      });
      expect(names).toHaveBeenCalledOnce();
      expect(await query(branchId)).toMatchObject({ branchId, total: 0, items: [] });
    } finally {
      names.mockRestore();
    }
  }, 30_000);

  it('HTTP preview keeps each branch’s medicine refills separate in one GET batch', async () => {
    const { organizationId, branches, query, routeFetch } = await httpFixture(httpBatchLink);
    await scoped.withTenantDb(organizationId, async (db) => {
      for (const branchId of branches) {
        const customerId = `${branchId}_refill`;
        // Only the branch-scoped subscription can qualify this retail shopper for a reminder.
        await seedCustomer(db, {
          organizationId,
          branchId,
          id: customerId,
          bought: 'shop',
          optIn: true,
          consent: { purpose: 'REMINDERS', granted: true },
        });
        await seedSubscription(db, {
          organizationId,
          branchId,
          customerId,
          product: 'drug',
          nextDueAt: new Date(),
        });
      }
    });

    const results = await Promise.all(branches.map(query));
    expect(routeFetch).toHaveBeenCalledOnce();
    expect(results).toMatchObject(
      branches.map((branchId) => ({
        branchId,
        scoredCustomers: 1,
        total: 1,
        items: [
          { customerId: `${branchId}_refill`, kind: 'REFILL_DUE_UTILITY', includesOffer: false },
        ],
      }))
    );
  }, 30_000);

  it('keeps the reports page on one branch snapshot and sees a concurrent opt-out on refresh', async () => {
    const catalogue = await import('./medicine-names');
    const { db, refresh } = await reportsPage(org, branchA);
    const setOptIn = (whatsappOptIn: boolean) =>
      db.pharmacyCustomer.update({
        where: { organizationId_id: { organizationId: org, id: `${org}_offer` } },
        data: { whatsappOptIn },
      });

    const before = await preview(org, branchA);
    const readNames = catalogue.readTenantMedicineNames;
    const names = vi.spyOn(catalogue, 'readTenantMedicineNames');
    vi.setSystemTime(now);
    try {
      expect(await refresh()).toEqual(before);

      // Commit on another connection after reading templates, before counting eligible customers.
      names.mockImplementationOnce(async (...args) => {
        await setOptIn(false);
        return readNames(...args);
      });
      expect(await refresh()).toEqual(before);
      expect(await refresh()).toMatchObject({
        total: 1,
        kindCounts: { REFILL_DUE_UTILITY: 1, NON_DRUG_MARKETING: 0 },
        items: [{ customerId: `${org}_refill`, kind: 'REFILL_DUE_UTILITY', includesOffer: false }],
      });
    } finally {
      names.mockRestore();
      vi.useRealTimers();
      await setOptIn(true);
    }
  }, 30_000);

  it('is branch scoped: another branch and another organisation never leak in', async () => {
    const other = await preview(org, branchB);
    expect(other.scoredCustomers).toBe(2);
    expect(other.items).toEqual([]);
    // The other branch has no reviewed template, so it lists no offer.
    expect(other.offerTemplateAvailable).toBe(false);
    const crossTenant = await preview(foreign, branchA);
    expect(crossTenant).toMatchObject({ total: 0, items: [], scoredCustomers: 0 });
    const own = await preview(foreign, foreignBranch);
    expect(own.items.every((item) => item.customerId.startsWith(foreign))).toBe(true);
  });

  it('gives no offer to a customer whose only drug purchase was at another branch of the organisation', async () => {
    const result = await preview(org, branchA);
    // Scored 90 in branch A with marketing consent, yet a drug buyer (sold at branch B): no offer.
    expect(result.items.some((item) => item.customerId === `${org}_drugelsewhere`)).toBe(false);
    expect(result.total).toBe(2);
    // The other organisation's customers never appear in this organisation's preview.
    expect(result.items.every((item) => item.customerId.startsWith(`${org}_`))).toBe(true);
    expect(result.items.some((item) => item.customerId.startsWith(foreign))).toBe(false);
  });

  it('checks active medicine subscriptions before paging even when all purchases are shop goods', async () => {
    const organizationId = `${org}_subscriptions`;
    const branchId = `${organizationId}_a`;
    const otherBranch = `${organizationId}_b`;
    const due = `${organizationId}_due`;
    const future = `${organizationId}_future`;
    const mixed = `${organizationId}_mixed`;
    const noReminder = `${organizationId}_marketing_only`;
    const shop = `${organizationId}_shop_refill`;
    const paused = `${organizationId}_paused`;
    const elsewhere = `${organizationId}_elsewhere`;
    await scoped.withTenantDb(organizationId, async (db) => {
      await seedOrg(db, organizationId, [branchId, otherBranch]);
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId,
          branchId,
          name: 'Offer',
          channel: 'WHATSAPP',
          body: OFFER,
          approvedByUserId: 'owner',
          approvedAt: new Date('2026-10-01'),
        },
      });
      for (const id of [due, future, mixed, noReminder, shop, paused, elsewhere]) {
        await seedCustomer(db, {
          id,
          organizationId,
          branchId,
          bought: 'shop',
          optIn: true,
          consent: { purpose: id === elsewhere ? 'REMINDERS' : 'MARKETING', granted: true },
        });
      }
      // Both permissions must never turn a medicine refill into an offer or a shop item into a reminder.
      await db.patientConsent.createMany({
        data: [due, future, mixed, shop, paused].map((id) => ({
          organizationId,
          patientId: `${id}_p`,
          purpose: 'REMINDERS' as const,
          channel: 'WHATSAPP' as const,
          version: 1,
          granted: true,
          recordedByUserId: 'synthetic',
          recordedAt: new Date('2026-01-01T00:00:00Z'),
        })),
      });
      const medicine = { organizationId, branchId, product: 'drug' as const };
      await seedSubscription(db, { ...medicine, customerId: due });
      await seedSubscription(db, {
        ...medicine,
        customerId: future,
        nextDueAt: new Date('2026-12-20T00:00:00Z'),
      });
      await seedSubscription(db, { ...medicine, customerId: mixed, product: 'shop' });
      await seedSubscription(db, {
        ...medicine,
        customerId: mixed,
        nextDueAt: new Date('2026-12-20T00:00:00Z'),
      });
      await seedSubscription(db, { ...medicine, customerId: noReminder });
      await seedSubscription(db, { ...medicine, customerId: shop, product: 'shop' });
      await seedSubscription(db, { ...medicine, customerId: paused, status: 'PAUSED' });
      await seedSubscription(db, { ...medicine, customerId: elsewhere, branchId: otherBranch });
    });

    const result = await preview(organizationId, branchId);
    const { refresh } = await reportsPage(organizationId, branchId);
    vi.setSystemTime(now);
    try {
      expect.soft(await refresh(), 'server-rendered preview').toEqual(result);
    } finally {
      vi.useRealTimers();
    }
    const rows = (id: string) => result.items.filter((item) => item.customerId === id);
    expect.soft(rows(future), 'before the reminder window').toEqual([]);
    expect.soft(rows(mixed), 'a due retail item cannot make the medicine due').toEqual([]);
    expect.soft(rows(noReminder), 'marketing consent alone').toEqual([]);
    expect.soft(rows(elsewhere), 'reminder from another branch').toEqual([]);
    expect.soft(rows(due), 'due medicine with both permissions').toMatchObject([
      {
        kind: 'REFILL_DUE_UTILITY',
        includesOffer: false,
        text: 'Your refill may be due soon. Reply YES if you would like the pharmacy team to contact you.',
      },
    ]);
    for (const id of [shop, paused]) {
      expect
        .soft(rows(id), id)
        .toMatchObject([{ kind: 'NON_DRUG_MARKETING', includesOffer: true, text: OFFER }]);
    }
    expect.soft(result).toMatchObject({
      scoredCustomers: 7,
      total: 3,
      pageCount: 1,
      kindCounts: { REFILL_DUE_UTILITY: 1, NON_DRUG_MARKETING: 2 },
    });
    expect.soft(result.items).toHaveLength(3);
  }, 30_000);

  it('pages in the database with a stable order across pages', async () => {
    await scoped.withTenantDb(paged, async (db) => {
      await seedOrg(db, paged, [pagedBranch]);
      await db.pharmacyMarketingTemplate.create({
        data: {
          organizationId: paged,
          branchId: pagedBranch,
          name: 'Offer',
          channel: 'WHATSAPP',
          body: OFFER,
          approvedByUserId: 'owner',
          approvedAt: new Date('2026-10-01'),
        },
      });
      // 57 eligible customers with tied scores, so the id breaks every tie.
      for (let index = 0; index < 57; index += 1)
        await seedCustomer(db, {
          organizationId: paged,
          branchId: pagedBranch,
          bought: 'shop',
          id: `${paged}_c${String(index).padStart(2, '0')}`,
          optIn: true,
          consent: { purpose: 'MARKETING', granted: true },
          score: 70 + (index % 3) * 10,
        });
    });
    const first = await preview(paged, pagedBranch, 1);
    const second = await preview(paged, pagedBranch, 2);
    expect(first.total).toBe(57);
    expect(first.pageCount).toBe(2);
    expect(first.items).toHaveLength(50);
    expect(second.items).toHaveLength(7);
    const listed = [...first.items, ...second.items].map((item) => item.customerId);
    expect(new Set(listed).size).toBe(57);
    const expected = Array.from({ length: 57 }, (_, index) => ({
      id: `${paged}_c${String(index).padStart(2, '0')}`,
      score: 70 + (index % 3) * 10,
    }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .map((entry) => entry.id);
    expect(listed).toEqual(expected);
    expect((await preview(paged, pagedBranch, 1)).items.map((item) => item.customerId)).toEqual(
      first.items.map((item) => item.customerId)
    );
  }, 120_000);

  it('rechecks consent at call time: a later opt-out removes the customer on the next read', async () => {
    const id = `${org}_offer`;
    const before = await preview(org, branchA);
    expect(before.items.some((item) => item.customerId === id)).toBe(true);
    await scoped.withTenantDb(org, async (db) => {
      await db.pharmacyCustomer.update({
        where: { organizationId_id: { organizationId: org, id } },
        data: { whatsappOptIn: false },
      });
    });
    const after = await preview(org, branchA);
    expect(after.items.some((item) => item.customerId === id)).toBe(false);
    await scoped.withTenantDb(org, async (db) => {
      await db.pharmacyCustomer.update({
        where: { organizationId_id: { organizationId: org, id } },
        data: { whatsappOptIn: true },
      });
    });
  });

  it('writes nothing: no message log, campaign or consent row changes', async () => {
    const count = () =>
      scoped.withTenantDb(org, async (db) => ({
        messages: await db.pharmacyMessageLog.count({ where: { organizationId: org } }),
        campaigns: await db.pharmacyCampaign.count({ where: { organizationId: org } }),
        consents: await db.patientConsent.count({ where: { organizationId: org } }),
        templates: await db.pharmacyMarketingTemplate.count({ where: { organizationId: org } }),
        churn: await db.pharmacyCustomerChurnScore.count({ where: { organizationId: org } }),
      }));
    const before = await count();
    const result = await preview(org, branchA, 1, 6);
    expect(result.projectionMonths).toBe(6);
    expect(result.items).toHaveLength(2);
    for (const item of result.items)
      expect(item).toMatchObject({
        churnScore: 80,
        observedValueMinor: 250_000,
        estimatedClvMinor: 375_000,
        clvIsEstimate: true,
      });
    await preview(org, branchB);
    expect(await count()).toEqual(before);
    expect(before.messages).toBe(0);
  });
});
