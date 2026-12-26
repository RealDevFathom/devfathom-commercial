import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { approvalAuthenticatorPartySelect } from '@/lib/approval-authenticator-party';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { approvalWorkspaceForVertical } from '@/lib/vertical-catalog';
import { ApprovalAuthenticatorSetupForm } from './setup-form';

export const metadata: Metadata = { title: 'Set up your authenticator' };

/**
 * DEV-961: the only screen a member who can approve sees until they set up their
 * authenticator app for approvals. The server refuses every other page and API call.
 */
export default async function ApprovalAuthenticatorSetupPage() {
  const actor = await resolveTenantActor();
  if (!actor?.session.user?.id) redirect('/login');
  if (actor.session.user.mustChangePassword === true) redirect('/change-password');
  if (actor.session.user.approvalAuthenticatorSetupRequired !== true) redirect('/dashboard');
  // A member signed in by single sign-on has no password; a fresh sign-in stands in for it.
  const account = await withTenantDb(actor.organization.id, (db) =>
    db.user.findFirst({
      where: { id: actor.session.user.id, organizationId: actor.organization.id },
      select: { password: true, name: true, ...approvalAuthenticatorPartySelect() },
    })
  );
  // An administrator may have just reset this member's authenticator (a notice is sent then).
  const wasReset = await withTenantDb(actor.organization.id, (db) =>
    db.notification.findFirst({
      where: {
        organizationId: actor.organization.id,
        userId: actor.session.user.id,
        type: 'approval_authenticator_reset',
        isRead: false,
      },
      select: { id: true },
    })
  );
  // The owner may instead switch approvals to permanent PINs (checked again on the server).
  const isOwner = Boolean(account && hasAllCapabilityAccess(account));

  const workspace = approvalWorkspaceForVertical(actor.organization.vertical);

  return (
    <main
      id="main-content"
      className="mx-auto flex min-h-screen max-w-lg flex-col justify-center bg-surface-page px-4 py-10"
    >
      <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-text-muted">
        Account security
      </p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-text-strong">
        Set up your authenticator app
      </h1>
      <p className="mt-2 text-sm font-medium text-text-strong">
        Signed in as {account?.name ?? actor.session.user.name ?? 'you'} at{' '}
        {actor.organization.displayName}
      </p>
      {wasReset ? (
        <p role="status" className="mt-2 text-sm text-text-body">
          An administrator reset your authenticator. Set it up again on your phone to carry on.
        </p>
      ) : null}
      <p className="mt-2 text-sm text-text-body">
        You approve refunds, discounts or other actions for your team. Your organization uses a code
        from an authenticator app for approvals instead of a fixed PIN. Your account opens once the
        app is set up.
      </p>
      <p className="mt-2 text-sm text-text-body">
        {isOwner
          ? `No smartphone? You can switch the ${workspace} to permanent PINs below.`
          : `No smartphone? Ask your owner, who can switch the ${workspace} to PINs.`}
      </p>
      <ApprovalAuthenticatorSetupForm
        passwordless={Boolean(account && !account.password)}
        isOwner={isOwner}
      />
    </main>
  );
}
