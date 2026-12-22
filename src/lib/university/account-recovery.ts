import 'server-only';
import { z } from 'zod';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { UniversityAction } from './office-types';

const personField = { name: 'personId', label: 'Learner', required: true };
const reasonField = { name: 'reason', label: 'In-person identity check reference', required: true };
const reference = z.string().trim().min(1).max(300);

export const recoveryActions: UniversityAction[] = [
  {
    key: 'request-recovery',
    label: 'Request a learner email change',
    confirmation: 'I verified the learner against their institutional record in person.',
    fields: [
      personField,
      { name: 'email', label: 'New email address', required: true },
      reasonField,
    ],
    run: async (ctx, input) => {
      if (!ctx.admin) throw new Error('Only an institution administrator may recover an account.');
      const { db, organizationId: org, userId } = ctx;
      const email = z.string().trim().max(254).email().parse(input.email).toLowerCase();
      const reason = reference.parse(input.reason);
      await db.$executeRaw`UPDATE university_account_recoveries SET status='CANCELLED' WHERE organization_id=${org}
        AND status IN ('PENDING','APPROVED') AND expires_at<=now() AND (new_email=${email} OR person_id=${input.personId})`;
      const [request] = await db.$queryRaw<
        { status: string }[]
      >`INSERT INTO university_account_recoveries
        (organization_id,person_id,old_email,new_email,requested_by,reason,expires_at)
        SELECT p.organization_id,p.id,p.email,${email},${userId},${reason},now()+interval '24 hours' FROM university_people p
        WHERE p.organization_id=${org} AND p.id=${input.personId} AND p.full_name<>'' AND p.staff_user_id IS DISTINCT FROM ${userId}
          AND NOT EXISTS(SELECT FROM university_people q WHERE q.organization_id=p.organization_id AND q.email=${email})
        ON CONFLICT DO NOTHING RETURNING status`;
      if (!request)
        throw new Error(
          'Choose a different learner, an unused email and an account without a pending request.'
        );
      return request;
    },
  },
  {
    key: 'review-recovery',
    label: 'Review a learner email change',
    fields: [
      personField,
      { name: 'email', label: 'Confirm new email address', required: true },
      reasonField,
      { name: 'decision', label: 'Decision', required: true, options: ['Reject', 'Approve'] },
    ],
    confirmation:
      'I checked this request independently. Approval requires the learner to sign in with a fresh code at the new address within the original 24-hour window.',
    run: async (ctx, input) => {
      if (!ctx.admin) throw new Error('Only an institution administrator may recover an account.');
      const { db, organizationId: org, userId } = ctx;
      const email = input.email.trim().toLowerCase();
      const status = input.decision === 'Approve' ? 'APPROVED' : 'REJECTED';
      const [review] = await db.$queryRaw<
        { status: string }[]
      >`UPDATE university_account_recoveries r
        SET status=${status},decision_reference=${reference.parse(input.reason)},decided_by=${userId},decided_at=now()
        FROM university_people p WHERE r.organization_id=${org} AND r.person_id=${input.personId} AND r.new_email=${email}
        AND r.status='PENDING' AND r.requested_by<>${userId} AND r.expires_at>now()
        AND (p.organization_id,p.id,p.email)=(r.organization_id,r.person_id,r.old_email) AND p.staff_user_id IS DISTINCT FROM ${userId}
        RETURNING r.status`;
      if (!review)
        throw new Error(
          'A different administrator must review the pending change before it expires.'
        );
      if (status === 'APPROVED') {
        await db.$executeRaw`UPDATE university_portal_challenges SET expires_at=now() WHERE organization_id=${org} AND email=${email} AND expires_at>now()`;
        await revokeLearnerSessions(db, org, input.personId);
      }
      return review;
    },
  },
];

export async function revokeLearnerSessions(db: ScopedDb, org: string, person: string) {
  // Preserve evidence protected by a legal hold. The credential worker owns deletion.
  await db.$executeRaw`UPDATE university_portal_sessions SET expires_at=now()
    WHERE organization_id=${org} AND person_id=${person} AND expires_at>now()`;
  await db.$executeRaw`UPDATE university_portal_challenges SET expires_at=now() WHERE organization_id=${org}
    AND email=(SELECT email FROM university_people WHERE organization_id=${org} AND id=${person}) AND expires_at>now()`;
}

/** The learner must prove access to the new address after independent approval.
 * Pending destinations must not silently create a second applicant record. */
export async function resolveLearnerEmail(db: ScopedDb, org: string, email: string) {
  const [change] = await db.$queryRaw<
    { id: string; person_id: string; status: string; old_email: string; new_email: string }[]
  >`
    SELECT id,person_id,status,old_email,new_email FROM university_account_recoveries
    WHERE organization_id=${org} AND (old_email=${email} OR new_email=${email}) AND expires_at>now()
    AND status IN ('PENDING','APPROVED') FOR UPDATE`;
  if (change) {
    if (change.status === 'APPROVED') {
      if (change.new_email !== email) return null;
      const [person] = await db.$queryRaw<
        { id: string }[]
      >`UPDATE university_people p SET email=${email}
        WHERE p.organization_id=${org} AND p.id=${change.person_id} AND p.email=${change.old_email}
        AND NOT EXISTS(SELECT FROM university_people q WHERE q.organization_id=p.organization_id AND q.email=${email}) RETURNING id`;
      if (!person) return null;
      await revokeLearnerSessions(db, org, person.id);
      await db.$executeRaw`UPDATE university_account_recoveries SET consumed_at=now(),status='COMPLETED'
        WHERE organization_id=${org} AND id=${change.id}`;
      return person;
    }
    if (change.new_email === email) return null;
  }
  const [person] = await db.$queryRaw<
    { id: string }[]
  >`INSERT INTO university_people(organization_id,email)
    VALUES(${org},${email}) ON CONFLICT(organization_id,email) DO UPDATE SET email=EXCLUDED.email RETURNING id`;
  return person;
}
