import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { namesDrugContent } from './rfm-winback';
import {
  WINBACK_PREVIEW_PAGE_SIZE,
  buildWinBackList,
  pickReviewedOffer,
  readWinBackPreview,
  type WinBackCustomerInput,
} from './winback-preview';

const NOW = new Date('2026-12-06T08:00:00Z');
const OFFER = {
  body: 'Save on personal-care essentials this week. Reply STOP to opt out.',
  approvedByUserId: 'owner-1',
  approvedAt: new Date('2026-10-01T00:00:00Z'),
};
const churn = (customerId: string, score = 80) => ({
  customerId,
  score,
  daysSinceLastReceipt: 120,
  receiptCount: 3,
  monetaryMinor: BigInt(250_000),
});
const customer = (id: string, over: Partial<WinBackCustomerInput> = {}): WinBackCustomerInput => ({
  customerId: id,
  displayName: `Name ${id}`,
  patientId: `p-${id}`,
  active: true,
  whatsappOptIn: true,
  churn: churn(id),
  hasDrugPurchase: false,
  refillDue: false,
  ...over,
});
const consent = (
  patientId: string,
  purpose: 'REMINDERS' | 'MARKETING',
  over: Record<string, unknown> = {}
) => ({
  patientId,
  purpose,
  version: 1,
  granted: true,
  revokedAt: null,
  recordedAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});
const DRUG_NAMES = [
  'Panadol',
  'paracetamol',
  'amoxicillin',
  'insulin',
  'MS Contin',
  'Xan ax',
  'دوائی',
];

describe('buildWinBackList', () => {
  it('sends non-drug customers with marketing consent the reviewed offer, nothing else', () => {
    const list = buildWinBackList([customer('a')], [consent('p-a', 'MARKETING')], OFFER, NOW);
    expect(list).toEqual([
      { customerId: 'a', kind: 'NON_DRUG_MARKETING', text: OFFER.body, includesOffer: true },
    ]);
  });

  it('never lists a customer without marketing consent in the offer list', () => {
    const rows = [consent('p-a', 'REMINDERS')];
    expect(buildWinBackList([customer('a')], rows, OFFER, NOW)).toEqual([]);
    expect(buildWinBackList([customer('a')], [], OFFER, NOW)).toEqual([]);
  });

  it('rechecks the current record: a later denial or a revocation removes the customer', () => {
    const granted = consent('p-a', 'MARKETING');
    expect(buildWinBackList([customer('a')], [granted], OFFER, NOW)).toHaveLength(1);
    const denied = consent('p-a', 'MARKETING', { version: 2, granted: false });
    expect(buildWinBackList([customer('a')], [granted, denied], OFFER, NOW)).toEqual([]);
    expect(buildWinBackList([customer('a')], [denied, granted], OFFER, NOW)).toEqual([]);
    const revoked = consent('p-a', 'MARKETING', { revokedAt: new Date('2026-11-01') });
    expect(buildWinBackList([customer('a')], [revoked], OFFER, NOW)).toEqual([]);
  });

  it('ignores a consent record dated after the preview time', () => {
    const future = consent('p-a', 'MARKETING', { recordedAt: new Date('2027-01-01') });
    expect(buildWinBackList([customer('a')], [future], OFFER, NOW)).toEqual([]);
  });

  it('puts a customer who opted out of messages in neither list, even with granted records', () => {
    const rows = [consent('p-a', 'MARKETING'), consent('p-a', 'REMINDERS')];
    const optedOut = [
      customer('a', { whatsappOptIn: false }),
      customer('a', { whatsappOptIn: false, hasDrugPurchase: true, refillDue: true }),
    ];
    for (const entry of optedOut) expect(buildWinBackList([entry], rows, OFFER, NOW)).toEqual([]);
    expect(buildWinBackList([customer('a', { whatsappOptIn: null })], rows, OFFER, NOW)).toEqual(
      []
    );
    expect(buildWinBackList([customer('a', { active: false })], rows, OFFER, NOW)).toEqual([]);
  });

  it('gives a drug customer only the fixed refill-due utility text, never an offer', () => {
    const rows = [consent('p-d', 'REMINDERS'), consent('p-d', 'MARKETING')];
    const list = buildWinBackList(
      [customer('d', { hasDrugPurchase: true, refillDue: true })],
      rows,
      OFFER,
      NOW
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'REFILL_DUE_UTILITY', includesOffer: false });
    expect(list[0]!.text).not.toBe(OFFER.body);
  });

  it('lists a drug customer only when a refill is due and reminders are consented', () => {
    const marketingOnly = [consent('p-d', 'MARKETING')];
    const drug = customer('d', { hasDrugPurchase: true, refillDue: true });
    expect(buildWinBackList([drug], marketingOnly, OFFER, NOW)).toEqual([]);
    const reminders = [consent('p-d', 'REMINDERS')];
    expect(
      buildWinBackList([customer('d', { hasDrugPurchase: true })], reminders, OFFER, NOW)
    ).toEqual([]);
  });

  it('excludes known minors from offers until their local eighteenth birthday', () => {
    const entry = customer('a', { dateOfBirth: new Date('2008-12-07') });
    const rows = [consent('p-a', 'MARKETING')];
    const preview = (time: string) =>
      buildWinBackList([entry], rows, OFFER, new Date(time), 'Asia/Karachi');
    expect(preview('2026-12-06T18:59:59Z')).toEqual([]);
    expect(preview('2026-12-06T19:00:00Z')).toHaveLength(1);
  });

  it('lists no offers when the branch has no reviewed template', () => {
    expect(buildWinBackList([customer('a')], [consent('p-a', 'MARKETING')], null, NOW)).toEqual([]);
    const drug = customer('d', { hasDrugPurchase: true, refillDue: true });
    expect(buildWinBackList([drug], [consent('p-d', 'REMINDERS')], null, NOW)).toHaveLength(1);
  });

  it('skips customers below the default churn threshold', () => {
    const low = customer('a', { churn: churn('a', 59) });
    expect(buildWinBackList([low], [consent('p-a', 'MARKETING')], OFFER, NOW)).toEqual([]);
    const edge = customer('a', { churn: churn('a', 60) });
    expect(buildWinBackList([edge], [consent('p-a', 'MARKETING')], OFFER, NOW)).toHaveLength(1);
  });
});

describe('preview text never names a drug, salt or medicine category', () => {
  it.each(DRUG_NAMES)('rejects a template naming %s', (drug) => {
    const unsafe = { ...OFFER, body: `Save on ${drug} today. Reply STOP to opt out.` };
    expect(pickReviewedOffer([unsafe])).toBeNull();
    expect(pickReviewedOffer([unsafe, OFFER])).toEqual(OFFER);
  });

  it('rejects unreviewed templates and templates without STOP wording', () => {
    expect(pickReviewedOffer([{ ...OFFER, approvedAt: null }])).toBeNull();
    expect(pickReviewedOffer([{ ...OFFER, body: 'Save on soap this week.' }])).toBeNull();
  });

  it('produces no preview text naming a drug for any fixture customer', () => {
    const drugNamedCustomers = [...DRUG_NAMES, 'Augmentin'].map((drug, index) =>
      customer(`c${index}`, {
        displayName: `${drug} Pharma Buyer`,
        hasDrugPurchase: index % 2 === 0,
        refillDue: true,
      })
    );
    const rows = drugNamedCustomers.flatMap((entry) => [
      consent(entry.patientId, 'REMINDERS'),
      consent(entry.patientId, 'MARKETING'),
    ]);
    const list = buildWinBackList(drugNamedCustomers, rows, OFFER, NOW);
    expect(list.length).toBeGreaterThan(0);
    for (const action of list) {
      for (const drug of DRUG_NAMES)
        expect(action.text.toLowerCase()).not.toContain(drug.toLowerCase());
      if (action.includesOffer) expect(namesDrugContent(action.text)).toBe(false);
    }
  });
});

/** A database that can only read; any write or raw execute fails the test. */
function readOnlyDb(options: {
  churn: ReturnType<typeof churn>[];
  customers: Record<string, unknown>[];
  consents: Record<string, unknown>[];
  templates: Record<string, unknown>[];
  catalog?: Record<string, unknown>[];
  drugCustomerIds?: string[];
  subscriptions?: {
    customerId: string;
    medicineId: string;
    nextDueAt: Date;
    reminderLeadDays: number;
  }[];
  /** What the database pager returns, already filtered and ordered: (customerId, kind). */
  eligible: { customerId: string; kind: 'REFILL_DUE_UTILITY' | 'NON_DRUG_MARKETING' }[];
  previousBranch?: string | null;
  failOn?: RegExp;
}) {
  const reads: Record<string, unknown>[] = [];
  const forbidden = (name: string) => () => {
    throw new Error(`write attempted: ${name}`);
  };
  const delegate = (name: string, rows: () => unknown[]) =>
    new Proxy(
      {
        findMany: vi.fn(async (args: unknown) => {
          reads.push({ name, args });
          const ids = (args as { where?: { id?: { in?: string[] } } }).where?.id?.in;
          return rows().filter((row) => !ids || ids.includes((row as { id: string }).id));
        }),
      },
      {
        get: (target, property: string) =>
          property in target
            ? (target as never)[property]
            : forbidden(`${name}.${String(property)}`),
      }
    );
  const queries: string[] = [];
  const bound: string[] = [];
  const db = {
    pharmacyCustomerChurnScore: delegate('churn', () => options.churn),
    medicine: delegate('medicine', () => options.catalog ?? []),
    medicineAlias: delegate('medicineAlias', () => []),
    ingredient: delegate('ingredient', () => []),
    pharmacyMarketingTemplate: delegate('template', () => options.templates),
    pharmacyCustomer: delegate('customer', () => options.customers),
    patientConsent: delegate('consent', () => options.consents),
    pharmacyRefillSubscription: delegate('refill', () => options.subscriptions ?? []),
    $queryRaw: vi.fn(async (query: { sql: string; strings?: string[] } | string[], ...values) => {
      const text = Array.isArray(query)
        ? query.join('?')
        : (query.strings ?? [query.sql]).join('?');
      queries.push(text);
      if (/current_setting\('app\.current_branch_id'/.test(text))
        return [{ previous: options.previousBranch ?? null }];
      if (/set_config/.test(text)) {
        bound.push(String(values[0]));
        return [{ set_config: '' }];
      }
      if (options.failOn?.test(text)) throw new Error('read failed');
      if (/GROUP BY x\.kind/.test(text))
        return ['REFILL_DUE_UTILITY', 'NON_DRUG_MARKETING'].flatMap((kind) => {
          const count = options.eligible.filter((row) => row.kind === kind).length;
          return count ? [{ kind, count: BigInt(count) }] : [];
        });
      if (/LIMIT/.test(text)) {
        const bindings = (query as unknown as { values: unknown[] }).values;
        const offset = Number(bindings[bindings.length - 1]);
        const limit = Number(bindings[bindings.length - 2]);
        return options.eligible.slice(offset, offset + limit);
      }
      if (/MAX\(s\."completedAt"\)/.test(text))
        return options.churn.map((row) => ({
          customerId: row.customerId,
          lastCompletedAt: new Date('2026-08-10T10:00:00Z'),
        }));
      return (options.drugCustomerIds ?? []).map((customerId) => ({ customerId }));
    }),
    $executeRaw: forbidden('$executeRaw'),
    $executeRawUnsafe: forbidden('$executeRawUnsafe'),
    $transaction: forbidden('$transaction'),
  };
  return { db: db as never, reads, queries, bound };
}

describe('readWinBackPreview', () => {
  const ids = Array.from({ length: 120 }, (_, index) => `c${String(index).padStart(3, '0')}`);
  const fixture = () =>
    readOnlyDb({
      churn: ids.map((id) => churn(id)),
      eligible: ids.map((customerId) => ({ customerId, kind: 'NON_DRUG_MARKETING' as const })),
      customers: ids.map((id) => ({
        id,
        displayName: `Name ${id}`,
        patientId: `p-${id}`,
        active: true,
        whatsappOptIn: true,
      })),
      consents: ids.map((id) => ({ ...consent(`p-${id}`, 'MARKETING') })),
      templates: [{ ...OFFER, body: 'Save on Panadol. Reply STOP.' }, OFFER],
    });

  it('pages the list 50 at a time from the server and counts RFM segments', async () => {
    const { db } = fixture();
    const first = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(first.projectionMonths).toBe(3);
    expect(first.pageSize).toBe(WINBACK_PREVIEW_PAGE_SIZE);
    expect(WINBACK_PREVIEW_PAGE_SIZE).toBe(50);
    expect(first.total).toBe(120);
    expect(first.pageCount).toBe(3);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toMatchObject({
      customerId: 'c000',
      kind: 'NON_DRUG_MARKETING',
      text: OFFER.body,
      lastPurchaseDate: '2026-08-10',
      observedValueMinor: 250_000,
      estimatedClvMinor: 312_500,
      clvIsEstimate: true,
    });
    const last = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 3, now: NOW });
    expect(last.items).toHaveLength(20);
    expect(last.items[0]!.customerId).toBe('c100');
    const beyond = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 99, now: NOW });
    expect(beyond.page).toBe(3);
    expect(Object.values(first.segmentCounts).reduce((a, b) => a + b, 0)).toBe(120);
    expect(first.scoredCustomers).toBe(120);
  });

  it('changes only the estimate and projection period, preserving every listed action and score', async () => {
    const { db } = fixture();
    const input = { branchId: 'b1', page: 2, now: NOW };
    const baseline = await readWinBackPreview(db, 'org_1', input);
    expect(baseline.items).toHaveLength(50);
    for (const [projectionMonths, estimatedClvMinor] of [
      [1, 270_833],
      [6, 375_000],
      [12, 500_000],
    ]) {
      const projected = await readWinBackPreview(db, 'org_1', { ...input, projectionMonths });
      expect(projected).toEqual({
        ...baseline,
        projectionMonths,
        items: baseline.items.map((item) => ({ ...item, estimatedClvMinor })),
      });
    }
  });

  it('keeps customers listed when a stored value or its projection exceeds safe integer paisa', async () => {
    const amounts = [
      BigInt(Number.MAX_SAFE_INTEGER) + BigInt(2),
      BigInt(Number.MAX_SAFE_INTEGER),
      BigInt(0),
    ];
    const customers = amounts.map((_, i) => ({
      id: ids[i]!,
      active: true,
      patientId: `p-${ids[i]}`,
      whatsappOptIn: true,
    }));
    const { db } = readOnlyDb({
      churn: customers.map(({ id }, i) => ({ ...churn(id), monetaryMinor: amounts[i]! })),
      customers,
      eligible: customers.map(({ id }) => ({ customerId: id, kind: 'NON_DRUG_MARKETING' })),
      consents: customers.map(({ patientId }) => consent(patientId, 'MARKETING')),
      templates: [OFFER],
    });
    const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(
      preview.items.map((item) => [
        item.customerId,
        item.observedValueMinor,
        item.estimatedClvMinor,
        item.clvIsEstimate,
      ])
    ).toEqual([
      [ids[0], null, null, true],
      [ids[1], Number.MAX_SAFE_INTEGER, null, true],
      [ids[2], 0, 0, true],
    ]);
  });

  it('is organisation and branch scoped in every read, and reads only', async () => {
    const { db, reads, queries, bound } = fixture();
    await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    // The requested branch is bound for the read and the previous (empty) binding restored.
    expect(bound).toEqual(['b1', '']);
    for (const read of reads) {
      const where = (read.args as { where: Record<string, unknown> }).where;
      expect(where.organizationId).toBe('org_1');
    }
    const byName = (name: string) =>
      reads.find((read) => read.name === name)!.args as { where: Record<string, unknown> };
    expect(byName('churn').where.branchId).toBe('b1');
    expect(byName('template').where.branchId).toBe('b1');
    expect(byName('refill').where.branchId).toBe('b1');
    expect(queries.every((text) => /^\s*SELECT/i.test(text))).toBe(true);
    expect(queries.join(' ')).not.toMatch(/INSERT|UPDATE|DELETE/i);
  });

  it('chooses the drug-free reviewed template and uses the live consent records', async () => {
    const { db } = fixture();
    const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(preview.offerTemplateAvailable).toBe(true);
    expect(preview.items.every((item) => !/panadol/i.test(item.text))).toBe(true);
  });

  it('skips approved copy naming a new catalogue brand and reclassified featured products', async () => {
    const { db } = readOnlyDb({
      churn: [churn('a')],
      eligible: [{ customerId: 'a', kind: 'NON_DRUG_MARKETING' }],
      customers: [{ id: 'a', active: true, patientId: 'p-a', whatsappOptIn: true }],
      consents: [consent('p-a', 'MARKETING')],
      templates: [
        { ...OFFER, body: 'Visit us for Glo wmax. Reply STOP.' },
        { ...OFFER, body: 'Weekly discount. Reply STOP.', featuredMedicineIds: ['new-rx'] },
        { ...OFFER, body: 'Seasonal discount. Reply STOP.', featuredMedicineIds: ['missing'] },
        OFFER,
      ],
      catalog: [
        { id: 'new-rx', productName: 'Glowmax Cream', productFamily: 'FRONT_SHOP', rx: true },
      ],
    });
    const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(preview.items.map((item) => item.text)).toEqual([OFFER.body]);
  });

  it('excludes drug customers from offers using sale-line history', async () => {
    const { db } = readOnlyDb({
      churn: [churn('a'), churn('b')],
      customers: ['a', 'b'].map((id) => ({
        id,
        displayName: id,
        patientId: `p-${id}`,
        active: true,
        whatsappOptIn: true,
      })),
      consents: ['a', 'b'].flatMap((id) => [
        consent(`p-${id}`, 'MARKETING'),
        consent(`p-${id}`, 'REMINDERS'),
      ]),
      templates: [OFFER],
      drugCustomerIds: ['b'],
      // Even if the pager listed the drug customer, the planner guard drops the offer.
      eligible: [
        { customerId: 'a', kind: 'NON_DRUG_MARKETING' },
        { customerId: 'b', kind: 'NON_DRUG_MARKETING' },
      ],
    });
    const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(preview.items.map((item) => [item.customerId, item.kind])).toEqual([
      ['a', 'NON_DRUG_MARKETING'],
    ]);
  });

  it.each([
    { due: false, reminders: true, utility: false },
    { due: true, reminders: false, utility: false },
    { due: true, reminders: true, utility: true },
  ])(
    'rechecks a new medicine subscription after offer pagination (due=$due, reminders=$reminders)',
    async ({ due, reminders, utility }) => {
      const { db, reads } = readOnlyDb({
        churn: [churn('a')],
        eligible: [{ customerId: 'a', kind: 'NON_DRUG_MARKETING' }],
        customers: [{ id: 'a', active: true, patientId: 'p-a', whatsappOptIn: true }],
        consents: [
          consent('p-a', 'MARKETING'),
          ...(reminders ? [consent('p-a', 'REMINDERS')] : []),
        ],
        templates: [OFFER],
        catalog: [{ id: 'med', productName: 'Glowmax', productFamily: 'PHARMACEUTICAL' }],
        subscriptions: [
          {
            customerId: 'a',
            medicineId: 'med',
            nextDueAt: due ? NOW : new Date('2027-01-01'),
            reminderLeadDays: 1,
          },
        ],
      });
      const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
      expect(preview.offerTemplateAvailable).toBe(true);
      if (utility) {
        expect(preview.items).toMatchObject([
          {
            customerId: 'a',
            kind: 'REFILL_DUE_UTILITY',
            includesOffer: false,
            text: 'Your refill may be due soon. Reply YES if you would like the pharmacy team to contact you.',
          },
        ]);
      } else {
        expect(preview.items).toEqual([]);
      }
      expect(reads.find((read) => read.name === 'refill')?.args).toMatchObject({
        where: {
          organizationId: 'org_1',
          branchId: 'b1',
          customerId: { in: ['a'] },
          status: 'ACTIVE',
        },
        select: { medicineId: true },
      });
      expect(reads).toContainEqual({
        name: 'medicine',
        args: expect.objectContaining({
          where: expect.objectContaining({ organizationId: 'org_1', id: { in: ['med'] } }),
        }),
      });
    }
  );

  it('never treats an unresolved refill product as retail or as a valid reminder', async () => {
    const { db } = readOnlyDb({
      churn: [churn('a')],
      eligible: [{ customerId: 'a', kind: 'NON_DRUG_MARKETING' }],
      customers: [{ id: 'a', active: true, patientId: 'p-a', whatsappOptIn: true }],
      consents: [consent('p-a', 'MARKETING'), consent('p-a', 'REMINDERS')],
      templates: [OFFER],
      subscriptions: [
        { customerId: 'a', medicineId: 'unresolved', nextDueAt: NOW, reminderLeadDays: 1 },
      ],
    });
    const result = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(result.offerTemplateAvailable).toBe(true);
    expect(result.items).toEqual([]);
  });

  it('shows an empty list and flags the missing template', async () => {
    const { db } = readOnlyDb({
      churn: [churn('a')],
      customers: [
        { id: 'a', displayName: 'a', patientId: 'p-a', active: true, whatsappOptIn: true },
      ],
      consents: [consent('p-a', 'MARKETING')],
      templates: [],
      eligible: [],
    });
    const preview = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(preview).toMatchObject({ total: 0, items: [], offerTemplateAvailable: false, page: 1 });
    expect(preview.pageCount).toBe(1);
  });

  it('pages in the database: the offset and limit follow the page and the order is stable', async () => {
    const { db, queries } = fixture();
    const seen: string[] = [];
    for (const page of [1, 2, 3]) {
      const result = await readWinBackPreview(db, 'org_1', { branchId: 'b1', page, now: NOW });
      expect(result.items.map((item) => item.customerId)).toEqual(
        ids.slice((page - 1) * 50, page * 50)
      );
      seen.push(...result.items.map((item) => item.customerId));
    }
    expect(seen).toEqual(ids);
    expect(
      queries.filter((text) => /LIMIT/.test(text) && /ORDER BY x\.score DESC/.test(text))
    ).toHaveLength(3);
  });

  it('refuses a transaction already bound to a different branch, and reads nothing', async () => {
    const { db, reads, bound } = readOnlyDb({
      churn: [churn('a')],
      customers: [],
      consents: [],
      templates: [],
      eligible: [],
      previousBranch: 'other-branch',
    });
    await expect(
      readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW })
    ).rejects.toMatchObject({ reason: 'CROSS_BRANCH_REFERENCE' });
    expect(reads).toEqual([]);
    expect(bound).toEqual([]);
  });

  it('accepts a transaction already bound to the same branch and leaves it bound', async () => {
    const { db, bound } = readOnlyDb({
      churn: [churn('a')],
      customers: [],
      consents: [],
      templates: [],
      eligible: [],
      previousBranch: 'b1',
    });
    await readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW });
    expect(bound).toEqual(['b1', 'b1']);
  });

  it('restores the previous binding when the read throws', async () => {
    const { db, bound } = readOnlyDb({
      churn: [churn('a')],
      customers: [],
      consents: [],
      templates: [],
      eligible: [{ customerId: 'a', kind: 'NON_DRUG_MARKETING' }],
      failOn: /GROUP BY x\.kind/,
    });
    await expect(
      readWinBackPreview(db, 'org_1', { branchId: 'b1', page: 1, now: NOW })
    ).rejects.toThrow('read failed');
    expect(bound).toEqual(['b1', '']);
  });
});
