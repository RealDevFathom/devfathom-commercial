import Link from 'next/link';
import { headers } from 'next/headers';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';

import { isSharedHost, tenantHostUrl } from '@/lib/tenancy/host-routing';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { UniversityAccessError, withUniversityStaff } from '@/lib/university/access';
import { universityDashboard } from '@/lib/university/dashboard';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { ArrowUpRight } from 'lucide-react';

export default async function UniversityPage() {
  const { offices, admissions, tasks, checklist } = await withUniversityStaff(
    universityDashboard
  ).catch((error) => {
    if (error instanceof UniversityAccessError) notFound();
    throw error;
  });
  const incoming = await headers();
  const host = incoming.get('x-devfathom-host') ?? incoming.get('host');
  const actor = await resolveTenantActor();
  const portalPath = (path: string) =>
    isSharedHost(host)
      ? tenantHostUrl(actor?.organization.slug ?? '', path, incoming.get('host'))
      : path;
  const studentPath = portalPath('/student');
  const applyPath = admissions ? portalPath('/apply') : null;
  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader
        eyebrow={actor?.organization.displayName ?? 'University'}
        heading="University offices"
        description="Review outstanding work and open the offices assigned to you."
        actions={
          <>
            {applyPath && (
              <Link href={applyPath} className="underline underline-offset-4">
                Applicant portal
              </Link>
            )}
            {studentPath && (
              <Link href={studentPath} className="underline underline-offset-4">
                Student portal
              </Link>
            )}
          </>
        }
      />
      {!!tasks.length && (
        <nav
          className="grid grid-cols-2 gap-4 rounded-lg border border-border-subtle bg-surface-card p-5 md:grid-cols-3 xl:flex xl:justify-between"
          aria-label="University work queues"
        >
          {tasks.map((t) => (
            <Link
              key={t.label}
              href={t.href}
              className="group flex min-w-0 items-start justify-between gap-1 rounded-control p-1 hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Stat label={t.label} value={t.value.toLocaleString('en-PK')} />
              <ArrowUpRight aria-hidden className="size-4 shrink-0 text-text-muted" />
            </Link>
          ))}
        </nav>
      )}
      {checklist.some((s) => !s.ready) && (
        <SectionCard title="Institution setup" eyebrow="Getting started">
          <details open>
            <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium hover:underline">
              {checklist.filter((s) => !s.ready).length} setup tasks remaining
            </summary>
            <ul className="divide-y divide-border-subtle">
              {checklist.map((s) => (
                <li key={s.label}>
                  <Link
                    className="flex min-h-11 items-center justify-between gap-3 py-2 text-sm hover:underline"
                    href={'/university/' + s.office}
                  >
                    <span>{s.label}</span>
                    <StatusPill
                      status={s.ready ? 'complete' : s.required ? 'Required' : 'Pending'}
                    />
                  </Link>
                </li>
              ))}
            </ul>
          </details>
        </SectionCard>
      )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {offices.map((office) => (
          <SectionCard
            key={office.key}
            title={
              <Link
                className="flex min-h-11 items-center justify-between gap-2 hover:underline"
                href={`/university/${office.key}`}
              >
                {office.title}
                <ArrowUpRight aria-hidden className="size-4 shrink-0" />
              </Link>
            }
          >
            <p className="text-sm text-text-muted">{office.description}</p>
          </SectionCard>
        ))}
        {!offices.length && <p>Your administrator can assign access to a university office.</p>}
      </div>
    </div>
  );
}
