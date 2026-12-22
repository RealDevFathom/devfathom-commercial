import 'server-only';
import { createHmac } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { UniversityContext } from './office-types';

export const correctionReasons = {
  MISMATCH: [
    'Correct the details to match your document.',
    'اپنی معلومات دستاویز کے مطابق درست کریں۔',
  ],
  ILLEGIBLE: ['Upload a clearer copy of the document.', 'دستاویز کی صاف نقل اپ لوڈ کریں۔'],
  EXPIRED: ['Provide a current document.', 'ایک کارآمد دستاویز فراہم کریں۔'],
  INCOMPLETE: [
    'Upload all required pages in one document.',
    'تمام مطلوبہ صفحات ایک فائل میں اپ لوڈ کریں۔',
  ],
  DUPLICATE: [
    'Contact admissions to reconcile your existing record.',
    'اپنے سابقہ ریکارڈ کی تصدیق کے لیے دفتر داخلہ سے رابطہ کریں۔',
  ],
} as const;

export function correctionText(code: string | null, language: 'en' | 'ur') {
  if (!code || !Object.hasOwn(correctionReasons, code)) return '';
  return correctionReasons[code as keyof typeof correctionReasons][language === 'ur' ? 1 : 0];
}

export async function isDesignatedReviewer(ctx: UniversityContext) {
  const [row] = await ctx.db.$queryRaw<
    { active: boolean }[]
  >`SELECT active FROM university_identity_reviewers
    WHERE organization_id=${ctx.organizationId} AND user_id=${ctx.userId} AND active FOR SHARE`;
  return !!row?.active;
}

// One verified claim per institution. A Pakistan national identity normally keeps
// the same number across CRC, CNIC and NICOP. Passport numbers are issuer-specific.
export function identityKey(org: string, kind: string, nationality: string, number: string) {
  const secret = process.env.PLATFORM_ENCRYPTION_KEY?.trim();
  if (!secret) throw new Error('Configure encrypted identity storage first.');
  return createHmac('sha256', secret)
    .update(
      JSON.stringify([
        'university-identity-v1',
        org,
        kind === 'PASSPORT' ? 'passport-' + nationality.trim().toLowerCase() : 'pakistan',
        number,
      ])
    )
    .digest('hex');
}

export async function requireMatriculationEvidence(
  ctx: UniversityContext,
  person: string,
  intake: string
) {
  const { db, organizationId: org } = ctx;
  // Profile edits, document completion and decisions serialize on the same person.
  const [p] = await db.$queryRaw<
    { id: string }[]
  >`SELECT id FROM university_people WHERE organization_id=${org} AND id=${person}
    AND identity_ciphertext IS NOT NULL AND verified_identity_key IS NOT NULL FOR UPDATE`;
  if (!p)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Verify the current identity evidence before matriculation.',
    });
  const [state] = await db.$queryRaw<{ verified: boolean; missing: string[] }[]>`
  SELECT (SELECT kind='VERIFIED' FROM university_identity_reviews r
    WHERE r.organization_id=p.organization_id AND r.person_id=p.id AND r.revision=p.identity_revision
      AND r.kind IN ('VERIFIED','CORRECTION') ORDER BY r.occurred_at DESC,r.id DESC LIMIT 1) AS verified,
    ARRAY(SELECT required FROM unnest(i.required_documents) AS required WHERE NOT COALESCE((
      SELECT (SELECT decision='VERIFIED' FROM university_document_reviews v
        WHERE v.organization_id=d.organization_id AND v.document_id=d.id AND v.identity_revision=p.identity_revision
        ORDER BY reviewed_at DESC,id DESC LIMIT 1)
      FROM university_documents d WHERE d.organization_id=p.organization_id AND d.person_id=p.id
        AND d.complete AND d.label=required ORDER BY d.created_at DESC,d.id DESC LIMIT 1),false)) AS missing
  FROM university_people p JOIN university_intakes i ON i.organization_id=p.organization_id AND i.id=${intake}
  WHERE p.organization_id=${org} AND p.id=${person}`;
  if (!state?.verified)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Verify the current identity evidence before matriculation.',
    });
  if (state.missing.length)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'Verify the latest required documents before matriculation. Missing approval for ' +
        state.missing.join(', ') +
        '.',
    });
}

export async function sendCorrection(
  ctx: UniversityContext,
  person: string,
  source: string,
  feedback: string
) {
  const en = 'Admissions requested a correction. ' + correctionText(feedback, 'en');
  const ur = 'دفتر داخلہ نے اصلاح کا کہا ہے۔ ' + correctionText(feedback, 'ur');
  await ctx.db
    .$executeRaw`INSERT INTO university_learner_notices(organization_id,person_id,kind,source_key,message_en,message_ur)
    VALUES(${ctx.organizationId},${person},'CORRECTION',${source},${en},${ur}) ON CONFLICT DO NOTHING`;
}
