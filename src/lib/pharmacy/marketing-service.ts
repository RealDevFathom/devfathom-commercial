import 'server-only';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { workspaceTimezone } from '@/lib/timezone';
import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';
import { z } from 'zod';
import { detectReplyLocale, type AssistantReplyLocale } from '@/lib/ai/reply-locale';
import { lockCustomerConsent } from './consent-writer';
import { hasSensitiveClaim, hasUnfilledPlaceholder, hasUnsupportedOffer } from './customer-copy';
import { readTenantMedicineNames } from './medicine-names';
import {
  isQuietHour,
  MARKETING_SEND_POLICY_DEFAULTS,
  marketingPolicyCapReason,
  readMarketingSendPolicy,
  type MarketingSendPolicy,
} from './marketing-send-policy';
import { assertPromotableProducts, PharmacyProductClassError } from './product-class';
import {
  lintWhatsAppMessage,
  whatsAppLintMessage,
  type WhatsAppLintResult,
} from './whatsapp/compliance-linter';
import type { WhatsAppComplianceSubject } from './whatsapp/compliance-log';

const id = z.string().trim().min(1).max(128);
export const marketingScopeInput = z.object({ branchId: id }).strict();
export const marketingCampaignInput = marketingScopeInput.extend({ campaignId: id }).strict();
const rule = z
  .object({
    field: z.enum(['receiptCount', 'daysSinceLastReceipt', 'churnScore']),
    operator: z.enum(['eq', 'gte', 'lte']),
    value: z.number().int().min(0).max(100000),
  })
  .strict()
  .refine((r) => r.field !== 'churnScore' || r.value <= 100, {
    message: 'Churn score rules use a value from 0 to 100.',
    path: ['value'],
  });
const definition = z.object({ version: z.literal(1), all: z.array(rule).min(1).max(10) }).strict();
const quietHours = z
  .object({ startHour: z.number().int().min(0).max(23), endHour: z.number().int().min(0).max(23) })
  .strict();
const frequencyCap = z
  .object({ max: z.number().int().min(1).max(10), windowDays: z.number().int().min(1).max(90) })
  .strict();
export const marketingDraftInput = marketingScopeInput
  .extend({
    requestId: z.uuid().optional(),
    name: z.string().trim().min(1).max(100),
    templateId: id,
    definition,
    scheduledAt: z.date(),
    quietHours,
    frequencyCap,
    promotesRegulatedItem: z.literal(false),
  })
  .strict();
export const marketingTemplateInput = marketingScopeInput
  .extend({
    requestId: z.uuid().optional(),
    name: z.string().trim().min(1).max(100),
    body: z.string().trim().min(1).max(1000),
    reviewed: z.literal(true),
    // #718: catalogue items this template promotes. Only NON_DRUG_RETAIL items qualify.
    featuredMedicineIds: z.array(id).max(20).default([]),
  })
  .strict();
export type MarketingScope = {
  organizationId: string;
  branchId: string;
  actorId: string;
  timezone: string;
  supportSessionId?: string;
};

/**
 * Only a transport retry shares an ID. A new submission always records fresh evidence.
 * Scope the ID on the server. UUIDv8 keeps keyed insights compatible with the review APIs.
 * Call inside the authorized tenant transaction before looking up an immutable submission.
 */
export async function lockMarketingSubmission(
  db: ScopedDb,
  scope: MarketingScope,
  operation: 'template' | 'draft' | 'baskets' | 'growth',
  requestId?: string
) {
  if (!requestId) return;
  const bytes = createHash('sha256')
    .update(
      JSON.stringify([
        operation,
        scope.organizationId,
        scope.branchId,
        scope.actorId,
        scope.supportSessionId,
        requestId,
      ])
    )
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex', 0, 16);
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
  return id;
}

export function checkMarketingSubmission(saved: unknown, submitted: unknown) {
  if (!isDeepStrictEqual(saved, submitted)) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'This submission already has different details. Submit the changes separately.',
    });
  }
}

export class MarketingWorkflowError extends Error {}
/** A WhatsApp compliance block; the caller logs it from a transaction that commits. */
export class WhatsAppComplianceError extends MarketingWorkflowError {
  constructor(
    readonly result: WhatsAppLintResult,
    readonly subject: WhatsAppComplianceSubject,
    readonly subjectId: string | null
  ) {
    super(whatsAppLintMessage(result));
  }
}
const DAY = 86_400_000;

// A standalone final instruction keeps "Stop by today" or "Do not reply STOP"
// from satisfying consent requirements. Both Urdu forms are in use.
const OPT_OUT = {
  en: /(?:^|[.!?۔؟]\s*|\n\s*)reply\s+STOP(?:\s+at\s+any\s+time)?\s+to\s+opt[ -]out[.!]?$/iu,
  ur: /(?:^|[.!?۔؟]\s*|\n\s*)(?:STOP\s+لکھ\s+کر\s+جواب\s+دیں|بند\s+کرنے\s+کے\s+لیے\s+STOP\s+لکھیں)[۔.!]?$/iu,
};

export function validateMarketingBody(body: string, locale?: AssistantReplyLocale) {
  if (hasSensitiveClaim(body))
    throw new MarketingWorkflowError(
      'Use generic retail copy without clinical or medicine content.'
    );
  if (hasUnfilledPlaceholder(body))
    throw new MarketingWorkflowError('Remove unfilled placeholders from the template.');
  const copy = body.trim();
  const language = OPT_OUT.ur.test(copy) ? 'ur' : 'en';
  const instruction = OPT_OUT[language].exec(copy);
  const message = copy.slice(0, instruction?.index).trim();
  if (
    !instruction ||
    !/\p{L}/u.test(message) ||
    detectReplyLocale(message) !== language ||
    (locale && locale !== language)
  )
    throw new MarketingWorkflowError(
      'End the message with STOP opt-out instructions in its language.'
    );
}

/** Generic campaigns have no verified offer. Vouchers validate amounts separately. */
export function validateMarketingTemplate(body: string, locale?: AssistantReplyLocale) {
  validateMarketingBody(body, locale);
  if (hasUnsupportedOffer(body))
    throw new MarketingWorkflowError('Remove unsupported offers or discounts from the template.');
}

/** DEV-29: lint a marketing body against this tenant's catalogue names and the static list. */
export async function lintMarketingBody(
  db: ScopedDb,
  body: string,
  subject: WhatsAppComplianceSubject,
  subjectId: string | null
) {
  const result = lintWhatsAppMessage({
    purpose: 'MARKETING',
    template: body,
    catalogNames: await readTenantMedicineNames(db),
  });
  if (result.outcome === 'BLOCK') throw new WhatsAppComplianceError(result, subject, subjectId);
  if (result.reasons.some((reason) => reason.code === 'HEALTH_CLAIM'))
    throw new MarketingWorkflowError('Remove health claims from the message.');
  return result;
}
const whereScope = (scope: MarketingScope) => ({
  organizationId: scope.organizationId,
  branchId: scope.branchId,
});

/**
 * #718 server-side product guard, layered on `validateMarketingBody`: every featured item must be a
 * same-tenant NON_DRUG_RETAIL item without Rx, restricted or controlled flags. Re-run whenever a
 * template is used, so an item reclassified as a medicine after approval refuses the campaign too.
 */
export async function assertPromotableTemplateItems(
  db: ScopedDb,
  scope: MarketingScope,
  featuredMedicineIds: readonly string[]
) {
  const ids = [...new Set(featuredMedicineIds)];
  if (ids.length === 0) return;
  const products = await db.medicine.findMany({
    where: { organizationId: scope.organizationId, id: { in: ids } },
    select: { id: true, productFamily: true, rx: true, restricted: true, controlled: true },
  });
  try {
    assertPromotableProducts(ids, products);
  } catch (error) {
    if (error instanceof PharmacyProductClassError)
      throw new MarketingWorkflowError(
        error.reason === 'PROMOTED_ITEM_NOT_FOUND'
          ? 'A featured item is not in this catalog.'
          : 'Medicines cannot be promoted. Feature only non-drug retail items.'
      );
    throw error;
  }
}

/** Human-reviewed templates are immutable; AI assistance never calls this writer. */
export async function approveMarketingTemplate(
  db: ScopedDb,
  scope: MarketingScope,
  input: z.input<typeof marketingTemplateInput>,
  now = new Date()
) {
  const parsed = marketingTemplateInput.parse(input);
  const featuredMedicineIds = [...new Set(parsed.featuredMedicineIds)];
  await assertPromotableTemplateItems(db, scope, featuredMedicineIds);
  const compliance = await lintMarketingBody(db, parsed.body, 'MARKETING_TEMPLATE', null);
  validateMarketingTemplate(parsed.body);
  const id = await lockMarketingSubmission(db, scope, 'template', parsed.requestId);
  if (id) {
    const prior = await db.pharmacyMarketingTemplate.findFirst({
      where: { ...whereScope(scope), id, approvedByUserId: scope.actorId, channel: 'WHATSAPP' },
    });
    if (prior) {
      checkMarketingSubmission(
        [prior.name, prior.body, prior.featuredMedicineIds],
        [parsed.name, parsed.body, featuredMedicineIds]
      );
      return { ...prior, compliance };
    }
  }
  const template = await db.pharmacyMarketingTemplate.create({
    data: {
      ...(id && { id }),
      ...whereScope(scope),
      name: parsed.name,
      body: parsed.body,
      featuredMedicineIds,
      channel: 'WHATSAPP',
      approvedByUserId: scope.actorId,
      approvedAt: now,
    },
  });
  return { ...template, compliance };
}

async function templateFor(db: ScopedDb, scope: MarketingScope, templateId: string) {
  const template = await db.pharmacyMarketingTemplate.findFirst({
    where: { ...whereScope(scope), id: templateId, channel: 'WHATSAPP' },
  });
  if (!template || !template.approvedByUserId || !template.approvedAt)
    throw new MarketingWorkflowError('Select a reviewed template in this branch.');
  validateMarketingTemplate(template.body);
  await assertPromotableTemplateItems(db, scope, template.featuredMedicineIds);
  return template;
}

/** Caller must supply one tenant transaction for every workflow mutation. */
export async function createMarketingDraft(
  db: ScopedDb,
  scope: MarketingScope,
  input: z.infer<typeof marketingDraftInput>
) {
  marketingDraftInput.parse(input);
  await templateFor(db, scope, input.templateId);
  const id = await lockMarketingSubmission(db, scope, 'draft', input.requestId);
  if (id) {
    const prior = await db.pharmacyCampaign.findFirst({ where: { ...whereScope(scope), id } });
    if (prior) {
      const segment = await db.pharmacyMarketingSegment.findFirst({
        where: { ...whereScope(scope), id: prior.segmentId, createdByUserId: scope.actorId },
        select: { definition: true },
      });
      checkMarketingSubmission(
        [
          prior.name,
          prior.templateId,
          prior.scheduledAt.getTime(),
          prior.quietHours,
          prior.frequencyCap,
          segment?.definition,
        ],
        [
          input.name,
          input.templateId,
          input.scheduledAt.getTime(),
          input.quietHours,
          input.frequencyCap,
          input.definition,
        ]
      );
      return prior;
    }
  }
  const segment = await db.pharmacyMarketingSegment.create({
    data: {
      ...whereScope(scope),
      name: `${input.name}-${crypto.randomUUID()}`,
      definition: input.definition,
      createdByUserId: scope.actorId,
    },
  });
  return db.pharmacyCampaign.create({
    data: {
      ...(id && { id }),
      ...whereScope(scope),
      name: input.name,
      segmentId: segment.id,
      templateId: input.templateId,
      scheduledAt: input.scheduledAt,
      quietHours: input.quietHours,
      frequencyCap: input.frequencyCap,
      promotesRegulatedItem: false,
      status: 'DRAFT',
    },
  });
}

export async function reviewMarketingCampaign(
  db: ScopedDb,
  scope: MarketingScope,
  campaignId: string
) {
  const campaign = await db.pharmacyCampaign.findFirst({
    where: { ...whereScope(scope), id: campaignId },
  });
  if (!campaign) throw new MarketingWorkflowError('Campaign not found in this branch.');
  const template = await templateFor(db, scope, campaign.templateId);
  const segment = await db.pharmacyMarketingSegment.findFirst({
    where: { ...whereScope(scope), id: campaign.segmentId },
  });
  if (!segment) throw new MarketingWorkflowError('Campaign segment is unavailable.');
  const rules = definition.parse(segment.definition);
  return {
    campaign,
    template,
    rules,
    quietHours: quietHours.parse(campaign.quietHours),
    frequencyCap: frequencyCap.parse(campaign.frequencyCap),
  };
}

export async function approveMarketingCampaign(
  db: ScopedDb,
  scope: MarketingScope,
  campaignId: string,
  now = new Date()
) {
  const { campaign } = await reviewMarketingCampaign(db, scope, campaignId);
  if (campaign.promotesRegulatedItem)
    throw new MarketingWorkflowError('Regulated outreach is unavailable.');
  quietHours.parse(campaign.quietHours);
  frequencyCap.parse(campaign.frequencyCap);
  const result = await db.pharmacyCampaign.updateMany({
    where: { ...whereScope(scope), id: campaignId, status: 'DRAFT' },
    data: { status: 'APPROVED', ownerApprovedByUserId: scope.actorId, ownerApprovedAt: now },
  });
  if (result.count !== 1) throw new MarketingWorkflowError('Only a draft can be approved.');
  return { status: 'APPROVED' as const };
}

export function requireMarketingNotPaused(policy: Pick<MarketingSendPolicy, 'pausedAt'>) {
  if (policy.pausedAt)
    throw new MarketingWorkflowError(
      'Marketing sending is paused after a WhatsApp quality or block-rate warning. An owner must resume it.'
    );
}

/** Campaign quiet hours AND the organization policy's quiet hours both apply. */
export function requireCaptureWindow(
  campaign: Awaited<ReturnType<typeof reviewMarketingCampaign>>['campaign'],
  scope: MarketingScope,
  now: Date,
  policy: Pick<
    MarketingSendPolicy,
    'quietStartHour' | 'quietEndHour'
  > = MARKETING_SEND_POLICY_DEFAULTS
) {
  if (
    !['APPROVED', 'CAPTURED'].includes(campaign.status) ||
    !campaign.ownerApprovedByUserId ||
    !campaign.ownerApprovedAt
  )
    throw new MarketingWorkflowError('Owner approval is required before capture.');
  if (campaign.promotesRegulatedItem)
    throw new MarketingWorkflowError('Regulated outreach is unavailable.');
  if (campaign.scheduledAt > now) throw new MarketingWorkflowError('The campaign is not due yet.');
  const hours = quietHours.parse(campaign.quietHours);
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: workspaceTimezone(scope.timezone),
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  );
  if (
    isQuietHour(hour, hours.startHour, hours.endHour) ||
    isQuietHour(hour, policy.quietStartHour, policy.quietEndHour)
  )
    throw new MarketingWorkflowError('The campaign is inside workspace quiet hours.');
}

// A date-only cutoff shared by the campaign gate and paged win-back preview.
// On leap day the equivalent day 18 years earlier is the last day of February.
export function marketingBirthDateCutoff(now: Date, timezone?: string | null) {
  const [year, month, day] = pharmacyCalendarDay(timezone, now).split('-').map(Number);
  const cutoff = new Date(Date.UTC(year - 18, month - 1, day));
  if (cutoff.getUTCMonth() !== month - 1) cutoff.setUTCDate(0);
  return cutoff;
}

export async function marketingConsent(
  db: ScopedDb,
  scope: MarketingScope,
  customerId: string,
  now: Date
) {
  const customer = await db.pharmacyCustomer.findFirst({
    where: { organizationId: scope.organizationId, id: customerId },
    select: {
      id: true,
      active: true,
      patientId: true,
      whatsappOptIn: true,
      patient: { select: { dateOfBirth: true } },
    },
  });
  if (!customer?.active) return 'INACTIVE';
  const birth = customer.patient.dateOfBirth;
  if (birth && birth > marketingBirthDateCutoff(now, scope.timezone)) return 'UNDER_18';
  if (customer.whatsappOptIn === false) return 'OPTED_OUT';
  if (customer.whatsappOptIn !== true) return 'NO_CONSENT';
  const consent = await db.patientConsent.findFirst({
    where: {
      organizationId: scope.organizationId,
      patientId: customer.patientId,
      purpose: 'MARKETING',
      channel: 'WHATSAPP',
    },
    orderBy: [{ version: 'desc' }, { id: 'asc' }],
    select: { granted: true, revokedAt: true, recordedAt: true },
  });
  if (!consent || consent.recordedAt > now) return 'NO_CONSENT';
  return consent.granted && !consent.revokedAt ? null : 'OPTED_OUT';
}

async function evaluateCampaign(
  db: ScopedDb,
  scope: MarketingScope,
  campaignId: string,
  now: Date,
  persist: boolean
) {
  if (persist)
    await db.$queryRaw(
      Prisma.sql`SELECT id FROM pharmacy_campaigns WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId} AND id = ${campaignId} FOR UPDATE`
    );
  const { campaign, template, rules } = await reviewMarketingCampaign(db, scope, campaignId);
  if (persist && campaign.status === 'CAPTURED')
    return {
      prepared: await db.pharmacyCampaignCapture.count({
        where: { ...whereScope(scope), campaignId },
      }),
      exclusions: {} as Record<string, number>,
      replay: true,
      body: template.body,
    };
  const policy = await readMarketingSendPolicy(db, scope.organizationId);
  requireMarketingNotPaused(policy);
  requireCaptureWindow(campaign, scope, now, policy);
  // Send-time re-check: the catalogue may have gained names since the template was approved.
  await lintMarketingBody(db, template.body, 'MARKETING_CAMPAIGN', campaignId);
  const cap = frequencyCap.parse(campaign.frequencyCap);
  // Only commercial receipt counts and recency. Never select names, phone,
  // medicine, line details, prescriptions, or clinical segmentation fields.
  const sales = await db.pharmacySale.groupBy({
    by: ['customerId'],
    where: {
      ...whereScope(scope),
      customerId: { not: null },
      status: 'COMPLETED',
      completedAt: { lte: now },
      returns: { none: {} },
    },
    _count: { _all: true },
    _max: { completedAt: true },
    orderBy: { customerId: 'asc' },
    take: 501,
  });
  if (sales.length > 500)
    throw new MarketingWorkflowError(
      'Audience exceeds the 500-customer sandbox limit. Narrow the branch audience before capture.'
    );
  // Nightly churn scores (DEV-83). A customer without a stored score never
  // matches a churn rule, so a missing nightly run narrows, never widens.
  const churnScores = new Map<string, number>();
  if (rules.all.some((r) => r.field === 'churnScore')) {
    const customerIds = sales.flatMap((sale) => (sale.customerId ? [sale.customerId] : []));
    if (customerIds.length)
      for (const row of await db.pharmacyCustomerChurnScore.findMany({
        where: { ...whereScope(scope), customerId: { in: customerIds } },
        select: { customerId: true, score: true },
      }))
        churnScores.set(row.customerId, row.score);
  }
  let prepared = 0;
  const exclusions: Record<string, number> = {};
  for (const sale of sales) {
    if (!sale.customerId || !sale._max.completedAt) continue;
    const values: Record<'receiptCount' | 'daysSinceLastReceipt' | 'churnScore', number | null> = {
      receiptCount: sale._count._all,
      daysSinceLastReceipt: Math.floor((now.getTime() - sale._max.completedAt.getTime()) / DAY),
      churnScore: churnScores.get(sale.customerId) ?? null,
    };
    if (
      !rules.all.every((r) => {
        const value = values[r.field];
        if (value === null) return false;
        return r.operator === 'eq'
          ? value === r.value
          : r.operator === 'gte'
            ? value >= r.value
            : value <= r.value;
      })
    )
      continue;
    // A shared row lock serializes captures across campaigns AND branches.
    // STOP updates this same row. Stable customer order avoids cap deadlocks.
    if (persist) await lockCustomerConsent(db, scope.organizationId, sale.customerId);
    let reason = await marketingConsent(db, scope, sale.customerId, now);
    if (!reason) {
      const prior = await db.pharmacyCampaignCapture.count({
        where: {
          organizationId: scope.organizationId,
          customerId: sale.customerId,
          channel: 'WHATSAPP',
          capturedAt: { gte: new Date(now.getTime() - cap.windowDays * DAY) },
        },
      });
      if (prior >= cap.max) reason = 'FREQUENCY_CAP';
    }
    // Organization-wide weekly and monthly caps apply on top of the campaign cap.
    if (!reason)
      reason = await marketingPolicyCapReason(
        db,
        scope.organizationId,
        sale.customerId,
        policy,
        now
      );
    if (reason) {
      exclusions[reason] = (exclusions[reason] ?? 0) + 1;
      if (persist)
        await db.pharmacyCampaignExclusion.create({
          data: {
            ...whereScope(scope),
            campaignId,
            customerId: sale.customerId,
            reason,
            evidence: { version: 1, evaluatedAt: now.toISOString() },
            evaluatedAt: now,
          },
        });
    } else {
      if (persist)
        await db.pharmacyCampaignCapture.create({
          data: {
            ...whereScope(scope),
            campaignId,
            customerId: sale.customerId,
            channel: 'WHATSAPP',
            idempotencyKey: `marketing:${campaignId}:${sale.customerId}:v1`,
            capturedAt: now,
          },
        });
      prepared++;
    }
  }
  if (persist)
    await db.pharmacyCampaign.update({ where: { id: campaignId }, data: { status: 'CAPTURED' } });
  return { prepared, exclusions, replay: false, body: template.body };
}

export const previewMarketingCampaign = (
  db: ScopedDb,
  scope: MarketingScope,
  campaignId: string,
  now = new Date()
) => evaluateCampaign(db, scope, campaignId, now, false);
export const captureMarketingCampaign = (
  db: ScopedDb,
  scope: MarketingScope,
  campaignId: string,
  now = new Date()
) => evaluateCampaign(db, scope, campaignId, now, true);

export async function marketingHistory(db: ScopedDb, scope: MarketingScope) {
  const [campaigns, templates] = await Promise.all([
    db.pharmacyCampaign.findMany({
      where: whereScope(scope),
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 50,
    }),
    db.pharmacyMarketingTemplate.findMany({
      where: { ...whereScope(scope), channel: 'WHATSAPP' },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 50,
    }),
  ]);
  return { campaigns, templates, timezone: scope.timezone, mode: 'SANDBOX' as const };
}
