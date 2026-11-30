import { approvalSecretKindFor } from '@/lib/approval-authenticator';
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
      const kind = await approvalSecretKindFor(db, input.organizationId);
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
      if (result.retryAt) {
        // Round up to the whole second so the displayed time is never earlier than the lock.
        const retryAt = new Date(Math.ceil(result.retryAt.getTime() / 1000) * 1000);
        return {
          blocked: `Day not reopened. Approval is locked. Try again after ${retryAt.toISOString().slice(11, 19)} UTC.`,
        };
      }
      return { blocked: kind === 'CODE' ? DAY_REOPEN_CODE_BLOCKED : DAY_REOPEN_PIN_BLOCKED };
    },
    { skipDrain: true }
  );
}
