import { APPROVAL_CODE_SETUP_FIRST } from '@/lib/approval-secret-input';
import { isNoPinSetMessage } from '@/lib/pharmacy/own-pin-policy';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { verifyRefundPin } from './refund-authorization';

/**
 * DEV-631: reopening a closed business day for trading is the owner's or a
 * manager's, and only after re-entering their own staff PIN for this one action
 * (the fresh re-authentication the refund approval uses). A solo owner meets it alone.
 */
export const DAY_REOPEN_PIN_POLICY = 'PHARMACY_DAY_REOPEN_MANAGER_PIN';
export const DAY_REOPEN_PIN_BLOCKED = 'Day not reopened. Enter your owner or manager staff PIN.';
const DAY_REOPEN_CODE_BLOCKED = 'Day not reopened. Enter your owner or manager authenticator code.';

function reopenLockoutMessage(retryAt: Date, now: Date, locale: string | undefined): string {
  const minutes = Math.ceil((retryAt.getTime() - now.getTime()) / 60_000);
  const language = /^ur(?:-|$)/i.test(locale?.trim() ?? '') ? 'ur' : 'en';
  const remaining = new Intl.RelativeTimeFormat(language, { numeric: 'always' }).format(
    minutes,
    'minute'
  );
  return language === 'ur'
    ? `کاروباری دن دوبارہ نہیں کھولا گیا۔ منظوری مقفل ہے۔ ${remaining} دوبارہ کوشش کریں۔`
    : `Day not reopened. Approval is locked. Try again ${remaining}.`;
}

/**
 * The PIN check in its own tenant transaction, so a refused PIN commits its lockout
 * strike and a FAILURE audit row even though the reopen itself never runs.
 */
export function authenticateDayReopenPin(
  input: { organizationId: string; actorId: string; pin: string },
  now = new Date()
): Promise<{ verified: true } | { blocked: string }> {
  return withTenantDb(
    input.organizationId,
    async (db) => {
      // Read display mode before verifying so no wording lookup can roll back a strike.
      const organization = await db.organization.findFirst({
        where: { id: input.organizationId },
        select: { requireApprovalAuthenticator: true, locale: true },
      });
      const result = await verifyRefundPin(db, input, now, { reportCredentialState: true });
      if ('verified' in result) return result;
      await db.auditLog.create({
        data: {
          organizationId: input.organizationId,
          actorId: input.actorId,
          source: 'TRPC',
          category: 'PHARMACY',
          operation: 'EXECUTE',
          action: 'pharmacySales.reopenDay',
          outcome: 'FAILURE',
          errorCode: 'DAY_REOPEN_PIN_REFUSED',
          metadata: { policy: DAY_REOPEN_PIN_POLICY, pinVerified: false },
        },
      });
      if (isNoPinSetMessage(result.blocked)) return { blocked: result.blocked };
      if (result.setupRequired) return { blocked: APPROVAL_CODE_SETUP_FIRST };
      if (result.retryAt)
        return { blocked: reopenLockoutMessage(result.retryAt, now, organization?.locale) };
      return {
        blocked:
          organization?.requireApprovalAuthenticator === false
            ? DAY_REOPEN_PIN_BLOCKED
            : DAY_REOPEN_CODE_BLOCKED,
      };
    },
    { skipDrain: true }
  );
}
