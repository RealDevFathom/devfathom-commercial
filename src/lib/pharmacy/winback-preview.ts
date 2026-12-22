import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyCalendarDay } from './business-day';
import { CHURN_SCORING_POLICY, churnScoreFraction } from './churn-score';
import { PharmacyInventoryError } from './inventory';
import { marketingBirthDateCutoff } from './marketing-service';
import { readTenantMedicineNames } from './medicine-names';
import { assertPromotableProducts, type PromotableProduct } from './product-class';
import { whatsappCatalogueMatcher } from './whatsapp/compliance-linter';
import {
  computeRfmSegments,
  namesDrugContent,
  planRfmWinBack,
  validateNonDrugOffer,
  type ReviewedNonDrugOffer,
  type RfmCustomerFacts,
  type RfmCustomerResult,
  type RfmSegment,
  type RfmWinBackConfig,
} from './rfm-winback';

/** G9d: the win-back preview lists this many customers per page; the database pages the list. */
export const WINBACK_PREVIEW_PAGE_SIZE = 50;

/**
 * DEFAULTS, not policy. Recency, frequency and monetary cut-offs come from the existing churn
 * scoring policy. The projection horizon changes only the displayed estimate.
 */
export const WINBACK_PREVIEW_DEFAULTS = {
  /** Default: contact customers whose churn score is at least 60 out of 100. */
  winBackChurnScore: 0.6,
  /** Default: project observed sales over three further months. */
  clvProjectionPeriods: 3,
  /** The churn window in 30-day periods; the observed sales cover this many. */
  observedPeriods: Math.round(CHURN_SCORING_POLICY.windowDays / 30),
} as const;

const DAY_MS = 86_400_000;

export const WINBACK_RFM_SEGMENTS: readonly RfmSegment[] = [
  'CHAMPION',
  'LOYAL',
  'PROMISING',
  'NEEDS_ATTENTION',
  'AT_RISK',
];

/**
 * Stands in for the reviewed template when the branch has none. Every customer's marketing
 * consent is forced false in that case, so this text can never reach a preview row.
 */
const NO_TEMPLATE_PLACEHOLDER: ReviewedNonDrugOffer = {
  body: 'Placeholder, never shown. Reply STOP to opt out.',
  approvedByUserId: 'no-template',
  approvedAt: new Date(0),
};

export type WinBackPreviewItem = {
  customerId: string;
  displayName: string;
  segment: RfmSegment;
  /** Calendar date (YYYY-MM-DD) of the last completed receipt in this branch, or null. */
  lastPurchaseDate: string | null;
  kind: 'REFILL_DUE_UTILITY' | 'NON_DRUG_MARKETING';
  text: string;
  includesOffer: boolean;
  churnScore: number;
  /** Completed-receipt tendered value in the churn window, integer paisa. */
  observedValueMinor: number | null;
  /** Observed spend plus the projection, or null when it cannot be represented exactly. */
  estimatedClvMinor: number | null;
  clvIsEstimate: true;
};

export type WinBackPreview = {
  branchId: string;
  projectionMonths: number;
  pageSize: number;
  page: number;
  pageCount: number;
  total: number;
  scoredCustomers: number;
  winBackChurnScorePercent: number;
  segmentCounts: Record<RfmSegment, number>;
  /** False when the branch has no approved, drug-free WhatsApp template: no offers are listed. */
  offerTemplateAvailable: boolean;
  kindCounts: { REFILL_DUE_UTILITY: number; NON_DRUG_MARKETING: number };
  items: WinBackPreviewItem[];
};

type ChurnRow = {
  customerId: string;
  score: number;
  daysSinceLastReceipt: number;
  receiptCount: number;
  monetaryMinor: bigint | number;
};

type ConsentRow = {
  patientId: string;
  purpose: 'REMINDERS' | 'MARKETING' | string;
  version: number;
  granted: boolean;
  revokedAt: Date | null;
  recordedAt: Date;
};

/**
 * The first reviewed WhatsApp template of the branch that passes the offer policy
 * (approved, STOP wording, no drug, salt, dose or medicine-category content).
 */
export function pickReviewedOffer(
  templates: readonly {
    body: string;
    approvedByUserId: string;
    approvedAt: Date | null;
    featuredMedicineIds?: readonly string[];
  }[],
  namesMedicine: (text: string) => boolean = () => false,
  featured: readonly PromotableProduct[] = []
): ReviewedNonDrugOffer | null {
  for (const template of templates) {
    const offer: ReviewedNonDrugOffer = {
      body: template.body,
      approvedByUserId: template.approvedByUserId,
      approvedAt: template.approvedAt,
    };
    try {
      validateNonDrugOffer(offer);
      if (namesMedicine(offer.body)) continue;
      assertPromotableProducts(template.featuredMedicineIds ?? [], featured);
      return offer;
    } catch {
      // An unreviewed or drug-naming template is never offered.
    }
  }
  return null;
}

/** The newest consent record per (patient, purpose); a record in the future does not count yet. */
function currentConsent(rows: readonly ConsentRow[], now: Date) {
  const newest = new Map<string, ConsentRow>();
  for (const row of rows) {
    if (row.recordedAt > now) continue;
    const key = `${row.patientId}:${row.purpose}`;
    const seen = newest.get(key);
    if (!seen || row.version > seen.version) newest.set(key, row);
  }
  return (patientId: string, purpose: 'REMINDERS' | 'MARKETING') => {
    const row = newest.get(`${patientId}:${purpose}`);
    return Boolean(row?.granted && !row.revokedAt);
  };
}

export type WinBackCustomerInput = {
  customerId: string;
  displayName: string;
  patientId: string;
  active: boolean;
  /** `false` = the customer opted out of messages (STOP); `null` = never asked. */
  whatsappOptIn: boolean | null;
  dateOfBirth?: Date | null;
  churn: ChurnRow;
  hasDrugPurchase: boolean;
  refillDue: boolean;
};

/**
 * Pure win-back selection. Consent is evaluated here from the consent records passed in, never
 * from a cached flag on the facts: the customer must be active, must not have opted out, and
 * must hold a current granted record for the purpose of the message they would get.
 */
export function buildWinBackList(
  customers: readonly WinBackCustomerInput[],
  consentRows: readonly ConsentRow[],
  offer: ReviewedNonDrugOffer | null,
  now: Date,
  timeZone?: string | null
) {
  const cutoff = marketingBirthDateCutoff(now, timeZone);
  const consent = currentConsent(consentRows, now);
  const facts: RfmCustomerFacts[] = customers.map((customer) => {
    // Opted out, inactive or never opted in: neither consent holds, so neither list has them.
    const reachable = customer.active && customer.whatsappOptIn === true;
    return {
      customerId: customer.customerId,
      daysSinceLastReceipt: customer.churn.daysSinceLastReceipt,
      receiptCount: customer.churn.receiptCount,
      completedSalesMinor: Number(customer.churn.monetaryMinor),
      observedPeriods: WINBACK_PREVIEW_DEFAULTS.observedPeriods,
      churnScore: churnScoreFraction(customer.churn.score),
      hasDrugPurchase: customer.hasDrugPurchase,
      refillDue: customer.refillDue,
      reminderWhatsAppConsent: reachable && consent(customer.patientId, 'REMINDERS'),
      // Without a reviewed template there is nothing to offer, whatever the consent says.
      marketingWhatsAppConsent:
        Boolean(offer) &&
        reachable &&
        (!customer.dateOfBirth || customer.dateOfBirth <= cutoff) &&
        consent(customer.patientId, 'MARKETING'),
    };
  });
  const actions = planRfmWinBack(facts, rfmConfig(), offer ?? NO_TEMPLATE_PLACEHOLDER);
  const byId = new Map(customers.map((customer) => [customer.customerId, customer]));
  return actions.filter((action) => {
    const customer = byId.get(action.customerId);
    if (!customer) return false;
    // Final guard, independent of the planner: no offer for a drug customer, no drug content.
    if (action.kind === 'NON_DRUG_MARKETING')
      return !customer.hasDrugPurchase && !namesDrugContent(action.text);
    return customer.hasDrugPurchase && !action.includesOffer;
  });
}

function rfmConfig(
  clvProjectionPeriods: number = WINBACK_PREVIEW_DEFAULTS.clvProjectionPeriods
): RfmWinBackConfig {
  return {
    recencyDays: CHURN_SCORING_POLICY.recencyDays as unknown as RfmWinBackConfig['recencyDays'],
    frequencyReceipts:
      CHURN_SCORING_POLICY.frequencyReceipts as unknown as RfmWinBackConfig['frequencyReceipts'],
    monetaryMinor:
      CHURN_SCORING_POLICY.monetaryMinor as unknown as RfmWinBackConfig['monetaryMinor'],
    winBackChurnScore: WINBACK_PREVIEW_DEFAULTS.winBackChurnScore,
    clvProjectionPeriods,
  };
}

type WinBackPreviewInput = {
  branchId: string;
  page: number;
  projectionMonths?: number;
  now?: Date;
  timeZone?: string | null;
};

/**
 * Read-only win-back preview for one branch. Reads only; creates no message row and calls no
 * provider. Consent, opt-out and drug history are read at call time.
 */
export async function readWinBackPreview(
  db: ScopedDb,
  organizationId: string,
  input: WinBackPreviewInput
): Promise<WinBackPreview> {
  // Refill subscriptions are branch-owned: their row security admits only the bound branch.
  // Bind the already-authorized branch for this read, then put back whatever was bound before.
  const [{ previous }] = await db.$queryRaw<{ previous: string | null }[]>`
    SELECT NULLIF(current_setting('app.current_branch_id', true), '') AS previous`;
  // A transaction already bound to another branch is refused, as the counter stock reads do.
  if (previous && previous !== input.branchId)
    throw new PharmacyInventoryError(
      'CROSS_BRANCH_REFERENCE',
      'The transaction is already bound to a different branch.'
    );
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${input.branchId}, true)`;
  try {
    return await readBoundWinBackPreview(db, organizationId, input);
  } finally {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${previous ?? ''}, true)`;
  }
}

/** The lowest whole churn score (0-100) that reaches the win-back threshold. */
function minimumWinBackScore(threshold: number) {
  for (let score = 0; score <= 100; score += 1)
    if (churnScoreFraction(score) >= threshold) return score;
  return 101;
}

/** Newest consent record (recorded by `now`) for the purpose is granted and not revoked. */
function consentSql(purpose: 'REMINDERS' | 'MARKETING', now: Date) {
  return Prisma.sql`COALESCE((
    SELECT pc.granted AND pc."revokedAt" IS NULL
    FROM pharmacy_patient_consents pc
    WHERE pc."organizationId" = cu."organizationId"
      AND pc."patientId" = cu."patientId"
      AND pc.channel = 'WHATSAPP'
      AND pc.purpose = ${purpose}::"PatientConsentPurpose"
      AND pc."recordedAt" <= ${now}
    ORDER BY pc.version DESC
    LIMIT 1
  ), false)`;
}

/**
 * Customers who would be contacted, as a SQL relation of (customerId, kind, score): above the
 * churn threshold, active, not opted out, with current consent for the message they would get.
 * Drug purchases anywhere in the organisation and active medicine refills in this branch
 * exclude offers. Ordered by score then id so pages are stable.
 */
function eligibleSql(
  organizationId: string,
  branchId: string,
  minimumScore: number,
  offerAvailable: boolean,
  birthDateCutoff: string,
  now: Date
) {
  const medicine = Prisma.sql`(m."productFamily" <> 'FRONT_SHOP' OR m.rx OR m.restricted OR m.controlled)`;
  const due = Prisma.sql`rs."nextDueAt" - rs."reminderLeadDays" * interval '1 day' <= ${now}`;
  return Prisma.sql`
    SELECT e."customerId", e.score, e.kind
    FROM (
      SELECT c."customerId", c.score,
        CASE
          WHEN d."hasDrug" OR COALESCE(r."blocksMarketing", false) THEN
            CASE WHEN (
              COALESCE(r."medicineDue", false)
              OR (d."hasDrug" AND COALESCE(r."refillDue", false))
            ) AND ${consentSql('REMINDERS', now)}
              THEN 'REFILL_DUE_UTILITY' END
          WHEN ${offerAvailable} AND (p."dateOfBirth" IS NULL OR p."dateOfBirth" <= ${birthDateCutoff}::date)
            AND ${consentSql('MARKETING', now)}
            THEN 'NON_DRUG_MARKETING'
        END AS kind
      FROM pharmacy_customer_churn_scores c
      JOIN pharmacy_customers cu
        ON cu."organizationId" = c."organizationId" AND cu.id = c."customerId"
      JOIN pharmacy_patients p
        ON p."organizationId" = cu."organizationId" AND p.id = cu."patientId"
      CROSS JOIN LATERAL (
        SELECT EXISTS (
          SELECT 1
          FROM pharmacy_sales s
          JOIN pharmacy_sale_lines l
            ON l."organizationId" = s."organizationId" AND l."saleId" = s.id
          JOIN pharmacy_medicines m
            ON m."organizationId" = l."organizationId" AND m.id = l."medicineId"
          WHERE s."organizationId" = c."organizationId"
            AND s."customerId" = c."customerId"
            AND ${medicine}
        ) AS "hasDrug"
      ) d
      LEFT JOIN (
        SELECT rs."customerId",
          BOOL_OR(m.id IS NULL OR ${medicine}) AS "blocksMarketing",
          BOOL_OR(m.id IS NOT NULL AND ${due}) AS "refillDue",
          BOOL_OR(m.id IS NOT NULL AND ${medicine} AND ${due}) AS "medicineDue"
        FROM pharmacy_refill_subscriptions rs
        LEFT JOIN pharmacy_medicines m
          ON m."organizationId" = rs."organizationId" AND m.id = rs."medicineId"
        WHERE rs."organizationId" = ${organizationId}
          AND rs."branchId" = ${branchId}
          AND rs.status = 'ACTIVE'
        GROUP BY rs."customerId"
      ) r ON r."customerId" = c."customerId"
      WHERE c."organizationId" = ${organizationId}
        AND c."branchId" = ${branchId}
        AND c.score >= ${minimumScore}
        AND cu.active
        AND cu."whatsappOptIn" IS TRUE
    ) e
    WHERE e.kind IS NOT NULL`;
}

async function readBoundWinBackPreview(
  db: ScopedDb,
  organizationId: string,
  input: WinBackPreviewInput
): Promise<WinBackPreview> {
  const now = input.now ?? new Date();
  const config = rfmConfig(input.projectionMonths);
  // Segment counts cover every scored customer, so this narrow scan (no joins, no consent, no
  // message text) stays in memory; the candidate work below is paged in the database.
  const churnRows: ChurnRow[] = await db.pharmacyCustomerChurnScore.findMany({
    where: { organizationId, branchId: input.branchId },
    select: {
      customerId: true,
      score: true,
      daysSinceLastReceipt: true,
      receiptCount: true,
      monetaryMinor: true,
    },
    orderBy: [{ score: 'desc' }, { customerId: 'asc' }],
  });

  const segments = computeRfmSegments(
    churnRows.map((row) => ({
      customerId: row.customerId,
      daysSinceLastReceipt: row.daysSinceLastReceipt,
      receiptCount: row.receiptCount,
      completedSalesMinor: Number(row.monetaryMinor),
      observedPeriods: WINBACK_PREVIEW_DEFAULTS.observedPeriods,
      churnScore: churnScoreFraction(row.score),
      hasDrugPurchase: false,
      refillDue: false,
      reminderWhatsAppConsent: false,
      marketingWhatsAppConsent: false,
    })),
    config
  );
  const segmentCounts = Object.fromEntries(
    WINBACK_RFM_SEGMENTS.map((segment) => [segment, 0])
  ) as Record<RfmSegment, number>;
  const resultById = new Map<string, RfmCustomerResult>();
  for (const result of segments) {
    segmentCounts[result.segment] += 1;
    resultById.set(result.customerId, result);
  }

  const templates = await db.pharmacyMarketingTemplate.findMany({
    where: {
      organizationId,
      branchId: input.branchId,
      channel: 'WHATSAPP',
      approvedAt: { lte: now },
    },
    select: { body: true, approvedByUserId: true, approvedAt: true, featuredMedicineIds: true },
    orderBy: [{ approvedAt: 'desc' }, { id: 'asc' }],
  });
  // The catalogue and featured products can change after owner approval.
  // Revalidate before counting recipients so paging and actual copy agree.
  const ids = [...new Set(templates.flatMap((template) => template.featuredMedicineIds ?? []))];
  const featured = ids.length
    ? await db.medicine.findMany({
        where: { organizationId, id: { in: ids } },
        select: { id: true, productFamily: true, rx: true, restricted: true, controlled: true },
      })
    : [];
  const offer = templates.length
    ? pickReviewedOffer(
        templates,
        whatsappCatalogueMatcher(await readTenantMedicineNames(db, organizationId)),
        featured
      )
    : null;
  const eligible = eligibleSql(
    organizationId,
    input.branchId,
    minimumWinBackScore(config.winBackChurnScore),
    Boolean(offer),
    marketingBirthDateCutoff(now, input.timeZone).toISOString().slice(0, 10),
    now
  );

  const kindRows = await db.$queryRaw<{ kind: string; count: bigint | number }[]>(Prisma.sql`
    SELECT x.kind, COUNT(*) AS count FROM (${eligible}) x GROUP BY x.kind`);
  const kindCounts = { REFILL_DUE_UTILITY: 0, NON_DRUG_MARKETING: 0 };
  for (const row of kindRows)
    if (row.kind in kindCounts) kindCounts[row.kind as keyof typeof kindCounts] = Number(row.count);
  const total = kindCounts.REFILL_DUE_UTILITY + kindCounts.NON_DRUG_MARKETING;
  const pageCount = Math.max(1, Math.ceil(total / WINBACK_PREVIEW_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(input.page)), pageCount);

  const pageRows = total
    ? await db.$queryRaw<{ customerId: string }[]>(Prisma.sql`
        SELECT x."customerId" FROM (${eligible}) x
        ORDER BY x.score DESC, x."customerId" ASC
        LIMIT ${WINBACK_PREVIEW_PAGE_SIZE} OFFSET ${(page - 1) * WINBACK_PREVIEW_PAGE_SIZE}`)
    : [];
  const pageIds = pageRows.map((row) => row.customerId);
  const churnById = new Map(churnRows.map((row) => [row.customerId, row]));

  // Only the listed page is read again, to build the exact message; the planner and its final
  // guard run on these rows, so the text never comes from the SQL above.
  const customerRows = pageIds.length
    ? await db.pharmacyCustomer.findMany({
        where: { organizationId, id: { in: pageIds } },
        select: {
          id: true,
          displayName: true,
          patientId: true,
          active: true,
          whatsappOptIn: true,
          patient: { select: { dateOfBirth: true } },
        },
      })
    : [];
  const consentRows: ConsentRow[] = customerRows.length
    ? await db.patientConsent.findMany({
        where: {
          organizationId,
          patientId: { in: customerRows.map((customer) => customer.patientId) },
          channel: 'WHATSAPP',
          purpose: { in: ['REMINDERS', 'MARKETING'] },
        },
        select: {
          patientId: true,
          purpose: true,
          version: true,
          granted: true,
          revokedAt: true,
          recordedAt: true,
        },
      })
    : [];
  const drugCustomers = new Set<string>();
  const refillBlocksMarketing = new Set<string>();
  const refillDue = new Set<string>();
  if (pageIds.length) {
    const drug = await db.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT DISTINCT s."customerId"
      FROM pharmacy_sales s
      JOIN pharmacy_sale_lines l
        ON l."organizationId" = s."organizationId" AND l."saleId" = s.id
      JOIN pharmacy_medicines m
        ON m."organizationId" = l."organizationId" AND m.id = l."medicineId"
      WHERE s."organizationId" = ${organizationId}
        AND s."customerId" = ANY(${pageIds}::text[])
        AND (m."productFamily" <> 'FRONT_SHOP' OR m.rx OR m.restricted OR m.controlled)
    `);
    for (const row of drug) drugCustomers.add(row.customerId);
    const subscriptions = await db.pharmacyRefillSubscription.findMany({
      where: {
        organizationId,
        branchId: input.branchId,
        customerId: { in: pageIds },
        status: 'ACTIVE',
      },
      select: { customerId: true, medicineId: true, nextDueAt: true, reminderLeadDays: true },
    });
    const medicineIds = [...new Set(subscriptions.map((row) => row.medicineId))];
    const products = medicineIds.length
      ? await db.medicine.findMany({
          where: { organizationId, id: { in: medicineIds } },
          select: { id: true, productFamily: true, rx: true, restricted: true, controlled: true },
        })
      : [];
    const byId = new Map(products.map((product) => [product.id, product]));
    for (const subscription of subscriptions) {
      const { customerId, medicineId, nextDueAt, reminderLeadDays } = subscription;
      const product = byId.get(medicineId);
      if (!product) {
        // Unknown items prevent offers but never supply evidence of a due refill.
        refillBlocksMarketing.add(customerId);
        continue;
      }
      const medicine =
        product.productFamily !== 'FRONT_SHOP' ||
        product.rx ||
        product.restricted ||
        product.controlled;
      if (medicine) refillBlocksMarketing.add(customerId);
      // With no drug purchase, the medicine subscription itself must be due.
      if (
        (drugCustomers.has(customerId) || medicine) &&
        nextDueAt.getTime() - reminderLeadDays * DAY_MS <= now.getTime()
      )
        refillDue.add(customerId);
    }
  }

  const customerById = new Map(customerRows.map((customer) => [customer.id, customer]));
  const inputs: WinBackCustomerInput[] = pageIds.flatMap((id) => {
    if (refillBlocksMarketing.has(id) && !refillDue.has(id)) return [];
    const customer = customerById.get(id);
    const churn = churnById.get(id);
    return customer && churn
      ? [
          {
            customerId: customer.id,
            displayName: customer.displayName,
            patientId: customer.patientId,
            active: customer.active,
            whatsappOptIn: customer.whatsappOptIn,
            dateOfBirth: customer.patient?.dateOfBirth,
            churn,
            // Route a due medicine subscriber through the planner's utility-only path.
            hasDrugPurchase: drugCustomers.has(id) || refillDue.has(id),
            refillDue: refillDue.has(customer.id),
          },
        ]
      : [];
  });
  const pageActions = buildWinBackList(inputs, consentRows, offer, now, input.timeZone);

  const lastPurchase = new Map<string, Date>();
  if (pageActions.length) {
    const rows = await db.$queryRaw<{ customerId: string; lastCompletedAt: Date }[]>(Prisma.sql`
      SELECT s."customerId", MAX(s."completedAt") AS "lastCompletedAt"
      FROM pharmacy_sales s
      WHERE s."organizationId" = ${organizationId}
        AND s."branchId" = ${input.branchId}
        AND s.status = 'COMPLETED'
        AND s."customerId" = ANY(${pageActions.map((action) => action.customerId)}::text[])
      GROUP BY s."customerId"
    `);
    for (const row of rows) lastPurchase.set(row.customerId, row.lastCompletedAt);
  }
  const inputById = new Map(inputs.map((entry) => [entry.customerId, entry]));
  const items: WinBackPreviewItem[] = pageActions.map((action) => {
    const entry = inputById.get(action.customerId)!;
    const result = resultById.get(action.customerId)!;
    const last = lastPurchase.get(action.customerId);
    return {
      customerId: action.customerId,
      displayName: entry.displayName,
      segment: result.segment,
      lastPurchaseDate: last ? pharmacyCalendarDay(input.timeZone, last) : null,
      kind: action.kind,
      text: action.text,
      includesOffer: action.includesOffer,
      churnScore: entry.churn.score,
      observedValueMinor: result.observedValueMinor,
      estimatedClvMinor: result.estimatedClvMinor,
      clvIsEstimate: result.clvIsEstimate,
    };
  });

  return {
    branchId: input.branchId,
    projectionMonths: config.clvProjectionPeriods,
    pageSize: WINBACK_PREVIEW_PAGE_SIZE,
    page,
    pageCount,
    total,
    scoredCustomers: churnRows.length,
    winBackChurnScorePercent: Math.round(config.winBackChurnScore * 100),
    segmentCounts,
    offerTemplateAvailable: Boolean(offer),
    kindCounts,
    items,
  };
}
