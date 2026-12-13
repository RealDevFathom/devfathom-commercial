import { SelectField as StudioSelect } from '@/components/ui/select-field';
import Link from 'next/link';
import { ArrowRight, ArrowUpRight, Search } from 'lucide-react';
import type { Prisma } from '@/generated/prisma/client';
import { ALL_VERTICALS, VERTICALS } from '@/lib/vertical-catalog';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';
import { requirePlatformRead } from '@/lib/platform/page-access';
import { PlatformPageHeading, PlatformStatus } from '@/components/platform/platform-ui';

const PAGE_SIZE = 250;
const orderBy: Prisma.OrganizationOrderByWithRelationInput[] = [
  { status: 'asc' },
  { displayName: 'asc' },
  { id: 'asc' },
];
const pageLink =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-border-subtle px-4 text-sm font-semibold text-text-strong hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePlatformRead('/platform/organizations');
  const query = await searchParams;
  const q = typeof query.q === 'string' ? query.q.trim().slice(0, 100) : undefined;
  const allowedStatuses = [
    'PROSPECT',
    'ONBOARDING',
    'ACTIVE',
    'GRACE',
    'SUSPENDED',
    'TERMINATED',
    'PURGING',
    'PURGED',
  ] as const;
  const vertical = ALL_VERTICALS.find((value) => value === query.vertical);
  const status = allowedStatuses.find((value) => value === query.status);
  const after =
    typeof query.after === 'string' &&
    query.after.length > 0 &&
    query.after.length <= 128 &&
    !query.after.includes('\0')
      ? query.after
      : undefined;
  const where: Prisma.OrganizationWhereInput = {
    ...(status ? { status } : {}),
    ...(vertical ? { vertical } : {}),
    ...(q
      ? {
          OR: [
            { displayName: { contains: q, mode: 'insensitive' } },
            { legalName: { contains: q, mode: 'insensitive' } },
            { slug: { contains: q, mode: 'insensitive' } },
            { primaryContactEmail: { contains: q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const { organizations, paged, nextCursor } = await withPlatformDb(
    async (db) => {
      // Resolve cursors within the same filters; stale or differently scoped cursors restart.
      const cursor = after
        ? await db.organization.findFirst({
            where: { AND: [where, { id: after }] },
            select: { id: true },
          })
        : null;
      const organizations = await db.organization.findMany({
        where,
        orderBy,
        ...(cursor ? { cursor, skip: 1 } : {}),
        include: {
          package: { select: { name: true } },
          _count: { select: { users: true, modules: true, contracts: true } },
          deployments: {
            where: { environment: 'production' },
            take: 1,
            select: { status: true },
          },
        },
        take: PAGE_SIZE,
      });
      const last = organizations.at(-1);
      // At most one extra ID, without loading any more registry rows or relations.
      const more =
        organizations.length === PAGE_SIZE &&
        last &&
        (await db.organization.findFirst({
          where,
          orderBy,
          cursor: { id: last.id },
          skip: 1,
          select: { id: true },
        }));
      return { organizations, paged: Boolean(cursor), nextCursor: more && last ? last.id : null };
    },
    { isolationLevel: 'RepeatableRead' }
  );

  function registryHref(cursor?: string) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (status) params.set('status', status);
    if (vertical) params.set('vertical', vertical);
    if (cursor) params.set('after', cursor);
    const suffix = params.toString();
    return suffix ? `/platform/organizations?${suffix}` : '/platform/organizations';
  }

  return (
    <div className="mx-auto max-w-[1480px]">
      <PlatformPageHeading
        eyebrow="Organizations / tenant registry"
        title="Organizations"
        description="Every customer workspace, its lifecycle gate, commercial package, and deployment position."
        action={
          <Link
            href="/platform/organizations/new"
            className="inline-flex h-10 items-center gap-2 rounded-control bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-control-ink"
          >
            Onboard organization
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        }
      />

      <form className="mt-6 grid gap-3 border border-border-default bg-surface-card p-4 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_180px_220px_auto] sm:items-end">
        <label className="relative">
          <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-text-faint" />
          <input
            name="q"
            defaultValue={q}
            placeholder="Search name, slug, or contact"
            className="h-10 w-full border border-border-default bg-surface-card pl-9 pr-3 text-sm outline-none focus:border-accent-brand"
          />
        </label>
        <label className="grid gap-1.5">
          <span className="font-mono text-[9px] uppercase tracking-[0.12em] text-text-muted">
            Vertical
          </span>
          <StudioSelect
            name="vertical"
            defaultValue={vertical ?? ''}
            className="h-10 w-full border border-border-default bg-surface-card px-3 text-sm outline-none focus:border-accent-brand"
          >
            <option value="">All verticals</option>
            {ALL_VERTICALS.map((value) => (
              <option key={value} value={value}>
                {VERTICALS[value].label}
              </option>
            ))}
          </StudioSelect>
        </label>
        <label className="grid gap-1.5">
          <span className="font-mono text-[9px] uppercase tracking-[0.12em] text-text-muted">
            Lifecycle status
          </span>
          <StudioSelect
            name="status"
            defaultValue={status ?? ''}
            className="h-10 w-full border border-border-default bg-surface-card px-3 text-sm outline-none focus:border-accent-brand"
          >
            <option value="">All lifecycle states</option>
            {allowedStatuses.map((value) => (
              <option key={value} value={value}>
                {value.replaceAll('_', ' ')}
              </option>
            ))}
          </StudioSelect>
        </label>
        <button className="h-10 rounded-control bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-control-ink">
          Apply filters
        </button>
      </form>

      <div className="mt-6 overflow-x-auto border border-border-default bg-surface-card">
        <table className="w-full min-w-[900px] text-left">
          <thead className="border-b border-border-default bg-surface-sunken/70 font-mono text-[9px] uppercase tracking-[0.14em] text-text-muted">
            <tr>
              <th className="px-4 py-3 font-semibold">Organization</th>
              <th className="px-4 py-3 font-semibold">Vertical</th>
              <th className="px-4 py-3 font-semibold">Lifecycle</th>
              <th className="px-4 py-3 font-semibold">Package</th>
              <th className="px-4 py-3 font-semibold">Mode</th>
              <th className="px-4 py-3 font-semibold">Deployment</th>
              <th className="px-4 py-3 font-semibold">Seats / modules</th>
              <th className="px-4 py-3 font-semibold">Commercial</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {organizations.map((organization) => (
              <tr key={organization.id} className="transition hover:bg-surface-sunken/50">
                <td className="px-4 py-4">
                  <Link
                    href={`/platform/organizations/${organization.id}`}
                    className="font-semibold hover:text-accent-brand"
                  >
                    {organization.displayName}
                  </Link>
                  <p className="mt-1 font-mono text-[9px] text-text-muted">
                    {organization.slug} · {organization.primaryContactEmail ?? 'No contact'}
                  </p>
                </td>
                <td className="px-4 py-4 text-xs">{VERTICALS[organization.vertical].label}</td>
                <td className="px-4 py-4">
                  <PlatformStatus value={organization.status} />
                </td>
                <td className="px-4 py-4 text-xs">{organization.package?.name ?? 'Unassigned'}</td>
                <td className="px-4 py-4 font-mono text-[10px]">{organization.deploymentMode}</td>
                <td className="px-4 py-4">
                  <PlatformStatus
                    value={organization.deployments[0]?.status ?? 'NOT_PROVISIONED'}
                  />
                </td>
                <td className="px-4 py-4 text-xs">
                  {organization._count.users}/{organization.seatLimit} seats ·{' '}
                  {organization._count.modules} modules
                </td>
                <td className="px-4 py-4 text-xs">
                  {organization._count.contracts} contract
                  {organization._count.contracts === 1 ? '' : 's'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!organizations.length ? (
          <p className="px-5 py-14 text-center text-sm text-text-muted">
            {paged
              ? 'No more organizations match these filters.'
              : 'No organizations match these filters.'}
          </p>
        ) : null}
      </div>
      {paged || nextCursor ? (
        <nav
          aria-label="Organization registry pages"
          className="mt-4 flex flex-wrap justify-end gap-3"
        >
          {paged ? (
            <Link href={registryHref()} className={pageLink}>
              First page
            </Link>
          ) : null}
          {nextCursor ? (
            <Link href={registryHref(nextCursor)} className={pageLink}>
              Next page
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
