import { Central } from '@/components/hotel/distribution-panel';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { hotelPropertyRouter } from '@/server/routers/hotel-property';
import { createTRPCContext } from '@/server/trpc';

export default async function Page() {
  const ctx = await createTRPCContext();
  const access = ['hotel-crs', 'hotel-reservations'].every((key) =>
    ctx.entitlements.enabledModules.includes(key)
  )
    ? await hotelPropertyRouter
        .createCaller(ctx)
        .access.propertiesByCapability({ capabilities: ['hotel:reservations'] })
    : null;
  return (
    <div className="min-w-0 space-y-5">
      <PageHeader
        eyebrow="Hospitality"
        heading="Central reservations"
        description="Compare demand across properties. The reservation desk checks each room again before booking."
      />
      {access?.properties.length ? (
        <Central properties={access.properties} />
      ) : (
        <SectionCard title="No properties available">
          Check your property assignments and reservations access.
        </SectionCard>
      )}
    </div>
  );
}
