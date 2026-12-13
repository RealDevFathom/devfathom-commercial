import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { HRContent } from './hr-content';

export const metadata: Metadata = { title: 'HR & Leave' };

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

export default async function HRPage() {
  const actor = await resolveTenantActor();
  const session = actor?.session;
  // The HR console is for people-ops: ADMINs and the HR role.
  const role = session?.user?.role;
  if (role !== 'ADMIN' && role !== 'HR') {
    if (session?.user && actor?.organization?.vertical === 'PHARMACY')
      return (
        <Refused
          heading="HR and leave"
          message="Only the owner or HR can open this page. Ask your owner."
        />
      );
    redirect('/dashboard');
  }
  return <HRContent />;
}
