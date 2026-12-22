import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import type { Metadata } from 'next';

import { PharmacyPrinterSettingsConsole } from '@/components/pharmacy/printer-settings';
import { PageHeader } from '@/components/ui/page-header';
import { can, subjectFromSession } from '@/lib/abac';
import { isSessionUsable } from '@/lib/auth/session-state';
import { hasModule } from '@/lib/entitlements';
import { isSupportSessionActor } from '@/lib/tenancy/support-session-rule';
import { createTRPCContext } from '@/server/trpc';

export const metadata: Metadata = { title: 'Pharmacy printer settings' };

export default async function PharmacyPrinterSettingsPage() {
  const ctx = await createTRPCContext();
  const user = ctx.session?.user;
  // Paper settings and bridge management use admin:access, not the session's role label.
  // The selected branch comes from the server's active, workspace-scoped branch list.
  const canSave =
    !!user?.id &&
    user.organizationId === ctx.entitlements.organizationId &&
    isSessionUsable(user) &&
    hasModule(ctx.entitlements, 'pharmacy-counter') &&
    (await can(subjectFromSession(user), 'admin:access', undefined, { db: ctx.db }));
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy"
        heading="Printer settings"
        actions={
          <Link
            className={buttonVariants({ variant: 'outline', size: 'touch' })}
            href="/pharmacy/settings/receipts"
          >
            Receipt design
          </Link>
        }
        description="Check the receipt paper for each branch and print a test page."
      />
      <PharmacyPrinterSettingsConsole
        canSave={canSave}
        supportSession={isSupportSessionActor(ctx)}
      />
    </div>
  );
}
