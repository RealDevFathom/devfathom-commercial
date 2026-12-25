'use server';
import { z } from 'zod';
import {
  canAccessOffice,
  withUniversityStaff,
  UniversityAccessError,
} from '@/lib/university/access';
import { identityKey, isDesignatedReviewer, sendCorrection } from '@/lib/university/evidence';
import { admissionsOffice } from '@/lib/university/academics';
import { decryptSecret } from '@/lib/secret-crypto';
export type EvidenceState = {
  message: string;
  updatedDocument?: { id: string; decision: string };
  review?: {
    id: string;
    kind: string;
    number: string;
    fullName: string;
    duplicate?: string;
    documents: { id: string; label: string; filename: string; decision: string | null }[];
  };
};
const required = z.string().trim().min(1).max(500);
export async function reviewIdentity(
  personId: string,
  _prev: EvidenceState,
  data: FormData
): Promise<EvidenceState> {
  try {
    return await withUniversityStaff(async (ctx) => {
      if (!canAccessOffice(ctx, admissionsOffice) || !(await isDesignatedReviewer(ctx)))
        throw new UniversityAccessError();
      const { db, organizationId: org, userId: actor } = ctx,
        reason = required.parse(data.get('reason')),
        action = data.get('action');
      const [person] = await db.$queryRaw<
        {
          id: string;
          identity_ciphertext: string | null;
          identity_revision: number;
          identity_kind: string;
          full_name: string;
          nationality: string;
          staff_user_id: string | null;
        }[]
      >`SELECT id,identity_ciphertext,identity_revision,identity_kind,full_name,nationality,staff_user_id FROM university_people WHERE organization_id=${org} AND id=${personId} FOR UPDATE`;
      if (!person?.identity_ciphertext)
        return { message: 'This applicant has no identity evidence available.' };
      const rev = person.identity_revision;
      if (person.staff_user_id === actor) throw new UniversityAccessError();
      const fingerprint = () =>
        identityKey(
          org,
          person.identity_kind,
          person.nationality,
          decryptSecret(person.identity_ciphertext!)
        );
      async function match() {
        const [duplicate] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM university_people
          WHERE organization_id=${org} AND verified_identity_key=${fingerprint()} AND id<>${personId}`;
        return duplicate?.id;
      }
      if (action === 'open') {
        const [audit] = await db.$queryRaw<
          { id: string }[]
        >`INSERT INTO university_identity_reviews(organization_id,person_id,actor_id,revision,kind,reason) VALUES(${org},${personId},${actor},${rev},'OPENED',${reason}) RETURNING id`;
        const documents = await db.$queryRaw<NonNullable<EvidenceState['review']>['documents']>`
          SELECT DISTINCT ON (d.label) d.id,d.label,d.filename,(SELECT decision FROM university_document_reviews v
            WHERE v.organization_id=d.organization_id AND v.document_id=d.id AND v.identity_revision=${rev}
            ORDER BY reviewed_at DESC,id DESC LIMIT 1) AS decision
          FROM university_documents d WHERE d.organization_id=${org} AND d.person_id=${personId} AND d.complete
          ORDER BY d.label,d.created_at DESC,d.id DESC`;
        return {
          message: 'Access recorded. Check the identification against the submitted evidence.',
          review: {
            id: audit.id,
            documents,
            duplicate: await match(),
            kind: person.identity_kind,
            number: decryptSecret(person.identity_ciphertext),
            fullName: person.full_name,
          },
        };
      }
      if (
        action === 'verify' ||
        action === 'correct' ||
        action === 'verify-document' ||
        action === 'correct-document'
      ) {
        const reviewId = z.string().uuid().parse(data.get('reviewId'));
        const [inspection] = await db.$queryRaw<
          { id: string }[]
        >`SELECT id FROM university_identity_reviews r
          WHERE r.organization_id=${org} AND r.person_id=${personId} AND r.actor_id=${actor} AND r.kind='OPENED'
          AND r.id=${reviewId} AND r.revision=${rev} AND r.occurred_at>now()-interval '30 minutes'
          AND NOT EXISTS(SELECT FROM university_identity_reviews v WHERE v.organization_id=r.organization_id
            AND v.person_id=r.person_id AND v.kind IN ('VERIFIED','CORRECTION') AND v.occurred_at>=r.occurred_at)`;
        if (!inspection)
          return { message: 'Review the current evidence before recording a decision.' };
        const verifying = action.startsWith('verify');
        const kind = verifying ? 'VERIFIED' : 'CORRECTION';
        const feedback = verifying
          ? null
          : z
              .enum(['MISMATCH', 'ILLEGIBLE', 'EXPIRED', 'INCOMPLETE', 'DUPLICATE'])
              .parse(data.get('feedback'));
        if (action.endsWith('-document')) {
          const id = z.string().uuid().parse(data.get('document'));
          const [document] = await db.$queryRaw<
            { id: string }[]
          >`INSERT INTO university_document_reviews
            (organization_id,document_id,identity_revision,actor_id,reason,decision,feedback)
            SELECT d.organization_id,d.id,${rev},${actor},${reason},${kind},${feedback} FROM university_documents d
            WHERE d.organization_id=${org} AND d.id=${id} AND d.person_id=${personId} AND d.complete
            AND EXISTS(SELECT FROM university_document_reads x WHERE x.organization_id=d.organization_id AND x.document_id=d.id
              AND x.actor_id=${actor} AND x.actor_realm='staff' AND x.read_at>now()-interval '30 minutes')
            AND NOT EXISTS(SELECT FROM university_documents newer WHERE newer.organization_id=d.organization_id
              AND newer.person_id=d.person_id AND newer.label=d.label AND newer.complete AND (newer.created_at,newer.id)>(d.created_at,d.id))
            RETURNING id`;
          if (!document)
            return { message: 'Download and inspect the latest file before reviewing it.' };
          if (feedback) await sendCorrection(ctx, personId, document.id, feedback);
          return {
            message: 'Document decision recorded.',
            updatedDocument: { id, decision: kind },
          };
        }
        if (verifying) {
          await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${fingerprint()},0))`;
          if (await match())
            return {
              message:
                'A verified record already exists. Review the potential duplicate and request a correction.',
            };
        }
        await db.$executeRaw`UPDATE university_people SET verified_identity_key=${verifying ? fingerprint() : null}
          WHERE organization_id=${org} AND id=${personId}`;
        await db.$executeRaw`INSERT INTO university_identity_reviews(organization_id,person_id,actor_id,revision,kind,reason,review_id,feedback)
          VALUES(${org},${personId},${actor},${rev},${kind},${reason},${reviewId},${feedback})`;
        if (feedback) await sendCorrection(ctx, personId, reviewId, feedback);
        return { message: 'Decision recorded.' };
      }
      if (action === 'link') {
        if (!ctx.admin) throw new UniversityAccessError();
        const staffEmail = z
          .string()
          .trim()
          .max(254)
          .email()
          .parse(data.get('email'))
          .toLowerCase();
        const [decision] = await db.$queryRaw<
          { kind: string }[]
        >`SELECT kind FROM university_identity_reviews WHERE organization_id=${org} AND person_id=${personId} AND revision=${rev} AND kind IN ('VERIFIED','CORRECTION') ORDER BY occurred_at DESC,id DESC LIMIT 1`;
        if (decision?.kind !== 'VERIFIED')
          return {
            message: 'Verify this applicant’s current identity before linking a staff account.',
          };
        const staff = await db.user.findFirst({
          where: { organizationId: org, email: staffEmail, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!staff) return { message: 'No active university staff account matches this address.' };
        if (person.staff_user_id === staff.id)
          return { message: 'This staff account is already linked.' };
        if (person.staff_user_id)
          return { message: 'The person already has a different linked staff account.' };
        await db.$queryRaw`SELECT id FROM users WHERE "organizationId"=${org} AND id=${staff.id} FOR UPDATE`;
        const linked = await db.$queryRaw<
          { id: string }[]
        >`SELECT id FROM university_people WHERE organization_id=${org} AND staff_user_id=${staff.id}`;
        if (linked.length)
          return { message: 'This staff account is already linked to another person.' };
        await db.$executeRaw`UPDATE university_people SET staff_user_id=${staff.id} WHERE organization_id=${org} AND id=${personId}`;
        await db.$executeRaw`INSERT INTO university_identity_reviews(organization_id,person_id,actor_id,revision,kind,reason) VALUES(${org},${personId},${actor},${rev},'LINKED',${reason})`;
        return { message: 'Verified person linked to the staff account.' };
      }
      return { message: 'Unknown review action.' };
    });
  } catch (e) {
    if (e instanceof UniversityAccessError) return { message: e.message };
    if (e instanceof z.ZodError)
      return { message: 'Check the review reference and required fields.' };
    // A matching record may be outside this reviewer's assigned unit. Preserve
    // its confidentiality while directing the case to the institution.
    if (
      typeof e === 'object' &&
      e &&
      'code' in e &&
      e.code === 'P2010' &&
      'meta' in e &&
      String(JSON.stringify(e.meta)).includes('university_verified_identity')
    )
      return { message: 'Refer this identity to the institution for duplicate review.' };
    throw e;
  }
}
