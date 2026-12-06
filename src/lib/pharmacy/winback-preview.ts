import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyCalendarDay } from './business-day';
import { CHURN_SCORING_POLICY } from './churn-score';
import {
  computeRfmSegments,
  namesDrugContent,
  planRfmWinBack,
  validateNonDrugOffer,
  type ReviewedNonDrugOffer,
  type RfmCustomerFacts,
  type RfmSegment,
  type RfmWinBackConfig,
} from './rfm-winback';

/** G9d: the win-back preview lists this many customers per page; the server slices the list. */
export const WINBACK_PREVIEW_PAGE_SIZE = 50;

/**
 * DEFAULTS, not policy. Recency, frequency and monetary cut-offs come from the existing churn
 * scoring policy; only the two values it does not carry are named here.
 */
export const WINBACK_PREVIEW_DEFAULTS = {
  /** Default: contact customers whose churn score is at least 60 out of 100. */
  winBackChurnScore: 0.6,
  /** Default: project observed sales over three further periods (shown to nobody, estimate only). */
  clvProjectionPeriods: 3,
  /** The churn window in 30-day periods; the observed sales cover this many. */
  observedPeriods: Math.round(CHURN_SCORING_POLICY.windowDays / 30),
} as const;

const DAY_MS = 86_400_000;
/** Ids per IN-list, so one huge branch never builds one huge statement. */
const ID_CHUNK = 1_000;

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
  observedValueMinor: number;
};

export type WinBackPreview = {
  branchId: string;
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

function chunks<T>(values: readonly T[], size = ID_CHUNK): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size)
    out.push(values.slice(index, index + size));
  return out;
}

/**
 * The first reviewed WhatsApp template of the branch that passes the offer policy
 * (approved, STOP wording, no drug, salt, dose or medicine-category content).
 */
export function pickReviewedOffer(
  templates: readonly { body: string; approvedByUserId: string; approvedAt: Date | null }[]
): ReviewedNonDrugOffer | null {
  for (const template of templates) {
    const offer: ReviewedNonDrugOffer = {
      body: template.body,
      approvedByUserId: template.approvedByUserId,
      approvedAt: template.approvedAt,
    };
    try {
      validateNonDrugOffer(offer);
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
  now: Date
) {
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
      churnScore: customer.churn.score / 100,
      hasDrugPurchase: customer.hasDrugPurchase,
      refillDue: customer.refillDue,
      reminderWhatsAppConsent: reachable && consent(customer.patientId, 'REMINDERS'),
      // Without a reviewed template there is nothing to offer, whatever the consent says.
      marketingWhatsAppConsent:
        Boolean(offer) && reachable && consent(customer.patientId, 'MARKETING'),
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

function rfmConfig(): RfmWinBackConfig {
  return {
    recencyDays: CHURN_SCORING_POLICY.recencyDays as unknown as RfmWinBackConfig['recencyDays'],
    frequencyReceipts:
      CHURN_SCORING_POLICY.frequencyReceipts as unknown as RfmWinBackConfig['frequencyReceipts'],
    monetaryMinor:
      CHURN_SCORING_POLICY.monetaryMinor as unknown as RfmWinBackConfig['monetaryMinor'],
    winBackChurnScore: WINBACK_PREVIEW_DEFAULTS.winBackChurnScore,
    clvProjectionPeriods: WINBACK_PREVIEW_DEFAULTS.clvProjectionPeriods,
  };
}

/**
 * Read-only win-back preview for one branch. Reads only; creates no message row and calls no
 * provider. Consent, opt-out and drug history are read at call time.
 */
export async function readWinBackPreview(
  db: ScopedDb,
  organizationId: string,
  input: { branchId: string; page: number; now?: Date; timeZone?: string | null }
): Promise<WinBackPreview> {
  // Refill subscriptions are branch-owned: their row security admits only the bound branch.
  // Bind the already-authorized branch for this read, then put back whatever was bound before.
  const [{ previous }] = await db.$queryRaw<{ previous: string | null }[]>`
    SELECT current_setting('app.current_branch_id', true) AS previous`;
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${input.branchId}, true)`;
  try {
    return await readBoundWinBackPreview(db, organizationId, input);
  } finally {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${previous ?? ''}, true)`;
  }
}

async function readBoundWinBackPreview(
  db: ScopedDb,
  organizationId: string,
  input: { branchId: string; page: number; now?: Date; timeZone?: string | null }
): Promise<WinBackPreview> {
  const now = input.now ?? new Date();
  const config = rfmConfig();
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
      churnScore: row.score / 100,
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
  const segmentOf = new Map<string, RfmSegment>();
  for (const result of segments) {
    segmentCounts[result.segment] += 1;
    segmentOf.set(result.customerId, result.segment);
  }

  const templates = await db.pharmacyMarketingTemplate.findMany({
    where: { organizationId, branchId: input.branchId, channel: 'WHATSAPP' },
    select: { body: true, approvedByUserId: true, approvedAt: true },
    orderBy: [{ approvedAt: 'desc' }, { id: 'asc' }],
  });
  const offer = pickReviewedOffer(templates);

  const candidates = churnRows.filter((row) => row.score / 100 >= config.winBackChurnScore);
  const candidateIds = candidates.map((row) => row.customerId);
  const customerRows: {
    id: string;
    displayName: string;
    patientId: string;
    active: boolean;
    whatsappOptIn: boolean | null;
  }[] = [];
  const consentRows: ConsentRow[] = [];
  const drugCustomers = new Set<string>();
  const refillDue = new Set<string>();
  for (const ids of chunks(candidateIds)) {
    const found = await db.pharmacyCustomer.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, displayName: true, patientId: true, active: true, whatsappOptIn: true },
    });
    customerRows.push(...found);
    consentRows.push(
      ...(await db.patientConsent.findMany({
        where: {
          organizationId,
          patientId: { in: found.map((customer) => customer.patientId) },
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
      }))
    );
    // Any line of any sale of the customer, in any branch, that is not a front-shop item.
    const drug = await db.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT DISTINCT s."customerId"
      FROM pharmacy_sales s
      JOIN pharmacy_sale_lines l
        ON l."organizationId" = s."organizationId" AND l."saleId" = s.id
      JOIN pharmacy_medicines m
        ON m."organizationId" = l."organizationId" AND m.id = l."medicineId"
      WHERE s."organizationId" = ${organizationId}
        AND s."customerId" = ANY(${ids}::text[])
        AND m."productFamily" <> 'FRONT_SHOP'
    `);
    for (const row of drug) drugCustomers.add(row.customerId);
    const subscriptions = await db.pharmacyRefillSubscription.findMany({
      where: {
        organizationId,
        branchId: input.branchId,
        customerId: { in: ids },
        status: 'ACTIVE',
      },
      select: { customerId: true, nextDueAt: true, reminderLeadDays: true },
    });
    for (const subscription of subscriptions)
      if (
        subscription.nextDueAt.getTime() - subscription.reminderLeadDays * DAY_MS <=
        now.getTime()
      )
        refillDue.add(subscription.customerId);
  }

  const customerById = new Map(customerRows.map((customer) => [customer.id, customer]));
  const inputs: WinBackCustomerInput[] = candidates.flatMap((churn) => {
    const customer = customerById.get(churn.customerId);
    return customer
      ? [
          {
            customerId: customer.id,
            displayName: customer.displayName,
            patientId: customer.patientId,
            active: customer.active,
            whatsappOptIn: customer.whatsappOptIn,
            churn,
            hasDrugPurchase: drugCustomers.has(customer.id),
            refillDue: refillDue.has(customer.id),
          },
        ]
      : [];
  });
  const actions = buildWinBackList(inputs, consentRows, offer, now);

  const total = actions.length;
  const pageCount = Math.max(1, Math.ceil(total / WINBACK_PREVIEW_PAGE_SIZE));
  const page = Math.min(Math.max(1, Math.floor(input.page)), pageCount);
  const pageActions = actions.slice(
    (page - 1) * WINBACK_PREVIEW_PAGE_SIZE,
    page * WINBACK_PREVIEW_PAGE_SIZE
  );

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
    const last = lastPurchase.get(action.customerId);
    return {
      customerId: action.customerId,
      displayName: entry.displayName,
      segment: segmentOf.get(action.customerId)!,
      lastPurchaseDate: last ? pharmacyCalendarDay(input.timeZone, last) : null,
      kind: action.kind,
      text: action.text,
      includesOffer: action.includesOffer,
      churnScore: entry.churn.score,
      observedValueMinor: Number(entry.churn.monetaryMinor),
    };
  });

  return {
    branchId: input.branchId,
    pageSize: WINBACK_PREVIEW_PAGE_SIZE,
    page,
    pageCount,
    total,
    scoredCustomers: churnRows.length,
    winBackChurnScorePercent: Math.round(config.winBackChurnScore * 100),
    segmentCounts,
    offerTemplateAvailable: Boolean(offer),
    kindCounts: {
      REFILL_DUE_UTILITY: actions.filter((action) => action.kind === 'REFILL_DUE_UTILITY').length,
      NON_DRUG_MARKETING: actions.filter((action) => action.kind === 'NON_DRUG_MARKETING').length,
    },
    items,
  };
}
