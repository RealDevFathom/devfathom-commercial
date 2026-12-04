import type { Metadata } from 'next';

import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { hasModule } from '@/lib/entitlements';
import { createTRPCContext } from '@/server/trpc';
import { CardMachineSetup } from './setup';

export const metadata: Metadata = { title: 'Connect card machine' };

export default async function CardMachinePage() {
  const ctx = await createTRPCContext();
  const user = ctx.session?.user;
  const allowed =
    user?.role === 'ADMIN' &&
    !user.isSupportSession &&
    !!ctx.organization &&
    user.organizationId === ctx.organization.id &&
    hasModule(ctx.entitlements, 'pharmacy-counter');
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy settings"
        heading="Connect card machine"
        description="Check the link from this counter computer with a simulated PKR amount. No payment is taken."
      />
      {allowed ? (
        <CardMachineSetup />
      ) : (
        <SectionCard title="Pharmacy administrator access required">
          <p className="text-sm text-text-muted">
            Open this page from your pharmacy administrator account.
          </p>
        </SectionCard>
      )}
    </div>
  );
}
