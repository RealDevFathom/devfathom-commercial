import 'server-only';

import { z } from 'zod';
import { matchesReplyLocale, type AssistantReplyLocale } from '@/lib/ai/reply-locale';
import { routeAI } from '@/lib/ai/router';
import { createTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  greetReviewer,
  isSafeReviewReply,
  reviewReplyInput,
  reviewSentiment,
  templateReviewReply,
} from './business-profile-health';
import { isUsableAiDraft } from './marketing-assistance';
import { containsMedicineName, readTenantMedicineNames } from './medicine-names';

type ReviewReplyContext = {
  organizationId: string;
  branchId: string;
  /** Whether tenant AI settings allow a provider call. */
  aiEnabled: boolean;
  locale?: AssistantReplyLocale;
  db?: ScopedDb;
};

/**
 * Drafts a Google review reply for the owner to copy and post manually. There
 * is no posting path: the result is always unapproved and unposted. Only the
 * rating band and tone cross the provider boundary; review text, reviewer
 * identity and database rows never do.
 */
export async function draftReviewReply(
  input: z.infer<typeof reviewReplyInput>,
  context: ReviewReplyContext
) {
  const choice = reviewReplyInput.parse(input);
  // Public replies have an English-only clinical vocabulary filter. For Urdu, keep
  // to fixed, anonymous copy until free-text replies can be screened as strictly.
  if (context.locale === 'ur') {
    const friendly = choice.tone === 'FRIENDLY';
    const body =
      reviewSentiment(choice.rating) === 'POSITIVE'
        ? friendly
          ? 'آپ کی حوصلہ افزائی کا بہت شکریہ۔'
          : 'اپنی رائے دینے کے لیے وقت نکالنے کا شکریہ۔ ہم آپ کی حوصلہ افزائی کی قدر کرتے ہیں۔'
        : friendly
          ? 'آپ کی رائے کا شکریہ۔ ہمیں افسوس ہے۔ براہ کرم برانچ کے مینیجر سے رابطہ کریں۔'
          : 'آپ کی رائے کا شکریہ۔ ہم معذرت خواہ ہیں۔ مزید بات چیت کے لیے براہ کرم برانچ کے مینیجر سے رابطہ کریں۔';
    return { body, source: 'TEMPLATE' as const, approved: false as const, posted: false as const };
  }
  const names = await readTenantMedicineNames(context.db ?? createTenantDb(context.organizationId));
  const safe = (body: string) => isSafeReviewReply(body) && !containsMedicineName(body, names);
  const firstName =
    choice.reviewerFirstName && safe(choice.reviewerFirstName)
      ? choice.reviewerFirstName
      : undefined;
  const finish = (body: string, source: 'AI' | 'TEMPLATE') => ({
    body: greetReviewer(body, choice.tone, firstName),
    source,
    approved: false as const,
    posted: false as const,
  });
  if (context.aiEnabled) {
    try {
      const result = await routeAI({
        organizationId: context.organizationId,
        branchId: context.branchId,
        feature: 'pharmacy.review-reply',
        system:
          'Write one short English public reply from a retail pharmacy to a Google review. No greeting or name. Never confirm the reviewer is a customer or patient, never mention medicines, prescriptions, health, symptoms or treatment, never promise refunds or discounts. For mixed or negative reviews apologise briefly and invite them to contact the branch manager. Use at most three short sentences, each finished. Never write placeholders, bracketed text, notes or instructions. Return text only.',
        prompt: `Review sentiment: ${reviewSentiment(choice.rating)}. Tone: ${choice.tone}.`,
        maxOutputTokens: 600,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(15_000),
      });
      const body = z.string().trim().min(1).max(600).parse(result.text);
      if (
        isUsableAiDraft(body, result.finishReason) &&
        matchesReplyLocale(body, 'en') &&
        !/\p{Script=Arabic}/u.test(body) &&
        safe(body)
      )
        return finish(body, 'AI');
    } catch {
      // Provider errors are never exposed; the reviewed template below is used.
    }
  }
  return finish(templateReviewReply(choice), 'TEMPLATE');
}
