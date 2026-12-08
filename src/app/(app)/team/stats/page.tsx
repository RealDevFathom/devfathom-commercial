import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { TeamStatsContent } from './stats-content';

export const metadata: Metadata = {
  title: 'Team Insights',
};

/** A pharmacy member who is not allowed here is told so, in plain words, instead of bounced. */
function Refused({ heading, message }: { heading: string; message: string }) {
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader heading={heading} />
      <SectionCard title="Not available to you">
        <p className="text-sm text-text-muted">{message}</p>
      </SectionCard>
    </div>
  );
}

export default async function TeamStatsPage() {
  const actor = await resolveTenantActor();
  const session = actor?.session;
  if (session?.user?.role !== 'ADMIN') {
    if (session?.user && actor?.organization?.vertical === 'PHARMACY')
      return (
        <Refused
          heading="Team insights"
          message="Only the owner can see team insights. Ask your owner."
        />
      );
    redirect('/dashboard');
  }
  return <TeamStatsContent />;
}
