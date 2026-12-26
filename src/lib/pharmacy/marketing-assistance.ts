import 'server-only';

import { z } from 'zod';
import { routeAI } from '@/lib/ai/router';
import { createTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { hasUnfilledPlaceholder } from './customer-copy';
import { lintMarketingBody, validateMarketingTemplate } from './marketing-service';

// Only fixed generic choices cross the provider boundary. No free-text prompt,
// campaign content, customer identity, audience, or database rows are accepted.
export const marketingAssistanceInput = z
  .object({
    occasion: z.enum(['WELCOME', 'STORE_UPDATE', 'RETAIL_OFFER']),
    tone: z.enum(['FRIENDLY', 'FORMAL']),
  })
  .strict();

type MarketingAssistanceContext = {
  organizationId: string;
  branchId: string;
  /** Tenant-scoped database for the medicine-name check; defaults to the organization's. */
  db?: ScopedDb;
  /** The workspace's stored language preference; English when absent. */
  locale?: 'en' | 'ur';
};

const SENTENCE_END =
  /[.!?\u06D4\u061F\u2026][\s"'\u201D\u2019)\]\p{Extended_Pictographic}\uFE0F]*$/u;
const META_INSTRUCTION =
  /human approval|approval (is )?required|requires? (human |owner )?approval|before sending|for approval|as an ai\b|\bnote:/i;

/**
 * A provider draft is usable only if it ran to completion (not cut off by the
 * token cap) and is customer-ready text: no unfilled placeholder such as
 * "[Store Name]" and no approval or meta instruction inside the message body.
 */
export function isUsableAiDraft(text: string, finishReason?: string | null) {
  const body = text.trim();
  if (finishReason && finishReason !== 'stop') return false;
  if (!SENTENCE_END.test(body)) return false;
  return !hasUnfilledPlaceholder(body) && !META_INSTRUCTION.test(body);
}

export async function draftMarketingCopy(
  input: z.infer<typeof marketingAssistanceInput>,
  context: MarketingAssistanceContext
) {
  const choice = marketingAssistanceInput.parse(input);
  const locale = context.locale === 'ur' ? 'ur' : 'en';
  try {
    const result = await routeAI({
      organizationId: context.organizationId,
      branchId: context.branchId,
      feature: 'pharmacy.marketing-assistance',
      system:
        'Write one short generic retail WhatsApp draft. No medicines, clinical claims, health information, personal data, invented offers or discounts. Use at most four short sentences, each finished. Never write placeholders, bracketed text, notes or instructions to the reader. Return the message text only.' +
        (locale === 'ur'
          ? ' Write the whole draft in Urdu script (Nastaliq, right-to-left); end with STOP لکھ کر جواب دیں۔'
          : ' Write the draft in English. End with Reply STOP to opt out.'),
      prompt: `Occasion: ${choice.occasion}. Tone: ${choice.tone}.`,
      maxOutputTokens: 600,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(15_000),
    });
    const body = z.string().trim().min(1).max(1000).parse(result.text);
    if (!isUsableAiDraft(body, result.finishReason))
      throw new Error('Draft is incomplete or unfinished.');
    validateMarketingTemplate(body, locale);
    // Apply the same static and tenant catalogue checks before offering the draft
    // and again when the owner approves the final wording.
    await lintMarketingBody(
      context.db ?? createTenantDb(context.organizationId),
      body,
      'MARKETING_TEMPLATE',
      null
    );
    return { available: true as const, body, approved: false as const };
  } catch {
    // Never expose provider errors, credentials, or fabricated fallback output.
    return { available: false as const, body: null, approved: false as const };
  }
}
