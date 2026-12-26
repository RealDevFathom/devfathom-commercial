import Link from 'next/link';
import { TRPCError } from '@trpc/server';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { hotelWorkspaces } from '@/lib/hotel/navigation';
import { hotelPropertyRouter } from '@/server/routers/hotel-property';
import { createTRPCContext } from '@/server/trpc';
import { StayPanel } from './stay-panel';

export type StayPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function StayPage({
  searchParams,
  desk,
  availability = false,
}: StayPageProps & { desk: boolean; availability?: boolean }) {
  const path = availability
    ? '/hotel/availability'
    : desk
      ? '/hotel/front-desk'
      : '/hotel/reservations';
  const title = availability ? 'Availability' : desk ? 'Front desk' : 'Reservations';
  const params = await searchParams;
  const id =
    !availability && typeof params.reservationId === 'string' ? params.reservationId.trim() : '';
  const creating = !availability && !desk && !id && params.new === '1';

  const arrival = typeof params.arrival === 'string' ? params.arrival : '';
  const departure = typeof params.departure === 'string' ? params.departure : '';
  const roomTypeId = typeof params.roomTypeId === 'string' ? params.roomTypeId : '';
  const group = typeof params.group === 'string' ? params.group.slice(0, 120) : '';

  let access;
  let support;
  let modules;
  try {
    const ctx = await createTRPCContext();
    support = Boolean(ctx.support || ctx.session?.user.isSupportSession);
    modules = ctx.entitlements.enabledModules;
    access = await hotelPropertyRouter.createCaller(ctx).access.propertiesByCapability({
      capabilities: [
        'hotel:reservations',
        'hotel:front-desk',
        'hotel:guest-identity',
        'hotel:folio',
        'hotel:rates',
      ],
    });
  } catch (error) {
    const denied =
      error instanceof TRPCError && ['FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND'].includes(error.code);
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="Hospitality" heading={title} />
        <SectionCard title={denied ? 'Access required' : 'Could not load properties'}>
          <p className="mb-3 text-sm text-text-muted">
            {denied
              ? 'Ask your administrator to check your property assignment.'
              : 'Reload the property list to try again.'}
          </p>
          <Link
            href={denied ? '/dashboard' : path}
            className={buttonVariants({ variant: 'outline', size: 'touch' })}
          >
            {denied ? 'Back to dashboard' : 'Reload properties'}
          </Link>
        </SectionCard>
      </div>
    );
  }
  const choices = hotelWorkspaces(access.properties, modules).filter(({ tasks }) =>
    tasks.some(({ href }) => href === path)
  );
  const branchId =
    typeof params.branchId === 'string'
      ? params.branchId.trim()
      : params.branchId === undefined && choices.length === 1
        ? choices[0].branchId
        : '';
  const property = choices.find((p) => p.branchId === branchId);
  if (!property) {
    return (
      <div className="space-y-6">
        <PageHeader eyebrow="Hospitality" heading={title} />
        <SectionCard title={choices.length ? 'Choose a property' : 'No property available'}>
          {branchId && (
            <p role="alert" className="mb-3 text-sm text-destructive">
              The selected property is unavailable to you.
            </p>
          )}
          {choices.length ? (
            <form action={path} method="get" className="flex flex-wrap items-end gap-3">
              <div className="min-w-0 flex-1 basis-60">
                <label htmlFor="stay-property" className="text-sm font-medium">
                  Property
                </label>
                <SelectField
                  name="branchId"
                  id="stay-property"
                  defaultValue={choices.length === 1 ? choices[0].branchId : ''}
                  required
                  className="mt-2 min-h-11 w-full"
                >
                  <option value="" disabled>
                    Select a property
                  </option>
                  {choices.map((p) => (
                    <option key={p.branchId} value={p.branchId}>
                      {p.name}
                    </option>
                  ))}
                </SelectField>
              </div>
              <button type="submit" className={buttonVariants({ size: 'touch' })}>
                Open {title.toLowerCase()}
              </button>
            </form>
          ) : (
            <p className="text-sm text-text-muted">
              Ask your administrator for {title.toLowerCase()} access at your property.
            </p>
          )}
        </SectionCard>
      </div>
    );
  }

  const selection = {
    branchId,
    userId: access.userId,
    organizationId: access.organizationId,
    desk,
    support,
    guestLinks: !support && !desk && modules.includes('hotel-channels'),
    captureIdentity:
      !support &&
      Boolean(
        access.properties
          .find((p) => p.branchId === branchId)
          ?.capabilities.includes('hotel:guest-identity')
      ),
    tasks: property.tasks.map((task) => task.href),
  };
  const home = path + '?branchId=' + encodeURIComponent(branchId);
  return (
    <div className="min-w-0 space-y-5">
      <div className="print:hidden">
        <PageHeader
          eyebrow={property.name}
          heading={creating ? 'New reservation' : title}
          description={
            creating
              ? 'Check availability and price before holding a stay for a guest.'
              : availability
                ? 'Review remaining inventory by date and room type.'
                : desk
                  ? 'Manage arrivals, room assignments, changes and departures.'
                  : 'Find a guest, check availability or manage an existing booking.'
          }
          actions={
            <>
              {id || creating ? (
                <Link href={home} className={buttonVariants({ variant: 'outline', size: 'touch' })}>
                  Back to {title.toLowerCase()}
                </Link>
              ) : (
                choices.length > 1 && (
                  <Link
                    href={path}
                    className={buttonVariants({ variant: 'outline', size: 'touch' })}
                  >
                    Change property
                  </Link>
                )
              )}
              {!desk && !availability && !creating && !id && (
                <Link
                  href={'/hotel/availability?branchId=' + encodeURIComponent(branchId)}
                  className={buttonVariants({ size: 'touch', variant: 'outline' })}
                >
                  Availability
                </Link>
              )}
              {!id && !creating && selection.tasks.includes('/hotel/reservations') && (
                <Link
                  href={'/hotel/reservations?branchId=' + encodeURIComponent(branchId) + '&new=1'}
                  className={buttonVariants({ size: 'touch' })}
                >
                  New reservation
                </Link>
              )}
            </>
          }
        />
      </div>
      <StayPanel
        key={[
          selection.organizationId,
          selection.userId,
          branchId,
          path,
          creating,
          id,
          group,
          arrival,
          departure,
          roomTypeId,
        ].join(':')}
        selection={selection}
        id={id}
        creating={creating}
        availability={availability}
        initial={{ arrival, departure, roomTypeId, group }}
      />
    </div>
  );
}
