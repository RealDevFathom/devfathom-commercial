import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { AuditContent } from './audit-content';

export const metadata: Metadata = {
  title: 'Audit Log',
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

export default async function AuditLogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const actor = await resolveTenantActor();
  const session = actor?.session;
  if (session?.user?.role !== 'ADMIN') {
    if (session?.user && actor?.organization?.vertical === 'PHARMACY')
      return (
        <Refused
          heading="Audit log"
          message="Only the owner can see the audit log. Ask your owner if you need something from it."
        />
      );
    redirect('/dashboard');
  }
  const query = await searchParams;
  const initialFilters = {
    actorId: typeof query.actorId === 'string' ? query.actorId : '',
    search: typeof query.search === 'string' ? query.search : '',
    branchId: typeof query.branchId === 'string' ? query.branchId : '',
  };
  return (
    <AuditContent
      key={JSON.stringify(initialFilters)}
      initialFilters={initialFilters}
      timeZone={actor?.organization?.timezone ?? null}
      pharmacy={actor?.organization?.vertical === 'PHARMACY'}
    />
  );
}
