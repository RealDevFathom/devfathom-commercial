import Link from 'next/link';
import type { ReactNode } from 'react';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { hotelTasks, type HotelTask, type HotelCapability } from '@/lib/hotel/navigation';
import { hotelPropertyRouter } from '@/server/routers/hotel-property';
import { createTRPCContext } from '@/server/trpc';

export type OperationQuery = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};
export type HotelSelection = {
  branchId: string;
  capabilities: HotelCapability[];
  support: boolean;
  reservationId?: string;
  day?: string;
};
export async function OperationPage({
  searchParams,
  path,
  description,
  children,
}: OperationQuery & {
  path: HotelTask['href'];
  description: string;
  children: (s: HotelSelection) => ReactNode;
}) {
  const task = hotelTasks.find((t) => t.href === path)!;
  const params = await searchParams;
  const ctx = await createTRPCContext();
  const modules = ctx.entitlements.enabledModules;
  const capabilities: HotelCapability[] = [task.capability];
  if (task.capability === 'hotel:api-admin' && modules.includes('hotel-reports'))
    capabilities.push('hotel:reports-financial');
  if (task.capability === 'hotel:folio') {
    capabilities.push('hotel:folio-adjust');
    if (modules.includes('hotel-front-desk')) capabilities.push('hotel:front-desk');
    if (modules.includes('hotel-payments')) capabilities.push('hotel:payments', 'hotel:refunds');
  }
  if (task.capability === 'hotel:banquets' && modules.includes('hotel-payments'))
    capabilities.push('hotel:payments', 'hotel:refunds');
  let failed = false;
  const access = modules.includes(task.module)
    ? await hotelPropertyRouter
        .createCaller(ctx)
        .access.propertiesByCapability({ capabilities })
        .catch(() => {
          failed = true;
          return null;
        })
    : null;
  const choices = access?.properties.filter((p) => p.capabilities.includes(task.capability)) ?? [];
  const selected =
    choices.find((p) => p.branchId === params.branchId) ??
    (!params.branchId && choices.length === 1 ? choices[0] : undefined);
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        className={path === '/hotel/folio' && params.reservationId ? 'print:hidden' : undefined}
        eyebrow={selected?.name ?? 'Hospitality'}
        heading={task.label}
        description={
          path === '/hotel/reports' ? (
            <span className="print:hidden">{description}</span>
          ) : (
            description
          )
        }
        actions={
          selected && choices.length > 1 ? (
            <Link
              className={buttonVariants({
                variant: 'outline',
                size: 'touch',
                className: 'print:hidden',
              })}
              href={path}
            >
              Change property
            </Link>
          ) : null
        }
      />
      {failed ? (
        <SectionCard title="Could not load properties">
          <p role="alert" className="mb-4 text-sm">
            Reload your property list to try again.
          </p>
          <Link href={path} className={buttonVariants({ size: 'touch', variant: 'outline' })}>
            Reload properties
          </Link>
        </SectionCard>
      ) : selected ? (
        <div
          key={[
            access?.organizationId,
            access?.userId,
            selected.branchId,
            params.reservationId,
          ].join('/')}
        >
          {children({
            branchId: selected.branchId,
            capabilities: selected.capabilities,
            support: Boolean(ctx.support || ctx.session?.user.isSupportSession),
            reservationId:
              typeof params.reservationId === 'string' ? params.reservationId : undefined,
            day: typeof params.day === 'string' ? params.day : undefined,
          })}
        </div>
      ) : (
        <SectionCard title={choices.length ? 'Choose a property' : 'No property available'}>
          {params.branchId && <p role="alert">You do not have access to the selected property.</p>}
          {choices.length ? (
            <div className="flex flex-wrap gap-3">
              {choices.map((p) => (
                <Link
                  key={p.branchId}
                  className={buttonVariants({ size: 'touch', variant: 'outline' })}
                  href={path + '?branchId=' + encodeURIComponent(p.branchId)}
                >
                  {p.name}
                </Link>
              ))}
            </div>
          ) : (
            <p>
              Check your property assignment and module access with an administrator, then reload
              this page.
            </p>
          )}
        </SectionCard>
      )}
    </div>
  );
}
